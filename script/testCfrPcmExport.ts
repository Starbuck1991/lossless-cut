// End-to-end smoke test for the OBS profile, using the same FFmpeg as the packaged app.
import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm, stat, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, parse, resolve } from 'node:path';
import { execa } from 'execa';
import { CfrIncompatibleError, ensureCfrOutputDirectory, exportCfrPcm as exportPlanned, readCfrTimelineIndex } from '../src/main/cfrPcmExport.ts';
import { alignCfrCut, cfrIndexFromCache, getCfrEditBoundaries, getCfrInvalidIntervals, getValidatedCfrBoundaries, makeCfrIndexCache, nativeSnapBoundaries, nearestCfrBoundary, planCfrCuts, readCfrIndexCache } from '../src/common/cfrCutPlan.ts';
import type { CfrSegment } from '../src/common/cfrCutPlan.ts';
import type { CfrProgress } from '../src/main/cfrPcmExport.ts';
import { getCfrExportMode } from '../src/common/cfrExportMode.ts';
import { readNativeSnapFrames } from '../src/main/nativeSnapIndex.ts';

const dir = await mkdtemp(join(tmpdir(), 'llc cfr test '));
const binDir = resolve(process.argv[2] ?? 'ffmpeg/win32-x64/lib');
const exe = process.platform === 'win32' ? '.exe' : '';
const ffmpeg = (args: string[]) => execa(join(binDir, 'ffmpeg' + exe), args, { encoding: 'buffer', maxBuffer: 64 * 1024 * 1024 });
const probe = async (args: string[]) => (await execa(join(binDir, 'ffprobe' + exe), args, { encoding: 'buffer', maxBuffer: 64 * 1024 * 1024 })).stdout;
const tools = { ffmpeg, probe };
// Exercise the same planner as the timeline, then pass the final intervals to the engine.
async function exportCfrPcm(options: Omit<Parameters<typeof exportPlanned>[0], 'segments' | 'fps' | 'analysis'> & { segments: CfrSegment[] }) {
  const index = await readCfrTimelineIndex(options.input, probe);
  const plan = planCfrCuts(index, options.segments);
  if (!plan.validRate) throw new CfrIncompatibleError('Only integer CFR rates are supported.');
  const stats = await stat(options.input);
  const analysis = makeCfrIndexCache(index, { size: stats.size, mtimeMs: stats.mtimeMs });
  return exportPlanned({ ...options, segments: plan.merged, fps: plan.fps, analysis });
}
const frames = async (path: string) => new TextDecoder().decode((await ffmpeg(['-v', 'error', '-xerror', '-i', path, '-map', '0:v:0', '-fps_mode', 'passthrough', '-f', 'framemd5', '-'])).stdout)
  .split('\n').filter((s) => s.trim() !== '' && !s.startsWith('#')).map((s) => s.split(',').at(-1)?.trim());
