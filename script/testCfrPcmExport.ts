// End-to-end smoke test for the OBS profile, using the same FFmpeg as the packaged app.
import assert from 'node:assert/strict';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execa } from 'execa';
import { CfrIncompatibleError, exportCfrPcm, outwardBounds } from '../src/main/cfrPcmExport.ts';
import type { CfrProgress } from '../src/main/cfrPcmExport.ts';
import { getCfrExportMode } from '../src/common/cfrExportMode.ts';

const dir = await mkdtemp(join(tmpdir(), 'llc cfr test '));
const binDir = resolve(process.argv[2] ?? 'ffmpeg/win32-x64/lib');
const exe = process.platform === 'win32' ? '.exe' : '';
const ffmpeg = (args: string[]) => execa(join(binDir, 'ffmpeg' + exe), args, { encoding: 'buffer', maxBuffer: 64 * 1024 * 1024 });
const probe = async (args: string[]) => (await execa(join(binDir, 'ffprobe' + exe), args, { encoding: 'buffer', maxBuffer: 64 * 1024 * 1024 })).stdout;
const tools = { ffmpeg, probe };
const frames = async (path: string) => new TextDecoder().decode((await ffmpeg(['-v', 'error', '-xerror', '-i', path, '-map', '0:v:0', '-fps_mode', 'passthrough', '-f', 'framemd5', '-'])).stdout)
  .split('\n').filter((s) => s.trim() !== '' && !s.startsWith('#')).map((s) => s.split(',').at(-1)?.trim());
const pcm = async (path: string) => Buffer.from((await ffmpeg(['-v', 'error', '-xerror', '-i', path, '-map', '0:a:0', '-c', 'copy', '-f', 's24le', '-'])).stdout);
try {
  assert.equal(getCfrExportMode(false, true, true), 'standard');
  assert.equal(getCfrExportMode(true, true, true), 'cfr');
  assert.equal(getCfrExportMode(true, false, true), 'unsupported');
  assert.equal(getCfrExportMode(true, true, false), 'blocked');
  assert.deepEqual(outwardBounds([0, 60, 120], Array.from({ length: 121 }, (_, i) => i / 60), { start: 0.1, end: 1.2 }), { start: 0, end: 120 });
  const input = join(dir, 'source.mov');
  await ffmpeg(['-hide_banner', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=128x72:rate=60:duration=4', '-f', 'lavfi', '-i', 'sine=frequency=997:sample_rate=48000:duration=4', '-filter_threads', '1', '-pix_fmt', 'yuv420p10le', '-c:v', 'libx265', '-preset', 'ultrafast', '-x265-params', 'keyint=60:min-keyint=60:scenecut=0:open-gop=0:bframes=3:pools=1:frame-threads=1', '-tag:v', 'hvc1', '-c:a', 'pcm_s24le', '-ac', '2', '-video_track_timescale', '60000', '-movie_timescale', '60000', input]);
  const sourceFrames = await frames(input);
  const sourcePcm = await pcm(input);
  assert.equal(sourceFrames.length, 240);
  assert.equal(sourcePcm.length, 4 * 48000 * 6);
  const output = join(dir, 'edited.mov');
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
  assert.equal(result.overlaps, false);
  assert.deepEqual(await frames(output), [...sourceFrames.slice(0, 60), ...sourceFrames.slice(120, 180)]);
  const bytesPerSecond = 48000 * 6;
  assert.deepEqual(await pcm(output), Buffer.concat([sourcePcm.subarray(0, bytesPerSecond), sourcePcm.subarray(2 * bytesPerSecond, 3 * bytesPerSecond)]));
  assert.ok((await stat(output)).size < (await stat(input)).size);

  const repeated = join(dir, 'overlap.mov');
  const overlap = await exportCfrPcm({ input, output: repeated, segments: [{ start: 0.1, end: 0.4 }, { start: 0.6, end: 0.9 }], verifyHashes: true, tools });
  assert.equal(overlap.frames, 120);
  assert.equal(overlap.overlaps, true);
  assert.deepEqual(await frames(repeated), [...sourceFrames.slice(0, 60), ...sourceFrames.slice(0, 60)]);
  assert.deepEqual(await pcm(repeated), Buffer.concat([sourcePcm.subarray(0, bytesPerSecond), sourcePcm.subarray(0, bytesPerSecond)]));
  // A nominally 60 fps file with a deliberately missing frame must be rejected before creating any output.
  const vfrInput = join(dir, 'vfr.mov');
  await ffmpeg(['-v', 'error', '-i', input, '-vf', "select='not(eq(n,15))'", '-fps_mode', 'vfr', '-c:v', 'libx265', '-preset', 'ultrafast', '-x265-params', 'keyint=60:scenecut=0:open-gop=0:pools=1:frame-threads=1', '-tag:v', 'hvc1', '-c:a', 'copy', '-video_track_timescale', '60000', '-movie_timescale', '60000', vfrInput]);
  const vfrOutput = join(dir, 'vfr-edited.mov');
  await assert.rejects(exportCfrPcm({ input: vfrInput, output: vfrOutput, segments: [{ start: 0.1, end: 0.8 }], verifyHashes: true, tools }), CfrIncompatibleError);
  await assert.rejects(stat(vfrOutput), { code: 'ENOENT' });
  console.log('CFR/PCM smoke tests passed: decoded frames, original PCM samples, overlaps, file size and VFR rejection.');
} finally {
  await rm(dir, { recursive: true, force: true });
}
