import { mkdir, open, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { dirname, extname, join, parse, resolve } from 'node:path';
import { cfrIndexFromCache, isValidatedCfrInterval, readCfrIndexCache, sameCfrSource } from '../common/cfrCutPlan.js';
import type { CfrTimelineIndex, CfrPlannedSegment, CfrIndexCache, CfrValidRun } from '../common/cfrCutPlan.js';

const containers = ['.mov', '.mp4', '.mkv'];
const pcmFormats = ['s16le', 's24le', 's32le', 's16be', 's24be', 's32be'];
type PcmSpec = { format: string, rate: number, channels: number, bytes: number, layout?: string | undefined };
type Audio = { packets: Packet[], spec: PcmSpec, raw: boolean, samples: number };

type Packet = { pts: number, dts: number, duration: number, size?: string, pos?: string, flags: string, data_hash?: string };
type Stream = { codec_type: string, codec_name: string, time_base: string, sample_rate?: string, channels?: number, channel_layout?: string, r_frame_rate?: string, width?: number, height?: number, pix_fmt?: string };
type Probe = { streams: Stream[], packets: Packet[], format: { start_time: string } };
type Video = { frames: Packet[], times: number[], origin: number, tick: number, stream: Stream };
type AudioRange = { offset: number, bytes: number };
export type CfrPhase = 'metadata' | 'scanVideo' | 'scanAudio' | 'plan' | 'split' | 'checkParts' | 'copyAudio' | 'mux' | 'verifyVideo' | 'verifyAudio' | 'hashAudio' | 'publish' | 'cleanup';
export type CfrProgress = { phase: CfrPhase, fraction: number | undefined, approximate: boolean };
type Report = (fraction: number) => void;
type Tools = {
  probe: (args: string[], progress?: { fileSize: number, report: Report }) => Promise<Uint8Array>,
  ffmpeg: (args: string[], progress?: { duration: number, report: Report }) => Promise<unknown>,
};

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error('CFR/PCM: ' + message);
}

// Windows rejects mkdir on an existing drive root, even with recursive: true.
export async function ensureCfrOutputDirectory(directory: string) {
  const absolute = resolve(directory);
  try {
    check((await stat(absolute)).isDirectory(), 'Output path is not a directory: ' + absolute);
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || absolute === parse(absolute).root) throw error;
  }
  await mkdir(absolute, { recursive: true });
}

function tick(stream: Stream) {
  const [n, d] = stream.time_base.split('/').map(Number);
  check(n != null && d != null && n > 0 && d > 0, 'Invalid time base.');
  return n / d;
}

function readVideo(result: Probe): Video {
  const stream = result.streams[0];
  check(stream != null && ['hevc', 'h264'].includes(stream.codec_name), 'Expected H.264 or HEVC video.');
  const frames = [...result.packets].sort((a, b) => a.pts - b.pts);
  const first = frames[0];
  check(first != null && result.packets[0]?.pts === first.pts && first.flags.includes('K'), 'Video does not start at an independent keyframe.');
  // Matroska stores presentation timestamps; ffprobe may omit initial DTS for reordered pictures.
  let previousDts = -Infinity;
  let haveDts = false;
  check(result.packets.every((p) => {
    if (!Number.isSafeInteger(p.pts) || !Number.isSafeInteger(p.duration)) return false;
    if (p.dts == null) return !haveDts;
    if (!Number.isSafeInteger(p.dts) || p.dts <= previousDts) return false;
    previousDts = p.dts;
    haveDts = true;
    return true;
  }), 'Invalid video timestamps.');
  const unit = tick(stream);
  const times = frames.map((p) => (p.pts - first.pts) * unit);
  check(times.every((t, i) => i === 0 || t > times[i - 1]!), 'Duplicate video PTS.');
  const last = frames.at(-1)!;
  times.push((last.pts - first.pts + last.duration) * unit);
  return { frames, times, origin: first.pts * unit, tick: unit, stream };
}

export class CfrIncompatibleError extends Error {}

function checkCfr(video: Video, start: number, end: number, fps: number, source = false) {
  const requireCfr = (condition: boolean, message: string) => {
    if (!condition && source) throw new CfrIncompatibleError(message);
    check(condition, message);
  };
  const tolerance = Math.max(video.tick * 1.01, 0.000001);
  for (let i = start; i < end; i += 1) {
    requireCfr(Math.abs(video.times[i]! - video.times[start]! - (i - start) / fps) <= tolerance && Math.abs(video.frames[i]!.duration * video.tick - 1 / fps) <= tolerance, 'Non-CFR video inside selected segment at frame ' + i + ': PTS delta=' + (video.times[i]! - video.times[start]!) + ', expected=' + ((i - start) / fps) + ', duration=' + (video.frames[i]!.duration * video.tick) + ', expected duration=' + (1 / fps) + ', time base=' + video.tick);
  }
  requireCfr(Math.abs(video.times[end]! - video.times[start]! - (end - start) / fps) <= tolerance, 'Discontinuity at segment end.');
}

