import { mkdir, mkdtemp, open, rm, stat, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { dirname, extname, join, resolve } from 'node:path';

const fps = 60;
const sampleRate = 48000;
const samplesPerFrame = 800;
const bytesPerSample = 6;

type Packet = { pts: number, dts: number, duration: number, size?: string, pos?: string, flags: string, data_hash?: string };
type Stream = { codec_type: string, codec_name: string, time_base: string, sample_rate?: string, channels?: number, width?: number, height?: number, pix_fmt?: string };
type Probe = { streams: Stream[], packets: Packet[], format: { start_time: string } };
type Segment = { start: number, end: number };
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

function tick(stream: Stream) {
  const [n, d] = stream.time_base.split('/').map(Number);
  check(n != null && d != null && n > 0 && d > 0, 'Invalid time base.');
  return n / d;
}

function readVideo(result: Probe): Video {
  const stream = result.streams[0];
  check(stream?.codec_name === 'hevc', 'Expected HEVC video.');
  const frames = [...result.packets].sort((a, b) => a.pts - b.pts);
  const first = frames[0];
  check(first != null && result.packets[0]?.pts === first.pts && first.flags.includes('K'), 'Video does not start at an independent keyframe.');
  check(result.packets.every((p, i) => Number.isSafeInteger(p.pts) && Number.isSafeInteger(p.dts) && Number.isSafeInteger(p.duration) && (i === 0 || p.dts > result.packets[i - 1]!.dts)), 'Invalid video timestamps.');
  const unit = tick(stream);
  const times = frames.map((p) => (p.pts - first.pts) * unit);
  check(times.every((t, i) => i === 0 || t > times[i - 1]!), 'Duplicate video PTS.');
  const last = frames.at(-1)!;
  times.push((last.pts - first.pts + last.duration) * unit);
  return { frames, times, origin: first.pts * unit, tick: unit, stream };
}

export function outwardBounds(keys: number[], times: number[], segment: Segment) {
  check(Number.isFinite(segment.start) && Number.isFinite(segment.end) && segment.start >= 0 && segment.end > segment.start && segment.end <= times.at(-1)! + 0.00001, 'Invalid segment.');
  const start = keys.findLast((i) => times[i]! <= segment.start) ?? keys[0]!;
  const end = keys.find((i) => times[i]! >= segment.end) ?? keys.at(-1)!;
  check(end > start, 'Empty segment after keyframe alignment.');
  return { start, end };
}

export class CfrIncompatibleError extends Error {}

function checkCfr(video: Video, start: number, end: number, source = false) {
  const requireCfr = (condition: boolean, message: string) => {
    if (!condition && source) throw new CfrIncompatibleError(message);
    check(condition, message);
  };
  const tolerance = Math.max(video.tick * 1.01, 0.000001);
  for (let i = start; i < end; i += 1) {
    requireCfr(Math.abs(video.times[i]! - video.times[start]! - (i - start) / fps) <= tolerance && Math.abs(video.frames[i]!.duration * video.tick - 1 / fps) <= tolerance, 'Non-CFR video inside selected segment at frame ' + i);
  }
  requireCfr(Math.abs(video.times[end]! - video.times[start]! - (end - start) / fps) <= tolerance, 'Discontinuity at segment end.');
}

function readAudio(result: Probe) {
  const stream = result.streams[0];
  check(stream?.codec_name === 'pcm_s24le' && Number(stream.sample_rate) === sampleRate && stream.channels === 2 && Math.abs(tick(stream) * sampleRate - 1) < 1e-7, 'Expected stereo 24-bit little-endian PCM at 48 kHz.');
  check(result.packets.length > 0 && result.packets.every((p) => Number.isSafeInteger(p.pts)), 'Missing PCM timestamps.');
  return [...result.packets].sort((a, b) => a.pts - b.pts);
}

function planAudio(packets: Packet[], start: number, end: number, fileSize: number): AudioRange[] {
  const ranges: AudioRange[] = [];
  let cursor = start;
  for (const p of packets) {
    if (p.pts >= end) break;
    const bytes = Number(p.size);
    const pos = Number(p.pos);
    const extent = Math.max(1, Number.isFinite(p.duration) ? p.duration : 0, Number.isFinite(bytes) ? Math.ceil(bytes / bytesPerSample) : 0);
    if (p.pts + extent <= start) continue;
    check(Number.isSafeInteger(p.duration) && p.duration > 0 && bytes === p.duration * bytesPerSample && Number.isSafeInteger(pos) && pos >= 0 && pos + bytes <= fileSize && !p.flags.includes('D'), 'Invalid PCM packet in selected interval.');
    const from = Math.max(start, p.pts);
    const to = Math.min(end, p.pts + p.duration);
    check(cursor === from, 'PCM gap or overlap in selected interval.');
    ranges.push({ offset: pos + (from - p.pts) * bytesPerSample, bytes: (to - from) * bytesPerSample });
    cursor = to;
  }
  check(cursor === end, 'Missing PCM samples in selected interval.');
  return ranges;
}

function compareVideo(actual: Video, expected: Packet[], hashes: boolean) {
  check(actual.frames.length === expected.length && Math.abs(actual.origin) < 0.00001, 'Unexpected video count or start time.');
  checkCfr(actual, 0, expected.length);
  if (hashes) check(actual.frames.every((p, i) => p.data_hash != null && p.data_hash === expected[i]?.data_hash), 'Video packet SHA-256 mismatch.');
}

export async function exportCfrPcm({ input, output, segments, verifyHashes = false, signal, tools, onProgress }: {
  input: string, output: string, segments: Segment[], verifyHashes?: boolean, signal?: AbortSignal, tools: Tools, onProgress?: (progress: CfrProgress) => void,
}) {
  check(extname(input).toLowerCase() === '.mov' && extname(output).toLowerCase() === '.mov' && resolve(input) !== resolve(output), 'Only distinct MOV input/output paths are supported.');
  check(segments.length > 0, 'No selected segments.');
  const source = resolve(input);
  const destination = resolve(output);
  signal?.throwIfAborted();
  const sourceSize = (await stat(source)).size;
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
  const videoProbe = async (path: string, report?: Report) => readVideo(await probe(['-select_streams', 'v:0', '-show_streams', '-show_packets', '-show_entries', 'stream=codec_name,time_base,width,height,pix_fmt:packet=pts,dts,duration,flags,data_hash,pos', ...(verifyHashes ? ['-show_data_hash', 'sha256'] : []), path], report == null ? undefined : { fileSize: (await stat(path)).size, report }));
  const audioProbe = async (path: string, report?: Report) => readAudio(await probe(['-select_streams', 'a:0', '-show_streams', '-show_packets', '-show_entries', 'stream=codec_name,sample_rate,channels,time_base:packet=pts,duration,size,flags,pos', path], report == null ? undefined : { fileSize: (await stat(path)).size, report }));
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
  const keys = video.frames.flatMap((p, i) => p.flags.includes('K') ? [i] : []);
  keys.push(video.frames.length);
  const plans = segments.map((segment, i) => {
    const { start, end } = outwardBounds(keys, video.times, segment);
    checkCfr(video, start, end, true);
    const from = (video.origin + video.times[start]!) * sampleRate;
    const to = (video.origin + video.times[end]!) * sampleRate;
    const first = Math.round(from);
    const last = Math.round(to);
    check(Math.abs(from - first) < 0.001 && Math.abs(to - last) < 0.001 && last - first === (end - start) * samplesPerFrame, 'Video does not align with PCM sample grid.');
    const ranges = planAudio(audio, first, last, sourceSize);
    planProgress((i + 1) / segments.length);
    return { start, end, ranges };
  });
  const overlaps = plans.some((p, i) => i > 0 && p.start < plans[i - 1]!.end);
  const bounds = [...new Set([0, video.frames.length, ...plans.flatMap((p) => [p.start, p.end])])].sort((a, b) => a - b);
  const totalFrames = plans.reduce((sum, p) => sum + p.end - p.start, 0);
  await mkdir(dirname(destination), { recursive: true });
  const work = await mkdtemp(join(dirname(destination), '.llc-cfr-'));
  const partName = (i: number) => 'part' + String(i).padStart(5, '0') + '.mov';
  const pcmPath = join(work, 'audio.pcm');
  const candidate = join(work, 'result.mov');
  try {
    const splitProgress = phase('split');
    const splitTimes = bounds.slice(1, -1).map((i) => video.times[i]!.toFixed(9));
    await ff(['-copyts', '-start_at_zero', '-i', source, '-map', '0:v:0', '-c', 'copy', '-map_metadata', '-1', '-map_chapters', '-1', '-avoid_negative_ts', 'disabled', '-f', 'segment', '-reset_timestamps', '1', '-segment_format', 'mov', '-segment_format_options', 'video_track_timescale=60000:movie_timescale=60000:avoid_negative_ts=disabled', '-segment_time_delta', '0.001', ...(splitTimes.length ? ['-segment_times', splitTimes.join(',')] : ['-segment_time', String(video.times.at(-1)! + 1)]), join(work, 'part%05d.mov')], video.times.at(-1)!, splitProgress);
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
          compareVideo(await videoProbe(join(work, partName(i)), (fraction) => partsProgress((verifiedFrames + fraction * (last - first)) / uniqueFrames)), video.frames.slice(first, last), verifyHashes);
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
    const concatPath = join(work, 'video.ffconcat');
    await writeFile(concatPath, lines.join('\n') + '\n');
    partsProgress(1);
    const audioProgress = phase('copyAudio');
    const totalAudioBytes = totalFrames * samplesPerFrame * bytesPerSample;
    const hash = createHash('sha256');
    const src = await open(source, 'r');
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
              audioProgress(written / totalAudioBytes);
            }
          }
        }
        check(written === totalFrames * samplesPerFrame * bytesPerSample, 'Unexpected PCM byte count.');
      } finally { await dst.close(); }
    } finally { await src.close(); }

    audioProgress(1);
    const muxProgress = phase('mux');
    await ff(['-f', 'concat', '-safe', '1', '-i', concatPath, '-f', 's24le', '-ar', String(sampleRate), '-ac', '2', '-i', pcmPath, '-map', '0:v:0', '-map', '1:a:0', '-c', 'copy', '-tag:v', 'hvc1', '-video_track_timescale', '60000', '-movie_timescale', '60000', '-avoid_negative_ts', 'disabled', candidate], totalFrames / fps, muxProgress);
    muxProgress(1);
    const verifyVideo = phase('verifyVideo', true);
    const actual = await videoProbe(candidate, verifyVideo);
    compareVideo(actual, plans.flatMap((p) => video.frames.slice(p.start, p.end)), verifyHashes);
    check(actual.stream.width === video.stream.width && actual.stream.height === video.stream.height && actual.stream.pix_fmt === video.stream.pix_fmt, 'Output video format differs from source.');
    verifyVideo(1);
    const verifyAudio = phase('verifyAudio', true);
    const actualAudio = await audioProbe(candidate, verifyAudio);
    const outputSize = (await stat(candidate)).size;
    const samples = totalFrames * samplesPerFrame;
    const actualRanges = planAudio(actualAudio, 0, samples, outputSize);
    check(actualAudio[0]?.pts === 0 && actualAudio.at(-1)!.pts + actualAudio.at(-1)!.duration === samples, 'Unexpected final audio duration or start.');
    verifyAudio(1);
    if (verifyHashes) {
      const hashProgress = phase('hashAudio');
      let hashedBytes = 0;
      const file = await open(candidate, 'r');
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
            hashProgress(hashedBytes / totalAudioBytes);
          }
        }
      } finally { await file.close(); }
      check(hash.digest('hex') === outputHash.digest('hex'), 'PCM SHA-256 mismatch.');
      hashProgress(1);
    }
    signal?.throwIfAborted();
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
    return { frames: totalFrames, duration: totalFrames / fps, overlaps, verifyHashes };
  } finally {
    phase('cleanup', false, false);
    await rm(work, { recursive: true, force: true });
  }
}
