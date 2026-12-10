// Single planning step before export. Times are relative to the first video PTS.
export type CfrBoundary = { frame: number, time: number };
export type CfrSegment = { start: number, end: number };
export type CfrPlannedSegment = CfrSegment & { startFrame: number, endFrame: number };
export type CfrCut = CfrPlannedSegment & { members: number[] };
export type CfrTimelineIndex = { boundaries: CfrBoundary[], nominalRate: number };

// Increment independently of the LLC project format when index semantics change.
export const cfrIndexVersion = 1;
export type CfrSourceStamp = { size: number, mtimeMs: number };
export type CfrIndexCache = CfrSourceStamp & {
  version: typeof cfrIndexVersion,
  nominalRate: number | null,
  boundaries: CfrBoundary[],
};

export function sameCfrSource(a: CfrSourceStamp, b: CfrSourceStamp) {
  return a.size === b.size && a.mtimeMs === b.mtimeMs;
}

export function makeCfrIndexCache(index: CfrTimelineIndex, source: CfrSourceStamp): CfrIndexCache {
  return { ...source, version: cfrIndexVersion, nominalRate: Number.isFinite(index.nominalRate) && index.nominalRate > 0 ? index.nominalRate : null, boundaries: index.boundaries };
}

// The cache is disposable. A malformed or outdated index must never invalidate
// the project or replace a new scan of the actual source.
export function readCfrIndexCache(value: unknown, source: CfrSourceStamp): CfrIndexCache | undefined {
  if (typeof value !== 'object' || value == null) return undefined;
  const { version, size, mtimeMs, nominalRate, boundaries } = value as Record<string, unknown>;
  if (version !== cfrIndexVersion || typeof size !== 'number' || typeof mtimeMs !== 'number'
    || !Number.isSafeInteger(size) || size <= 0 || !Number.isFinite(mtimeMs)
    || !sameCfrSource({ size, mtimeMs }, source)
    || !(nominalRate === null || (typeof nominalRate === 'number' && Number.isFinite(nominalRate) && nominalRate > 0))
    || !Array.isArray(boundaries) || boundaries.length < 2) return undefined;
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
  return { version, size, mtimeMs, nominalRate, boundaries: validated };
}

export function cfrIndexFromCache(cache: CfrIndexCache): CfrTimelineIndex {
  return { boundaries: cache.boundaries, nominalRate: cache.nominalRate ?? NaN };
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
  const longest = merged.reduce<CfrCut | undefined>((a, b) => a == null || b.endFrame - b.startFrame > a.endFrame - a.startFrame ? b : a, undefined);
  const observed = longest == null ? NaN : (longest.endFrame - longest.startFrame) / (longest.end - longest.start);
  const hint = index.nominalRate;
  const fps = Number.isInteger(hint) && Math.abs(hint - observed) < 0.5 ? hint : Math.round(observed);
  const validRate = Number.isSafeInteger(fps) && fps >= 1 && fps <= 1000 && !(Number.isFinite(hint) && !Number.isInteger(hint) && Math.abs(hint - observed) < 0.05);
  const frames = merged.reduce((sum, cut) => sum + cut.endFrame - cut.startFrame, 0);
  return { aligned, merged, fps, validRate, frames, duration: validRate ? frames / fps : undefined };
}