function readAudio(result: Probe, raw: boolean): Audio {
  const stream = result.streams[0];
  const format = stream?.codec_name.replace(/^pcm_/, '') ?? '';
  const rate = Number(stream?.sample_rate);
  const channels = stream?.channels ?? 0;
  check(stream != null && stream.codec_name === 'pcm_' + format && pcmFormats.includes(format) && Number.isSafeInteger(rate) && rate > 0 && Number.isSafeInteger(channels) && channels > 0, 'Unsupported PCM format.');
  const bytes = Number(format.slice(1, 3)) / 8 * channels;
  const spec = { format, rate, channels, bytes, layout: stream.channel_layout };
  check(result.packets.length > 0 && result.packets.every((p) => Number.isSafeInteger(p.pts)), 'Missing PCM timestamps.');
  if (!raw) {
    check(Math.abs(tick(stream) * rate - 1) < 1e-7, 'Expected sample-based PCM time base.');
    return { packets: [...result.packets].sort((a, b) => a.pts - b.pts), spec, raw, samples: 0 };
  }
  // Matroska packet positions refer to EBML blocks, not PCM payload. Demux the
  // track with stream copy and address it by cumulative sample count. Validate
  // the original packet timestamps within their quantization precision first.
  const unit = tick(stream);
  const origin = Math.round(result.packets[0]!.pts * unit * rate);
  let samples = 0;
  const packets = result.packets.map((p) => {
    const size = Number(p.size);
    check(Number.isSafeInteger(size) && size > 0 && size % bytes === 0 && !p.flags.includes('D'), 'Invalid Matroska PCM packet.');
    const duration = size / bytes;
    check(Math.abs(p.pts * unit * rate - (origin + samples)) <= unit * rate + 0.001, 'Matroska PCM timestamp gap or overlap.');
    const packet = { ...p, pts: origin + samples, duration, pos: String(samples * bytes) };
    samples += duration;
    return packet;
  });
  return { packets, spec, raw, samples };
}

function validPcmPacket(p: Packet, fileSize: number, bytesPerSample: number) {
  const bytes = Number(p.size);
  const pos = Number(p.pos);
  return Number.isSafeInteger(p.duration) && p.duration > 0 && bytes === p.duration * bytesPerSample
    && Number.isSafeInteger(pos) && pos >= 0 && pos + bytes <= fileSize && !p.flags.includes('D');
}

function planAudio(packets: Packet[], start: number, end: number, fileSize: number, bytesPerSample: number): AudioRange[] {
  const ranges: AudioRange[] = [];
  let cursor = start;
  for (const p of packets) {
    if (p.pts >= end) break;
    const bytes = Number(p.size);
    const pos = Number(p.pos);
    const extent = Math.max(1, Number.isFinite(p.duration) ? p.duration : 0, Number.isFinite(bytes) ? Math.ceil(bytes / bytesPerSample) : 0);
    if (p.pts + extent <= start) continue;
    check(validPcmPacket(p, fileSize, bytesPerSample), 'Invalid PCM packet in selected interval.');
    const from = Math.max(start, p.pts);
    const to = Math.min(end, p.pts + p.duration);
    check(cursor === from, 'PCM gap or overlap in selected interval.');
    ranges.push({ offset: pos + (from - p.pts) * bytesPerSample, bytes: (to - from) * bytesPerSample });
    cursor = to;
  }
  check(cursor === end, 'Missing PCM samples in selected interval.');
  return ranges;
}

// Compute exact sample limits once, using the same rule for preflight and export.
function sampleBoundary(video: Video, frame: number, fps: number, sampleRate: number, sourceMkv: boolean) {
  const time = video.times[frame]!;
  const value = (video.origin + (sourceMkv ? Math.round(time * fps) / fps : time)) * sampleRate;
  const rounded = Math.round(value);
  return Math.abs(value - rounded) < 0.001 && Number.isSafeInteger(rounded) ? rounded : undefined;
}

