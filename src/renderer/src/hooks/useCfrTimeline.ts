import { useEffect, useMemo, useState } from 'react';
import { cfrIndexFromCache, makeCfrIndexCache, planCfrCuts, sameCfrSource } from '../../../common/cfrCutPlan.js';
import type { CfrIndexCache, CfrSegment } from '../../../common/cfrCutPlan.js';
import mainApi from '../mainApi';
import { readFileStats } from '../util';

type SourceIdentity = { stats: { size: number | bigint, mtime: number }, cfrIndexCache?: CfrIndexCache | undefined };
type IndexState = { source: string, identity: SourceIdentity, cache?: CfrIndexCache, error?: string, incompatible?: string };

// A valid project index is reused without probing video packets. Keep the cache
// available even with CFR disabled, so ordinary project saves retain it.
export default function useCfrTimeline({ filePath, identity, enabled }: {
  filePath: string | undefined, identity: SourceIdentity | undefined, enabled: boolean,
}) {
  const [state, setState] = useState<IndexState>();
  const cached = state?.source === filePath && state?.identity === identity ? state : undefined;
  const cache = filePath == null ? undefined : cached?.cache ?? identity?.cfrIndexCache;
  const error = cached?.error;
  const incompatible = cached?.incompatible;
  const index = useMemo(() => cache == null ? undefined : cfrIndexFromCache(cache), [cache]);
  useEffect(() => {
    if (!enabled || filePath == null || identity == null || index != null || error != null || incompatible != null) return undefined;
    const requestId = crypto.randomUUID();
    let active = true;
    const source = { size: Number(identity.stats.size), mtimeMs: identity.stats.mtime };
    async function readIndex(input: string, sourceIdentity: SourceIdentity) {
      // Verify the source before and after the scan so a changing video cannot
      // produce a cache that is falsely associated with the original metadata.
      const before = await readFileStats(input);
      if (!active) return;
      if (!sameCfrSource(source, { size: Number(before.size), mtimeMs: Number(before.mtimeMs) })) throw new Error('Source changed; reopen the video.');
      const result = await mainApi.readCfrIndex(input, requestId);
      if (!active) return;
      const after = await readFileStats(input);
      if (!sameCfrSource(source, { size: Number(after.size), mtimeMs: Number(after.mtimeMs) })) throw new Error('Source changed; reopen the video.');
      if (active) {
        if (result.status === 'ready') setState({ source: input, identity: sourceIdentity, cache: makeCfrIndexCache(result.index, source) });
        else setState({ source: input, identity: sourceIdentity, incompatible: result.reason });
      }
    }
    void readIndex(filePath, identity).catch((err: unknown) => {
      if (active) setState({ source: filePath, identity, error: err instanceof Error ? err.message : String(err) });
    });
    return () => {
      active = false;
      void mainApi.cancelCfrIndex(requestId).catch(console.error);
    };
  }, [enabled, filePath, identity, index, error, incompatible]);

  return useMemo(() => {
    if (!enabled) return { status: 'off' as const, cache };
    if (error != null) return { status: 'error' as const, error, cache };
    if (incompatible != null) return { status: 'incompatible' as const, error: incompatible, cache };
    if (index == null) return { status: 'loading' as const, cache };
    return { status: 'ready' as const, index, cache };
  }, [enabled, error, index, cache, incompatible]);
}

// Plan from the same immutable index exposed to the manual editing controls.
export function useCfrTimelinePlan(source: ReturnType<typeof useCfrTimeline>, segments: CfrSegment[]) {
  return useMemo(() => {
    if (source.status !== 'ready') return source;
    const { index } = source;
    try {
      const plan = planCfrCuts(index, segments);
      if (segments.length > 0 && !plan.validRate) return { status: 'incompatible' as const, error: 'Selected intervals cross a region that failed CFR/PCM validation.' };
      return { status: 'ready' as const, plan, boundaries: index.boundaries };
    } catch (err) {
      return { status: 'error' as const, error: err instanceof Error ? err.message : String(err) };
    }
  }, [source, segments]);
}
