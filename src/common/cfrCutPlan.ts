// Single planning step before export. Times are relative to the first video PTS.
export type CfrBoundary = { frame: number, time: number };
export type CfrSegment = { start: number, end: number };
export type CfrPlannedSegment = CfrSegment & { startFrame: number, endFrame: number };
export type CfrCut = CfrPlannedSegment & { members: number[] };
export type CfrValidRun = { startFrame: number, endFrame: number };
export type CfrTimelineIndex = {
  boundaries: CfrBoundary[],
  nominalRate: number,
  validatedFps: number,
  validRuns: CfrValidRun[],
  sourceEnd: number,
};

export function getValidatedCfrBoundaries(index: CfrTimelineIndex) {
  let runIndex = 0;
  return index.boundaries.filter(({ frame }) => {
    while (runIndex < index.validRuns.length && index.validRuns[runIndex]!.endFrame < frame) runIndex += 1;
    const run = index.validRuns[runIndex];
    return run != null && run.startFrame <= frame && frame <= run.endFrame;
  });
}

export function isValidatedCfrInterval(index: CfrTimelineIndex, startFrame: number, endFrame: number) {
  return index.validRuns.some((run) => run.startFrame <= startFrame && endFrame <= run.endFrame);
}

// Increment independently of the LLC project format when index semantics change.
export const cfrIndexVersion = 2;
export type CfrSourceStamp = { size: number, mtimeMs: number };
export type CfrIndexCache = CfrSourceStamp & {
  version: typeof cfrIndexVersion,
  nominalRate: number | null,
  boundaries: CfrBoundary[],
  validatedFps: number,
  validRuns: CfrValidRun[],
  sourceEnd: number,
};

export function sameCfrSource(a: CfrSourceStamp, b: CfrSourceStamp) {
  return a.size === b.size && a.mtimeMs === b.mtimeMs;
}

export function makeCfrIndexCache(index: CfrTimelineIndex, source: CfrSourceStamp): CfrIndexCache {
  return { ...source, version: cfrIndexVersion, nominalRate: Number.isFinite(index.nominalRate) && index.nominalRate > 0 ? index.nominalRate : null, boundaries: index.boundaries, validatedFps: index.validatedFps, validRuns: index.validRuns, sourceEnd: index.sourceEnd };
}

// The cache is disposable. A malformed or outdated index must never invalidate
// the project or replace a new scan of the actual source.
export function readCfrIndexCache(value: unknown, source: CfrSourceStamp): CfrIndexCache | undefined {
  if (typeof value !== 'object' || value == null) return undefined;
  const { version, size, mtimeMs, nominalRate, boundaries, validatedFps, validRuns, sourceEnd } = value as Record<string, unknown>;
  if (version !== cfrIndexVersion || typeof size !== 'number' || typeof mtimeMs !== 'number'
    || !Number.isSafeInteger(size) || size <= 0 || !Number.isFinite(mtimeMs)
    || !sameCfrSource({ size, mtimeMs }, source)
    || !(nominalRate === null || (typeof nominalRate === 'number' && Number.isFinite(nominalRate) && nominalRate > 0))
    || typeof validatedFps !== 'number' || !Number.isSafeInteger(validatedFps) || validatedFps < 1 || validatedFps > 1000
    || typeof sourceEnd !== 'number' || !Number.isFinite(sourceEnd) || sourceEnd <= 0
    || !Array.isArray(validRuns) || !Array.isArray(boundaries) || boundaries.length < 2) return undefined;
  const validated: CfrBoundary[] = [];
  for (const raw of boundaries as unknown[]) {
    if (typeof raw !== 'object' || raw == null) return undefined;
    const { frame, time } = raw as Record<string, unknown>;
    if (typeof frame !== 'number' || !Number.isSafeInteger(frame) || frame < 0
      || typeof time !== 'number' || !Number.isFinite(time) || time < 0) return undefined;
    const prev = validated.at(-1);
    if (prev == null ? frame !== 0 || time !== 0 : frame <= prev.frame || time <= prev.time) return undefined;
    validated.push({ frame, time });
  }
  if (validated.at(-1)?.time !== sourceEnd) return undefined;
  const boundaryFrames = new Set(validated.map((boundary) => boundary.frame));
  const runs: CfrValidRun[] = [];
  for (const raw of validRuns as unknown[]) {
    if (typeof raw !== 'object' || raw == null) return undefined;
    const { startFrame, endFrame } = raw as Record<string, unknown>;
    if (typeof startFrame !== 'number' || typeof endFrame !== 'number' || !boundaryFrames.has(startFrame) || !boundaryFrames.has(endFrame)
      || endFrame <= startFrame || (runs.at(-1)?.endFrame ?? -1) > startFrame) return undefined;
    runs.push({ startFrame, endFrame });
  }
  return { version, size, mtimeMs, nominalRate, boundaries: validated, validatedFps, validRuns: runs, sourceEnd };
}