// A single pass finds continuous, nonoverlapping PCM coverage. Invalid packets,
// gaps and overlaps are excluded rather than allowing a cut through them.
function pcmCoverage(audio: Audio, fileSize: number) {
  const limit = audio.raw ? audio.samples * audio.spec.bytes : fileSize;
  const spans: { start: number, end: number }[] = [];
  let active: { start: number, end: number } | undefined;
  let blockedUntil = -Infinity;
  for (const p of audio.packets) {
    const bytes = Number(p.size);
    const extent = Math.max(1, Number.isFinite(p.duration) ? p.duration : 0, Number.isFinite(bytes) ? Math.ceil(bytes / audio.spec.bytes) : 0);
    const end = p.pts + extent;
    if (!validPcmPacket(p, limit, audio.spec.bytes) || p.pts < blockedUntil || (active != null && p.pts < active.end)) {
      if (active != null) {
        active.end = Math.min(active.end, p.pts);
        if (active.end <= active.start) spans.pop();
      }
      blockedUntil = Math.max(blockedUntil, end, active?.end ?? -Infinity);
      active = undefined;
      continue;
    }
    if (active != null && p.pts === active.end) active.end = end;
    else {
      active = { start: p.pts, end };
      spans.push(active);
    }
    blockedUntil = Math.max(blockedUntil, end);
  }
  return spans;
}

// No re-encoding or temporary files. Validate the entire source before
// exposing any cut boundaries. MOV/MP4 may retain clean regions of mixed input;
// MKV needs a globally valid grid because its export normalizes the entire video.
export async function readCfrTimelineIndex(input: string, probe: Tools['probe']): Promise<CfrTimelineIndex> {
  const read = async (args: string[]) => JSON.parse(new TextDecoder().decode(await probe(['-v', 'error', ...args, '-of', 'json']))) as Probe;
  const metadata = await read(['-show_streams', '-show_format', '-show_entries', 'stream=codec_type:format=start_time', input]);
  check(metadata.streams.length === 2 && metadata.streams.filter((s) => s.codec_type === 'video').length === 1 && metadata.streams.filter((s) => s.codec_type === 'audio').length === 1, 'Expected exactly one video and one audio stream.');
  const video = readVideo(await read(['-select_streams', 'v:0', '-show_streams', '-show_packets', '-show_entries', 'stream=codec_name,time_base,r_frame_rate:packet=pts,dts,duration,flags', input]));
  check(Math.abs(video.origin - Number(metadata.format.start_time)) < 0.00001, 'Unsupported container time origin.');
  const sourceMkv = extname(input).toLowerCase() === '.mkv';
  const audio = readAudio(await read(['-select_streams', 'a:0', '-show_streams', '-show_packets', '-show_entries', 'stream=codec_name,sample_rate,channels,channel_layout,time_base:packet=pts,duration,size,flags,pos', input]), sourceMkv);
  const sourceEnd = video.times.at(-1)!;
  const boundaries = video.frames.flatMap((p, i) => p.flags.includes('K') ? [{ frame: i, time: video.times[i]! }] : []);
  boundaries.push({ frame: video.frames.length, time: sourceEnd });
  const nominal = video.stream.r_frame_rate?.split('/').map(Number);
  const nominalRate = nominal?.length === 2 ? nominal[0]! / nominal[1]! : NaN;
  const observed = video.frames.length / sourceEnd;
  const fps = Number.isInteger(nominalRate) && nominalRate >= 1 && nominalRate <= 1000 ? nominalRate : Math.round(observed);
  if (!Number.isSafeInteger(fps) || fps < 1 || fps > 1000 || (Number.isFinite(nominalRate) && !Number.isInteger(nominalRate) && Math.abs(nominalRate - observed) < 0.05)) throw new CfrIncompatibleError('Only integer CFR rates are supported.');
  const sampleRate = audio.spec.rate;
  const samplesPerFrame = sampleRate / fps;
  if (!Number.isInteger(samplesPerFrame)) throw new CfrIncompatibleError('PCM sample rate is not an integer multiple of frame rate.');
  if (sourceMkv) checkCfr(video, 0, video.frames.length, fps, true);
  const coverage = pcmCoverage(audio, (await stat(input)).size);
  const tolerance = Math.max(video.tick * 1.01, 0.000001);
  const validRuns: CfrValidRun[] = [];
  let spanIndex = 0;
  let runMin = Infinity;
  let runMax = -Infinity;
  let runSampleOrigin: number | undefined;
  for (let i = 1; i < boundaries.length; i += 1) {
    const start = boundaries[i - 1]!.frame;
    const end = boundaries[i]!.frame;
    const first = sampleBoundary(video, start, fps, sampleRate, sourceMkv);
    const last = sampleBoundary(video, end, fps, sampleRate, sourceMkv);
    if (first == null || last == null || last - first !== (end - start) * samplesPerFrame) continue;
    while (spanIndex < coverage.length && coverage[spanIndex]!.end <= first) spanIndex += 1;
    const span = coverage[spanIndex];
    if (span == null || first < span.start || last > span.end) continue;
    try {
      checkCfr(video, start, end, fps, true);
    } catch (error) {
      if (error instanceof CfrIncompatibleError) continue;
      throw error;
    }
    // A union must also satisfy the same cadence tolerance, not just each
    // adjacent GOP. Bound the residual range so any pair of validated
    // boundaries in one run is safe for the exporter.
    let low = Infinity;
    let high = -Infinity;
    for (let frame = start; frame <= end; frame += 1) {
      const residual = video.times[frame]! - frame / fps;
      low = Math.min(low, residual);
      high = Math.max(high, residual);
    }
    if (high - low > tolerance) continue;
    const sampleOrigin = first - start * samplesPerFrame;
    const previous = validRuns.at(-1);
    if (previous != null && previous.endFrame === start && runSampleOrigin === sampleOrigin
      && Math.max(runMax, high) - Math.min(runMin, low) <= tolerance) {
      previous.endFrame = end;
      runMin = Math.min(runMin, low);
      runMax = Math.max(runMax, high);
    } else {
      validRuns.push({ startFrame: start, endFrame: end });
      runMin = low;
      runMax = high;
      runSampleOrigin = sampleOrigin;
    }
  }
  return { boundaries, nominalRate, validatedFps: fps, validRuns, sourceEnd };
}