const pcm = async (path: string) => Buffer.from((await ffmpeg(['-v', 'error', '-xerror', '-i', path, '-map', '0:a:0', '-c', 'copy', '-f', 's24le', '-'])).stdout);
try {
  // Regression: never call mkdir on the existing drive root on Windows.
  await ensureCfrOutputDirectory(parse(resolve(dir)).root);
  await ensureCfrOutputDirectory(dir);
  const nested = join(dir, 'new-folder', 'nested');
  await ensureCfrOutputDirectory(nested);
  assert.ok((await stat(nested)).isDirectory());
  await ensureCfrOutputDirectory(nested);
  assert.equal(getCfrExportMode(false, true, true), 'standard');
  assert.equal(getCfrExportMode(true, true, true), 'cfr');
  assert.equal(getCfrExportMode(true, false, true), 'unsupported');
  assert.equal(getCfrExportMode(true, true, false), 'blocked');
  const idx = { boundaries: [0, 60, 120, 180, 240].map((frame) => ({ frame, time: frame / 60 })), nominalRate: 60, validatedFps: 60, validRuns: [{ startFrame: 0, endFrame: 240 }], sourceEnd: 4 };
  const stamp = { size: 123456, mtimeMs: 1700000000000.125 };
  const cached = makeCfrIndexCache(idx, stamp);
  const restored = readCfrIndexCache(JSON.parse(JSON.stringify(cached)), stamp);
  assert.ok(restored);
  assert.deepEqual(cfrIndexFromCache(restored), idx);
  assert.equal(readCfrIndexCache(cached, { ...stamp, size: stamp.size + 1 }), undefined);
  assert.equal(readCfrIndexCache(cached, { ...stamp, mtimeMs: stamp.mtimeMs + 1 }), undefined);
  assert.equal(readCfrIndexCache({ ...cached, version: 999 }, stamp), undefined);
  assert.equal(readCfrIndexCache({ ...cached, boundaries: [...cached.boundaries].reverse() }, stamp), undefined);
  assert.equal(readCfrIndexCache({ ...cached, boundaries: [{ frame: 0, time: 0 }] }, stamp), undefined);
  assert.equal(readCfrIndexCache({ ...cached, boundaries: [null, ...cached.boundaries] }, stamp), undefined);
  assert.equal(readCfrIndexCache({ ...cached, nominalRate: '60' }, stamp), undefined);
  assert.equal(readCfrIndexCache(undefined, stamp), undefined);
  const unknownRate = readCfrIndexCache(JSON.parse(JSON.stringify(makeCfrIndexCache({ ...idx, nominalRate: NaN }, stamp))), stamp);
  assert.ok(unknownRate);
  assert.ok(Number.isNaN(cfrIndexFromCache(unknownRate).nominalRate));
  assert.deepEqual(planCfrCuts(cfrIndexFromCache(restored), [{ start: .1, end: 2.2 }]), planCfrCuts(idx, [{ start: .1, end: 2.2 }]));
  const partial = { ...idx, validRuns: [{ startFrame: 0, endFrame: 60 }, { startFrame: 180, endFrame: 240 }] };
  assert.deepEqual(getValidatedCfrBoundaries(partial).map((b) => b.frame), [0, 60, 180, 240]);
  const editTimes = (index: typeof idx, edge: 'start' | 'end', opposite?: number) => getCfrEditBoundaries(index, edge, opposite).map((b) => b.time);
  assert.deepEqual(editTimes(partial, 'start'), [0, 3]);
  assert.deepEqual(editTimes(partial, 'end'), [1, 4]);
  assert.deepEqual(editTimes(partial, 'end', 0), [1]);
  assert.deepEqual(editTimes(partial, 'start', 4), [3]);
  assert.deepEqual(editTimes(partial, 'end', 1), []);
  assert.deepEqual(editTimes(partial, 'start', 3), []);
  assert.deepEqual(editTimes(partial, 'end', .2), [1]);
  assert.deepEqual(editTimes(partial, 'start', 3.8), [3]);
  assert.deepEqual(getCfrInvalidIntervals(partial), [{ start: 1, end: 3 }]);
  assert.deepEqual(getCfrInvalidIntervals({ ...idx, validRuns: [] }), [{ start: 0, end: 4 }]);
  assert.deepEqual(getCfrInvalidIntervals(idx), []);
  const touching = { ...idx, validRuns: [{ startFrame: 0, endFrame: 120 }, { startFrame: 120, endFrame: 240 }] };
  assert.deepEqual(editTimes(touching, 'start'), [0, 1, 2, 3]);
  assert.deepEqual(editTimes(touching, 'end'), [1, 2, 3, 4]);
  assert.deepEqual(editTimes(touching, 'end', 2), [3, 4]);
  assert.deepEqual(editTimes(touching, 'start', 2), [0, 1]);
  assert.equal(nearestCfrBoundary(getCfrEditBoundaries(partial, 'end', 0), 3.9, 0), 1);
  assert.equal(nearestCfrBoundary(getCfrEditBoundaries(partial, 'start', 4), .1, -Infinity, 4), 3);
  assert.equal(planCfrCuts(touching, [{ start: 1, end: 3 }]).validRate, false);
  assert.equal(planCfrCuts(partial, [{ start: .1, end: .8 }]).validRate, true);
  assert.equal(planCfrCuts(partial, [{ start: .1, end: 3.8 }]).validRate, false);
  assert.equal(readCfrIndexCache({ ...cached, version: 1 }, stamp), undefined);
  const nativeFrames = [{ time: 0, keyframe: true }, { time: .037, keyframe: false }, { time: .083, keyframe: false }, { time: .12, keyframe: true }, { time: .17, keyframe: false }];
  const nativeMarks = nativeSnapBoundaries(nativeFrames, .2, false, false);
  assert.deepEqual(nativeMarks.map((b) => b.time), [0, .12]);
  assert.equal(nearestCfrBoundary(nativeMarks, .19), .12);
  assert.deepEqual(nativeSnapBoundaries([], .2, false, false), []);
  const nativeKeys = nativeSnapBoundaries(nativeFrames, .2, false);
  const nativeAll = nativeSnapBoundaries(nativeFrames, .2, true);
  assert.deepEqual(nativeKeys.map((b) => b.time), [0, .12, .2]);
  assert.deepEqual(nativeAll.map((b) => b.time), [0, .037, .083, .12, .17, .2]);
  assert.equal(nearestCfrBoundary(nativeKeys, .08), .12);
  assert.equal(nearestCfrBoundary(nativeAll, .08), .083);
  assert.equal(nearestCfrBoundary(nativeAll, .199, -Infinity, .2), .17);
  assert.equal(nearestCfrBoundary(nativeAll, .199), .2);
  assert.deepEqual(nativeSnapBoundaries([], .2, true), []);
  assert.equal(nearestCfrBoundary(idx.boundaries, .4), 0);
  assert.equal(nearestCfrBoundary(idx.boundaries, .6), 1);
  assert.equal(nearestCfrBoundary(idx.boundaries, 1.5), 1);
  assert.equal(nearestCfrBoundary(idx.boundaries, 2), 2);
  assert.equal(nearestCfrBoundary(idx.boundaries, 1.2, 1), 2);
  assert.equal(nearestCfrBoundary(idx.boundaries, 1.8, -Infinity, 2), 1);
  assert.equal(nearestCfrBoundary(idx.boundaries, 3.9, -Infinity, 4), 3);
  assert.equal(nearestCfrBoundary(idx.boundaries, 3.9), 4);
  assert.equal(nearestCfrBoundary(idx.boundaries, 1.5, 1, 2), undefined);
  assert.equal(nearestCfrBoundary([], 1), undefined);
  assert.equal(nearestCfrBoundary(idx.boundaries, -1), 0);
  assert.equal(nearestCfrBoundary(idx.boundaries, 9), 4);
  const snapped = { start: nearestCfrBoundary(idx.boundaries, .6)!, end: nearestCfrBoundary(idx.boundaries, 2.4)! };
  assert.deepEqual(alignCfrCut(idx.boundaries, snapped), { start: 1, end: 2, startFrame: 60, endFrame: 120 });
  assert.deepEqual(alignCfrCut(idx.boundaries, { start: 0.1, end: 1.2 }), { start: 0, end: 2, startFrame: 0, endFrame: 120 });
  assert.equal(planCfrCuts(idx, [{ start: .1, end: .4 }, { start: .6, end: .9 }]).merged.length, 1);
  assert.deepEqual(planCfrCuts(idx, [{ start: 2.1, end: 2.5 }, { start: .1, end: .9 }, { start: 2.2, end: 2.9 }]).merged.map((c) => c.members), [[0, 2], [1]]);
  assert.equal(planCfrCuts(idx, [{ start: .1, end: .9 }, { start: 1.1, end: 1.9 }]).merged.length, 2);
  assert.equal(planCfrCuts(idx, [{ start: .2, end: 1.1 }, { start: 2.2, end: 2.9 }, { start: 1.5, end: 2.5 }]).duration, 3);
  const input = join(dir, 'source.mov');
  await ffmpeg(['-hide_banner', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=128x72:rate=60:duration=4', '-f', 'lavfi', '-i', 'sine=frequency=997:sample_rate=48000:duration=4', '-filter_threads', '1', '-pix_fmt', 'yuv420p10le', '-c:v', 'libx265', '-preset', 'ultrafast', '-x265-params', 'keyint=60:min-keyint=60:scenecut=0:open-gop=0:bframes=3:pools=1:frame-threads=1', '-tag:v', 'hvc1', '-c:a', 'pcm_s24le', '-ac', '2', '-video_track_timescale', '60000', '-movie_timescale', '60000', input]);
  await assert.rejects(ensureCfrOutputDirectory(input), /Output path is not a directory/);
  const sourceFrames = await frames(input);
  const sourcePcm = await pcm(input);
  assert.equal(sourceFrames.length, 240);
  // Real ffprobe results, through the same main-process reader as the UI.
  const realNativeFrames = await readNativeSnapFrames(input, 0, probe);
  const realKeys = nativeSnapBoundaries(realNativeFrames, 4, false);
  const realFrames = nativeSnapBoundaries(realNativeFrames, 4, true);
  assert.equal(realNativeFrames.length, 240);
  assert.deepEqual(realKeys.map((b) => b.time), [0, 1, 2, 3, 4]);
  assert.equal(nearestCfrBoundary(realKeys, .72), 1);
  assert.equal(nearestCfrBoundary(realKeys, 2.43), 2);
  assert.ok(Math.abs(nearestCfrBoundary(realFrames, .72)! - 43 / 60) < .000001);
  assert.ok(Math.abs(nearestCfrBoundary(realFrames, 2.43)! - 146 / 60) < .000001);
  await assert.rejects(readNativeSnapFrames(input, 0, async () => new TextEncoder().encode('{"packets":[]}')), /No video frame timestamps/);
  assert.equal(sourcePcm.length, 4 * 48000 * 6);
  const output = join(dir, 'edited.mov');
  const unrelated = join(dir, 'llc-cfr-unrelated-part00000.mov');
  await writeFile(unrelated, 'must survive');
  const assertNoTemps = async () => {
    assert.deepEqual((await readdir(dir)).filter((name) => name.startsWith('llc-cfr-') || name.startsWith('.llc-cfr-')), ['llc-cfr-unrelated-part00000.mov']);
    assert.equal(await readFile(unrelated, 'utf8'), 'must survive');
  };
  const progressEvents: CfrProgress[] = [];
  const result = await exportCfrPcm({ input, output, segments: [{ start: 0.2, end: 0.8 }, { start: 2.2, end: 2.8 }], verifyHashes: true, tools, onProgress: (event) => progressEvents.push(event) });
  assert.deepEqual([...new Set(progressEvents.map((e) => e.phase))], ['metadata', 'scanVideo', 'scanAudio', 'plan', 'split', 'checkParts', 'copyAudio', 'mux', 'verifyVideo', 'verifyAudio', 'hashAudio', 'publish', 'cleanup']);
  for (const phase of new Set(progressEvents.map((e) => e.phase))) {
    const values = progressEvents.filter((e) => e.phase === phase).flatMap((e) => e.fraction == null ? [] : [e.fraction]);
    if (phase === 'cleanup') { assert.equal(values.length, 0); continue; }
    assert.equal(values[0], 0);
    assert.equal(values.at(-1), 1);
    assert.ok(values.every((v, i) => v >= 0 && v <= 1 && (i === 0 || v >= values[i - 1]!)));
  }
  assert.equal(result.frames, 120);
  assert.equal(result.duration, 2);
  assert.deepEqual(await frames(output), [...sourceFrames.slice(0, 60), ...sourceFrames.slice(120, 180)]);
  const bytesPerSecond = 48000 * 6;
  assert.deepEqual(await pcm(output), Buffer.concat([sourcePcm.subarray(0, bytesPerSecond), sourcePcm.subarray(2 * bytesPerSecond, 3 * bytesPerSecond)]));
  assert.ok((await stat(output)).size < (await stat(input)).size);
  await assertNoTemps();
  const controller = new AbortController();
  const abortedOutput = join(dir, 'aborted.mov');
  await assert.rejects(exportCfrPcm({ input, output: abortedOutput, segments: [{ start: .2, end: .8 }], verifyHashes: true, tools, signal: controller.signal, onProgress: (event) => {
    if (event.phase === 'copyAudio') controller.abort();
  } }), { name: 'AbortError' });
  await assert.rejects(stat(abortedOutput), { code: 'ENOENT' });
  await assertNoTemps();
  const failedOutput = join(dir, 'failed.mov');
  await assert.rejects(exportCfrPcm({ input, output: failedOutput, segments: [{ start: .2, end: .8 }], verifyHashes: true, tools: {
    ...tools,
    ffmpeg: async (args) => {
      await ffmpeg(args);
      if (args.includes('segment')) throw new Error('Injected split failure');
    },
  } }), /Injected split failure/);
  await assert.rejects(stat(failedOutput), { code: 'ENOENT' });
  await assertNoTemps();

  const repeated = join(dir, 'overlap.mov');
  const overlap = await exportCfrPcm({ input, output: repeated, segments: [{ start: 0.1, end: 0.4 }, { start: 0.6, end: 0.9 }], verifyHashes: true, tools });
  assert.equal(overlap.frames, 60);
  assert.equal(overlap.duration, 1);
  assert.deepEqual(await frames(repeated), sourceFrames.slice(0, 60));
  assert.deepEqual(await pcm(repeated), sourcePcm.subarray(0, bytesPerSecond));
  // A nominally 60 fps file with a deliberately missing frame must be rejected before creating any output.
  const vfrInput = join(dir, 'vfr.mov');
  await ffmpeg(['-v', 'error', '-i', input, '-vf', "select='not(eq(n,15))'", '-fps_mode', 'vfr', '-c:v', 'libx265', '-preset', 'ultrafast', '-x265-params', 'keyint=60:scenecut=0:open-gop=0:pools=1:frame-threads=1', '-tag:v', 'hvc1', '-c:a', 'copy', '-video_track_timescale', '60000', '-movie_timescale', '60000', vfrInput]);
  const vfrIndex = await readCfrTimelineIndex(vfrInput, probe);
  assert.equal(planCfrCuts(vfrIndex, [{ start: .1, end: .8 }]).validRate, false);
  const vfrOutput = join(dir, 'vfr-edited.mov');
  await assert.rejects(exportCfrPcm({ input: vfrInput, output: vfrOutput, segments: [{ start: 0.1, end: 0.8 }], verifyHashes: true, tools }), CfrIncompatibleError);
  await assert.rejects(stat(vfrOutput), { code: 'ENOENT' });
  const shortAudio = join(dir, 'short-audio.mov');
  await ffmpeg(['-v', 'error', '-i', input, '-map', '0:v:0', '-map', '0:a:0', '-c:v', 'copy', '-af', 'atrim=end=2.2', '-c:a', 'pcm_s24le', '-video_track_timescale', '60000', '-movie_timescale', '60000', shortAudio]);
  const shortIndex = await readCfrTimelineIndex(shortAudio, probe);
  assert.equal(planCfrCuts(shortIndex, [{ start: .2, end: .8 }]).validRate, true);
  assert.equal(planCfrCuts(shortIndex, [{ start: 2.2, end: 2.8 }]).validRate, false);
  assert.ok(getValidatedCfrBoundaries(shortIndex).every((boundary) => boundary.time <= 2.2));
  for (const [rate, sampleRate, audioFormat, channels, inputExt, outputExt, codec] of [
    [25, 44100, 's16le', 1, 'mov', 'mp4', 'libx264'],
    [30, 48000, 's32le', 2, 'mp4', 'mov', 'libx264'],
    [50, 48000, 's24le', 6, 'mov', 'mkv', 'libx265'],
    [60, 48000, 's24le', 2, 'mkv', 'mov', 'libx264'],
    [25, 48000, 's16be', 2, 'mkv', 'mp4', 'libx264'],
  ] as const) {
    const source = join(dir, 'source-' + rate + '-' + inputExt + '-' + audioFormat + '.' + inputExt);
    const dest = join(dir, 'result-' + rate + '-' + outputExt + '-' + audioFormat + '.' + outputExt);
    const codecOptions = codec === 'libx264'
      ? ['-x264-params', 'keyint=' + rate + ':min-keyint=' + rate + ':scenecut=0:open-gop=0:bframes=2']
      : ['-x265-params', 'keyint=' + rate + ':min-keyint=' + rate + ':scenecut=0:open-gop=0:bframes=2:pools=1:frame-threads=1'];
    await ffmpeg(['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=128x72:rate=' + rate + ':duration=4', '-f', 'lavfi', '-i', 'sine=frequency=997:sample_rate=' + sampleRate + ':duration=4', '-c:v', codec, '-preset', 'ultrafast', ...codecOptions, '-c:a', 'pcm_' + audioFormat, '-ac', String(channels), ...(inputExt === 'mkv' ? [] : ['-video_track_timescale', '60000', '-movie_timescale', '60000']), source]);
    const raw = async (path: string) => Buffer.from((await ffmpeg(['-v', 'error', '-i', path, '-map', '0:a:0', '-c', 'copy', '-f', audioFormat, '-'])).stdout);
    const expectedFrames = await frames(source);
    const expectedPcm = await raw(source);
    const bytes = sampleRate * channels * Number(audioFormat.slice(1, 3)) / 8;
    console.log('Testing', rate, audioFormat, channels, inputExt, '->', outputExt);
    const result = await exportCfrPcm({ input: source, output: dest, segments: [{ start: .2, end: .8 }, { start: 2.2, end: 2.8 }], verifyHashes: true, tools });
    assert.equal(result.fps, rate);
    assert.equal(result.frames, rate * 2);
    assert.deepEqual(await frames(dest), [...expectedFrames.slice(0, rate), ...expectedFrames.slice(rate * 2, rate * 3)]);
    assert.deepEqual(await raw(dest), Buffer.concat([expectedPcm.subarray(0, bytes), expectedPcm.subarray(2 * bytes, 3 * bytes)]));
    console.log('Verified', rate, audioFormat, channels, inputExt, '->', outputExt);
  }
  await assertNoTemps();
  console.log('CFR/PCM smoke tests passed: decoded frames, original PCM samples, overlaps, file size and VFR rejection.');
} finally {
  await rm(dir, { recursive: true, force: true });
}