export function cfrIndexFromCache(cache: CfrIndexCache): CfrTimelineIndex {
  return { boundaries: cache.boundaries, nominalRate: cache.nominalRate ?? NaN, validatedFps: cache.validatedFps, validRuns: cache.validRuns, sourceEnd: cache.sourceEnd };
}

function lowerBoundary(boundaries: CfrBoundary[], time: number, strict: boolean) {
  let lo = 0;
  let hi = boundaries.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    const value = boundaries[mid]!.time;
    if (value < time || (strict && value === time)) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

// A boundary can be an entry, an exit, or both. An opposite edge restricts
// candidates to a single compatible run (including outward alignment of
// existing, unsnapped project edges). Runs may touch without being joinable.
export function getCfrEditBoundaries(index: CfrTimelineIndex, edge: 'start' | 'end', opposite?: number): CfrBoundary[] {
  const { boundaries, validRuns } = index;
  if (opposite != null) {
    if (!Number.isFinite(opposite) || opposite < 0 || opposite > index.sourceEnd + 0.00001) return [];
    const pos = edge === 'start'
      ? Math.min(boundaries.length - 1, lowerBoundary(boundaries, opposite, false))
      : Math.max(0, lowerBoundary(boundaries, opposite, true) - 1);
    const anchor = boundaries[pos]?.frame;
    if (anchor == null) return [];
    const run = validRuns.find(({ startFrame, endFrame }) => edge === 'start'
      ? startFrame < anchor && anchor <= endFrame
      : startFrame <= anchor && anchor < endFrame);
    if (run == null) return [];
    return boundaries.filter(({ frame }) => edge === 'start'
      ? run.startFrame <= frame && frame < anchor
      : anchor < frame && frame <= run.endFrame);
  }
  let runIndex = 0;
  return boundaries.filter(({ frame }) => {
    while (runIndex < validRuns.length && (edge === 'start' ? validRuns[runIndex]!.endFrame <= frame : validRuns[runIndex]!.endFrame < frame)) runIndex += 1;
    const run = validRuns[runIndex];
    return run != null && (edge === 'start' ? run.startFrame <= frame && frame < run.endFrame : run.startFrame < frame && frame <= run.endFrame);
  });
}

export function getCfrInvalidIntervals(index: CfrTimelineIndex): CfrSegment[] {
  const times = new Map(index.boundaries.map(({ frame, time }) => [frame, time]));
  const gaps: CfrSegment[] = [];
  let previous = 0;
  for (const run of index.validRuns) {
    const start = times.get(run.startFrame)!;
    if (previous < start) gaps.push({ start: previous, end: start });
    previous = times.get(run.endFrame)!;
  }
  if (previous < index.sourceEnd) gaps.push({ start: previous, end: index.sourceEnd });
  return gaps;
}

// Find the nearest permitted boundary in either direction. Exclusive limits
// prevent creating a zero-length segment or placing an entry at end-of-file.
export function nearestCfrBoundary(boundaries: CfrBoundary[], time: number, minExclusive = -Infinity, maxExclusive = Infinity): number | undefined {
  if (!Number.isFinite(time)) return undefined;
  const lo = lowerBoundary(boundaries, minExclusive, true);
  const hi = lowerBoundary(boundaries, maxExclusive, false) - 1;
  if (lo > hi) return undefined;
  const after = Math.min(hi, Math.max(lo, lowerBoundary(boundaries, time, false)));
  const before = Math.max(lo, after - 1);
  const a = boundaries[before]!.time;
  const b = boundaries[after]!.time;
  return Math.abs(time - a) <= Math.abs(b - time) ? a : b;
}

// Use actual native packet timestamps, not a nominal FPS grid. The native
// timeline magnet passes includeEnd=false to use only existing keyframe marks.
export function nativeSnapBoundaries(frames: { time: number, keyframe: boolean }[], duration: number, smartCut: boolean, includeEnd = true): CfrBoundary[] {
  if (!Number.isFinite(duration) || duration <= 0) return [];
  const sorted = frames.filter((frame) => Number.isFinite(frame.time) && frame.time >= 0 && frame.time < duration && (smartCut || frame.keyframe)).sort((a, b) => a.time - b.time);
  const boundaries: CfrBoundary[] = [];
  for (const frame of sorted) {
    if (boundaries.at(-1)?.time !== frame.time) boundaries.push({ frame: boundaries.length, time: frame.time });
  }
  if (includeEnd && boundaries.length > 0) boundaries.push({ frame: boundaries.length, time: duration });
  return boundaries;
}

export function alignCfrCut(boundaries: CfrBoundary[], segment: CfrSegment): CfrPlannedSegment {
  const last = boundaries.at(-1);
  if (last == null || !Number.isFinite(segment.start) || !Number.isFinite(segment.end) || segment.start < 0 || segment.end <= segment.start || segment.end > last.time + 0.00001) throw new Error('CFR/PCM: Invalid segment.');
  const first = boundaries[Math.max(0, lowerBoundary(boundaries, segment.start, true) - 1)]!;
  const end = boundaries[Math.min(boundaries.length - 1, lowerBoundary(boundaries, segment.end, false))]!;
  if (end.frame <= first.frame) throw new Error('CFR/PCM: Empty segment after keyframe alignment.');
  return { start: first.time, end: end.time, startFrame: first.frame, endFrame: end.frame };
}

export function planCfrCuts(index: CfrTimelineIndex, segments: CfrSegment[]) {
  const aligned = segments.map((segment, i) => ({ ...alignCfrCut(index.boundaries, segment), members: [i] }));
  // Unite overlapping intervals, even when nonadjacent in export order.
  // Nonoverlapping cuts keep their order; a group takes its earliest member's position.
  // Touching intervals do not overlap and remain separate.
  const sorted = [...aligned].sort((a, b) => a.startFrame - b.startFrame || a.endFrame - b.endFrame);
  const merged: CfrCut[] = [];
  for (const cut of sorted) {
    const previous = merged.at(-1);
    if (previous != null && cut.startFrame < previous.endFrame) {
      if (cut.endFrame > previous.endFrame) {
        previous.endFrame = cut.endFrame;
        previous.end = cut.end;
      }
      previous.members.push(...cut.members);
    } else {
      merged.push({ ...cut, members: [...cut.members] });
    }
  }
  for (const cut of merged) cut.members.sort((a, b) => a - b);
  merged.sort((a, b) => a.members[0]! - b.members[0]!);
  // A single rate was validated during the source scan. Never infer a
  // different rate from the currently selected intervals.
  const fps = index.validatedFps;
  const validRate = Number.isSafeInteger(fps) && fps >= 1 && fps <= 1000
    && merged.every((cut) => isValidatedCfrInterval(index, cut.startFrame, cut.endFrame));
  const frames = merged.reduce((sum, cut) => sum + cut.endFrame - cut.startFrame, 0);
  return { aligned, merged, fps, validRate, frames, duration: validRate ? frames / fps : undefined };
}