function compareVideo(actual: Video, expected: Packet[], hashes: boolean, fps: number) {
  check(actual.frames.length === expected.length && Math.abs(actual.origin) < 0.00001, 'Unexpected video count or start time.');
  checkCfr(actual, 0, expected.length, fps);
  if (hashes) check(actual.frames.every((p, i) => p.data_hash != null && p.data_hash === expected[i]?.data_hash), 'Video packet SHA-256 mismatch.');
}

export async function exportCfrPcm({ input, output, segments, fps, analysis, verifyHashes = false, signal, tools, onProgress }: {
  input: string, output: string, segments: CfrPlannedSegment[], fps: number, analysis: CfrIndexCache, verifyHashes?: boolean, signal?: AbortSignal, tools: Tools, onProgress?: (progress: CfrProgress) => void,
}) {
  const sourceExt = extname(input).toLowerCase();
  const outputExt = extname(output).toLowerCase();
  check(containers.includes(sourceExt) && containers.includes(outputExt) && resolve(input) !== resolve(output), 'Expected distinct MOV, MP4 or MKV paths.');
  const sourceMkv = sourceExt === '.mkv';
  const outputMkv = outputExt === '.mkv';
  check(segments.length > 0, 'No selected segments.');
  const source = resolve(input);
  const destination = resolve(output);
  signal?.throwIfAborted();
  const sourceStats = await stat(source);
  const sourceSize = sourceStats.size;
  const sourceStamp = { size: sourceSize, mtimeMs: sourceStats.mtimeMs };
  const cached = readCfrIndexCache(analysis, sourceStamp);
  check(cached != null, 'Source changed or validated analysis is missing. Reopen the source.');
  const validatedIndex = cfrIndexFromCache(cached);
  check(fps === validatedIndex.validatedFps && segments.every((cut) => isValidatedCfrInterval(validatedIndex, cut.startFrame, cut.endFrame)), 'Selected interval was not validated by CFR analysis.');
  const phase = (name: CfrPhase, approximate = false, measured = true) => {
    let last = 0;
    onProgress?.({ phase: name, fraction: measured ? 0 : undefined, approximate });
    return (value: number) => {
      if (!Number.isFinite(value)) return;
      last = Math.max(last, Math.min(1, Math.max(0, value)));
      onProgress?.({ phase: name, fraction: last, approximate });
    };
  };
  const probe = async (args: string[], progress?: { fileSize: number, report: Report }) => {
    signal?.throwIfAborted();
    const result = await tools.probe(['-v', 'error', ...args, '-of', 'json'], progress);
    signal?.throwIfAborted();
    return JSON.parse(new TextDecoder().decode(result)) as Probe;
  };
  const videoProbe = async (path: string, report?: Report) => readVideo(await probe(['-select_streams', 'v:0', '-show_streams', '-show_packets', '-show_entries', 'stream=codec_name,time_base,width,height,pix_fmt,r_frame_rate:packet=pts,dts,duration,flags,data_hash,pos', ...(verifyHashes ? ['-show_data_hash', 'sha256'] : []), path], report == null ? undefined : { fileSize: (await stat(path)).size, report }));
  const audioProbe = async (path: string, report?: Report) => readAudio(await probe(['-select_streams', 'a:0', '-show_streams', '-show_packets', '-show_entries', 'stream=codec_name,sample_rate,channels,channel_layout,time_base:packet=pts,duration,size,flags,pos', path], report == null ? undefined : { fileSize: (await stat(path)).size, report }), extname(path).toLowerCase() === '.mkv');
  const ff = async (args: string[], duration: number, report: Report) => {
    signal?.throwIfAborted();
    await tools.ffmpeg(['-hide_banner', '-nostdin', '-v', 'warning', '-xerror', '-n', ...args], { duration, report });
    signal?.throwIfAborted();
  };

  const metadataProgress = phase('metadata');
  const metadata = await probe(['-show_streams', '-show_format', '-show_entries', 'stream=codec_type:format=start_time', source]);
  check(metadata.streams.length === 2 && metadata.streams.filter((s) => s.codec_type === 'video').length === 1 && metadata.streams.filter((s) => s.codec_type === 'audio').length === 1, 'Expected exactly one video and one audio stream.');
  metadataProgress(1);
  const scanVideo = phase('scanVideo', true);
  const video = await videoProbe(source, scanVideo);
  scanVideo(1);
  const scanAudio = phase('scanAudio', true);
  const audio = await audioProbe(source, scanAudio);
  scanAudio(1);
  const planProgress = phase('plan');
  check(Math.abs(video.origin - Number(metadata.format.start_time)) < 0.00001, 'Unsupported container time origin.');
  // Consume the already aligned and united timeline plan without replanning.
  // Validate exact boundaries against the current source, not a second overlap check.
  check(Number.isSafeInteger(fps) && fps >= 1 && fps <= 1000, 'Invalid planned frame rate.');
  const cuts = segments.map(({ start, end, startFrame, endFrame }) => {
    check(Number.isSafeInteger(startFrame) && Number.isSafeInteger(endFrame) && startFrame >= 0 && endFrame > startFrame && endFrame <= video.frames.length, 'Invalid planned frame boundaries.');
    check(video.times[startFrame] === start && video.times[endFrame] === end && video.frames[startFrame]?.flags.includes('K') && (endFrame === video.frames.length || video.frames[endFrame]?.flags.includes('K')), 'The planned boundaries no longer match the video. Reopen the source.');
    return { start: startFrame, end: endFrame };
  });
  const { rate: sampleRate, bytes: bytesPerSample } = audio.spec;
  // Reject fractional sample boundaries rather than introducing cumulative drift.
  const samplesPerFrame = sampleRate / fps;
  if (!Number.isInteger(samplesPerFrame)) throw new CfrIncompatibleError('PCM sample rate is not an integer multiple of frame rate.');
  const timescale = 60000 % fps === 0 ? 60000 : fps * 1000;
  const videoTag = video.stream.codec_name === 'h264' ? 'avc1' : 'hvc1';
  const rawArgs = ['-f', audio.spec.format, '-ar', String(sampleRate), '-ac', String(audio.spec.channels), ...(audio.spec.layout != null && audio.spec.layout !== 'unknown' ? ['-channel_layout', audio.spec.layout] : [])];
  const plans = cuts.map(({ start, end }, i) => {
    checkCfr(video, start, end, fps, true);
    // MKV timestamps are quantized; derive the exact frame-grid boundaries
    // relative to the source origin, not the rounded millisecond values.
    const first = sampleBoundary(video, start, fps, sampleRate, sourceMkv);
    const last = sampleBoundary(video, end, fps, sampleRate, sourceMkv);
    check(first != null && last != null && last - first === (end - start) * samplesPerFrame, 'Video does not align with PCM sample grid.');
    const ranges = planAudio(audio.packets, first, last, audio.raw ? audio.samples * bytesPerSample : sourceSize, bytesPerSample);
    planProgress((i + 1) / segments.length);
    return { start, end, ranges };
  });
  const bounds = [...new Set([0, video.frames.length, ...plans.flatMap((p) => [p.start, p.end])])].sort((a, b) => a - b);
  const totalFrames = plans.reduce((sum, p) => sum + p.end - p.start, 0);
  const outputDir = dirname(destination);
  await ensureCfrOutputDirectory(outputDir);
  // Like the standard exporter, keep intermediate files in the chosen
  // destination directory. A unique prefix isolates each export.
  const prefix = 'llc-cfr-' + randomUUID() + '-';
  const existing = await readdir(outputDir);
  check(!existing.some((name) => name.toLowerCase().startsWith(prefix)), 'Temporary filename collision.');
  const temporary = new Set<string>();
  const tempPath = (name: string) => {
    const path = join(outputDir, prefix + name);
    temporary.add(path);
    return path;
  };
  const partName = (i: number) => prefix + 'part' + String(i).padStart(5, '0') + '.mov';
  const partPattern = new RegExp('^' + prefix + 'part[0-9]+[.]mov$');
  const pcmPath = tempPath('audio.pcm');
  const candidate = tempPath('result' + outputExt);
  try {
    const splitProgress = phase('split');
    let videoSource = source;
    if (sourceMkv) {
      // Normalize only the timestamp quantization of a proven CFR frame grid.
      // No encoded video payload is modified; packet hashes are checked later.
      checkCfr(video, 0, video.frames.length, fps, true);
      // Establish the MOV time base before applying setts. Changing the
      // time base and timestamps together is not reliable across FFmpeg versions.
      const remuxed = tempPath('remuxed-video.mov');
      videoSource = tempPath('normalized-video.mov');
      const movArgs = ['-tag:v', videoTag, '-video_track_timescale', String(timescale), '-movie_timescale', String(timescale), '-avoid_negative_ts', 'disabled'];
      await ff(['-copyts', '-start_at_zero', '-i', source, '-map', '0:v:0', '-c', 'copy', ...movArgs, remuxed], video.frames.length / fps, (p) => splitProgress(p / 4));
      const bsf = 'setts=pts=round(PTS*TB*' + fps + ')/(' + fps + '*TB):dts=round(DTS*TB*' + fps + ')/(' + fps + '*TB):duration=1/(' + fps + '*TB)';
      await ff(['-copyts', '-start_at_zero', '-i', remuxed, '-map', '0:v:0', '-c', 'copy', '-bsf:v', bsf, ...movArgs, videoSource], video.frames.length / fps, (p) => splitProgress((1 + p) / 4));
      compareVideo(await videoProbe(videoSource, (p) => splitProgress((2 + p) / 4)), video.frames, verifyHashes, fps);
      await rm(remuxed, { force: true });
    }
    const splitTimes = bounds.slice(1, -1).map((i) => (sourceMkv ? i / fps : video.times[i]!).toFixed(9));
    await ff(['-copyts', '-start_at_zero', '-i', videoSource, '-map', '0:v:0', '-c', 'copy', '-map_metadata', '-1', '-map_chapters', '-1', '-avoid_negative_ts', 'disabled', '-f', 'segment', '-reset_timestamps', '1', '-segment_format', 'mov', '-segment_format_options', 'video_track_timescale=' + timescale + ':movie_timescale=' + timescale + ':avoid_negative_ts=disabled', '-segment_time_delta', '0.001', ...(splitTimes.length ? ['-segment_times', splitTimes.join(',')] : ['-segment_time', String(video.times.at(-1)! + 1)]), join(outputDir, prefix + 'part%05d.mov')], video.times.at(-1)!, (p) => splitProgress(sourceMkv ? (3 + p) / 4 : p));
    splitProgress(1);
    const partsProgress = phase('checkParts', true);
    const lines = ['ffconcat version 1.0'];
    const checked = new Set<number>();
    let framesSoFar = 0;
    const selectedParts = new Set<number>();
    for (const p of plans) {
      for (let i = bounds.indexOf(p.start); bounds[i]! < p.end; i += 1) selectedParts.add(i);
    }
    const uniqueFrames = [...selectedParts].reduce((sum, i) => sum + bounds[i + 1]! - bounds[i]!, 0);
    let verifiedFrames = 0;
    for (const p of plans) {
      for (let i = bounds.indexOf(p.start); bounds[i]! < p.end; i += 1) {
        const first = bounds[i]!;
        const last = bounds[i + 1]!;
        if (!checked.has(i)) {
          compareVideo(await videoProbe(join(outputDir, partName(i)), (fraction) => partsProgress((verifiedFrames + fraction * (last - first)) / uniqueFrames)), video.frames.slice(first, last), verifyHashes, fps);
          checked.add(i);
          verifiedFrames += last - first;
          partsProgress(verifiedFrames / uniqueFrames);
        }
        lines.push("file '" + partName(i) + "'");
        const us1 = Math.round(framesSoFar * 1e6 / fps);
        framesSoFar += last - first;
        const us2 = Math.round(framesSoFar * 1e6 / fps);
        lines.push('duration ' + ((us2 - us1) / 1e6).toFixed(6));
      }
    }
    check(framesSoFar === totalFrames, 'Unexpected planned frame count.');
    const concatPath = tempPath('video.ffconcat');
    await writeFile(concatPath, lines.join('\n') + '\n', { flag: 'wx' });
    partsProgress(1);
    const audioProgress = phase('copyAudio');
    const totalAudioBytes = totalFrames * samplesPerFrame * bytesPerSample;
    const hash = createHash('sha256');
    let audioSource = source;
    if (audio.raw) {
      audioSource = tempPath('source.pcm');
      await ff(['-i', source, '-map', '0:a:0', '-c', 'copy', '-f', audio.spec.format, audioSource], video.times.at(-1)!, (p) => audioProgress(p / 2));
      check((await stat(audioSource)).size === audio.samples * bytesPerSample, 'Unexpected demuxed PCM size.');
    }
    const src = await open(audioSource, 'r');
    try {
      const dst = await open(pcmPath, 'wx');
      try {
        const buffer = Buffer.alloc(1024 * 1024);
        let written = 0;
        for (const p of plans) {
          for (const range of p.ranges) {
            for (let done = 0; done < range.bytes;) {
            signal?.throwIfAborted();
              const length = Math.min(buffer.length, range.bytes - done);
              const { bytesRead } = await src.read(buffer, 0, length, range.offset + done);
              check(bytesRead > 0, 'Unexpected end of original PCM.');
              const { bytesWritten } = await dst.write(buffer, 0, bytesRead, written);
              check(bytesWritten === bytesRead, 'Incomplete PCM write.');
              if (verifyHashes) hash.update(buffer.subarray(0, bytesRead));
              done += bytesRead;
              written += bytesRead;
              audioProgress(audio.raw ? (1 + written / totalAudioBytes) / 2 : written / totalAudioBytes);
            }
          }
        }
        check(written === totalFrames * samplesPerFrame * bytesPerSample, 'Unexpected PCM byte count.');
      } finally { await dst.close(); }
    } finally { await src.close(); }

    audioProgress(1);
    const muxProgress = phase('mux');
    await ff(['-f', 'concat', '-safe', '1', '-auto_convert', '0', '-i', concatPath, ...rawArgs, '-i', pcmPath, '-map', '0:v:0', '-map', '1:a:0', '-c', 'copy', ...(outputMkv ? [] : ['-tag:v', videoTag, '-video_track_timescale', String(timescale), '-movie_timescale', String(timescale)]), '-avoid_negative_ts', 'disabled', candidate], totalFrames / fps, muxProgress);
    muxProgress(1);
    const verifyVideo = phase('verifyVideo', true);
    const actual = await videoProbe(candidate, verifyVideo);
    compareVideo(actual, plans.flatMap((p) => video.frames.slice(p.start, p.end)), verifyHashes, fps);
    check(actual.stream.codec_name === video.stream.codec_name, 'Video codec changed.');
    check(actual.stream.width === video.stream.width && actual.stream.height === video.stream.height && actual.stream.pix_fmt === video.stream.pix_fmt, 'Output video format differs from source.');
    verifyVideo(1);
    const verifyAudio = phase('verifyAudio', true);
    const actualAudio = await audioProbe(candidate, verifyAudio);
    const outputSize = (await stat(candidate)).size;
    const samples = totalFrames * samplesPerFrame;
    const sourceLayout = audio.spec.layout;
    const finalLayout = actualAudio.spec.layout;
    const layoutMissing = finalLayout == null || finalLayout === 'unknown';
    const defaultLayouts: Record<number, string> = { 1: 'mono', 2: 'stereo', 3: '2.1', 4: '4.0', 5: '5.0', 6: '5.1', 7: '6.1', 8: '7.1' };
    const sourceLayoutKnown = sourceLayout != null && sourceLayout !== 'unknown';
    // Some MOV/MP4/MKV muxers omit layout metadata. Only accept that if
    // the source uses the canonical channel order for its channel count.
    // The sample hash below still checks every interleaved channel byte.
    const layoutOmitted = sourceLayoutKnown && layoutMissing;
    check(actualAudio.spec.format === audio.spec.format && actualAudio.spec.rate === sampleRate && actualAudio.spec.channels === audio.spec.channels, 'PCM format changed: ' + JSON.stringify(audio.spec) + ' -> ' + JSON.stringify(actualAudio.spec));
    check(!sourceLayoutKnown || sourceLayout === finalLayout || (layoutOmitted && sourceLayout === defaultLayouts[audio.spec.channels]), 'PCM channel layout changed: ' + sourceLayout + ' -> ' + finalLayout);
    const actualRanges = planAudio(actualAudio.packets, 0, samples, actualAudio.raw ? actualAudio.samples * bytesPerSample : outputSize, bytesPerSample);
    check(actualAudio.packets[0]?.pts === 0 && actualAudio.packets.at(-1)!.pts + actualAudio.packets.at(-1)!.duration === samples, 'Unexpected final audio duration or start.');
    verifyAudio(1);
    if (verifyHashes) {
      const hashProgress = phase('hashAudio');
      let hashedBytes = 0;
      let hashSource = candidate;
      if (actualAudio.raw) {
        hashSource = tempPath('verified-audio.pcm');
        await ff(['-i', candidate, '-map', '0:a:0', '-c', 'copy', '-f', audio.spec.format, hashSource], totalFrames / fps, (p) => hashProgress(p / 2));
        check((await stat(hashSource)).size === totalAudioBytes, 'Unexpected final demuxed PCM size.');
      }
      const file = await open(hashSource, 'r');
      const outputHash = createHash('sha256');
      try {
        const buffer = Buffer.alloc(1024 * 1024);
        for (const range of actualRanges) {
          for (let done = 0; done < range.bytes;) {
            signal?.throwIfAborted();
            const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, range.bytes - done), range.offset + done);
            check(bytesRead > 0, 'Unexpected end of exported PCM.');
            outputHash.update(buffer.subarray(0, bytesRead));
            done += bytesRead;
            hashedBytes += bytesRead;
            hashProgress(actualAudio.raw ? (1 + hashedBytes / totalAudioBytes) / 2 : hashedBytes / totalAudioBytes);
          }
        }
      } finally { await file.close(); }
      check(hash.digest('hex') === outputHash.digest('hex'), 'PCM SHA-256 mismatch.');
      hashProgress(1);
    }
    signal?.throwIfAborted();
    const finalSourceStats = await stat(source);
    check(sameCfrSource(sourceStamp, { size: finalSourceStats.size, mtimeMs: finalSourceStats.mtimeMs }), 'Source changed during export.');
    const publishProgress = phase('publish');
    const inputFile = await open(candidate, 'r');
    let created = false;
    try {
      const outputFile = await open(destination, 'wx');
      created = true;
      try {
        const buffer = Buffer.alloc(4 * 1024 * 1024);
        let copied = 0;
        while (copied < outputSize) {
          signal?.throwIfAborted();
          const { bytesRead } = await inputFile.read(buffer, 0, Math.min(buffer.length, outputSize - copied), copied);
          check(bytesRead > 0, 'Unexpected end of verified output.');
          let offset = 0;
          while (offset < bytesRead) {
            const { bytesWritten } = await outputFile.write(buffer, offset, bytesRead - offset, copied + offset);
            check(bytesWritten > 0, 'Incomplete final file write.');
            offset += bytesWritten;
          }
          copied += bytesRead;
          publishProgress(Math.min(0.999, copied / outputSize));
        }
        signal?.throwIfAborted();
      } finally { await outputFile.close(); }
      publishProgress(1);
    } catch (error) {
      if (created) await rm(destination, { force: true });
      throw error;
    } finally { await inputFile.close(); }
    return { frames: totalFrames, fps, duration: totalFrames / fps, verifyHashes, layoutOmitted };
  } finally {
    phase('cleanup', false, false);
    // Include partial or unexpected numbered segments left by FFmpeg.
    // Never delete a directory or anything outside this export's prefix.
    for (const entry of await readdir(outputDir, { withFileTypes: true })) {
      if (entry.isFile() && partPattern.test(entry.name)) temporary.add(join(outputDir, entry.name));
    }
    const cleanupErrors: string[] = [];
    for (const path of temporary) {
      try {
        await rm(path, { force: true, recursive: false });
      } catch (error) {
        cleanupErrors.push(path + ': ' + String(error));
      }
    }
    if (cleanupErrors.length > 0) throw new Error('CFR/PCM: Failed to delete temporary files: ' + cleanupErrors.join('; '));
  }
}
