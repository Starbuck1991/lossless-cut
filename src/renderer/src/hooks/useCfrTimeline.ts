import { useEffect, useMemo, useState } from 'react';
import { planCfrCuts } from '../../../common/cfrCutPlan.js';
import type { CfrTimelineIndex, CfrSegment } from '../../../common/cfrCutPlan.js';
import mainApi from '../mainApi';

type IndexState = { source: string, identity: object, index?: CfrTimelineIndex, error?: string };

// Only the current source is cached. Switching files or disabling CFR cancels
// an outstanding scan; stale responses cannot change the visible timeline.
export default function useCfrTimeline({ filePath, identity, enabled }: {
  filePath: string | undefined, identity: object | undefined, enabled: boolean,
}) {
  const [state, setState] = useState<IndexState>();
  const cached = state?.source === filePath && state?.identity === identity ? state : undefined;
  const index = cached?.index;
  const error = cached?.error;
  useEffect(() => {
    if (!enabled || filePath == null || identity == null || index != null || error != null) return undefined;
    const requestId = crypto.randomUUID();
    let active = true;
    void mainApi.readCfrIndex(filePath, requestId).then((result) => {
      if (active) setState({ source: filePath, identity, index: result });
    }).catch((err: unknown) => {
      if (active) setState({ source: filePath, identity, error: err instanceof Error ? err.message : String(err) });
    });
    return () => {
      active = false;
      void mainApi.cancelCfrIndex(requestId).catch(console.error);
    };
  }, [enabled, filePath, identity, index, error]);

  return useMemo(() => {
    if (!enabled) return { status: 'off' as const };
    if (error != null) return { status: 'error' as const, error };
    if (index == null) return { status: 'loading' as const };
    return { status: 'ready' as const, index };
  }, [enabled, error, index]);
}

// Plan from the same immutable index exposed to the manual editing controls.
export function useCfrTimelinePlan(source: ReturnType<typeof useCfrTimeline>, segments: CfrSegment[]) {
  return useMemo(() => {
    if (source.status !== 'ready') return source;
    const { index } = source;
    try {
      const plan = planCfrCuts(index, segments);
      if (segments.length > 0 && !plan.validRate) return { status: 'incompatible' as const, error: 'Only integer CFR rates are supported.' };
      return { status: 'ready' as const, plan, boundaries: index.boundaries };
    } catch (err) {
      return { status: 'error' as const, error: err instanceof Error ? err.message : String(err) };
    }
  }, [source, segments]);
}
