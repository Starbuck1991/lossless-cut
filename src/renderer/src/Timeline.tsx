import type { RefObject, CSSProperties, WheelEventHandler, MouseEventHandler } from 'react';
import { memo, useRef, useMemo, useCallback, useEffect } from 'react';
import { motion, useMotionValue, useSpring } from 'motion/react';
import debounce from 'lodash/debounce';
import { useTranslation } from 'react-i18next';
import { FaCaretDown, FaCaretUp } from 'react-icons/fa';
import invariant from 'tiny-invariant';

import TimelineSeg from './TimelineSeg';
import BetweenSegments from './BetweenSegments';
import useContextMenu from './hooks/useContextMenu';
import useUserSettings from './hooks/useUserSettings';

import styles from './Timeline.module.css';


import { timelineBackground, darkModeTransition, primaryColor } from './colors';
import type { CfrBoundary } from '../../common/cfrCutPlan.js';
import type { Frame } from './ffmpeg';
import type { FormatTimecode, InverseCutSegment, OverviewWaveform, RenderableWaveform, WaveformSlice, StateSegment, Thumbnail } from './types';
import Button from './components/Button';
import type { UseSegments } from './hooks/useSegments';
import { keyMap } from './timelineWheel';
import { calculateTimelinePercent as calculateTimelinePercent2, calculateTimelinePos } from './util';


type CalculateTimelinePercent = (time: number) => string | undefined;

const currentTimeWidth = 1;
// contrasting outline, so that the cursor/keyframes are visible on top of any segment color, in both light and dark mode #1199
const outlineShadow = '0 0 0 1px var(--gray-1)';

// eslint-disable-next-line react/display-name
const Waveform = memo(({ waveform, calculateTimelinePercent, fileDurationNonZero, darkMode }: {
  waveform: RenderableWaveform,
  calculateTimelinePercent: CalculateTimelinePercent,
  fileDurationNonZero: number,
  darkMode: boolean,
}) => {
  const leftPos = 'from' in waveform ? calculateTimelinePercent(waveform.from) : '0%';

  const width = 'to' in waveform ? ((Math.min(waveform.to, fileDurationNonZero) - waveform.from) / fileDurationNonZero) * 100 : 100;

  const style = useMemo<CSSProperties>(() => ({
    pointerEvents: 'none', position: 'absolute', height: '100%', left: leftPos, width: `${width}%`, filter: darkMode ? undefined : 'invert(1)', imageRendering: 'pixelated',
  }), [darkMode, leftPos, width]);

  if (waveform.url == null) {
    return <div style={{ ...style }} className={styles['loading-bg']} />;
  }

  return (
    <img src={waveform.url} draggable={false} style={style} alt="" />
  );
});

// eslint-disable-next-line react/display-name
const Waveforms = memo(({ calculateTimelinePercent, fileDurationNonZero, waveforms, overviewWaveform, zoom, darkMode, height }: {
  calculateTimelinePercent: CalculateTimelinePercent,
  fileDurationNonZero: number,
  waveforms: WaveformSlice[],
  overviewWaveform: OverviewWaveform | undefined,
  zoom: number,
  darkMode: boolean,
  height: number,
}) => (
  <div style={{ height, width: `${zoom * 100}%`, position: 'relative' }}>
    {zoom === 1 && overviewWaveform != null ? (
      <Waveform waveform={overviewWaveform} calculateTimelinePercent={calculateTimelinePercent} fileDurationNonZero={fileDurationNonZero} darkMode={darkMode} />
    ) : waveforms.map((waveform) => (
      <Waveform key={`${waveform.from}-${waveform.to}`} waveform={waveform} calculateTimelinePercent={calculateTimelinePercent} fileDurationNonZero={fileDurationNonZero} darkMode={darkMode} />
    ))}
  </div>
));

