import { useEffect, useMemo, useState } from 'react';
import mainApi from '../mainApi';
import { nativeSnapBoundaries } from '../../../common/cfrCutPlan.js';

type NativeIndex = { filePath: string, identity: object, streamIndex: number, frames?: { time: number, keyframe: boolean }[], error?: string };

// Use the native LosslessCut packet reader only when its magnet is requested.
// Keep the full set of timestamps for both native modes and for later toggles.
export default function useNativeSnapIndex({ filePath, identity, streamIndex, enabled, smartCut, duration }: {
  filePath: string | undefined, identity: object | undefined, streamIndex: number | undefined,
  enabled: boolean, smartCut: boolean, duration: number | undefined,
}) {
  const [state, setState] = useState<NativeIndex>();
  const cached = state?.filePath === filePath && state?.identity === identity && state?.streamIndex === streamIndex ? state : undefined;
  const frames = cached?.frames;
  const error = cached?.error;
  useEffect(() => {
    if (!enabled || filePath == null || identity == null || streamIndex == null || frames != null) return undefined;
    let active = true;
    const requestId = crypto.randomUUID();
    const source = { filePath, identity, streamIndex };
    void mainApi.readNativeSnapIndex(filePath, streamIndex, requestId).then((result) => {
      if (!active) return;
      if (result.length === 0) setState({ ...source, error: 'No video frame timestamps found.' });
      else setState({ ...source, frames: result });
    }).catch((err: unknown) => {
      if (active) setState({ ...source, error: err instanceof Error ? err.message : String(err) });
    });
    return () => {
      active = false;
      void mainApi.cancelCfrIndex(requestId).catch(console.error);
    };
  }, [enabled, filePath, identity, streamIndex, frames]);

  const boundaries = useMemo(() => frames == null || duration == null ? undefined : nativeSnapBoundaries(frames, duration, smartCut), [frames, duration, smartCut]);
  return { boundaries, error };
}