// eslint-disable-next-line react/display-name
const CommandedTime = memo(({ commandedTimePercent }: { commandedTimePercent: string }) => {
  const color = 'var(--gray-12)';
  const commonStyle: CSSProperties = { left: commandedTimePercent, position: 'absolute', pointerEvents: 'none' };
  return (
    <>
      <FaCaretDown style={{ ...commonStyle, top: 0, color, fontSize: 14, marginLeft: -7, marginTop: -6 }} />
      <div style={{ ...commonStyle, bottom: 0, top: 0, backgroundColor: color, width: currentTimeWidth, boxShadow: outlineShadow }} />
      <FaCaretUp style={{ ...commonStyle, bottom: 0, color, fontSize: 14, marginLeft: -7, marginBottom: -5 }} />
    </>
  );
});

const timelineHeight = 36;

function Timeline({
  cfrOutputIntervals,
  cfrBoundaries,
  cfrEditPoints,
  cfrInvalidIntervals,
  frameRate,
  fileDurationNonZero,
  playerTime,
  commandedTime,
  relevantTime,
  zoom,
  neighbouringKeyFrames,
  seekAbs,
  cutSegments,
  setCurrentSegIndex,
  currentSegIndexSafe,
  currentCutSeg,
  inverseCutSegments,
  formatTimecode,
  waveforms,
  overviewWaveform,
  shouldShowWaveform,
  shouldShowKeyframes,
  thumbnails,
  zoomWindowStartTime,
  zoomWindowEndTime,
  onZoomWindowStartTimeChange,
  onGenerateOverviewWaveformClick,
  waveformEnabled,
  waveformHeight,
  showThumbnails,
  onWheel,
  commandedTimeRef,
  goToTimecode,
  darkMode,
  setCutTime,
  setHoveringTime,
} : {
  cfrOutputIntervals: { start: number, end: number }[] | undefined,
  cfrBoundaries: CfrBoundary[] | undefined,
  cfrEditPoints: { start: CfrBoundary[], end: CfrBoundary[] } | undefined,
  cfrInvalidIntervals: { start: number, end: number }[] | undefined,
  frameRate: number | undefined,
  fileDurationNonZero: number,
  startTimeOffset: number,
  playerTime: number | undefined,
  commandedTime: number,
  relevantTime: number,
  zoom: number,
  neighbouringKeyFrames: Frame[],
  seekAbs: (a: number) => void,
  cutSegments: StateSegment[],
  setCurrentSegIndex: (a: number) => void,
  currentSegIndexSafe: number,
  currentCutSeg: StateSegment | undefined,
  inverseCutSegments: InverseCutSegment[],
  formatTimecode: FormatTimecode,
  waveforms: WaveformSlice[],
  overviewWaveform: OverviewWaveform | undefined,
  shouldShowWaveform: boolean,
  shouldShowKeyframes: boolean,
  thumbnails: Thumbnail[],
  zoomWindowStartTime: number,
  zoomWindowEndTime: number | undefined,
  onZoomWindowStartTimeChange: (a: number) => void,
  onGenerateOverviewWaveformClick: () => void,
  waveformEnabled: boolean,
  waveformHeight: number,
  showThumbnails: boolean,
  playing: boolean,
  isFileOpened: boolean,
  onWheel: WheelEventHandler,
  commandedTimeRef: RefObject<number>,
  goToTimecode: () => void,
  darkMode: boolean,
  setCutTime: UseSegments['setCutTime'],
  setHoveringTime: (time: number | undefined) => void,
}) {
  const { t } = useTranslation();

  const { invertCutSegments, springAnimation, segmentMouseModifierKey } = useUserSettings();

  const timelineScrollerRef = useRef<HTMLDivElement>(null);
  const timelineScrollerSkipEventRef = useRef<boolean>(false);
  // eslint-disable-next-line @eslint-react/naming-convention-ref-name -- TODO fix (new rule in @mifi/lint-config)
  const timelineScrollerSkipEventDebounce = useRef<() => void>(undefined);
  const timelineWrapperRef = useRef<HTMLDivElement>(null);

  const isZoomed = zoom > 1;

  // CFR uses the exact boundaries already indexed for the export plan, not an estimated frame grid.
  const cfrStartTimes = useMemo(() => new Set(cfrEditPoints?.start.map(({ time }) => time)), [cfrEditPoints]);
  const cfrEndTimes = useMemo(() => new Set(cfrEditPoints?.end.map(({ time }) => time)), [cfrEditPoints]);
  const keyFramesInZoomWindow = useMemo(() => (zoomWindowEndTime == null ? [] : (cfrBoundaries ?? neighbouringKeyFrames).filter((f) => f.time >= zoomWindowStartTime && f.time <= zoomWindowEndTime && (cfrBoundaries == null || cfrStartTimes.has(f.time) || cfrEndTimes.has(f.time)))), [cfrBoundaries, neighbouringKeyFrames, zoomWindowEndTime, zoomWindowStartTime, cfrStartTimes, cfrEndTimes]);

  // Don't show keyframes if too packed together (at current zoom)
  // See https://github.com/mifi/lossless-cut/issues/259
  const areKeyframesTooClose = keyFramesInZoomWindow.length > (cfrBoundaries == null ? zoom * 200 : 200);
  const showCutBoundaries = !areKeyframesTooClose && (cfrBoundaries != null || shouldShowKeyframes);

  // The fifth zoom preset is 16x (1, 2, 4, 8, 16).
  // Draw only a legible number of ticks in the visible interval, not one DOM
  // node for every frame in the entire source. This is a nominal frame grid;
  // the blue cut boundaries above come from actual packet timestamps.
  const visibleFrameTicks = useMemo(() => {
    if (zoom < 16 || frameRate == null || !Number.isFinite(frameRate) || frameRate <= 0 || zoomWindowEndTime == null) return [];
    const first = Math.max(0, Math.ceil(zoomWindowStartTime * frameRate));
    const last = Math.floor(Math.min(fileDurationNonZero, zoomWindowEndTime) * frameRate);
    const count = last - first + 1;
    if (count <= 0 || count > 600) return [];
    return Array.from({ length: count }, (_unused, i) => (first + i) / frameRate);
  }, [zoom, frameRate, zoomWindowStartTime, zoomWindowEndTime, fileDurationNonZero]);

  const calculateTimelinePercent = useCallback((time: number) => calculateTimelinePercent2(time, fileDurationNonZero), [fileDurationNonZero]);
  const currentTimePercent = useMemo(() => calculateTimelinePercent2(playerTime, fileDurationNonZero), [fileDurationNonZero, playerTime]);
  const commandedTimePercent = useMemo(() => calculateTimelinePercent2(commandedTime, fileDurationNonZero), [commandedTime, fileDurationNonZero]);

  const timeOfInterestPosPixels = useMemo(() => {
    // https://github.com/mifi/lossless-cut/issues/676
    const pos = calculateTimelinePos(relevantTime, fileDurationNonZero);
    // eslint-disable-next-line react-hooks/refs
    if (pos != null && timelineScrollerRef.current) return pos * zoom * timelineScrollerRef.current.offsetWidth;
    return undefined;
  }, [fileDurationNonZero, relevantTime, zoom]);

  const calcZoomWindowStartTime = useCallback(() => (timelineScrollerRef.current
    ? (timelineScrollerRef.current.scrollLeft / (timelineScrollerRef.current.offsetWidth * zoom)) * fileDurationNonZero
    : 0), [fileDurationNonZero, zoom]);

  // const zoomWindowStartTime = calcZoomWindowStartTime(duration, zoom);

  useEffect(() => {
    timelineScrollerSkipEventDebounce.current = debounce(() => {
      timelineScrollerSkipEventRef.current = false;
    }, 1000);
  }, []);

  function suppressScrollerEvents() {
    timelineScrollerSkipEventRef.current = true;
    timelineScrollerSkipEventDebounce.current?.();
  }

  const scrollLeftMotion = useMotionValue(0);

  const spring = useSpring(scrollLeftMotion, { damping: 100, stiffness: 1000 });

  useEffect(() => {
    spring.on('change', (value) => {
      if (timelineScrollerSkipEventRef.current) return; // Don't animate while zooming
      timelineScrollerRef.current!.scrollLeft = value;
    });
  }, [spring]);

  // Pan timeline when cursor moves out of timeline window
  useEffect(() => {
    if (timeOfInterestPosPixels == null || timelineScrollerSkipEventRef.current) return;

    invariant(timelineScrollerRef.current != null);
    if (timeOfInterestPosPixels > timelineScrollerRef.current.scrollLeft + timelineScrollerRef.current.offsetWidth) {
      const timelineWidth = timelineWrapperRef.current!.offsetWidth;
      const scrollLeft = timeOfInterestPosPixels - (timelineScrollerRef.current.offsetWidth * 0.1);
      scrollLeftMotion.set(Math.min(scrollLeft, timelineWidth - timelineScrollerRef.current.offsetWidth));
    } else if (timeOfInterestPosPixels < timelineScrollerRef.current.scrollLeft) {
      const scrollLeft = timeOfInterestPosPixels - (timelineScrollerRef.current.offsetWidth * 0.9);
      scrollLeftMotion.set(Math.max(scrollLeft, 0));
    }
  }, [timeOfInterestPosPixels, scrollLeftMotion]);

  // Keep cursor in middle while zooming
  useEffect(() => {
    suppressScrollerEvents();

    if (isZoomed) {
      invariant(timelineScrollerRef.current != null);
      const zoomedTargetWidth = timelineScrollerRef.current.offsetWidth * zoom;

      const scrollLeft = Math.max((commandedTimeRef.current / fileDurationNonZero) * zoomedTargetWidth - timelineScrollerRef.current.offsetWidth / 2, 0);
      scrollLeftMotion.set(scrollLeft);
      timelineScrollerRef.current.scrollLeft = scrollLeft;
    }
  }, [zoom, fileDurationNonZero, commandedTimeRef, scrollLeftMotion, isZoomed]);


  useEffect(() => {
    const cancelWheel = (event: WheelEvent) => event.preventDefault();

    const scroller = timelineScrollerRef.current;
    invariant(scroller != null);
    scroller.addEventListener('wheel', cancelWheel, { passive: false });

    return () => {
      scroller.removeEventListener('wheel', cancelWheel);
    };
  }, []);

  const onTimelineScroll = useCallback(() => {
    onZoomWindowStartTimeChange(calcZoomWindowStartTime());
  }, [calcZoomWindowStartTime, onZoomWindowStartTimeChange]);

  // Keep cursor in middle while scrolling
  /* const onTimelineScroll = useCallback((e) => {
    onZoomWindowStartTimeChange(zoomWindowStartTime);

    if (!zoomed || timelineScrollerSkipEventRef.current) return;

    seekAbs((((e.target.scrollLeft + (timelineScrollerRef.current.offsetWidth * 0.5))
      / (timelineScrollerRef.current.offsetWidth * zoom)) * duration));
  }, [duration, seekAbs, zoomed, zoom, zoomWindowStartTime, onZoomWindowStartTimeChange]); */

  const getMouseTimelinePos = useCallback((e: MouseEvent) => {
    const target = timelineWrapperRef.current;
    invariant(target != null);
    const rect = target.getBoundingClientRect();
    const relX = e.pageX - (rect.left + document.body.scrollLeft);
    return (relX / target.offsetWidth) * fileDurationNonZero;
  }, [fileDurationNonZero]);

  const mouseDownRef = useRef<unknown>(undefined);

  useEffect(() => {
    setHoveringTime(undefined);
  }, [relevantTime, setHoveringTime]);

  // for performance
  const currentCutSegRef = useRef<StateSegment | undefined>(currentCutSeg);
  useEffect(() => {
    currentCutSegRef.current = currentCutSeg;
  }, [currentCutSeg]);

  type ResizeTarget = { index: number, operation: 'start' | 'end' };
  const resizingSegmentRef = useRef<{ index: number, operation: 'start' | 'end' | 'move', offset?: number, duration?: number } | undefined>(undefined);
  // A native index can finish during a drag. Always use the most recent
  // editing callback, but preserve the duration captured at drag start.
  const setCutTimeRef = useRef(setCutTime);
  useEffect(() => { setCutTimeRef.current = setCutTime; }, [setCutTime]);

  // Handles always belong to editable manual cuts, never to the output preview.
  const resizeEdges = useMemo(() => {
    const edges: (ResizeTarget & { time: number })[] = [];
    cutSegments.forEach((segment, index) => {
      if (segment.end == null || (!invertCutSegments && !segment.selected && index !== currentSegIndexSafe)) return;
      edges.push({ index, operation: 'start', time: segment.start }, { index, operation: 'end', time: segment.end });
    });
    return edges;
  }, [cutSegments, invertCutSegments, currentSegIndexSafe]);

  const findResizeTarget = useCallback((event: MouseEvent): ResizeTarget | undefined => {
    const track = timelineWrapperRef.current;
    if (track == null) return undefined;
    const rect = track.getBoundingClientRect();
    if (rect.width <= 0 || event.clientY < rect.top || event.clientY > rect.bottom) return undefined;
    // A fixed six-pixel hit area is independent of the current zoom.
    let nearest: ResizeTarget | undefined;
    let nearestDistance = 6;
    for (const edge of resizeEdges) {
      const distance = Math.abs(event.clientX - (rect.left + (edge.time / fileDurationNonZero) * rect.width));
      if (distance < nearestDistance || (distance === nearestDistance && edge.index === currentSegIndexSafe)) {
        nearest = edge;
        nearestDistance = distance;
      }
    }
    return nearest;
  }, [resizeEdges, fileDurationNonZero, currentSegIndexSafe]);

  const onMouseDown = useCallback<MouseEventHandler<HTMLElement>>((e) => {
    if (e.nativeEvent.buttons !== 1) return; // not primary button

    const mouseTimelinePos = getMouseTimelinePos(e.nativeEvent);
    seekAbs(mouseTimelinePos);

    // eslint-disable-next-line no-shadow
    const currentCutSeg = currentCutSegRef.current;

    const resizeTarget = findResizeTarget(e.nativeEvent);
    const modifierPressed = e[keyMap[segmentMouseModifierKey]];
    if (resizeTarget != null) {
      resizingSegmentRef.current = resizeTarget;
      setCurrentSegIndex(resizeTarget.index);
    } else if (currentCutSeg != null && modifierPressed) {
      const threshold = ((0.01 / 2) * fileDurationNonZero) / zoom;
      if (currentCutSeg.end == null && Math.abs(mouseTimelinePos - currentCutSeg.start) < threshold) {
        resizingSegmentRef.current = { index: currentSegIndexSafe, operation: 'move' };
      } else if (currentCutSeg.end != null && mouseTimelinePos >= currentCutSeg.start && mouseTimelinePos <= currentCutSeg.end) {
        resizingSegmentRef.current = { index: currentSegIndexSafe, operation: 'move', offset: mouseTimelinePos - currentCutSeg.start, duration: currentCutSeg.end - currentCutSeg.start };
      }
    }
    const root = e.currentTarget;
    root.dataset['resizeCursor'] = String(resizeTarget != null);

    mouseDownRef.current = e.target;

    let hasMoved = false;
    function onMouseMove(e2: MouseEvent) {
      if (mouseDownRef.current == null) return;
      hasMoved = true;
      const mouseDragTimelinePos = getMouseTimelinePos(e2);
      try {
        const drag = resizingSegmentRef.current;
        if (drag == null) {
          seekAbs(mouseDragTimelinePos);
        } else {
          const time = drag.operation === 'move' ? mouseDragTimelinePos - (drag.offset ?? 0) : mouseDragTimelinePos;
          const actual = setCutTimeRef.current(drag.operation, time, drag.index, drag.duration);
          if (actual != null) seekAbs(actual + (drag.operation === 'move' ? drag.offset ?? 0 : 0));
        }
      } catch (err) {
        console.warn('Error while resizing segment:', err instanceof Error ? err.message : err);
      }
    }

    function onMouseUp(e2: MouseEvent) {
      // Apply the release position with the latest snap index, not the
      // callback captured when the mouse was first pressed.
      if (hasMoved && resizingSegmentRef.current != null) onMouseMove(e2);
      mouseDownRef.current = undefined;
      resizingSegmentRef.current = undefined;
      root.dataset['resizeCursor'] = 'false';
      window.removeEventListener('mouseup', onMouseUp);
      window.removeEventListener('mousemove', onMouseMove);
    }

    // https://github.com/mifi/lossless-cut/issues/1432
    // https://stackoverflow.com/questions/11533098/how-to-catch-mouse-up-event-outside-of-element
    // https://stackoverflow.com/questions/6073505/what-is-the-difference-between-screenx-y-clientx-y-and-pagex-y
    window.addEventListener('mouseup', onMouseUp, { once: true });
    window.addEventListener('mousemove', onMouseMove);
  }, [fileDurationNonZero, getMouseTimelinePos, seekAbs, segmentMouseModifierKey, zoom, findResizeTarget, currentSegIndexSafe, setCurrentSegIndex]);

  const onMouseMove = useCallback<MouseEventHandler<HTMLDivElement>>((e) => {
    if (!mouseDownRef.current) { // no button pressed
      setHoveringTime(getMouseTimelinePos(e.nativeEvent));
      e.currentTarget.dataset['resizeCursor'] = String(findResizeTarget(e.nativeEvent) != null);
    }
    e.preventDefault();
  }, [getMouseTimelinePos, setHoveringTime, findResizeTarget]);

  const onMouseOut = useCallback<MouseEventHandler<HTMLDivElement>>((e) => {
    setHoveringTime(undefined);
    if (!mouseDownRef.current && !e.currentTarget.contains(e.relatedTarget as Node | null)) e.currentTarget.dataset['resizeCursor'] = 'false';
  }, [setHoveringTime]);

  const contextMenuTemplate = useMemo(() => [
    { label: t('Seek to timecode'), click: goToTimecode },
  ], [goToTimecode, t]);

  useContextMenu(timelineScrollerRef, contextMenuTemplate);

  const onGenerateOverviewWaveformClick2 = useCallback<MouseEventHandler<HTMLButtonElement>>((e) => {
    e.preventDefault(); // todo this doesn't work. dunno why
    onGenerateOverviewWaveformClick();
  }, [onGenerateOverviewWaveformClick]);

  return (
    // eslint-disable-next-line jsx-a11y/no-static-element-interactions
    <div
      className={`no-user-select ${styles['timeline']}`}
      style={{ position: 'relative', borderTop: '1px solid var(--gray-7)', borderBottom: '1px solid var(--gray-7)' }}
      onMouseDown={onMouseDown}
      onMouseMove={onMouseMove}
      // eslint-disable-next-line jsx-a11y/mouse-events-have-key-events
      onMouseOut={onMouseOut}
    >
      {(waveformEnabled && !shouldShowWaveform) && (
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', height: timelineHeight, bottom: timelineHeight, left: 0, right: 0, color: 'var(--gray-11)' }}>
          {t('Zoom in more to view waveform')}
          <Button onClick={onGenerateOverviewWaveformClick2} style={{ marginLeft: '.5em' }}>{t('Load overview')}</Button>
        </div>
      )}

      <div
        style={{ overflowX: 'scroll', overflowY: 'hidden' }}
        className="hide-scrollbar"
        onWheel={onWheel}
        onScroll={onTimelineScroll}
        ref={timelineScrollerRef}
      >
        {waveformEnabled && shouldShowWaveform && (waveforms.length > 0 || overviewWaveform != null) && (
          <Waveforms
            calculateTimelinePercent={calculateTimelinePercent}
            fileDurationNonZero={fileDurationNonZero}
            waveforms={waveforms}
            overviewWaveform={overviewWaveform}
            zoom={zoom}
            darkMode={darkMode}
            height={waveformHeight}
          />
        )}

        {showThumbnails && (
          <div style={{ height: 60, width: `${zoom * 100}%`, position: 'relative', marginBottom: 3 }}>
            {thumbnails.map((thumbnail, i) => {
              const leftPercent = (thumbnail.time / fileDurationNonZero) * 100;
              const nextThumbnail = thumbnails[i + 1];
              const nextThumbTime = nextThumbnail ? nextThumbnail.time : fileDurationNonZero;
              const maxWidthPercent = ((nextThumbTime - thumbnail.time) / fileDurationNonZero) * 100 * 0.9;
              return (
                <img key={thumbnail.url} src={thumbnail.url} alt="" style={{ position: 'absolute', left: `${leftPercent}%`, height: '100%', boxSizing: 'border-box', maxWidth: `${maxWidthPercent}%`, objectFit: 'cover', border: '1px solid rgba(255, 255, 255, 0.5)', borderBottomRightRadius: 15, borderTopLeftRadius: 15, borderTopRightRadius: 15, pointerEvents: 'none' }} />
              );
            })}
          </div>
        )}

        <div
          style={{ height: timelineHeight, width: `${zoom * 100}%`, position: 'relative', backgroundColor: timelineBackground, transition: darkModeTransition }}
          ref={timelineWrapperRef}
          data-testid="segment-timeline"
        >
          {inverseCutSegments.map((seg) => (
            <BetweenSegments
              key={seg.segId}
              start={seg.start}
              end={seg.end}
              fileDurationNonZero={fileDurationNonZero}
              invertCutSegments={invertCutSegments}
            />
          ))}

          {cutSegments.map((seg, i) => {
            const selected = invertCutSegments || seg.selected;

            return (
              <TimelineSeg
                key={seg.segId}
                seg={seg}
                segNum={i}
                onSegClick={setCurrentSegIndex}
                isActive={i === currentSegIndexSafe}
                fileDurationNonZero={fileDurationNonZero}
                invertCutSegments={invertCutSegments}
                formatTimecode={formatTimecode}
                selected={selected}
              />
            );
          })}

          {visibleFrameTicks.map((time) => (
            <div key={time} style={{ position: 'absolute', top: 0, bottom: 0, left: `${(time / fileDurationNonZero) * 100}%`, width: 1, backgroundColor: 'var(--gray-12)', opacity: .18, pointerEvents: 'none' }} />
          ))}

          {/* The merged export plan is an independent, non-editable strip.
              With the magnet off, manual segment edges remain exactly where the user placed them. */}
          {cfrOutputIntervals?.map((interval) => (
            <div key={`${interval.start}-${interval.end}`} style={{ position: 'absolute', bottom: 0, height: 3, left: `${(interval.start / fileDurationNonZero) * 100}%`, width: `${((interval.end - interval.start) / fileDurationNonZero) * 100}%`, backgroundColor: primaryColor, boxShadow: outlineShadow, pointerEvents: 'none' }} />
          ))}

          {cfrInvalidIntervals?.map(({ start, end }) => (
            <div key={start} style={{ position: 'absolute', top: 0, bottom: 0, left: `${(start / fileDurationNonZero) * 100}%`, width: `${((end - start) / fileDurationNonZero) * 100}%`, backgroundColor: 'rgba(220, 38, 38, .28)', pointerEvents: 'none' }} />
          ))}

          {/* Top marker: permitted entry. Bottom marker: permitted exit.
              A boundary can have both roles, depending on the active segment. */}
          {showCutBoundaries && keyFramesInZoomWindow.map((f) => (
            <div key={f.time} style={{ position: 'absolute', top: 0, bottom: 0, left: `${(f.time / fileDurationNonZero) * 100}%`, marginLeft: -1, width: cfrBoundaries == null ? 1 : 2, background: cfrBoundaries == null ? 'var(--gray-10)' : primaryColor, boxShadow: cfrBoundaries == null ? '1px 0 0 var(--gray-1)' : outlineShadow, pointerEvents: 'none' }}>
              {cfrBoundaries != null && cfrStartTimes.has(f.time) && <div style={{ position: 'absolute', top: 0, left: -2, width: 6, height: 5, background: primaryColor, boxShadow: outlineShadow, clipPath: 'polygon(0 0, 100% 0, 50% 100%)' }} />}
              {cfrBoundaries != null && cfrEndTimes.has(f.time) && <div style={{ position: 'absolute', bottom: 0, left: -2, width: 6, height: 5, background: primaryColor, boxShadow: outlineShadow, clipPath: 'polygon(50% 0, 100% 100%, 0 100%)' }} />}
            </div>
          ))}

          {currentTimePercent !== undefined && (
            <motion.div transition={springAnimation} animate={{ left: currentTimePercent }} style={{ position: 'absolute', bottom: 0, top: 0, backgroundColor: 'var(--gray-12)', width: currentTimeWidth, boxShadow: outlineShadow, pointerEvents: 'none' }} />
          )}
          {commandedTimePercent !== undefined && (
            <CommandedTime commandedTimePercent={commandedTimePercent} />
          )}
        </div>
      </div>
    </div>
  );
}

export default memo(Timeline);
