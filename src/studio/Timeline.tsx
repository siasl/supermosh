import { memo, useCallback, useRef, useState } from "react";

import { formatSeconds, formatTimecode } from "./engine";
import {
  BloomIcon,
  DuplicateIcon,
  SplitIcon,
  TrashIcon,
  ZoomInIcon,
  ZoomOutIcon,
} from "./Icons";
import type {
  ClipLayout,
  SequencePlan,
  TimelineClip,
  TrimPreview,
} from "./types";

type TimelineProps = {
  plan: SequencePlan;
  playheadFrame: number;
  selectedClipId: string | null;
  canSplit: boolean;
  canInsertBloom: boolean;
  canClearGlitch: boolean;
  onSelectClip: (clipId: string) => void;
  onPlayheadChange: (frame: number) => void;
  onUpdateClip: (
    clipId: string,
    patch: Partial<TimelineClip>,
    recordHistory?: boolean,
  ) => void;
  onBeginTrim: () => void;
  onTrimPreviewChange: (preview: TrimPreview | null) => void;
  onReorderClips: (fromIndex: number, toIndex: number) => void;
  onDropMedia: (mediaId: string, insertAtIndex?: number) => void;
  onSplitAtPlayhead: () => void;
  onInsertBloomAtPlayhead: () => void;
  onClearGlitchAtPlayhead: () => void;
  onInsertBloomCut: (incomingClipId: string) => void;
  bloomSyncTime: boolean;
  onToggleBloomSyncTime: () => void;
  onDuplicateSelected: () => void;
  onDeleteSelected: () => void;
};

type TrimDragState = {
  clipId: string;
  mediaId: string;
  edge: "left" | "right";
  startX: number;
  origFrom: number;
  origTo: number;
  origDuration: number;
  maxFrames: number;
  effect: TimelineClip["effect"];
};

type TimelineTracksProps = {
  plan: SequencePlan;
  pxPerFrame: number;
  contentFrames: number;
  selectedClipId: string | null;
  dragOverIndex: number | null;
  draggingClipIndex: number | null;
  onSetDragOverIndex: (idx: number | null) => void;
  onSetDraggingClipIndex: (idx: number | null) => void;
  onSelectAndScrub: (clipId: string, clientX: number) => void;
  onToggleSeam: (clipId: string, keepKeys: boolean) => void;
  onInsertBloomCut: (incomingClipId: string) => void;
  onStartTrim: (
    e: React.PointerEvent<HTMLButtonElement>,
    item: ClipLayout,
    edge: "left" | "right",
  ) => void;
  onMoveTrim: (e: React.PointerEvent<HTMLButtonElement>) => void;
  onEndTrim: (e: React.PointerEvent<HTMLButtonElement>) => void;
  onReorderClips: (fromIndex: number, toIndex: number) => void;
  onDropMedia: (mediaId: string, insertAtIndex?: number) => void;
};

/**
 * Memoized clip & packet track surface: NEVER re-renders on 60fps playhead ticks!
 */
const TimelineTracks = memo(function TimelineTracks({
  plan,
  pxPerFrame,
  contentFrames,
  selectedClipId,
  dragOverIndex,
  draggingClipIndex,
  onSetDragOverIndex,
  onSetDraggingClipIndex,
  onSelectAndScrub,
  onToggleSeam,
  onInsertBloomCut,
  onStartTrim,
  onMoveTrim,
  onEndTrim,
  onReorderClips,
  onDropMedia,
}: TimelineTracksProps) {
  const tickStep =
    pxPerFrame >= 8 ? 10 : pxPerFrame >= 4 ? 15 : pxPerFrame >= 2 ? 30 : 60;
  const ticks: number[] = [];
  for (let f = 0; f <= contentFrames; f += tickStep) {
    ticks.push(f);
  }

  return (
    <>
      <div className="nle-ruler-ticks" aria-hidden="true">
        {ticks.map((f) => (
          <div
            key={f}
            className="nle-tick"
            style={{ left: `${f * pxPerFrame}px` }}
          >
            <span className="nle-tick-label nle-mono">
              {formatTimecode(f, plan.fps)}
            </span>
          </div>
        ))}
      </div>

      {/* V1 Video Track */}
      <div className="nle-lane nle-lane-v1">
        {plan.clips.length === 0 ? (
          <div className="nle-lane-empty">
            Drop imported clips here or click + in the Media Bin to build a
            sequence.
          </div>
        ) : (
          plan.clips.map((item, idx) => {
            const leftPx = item.startFrame * pxPerFrame;
            const widthPx = Math.max(28, item.outputFrames * pxPerFrame);
            const isSelected = item.clip.id === selectedClipId;
            const isMoshCut = idx > 0 && !item.clip.keepKeys;
            const thumbCount = Math.max(
              1,
              Math.min(8, Math.floor(widthPx / 64)),
            );
            const thumbs = item.media.thumbnails;

            return (
              <div
                key={item.clip.id}
                className={`nle-clip-block effect-${item.clip.effect}${
                  isSelected ? " is-selected" : ""
                }${isMoshCut ? " is-mosh-entry" : ""}${
                  dragOverIndex === idx ? " is-drop-target" : ""
                }`}
                style={{
                  left: `${leftPx}px`,
                  width: `${widthPx}px`,
                }}
                draggable
                onDragStart={(e) => {
                  onSetDraggingClipIndex(idx);
                  e.dataTransfer.setData(
                    "application/x-supermosh-clip",
                    String(idx),
                  );
                  e.dataTransfer.effectAllowed = "move";
                }}
                onDragOver={(e) => {
                  e.preventDefault();
                  onSetDragOverIndex(idx);
                }}
                onDragLeave={() => {
                  if (dragOverIndex === idx) onSetDragOverIndex(null);
                }}
                onDrop={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  const fromStr = e.dataTransfer.getData(
                    "application/x-supermosh-clip",
                  );
                  const mediaId = e.dataTransfer.getData(
                    "application/x-supermosh-media",
                  );
                  if (fromStr !== "") {
                    const fromIdx = Number(fromStr);
                    if (!isNaN(fromIdx) && fromIdx !== idx) {
                      onReorderClips(fromIdx, idx);
                    }
                  } else if (mediaId) {
                    onDropMedia(mediaId, idx);
                  }
                  onSetDragOverIndex(null);
                  onSetDraggingClipIndex(null);
                }}
                onDragEnd={() => {
                  onSetDragOverIndex(null);
                  onSetDraggingClipIndex(null);
                }}
                data-dragging={draggingClipIndex === idx ? "true" : undefined}
              >
                {idx > 0 && (
                  <div className="nle-seam-controls">
                    <button
                      type="button"
                      className={`nle-seam-toggle ${
                        item.clip.keepKeys
                          ? item.cleanFadeLength > 0
                            ? "is-fade"
                            : "is-cut"
                          : "is-mosh"
                      }`}
                      onClick={(e) => {
                        e.stopPropagation();
                        onToggleSeam(item.clip.id, !item.clip.keepKeys);
                      }}
                      title={
                        item.clip.keepKeys
                          ? item.cleanFadeLength > 0
                            ? `Smooth fade clean (${item.cleanFadeLength}f). Click to switch to full mosh.`
                            : "Clean cut (snaps back to clean video). Click to strip I-frames and datamosh."
                          : "Mosh seam (I-frames stripped). Click to restore clean cut."
                      }
                      aria-label={
                        item.clip.keepKeys
                          ? `Toggle seam before ${item.media.name} to mosh`
                          : `Toggle seam before ${item.media.name} to clean cut`
                      }
                    >
                      {item.clip.keepKeys
                        ? item.cleanFadeLength > 0
                          ? "FADE"
                          : "CUT"
                        : "MOSH"}
                    </button>
                    {item.clip.effect !== "glide" &&
                      plan.clips[idx - 1]?.clip.effect !== "glide" && (
                        <button
                          type="button"
                          className="nle-seam-bloom"
                          onClick={(e) => {
                            e.stopPropagation();
                            onInsertBloomCut(item.clip.id);
                          }}
                          title="Insert a 30-frame Bloom transition using the strongest motion P-frame from this clip"
                          aria-label={`Insert Bloom transition before ${item.media.name}`}
                        >
                          +BLOOM
                        </button>
                      )}
                  </div>
                )}

                {thumbs.length > 0 && (
                  <div className="nle-filmstrip" aria-hidden="true">
                    {Array.from({ length: thumbCount }, (_, tIdx) => {
                      const srcIdx = Math.min(
                        thumbs.length - 1,
                        Math.floor(
                          (tIdx / Math.max(1, thumbCount)) * thumbs.length,
                        ),
                      );
                      return (
                        <img
                          key={tIdx}
                          src={thumbs[srcIdx]}
                          alt=""
                          width={64}
                          height={36}
                          className="nle-filmstrip-frame"
                        />
                      );
                    })}
                  </div>
                )}

                {idx > 0 &&
                  (item.cleanFadeLength > 0 ||
                    (item.cleanResetOffset !== null &&
                      item.cleanResetOffset > 0)) && (() => {
                    const total = Math.max(1, item.outputFrames);
                    const fadeStart =
                      item.cleanFadeStartOffset ?? item.cleanResetOffset ?? 0;
                    const fadeEnd =
                      item.cleanResetOffset ??
                      Math.min(total, fadeStart + item.cleanFadeLength);
                    const moshPct = Math.min(100, (fadeStart / total) * 100);
                    const fadeEndPct = Math.min(100, (fadeEnd / total) * 100);
                    return (
                      <div
                        className="nle-clip-clear-bar"
                        aria-hidden="true"
                        style={{
                          background: `linear-gradient(90deg, rgba(251, 191, 36, 0.85) 0%, rgba(251, 191, 36, 0.85) ${moshPct.toFixed(1)}%, rgba(45, 212, 191, 0.9) ${fadeEndPct.toFixed(1)}%, rgba(45, 212, 191, 0.9) 100%)`,
                        }}
                      />
                    );
                  })()}

                <button
                  type="button"
                  className="nle-clip-body"
                  onClick={(e) => onSelectAndScrub(item.clip.id, e.clientX)}
                  aria-pressed={isSelected}
                >
                  <span className="nle-clip-title">{item.media.name}</span>
                  <span className="nle-clip-tags nle-mono">
                    {item.clip.effect === "glide" && (
                      <span className="nle-clip-badge is-bloom">
                        BLOOM f{item.clip.from}
                      </span>
                    )}
                    {item.clip.effect === "stretch" && (
                      <span className="nle-clip-badge is-stretch">
                        {item.clip.rate}x
                      </span>
                    )}
                    {idx > 0 && item.cleanFadeLength > 0 && (
                      <span className="nle-clip-badge is-clean">
                        {item.cleanFadeStartOffset && item.cleanFadeStartOffset > 0
                          ? `FADE @${item.cleanFadeStartOffset}f`
                          : `FADE ${item.cleanFadeLength}f`}
                      </span>
                    )}
                    {idx > 0 &&
                      item.cleanFadeLength === 0 &&
                      item.cleanResetOffset !== null &&
                      item.cleanResetOffset > 0 && (
                        <span className="nle-clip-badge is-clean">
                          SNAP @{item.cleanResetOffset}f
                        </span>
                      )}
                    {(item.clip.resetEverySec ?? 0) > 0 &&
                      !(item.clip.moshDuration ?? 0) &&
                      !item.clip.keepKeys && (
                        <span className="nle-clip-badge is-clean">
                          RESET {item.clip.resetEverySec}s
                        </span>
                      )}
                    {(item.clip.moshIntensity ?? 1) < 1 && (
                      <span className="nle-clip-badge">
                        {Math.round((item.clip.moshIntensity ?? 1) * 100)}%
                      </span>
                    )}
                    {(item.clip.healRate ?? 0) > 0 && (
                      <span className="nle-clip-badge is-clean">
                        HEAL {Math.round((item.clip.healRate ?? 0) * 100)}%
                      </span>
                    )}
                    {item.clip.blendMode &&
                      item.clip.blendMode !== "source-over" && (
                        <span className="nle-clip-badge">
                          {item.clip.blendMode.toUpperCase()}
                        </span>
                      )}
                    {item.clip.repeat > 1 && (
                      <span className="nle-clip-badge">
                        x{item.clip.repeat}
                      </span>
                    )}
                    <span className="nle-clip-frames">{item.outputFrames}f</span>
                  </span>
                </button>

                <button
                  type="button"
                  className="nle-trim-handle nle-trim-left"
                  aria-label={`Trim start of ${item.media.name}`}
                  onPointerDown={(e) => onStartTrim(e, item, "left")}
                  onPointerMove={onMoveTrim}
                  onPointerUp={onEndTrim}
                  onPointerCancel={onEndTrim}
                />
                <button
                  type="button"
                  className="nle-trim-handle nle-trim-right"
                  aria-label={`Trim end of ${item.media.name}`}
                  onPointerDown={(e) => onStartTrim(e, item, "right")}
                  onPointerMove={onMoveTrim}
                  onPointerUp={onEndTrim}
                  onPointerCancel={onEndTrim}
                />
              </div>
            );
          })
        )}
      </div>

      {/* PKT H.264 Packet Ribbon */}
      <div className="nle-lane nle-lane-pkt" aria-hidden="true">
        {plan.clips.map((item) => {
          const leftPx = item.startFrame * pxPerFrame;
          const widthPx = Math.max(8, item.outputFrames * pxPerFrame);
          return (
            <div
              key={item.clip.id}
              className={`nle-pkt-span${
                item.clip.effect === "glide" ? " is-bloom-span" : ""
              }`}
              style={{ left: `${leftPx}px`, width: `${widthPx}px` }}
            >
              {item.keptKeyframeOffsets.map((offset, kIdx) => (
                <span
                  key={`k-${kIdx}`}
                  className="nle-pkt-marker is-kept"
                  style={{ left: `${offset * pxPerFrame}px` }}
                  title="Active I-frame (Keyframe)"
                />
              ))}
              {item.strippedKeyframeOffsets.map((offset, sIdx) => (
                <span
                  key={`s-${sIdx}`}
                  className="nle-pkt-marker is-stripped"
                  style={{ left: `${offset * pxPerFrame}px` }}
                  title="Stripped I-frame (Mosh bleed point)"
                />
              ))}
            </div>
          );
        })}
      </div>
    </>
  );
});

export const Timeline = ({
  plan,
  playheadFrame,
  selectedClipId,
  canSplit,
  canInsertBloom,
  canClearGlitch,
  onSelectClip,
  onPlayheadChange,
  onUpdateClip,
  onBeginTrim,
  onTrimPreviewChange,
  onReorderClips,
  onDropMedia,
  onSplitAtPlayhead,
  onInsertBloomAtPlayhead,
  onClearGlitchAtPlayhead,
  onInsertBloomCut,
  bloomSyncTime,
  onToggleBloomSyncTime,
  onDuplicateSelected,
  onDeleteSelected,
}: TimelineProps) => {
  const [pxPerFrame, setPxPerFrame] = useState(4);
  const [dragOverIndex, setDragOverIndex] = useState<number | null>(null);
  const [draggingClipIndex, setDraggingClipIndex] = useState<number | null>(
    null,
  );

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const trackAreaRef = useRef<HTMLDivElement | null>(null);
  const trimRef = useRef<TrimDragState | null>(null);
  const pxPerFrameRef = useRef(pxPerFrame);
  pxPerFrameRef.current = pxPerFrame;
  const totalFramesRef = useRef(plan.totalFrames);
  totalFramesRef.current = plan.totalFrames;

  const contentFrames = Math.max(plan.totalFrames + 30, 120);
  const trackWidth = Math.max(600, contentFrames * pxPerFrame);

  const clientXToFrame = useCallback((clientX: number): number => {
    const el = trackAreaRef.current;
    if (!el) return 0;
    const rect = el.getBoundingClientRect();
    const x = Math.max(0, clientX - rect.left);
    const rawFrame = Math.round(x / pxPerFrameRef.current);
    return Math.max(
      0,
      Math.min(Math.max(0, totalFramesRef.current - 1), rawFrame),
    );
  }, []);

  const handleRulerPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    onPlayheadChange(clientXToFrame(e.clientX));
  };

  const handleRulerPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
    onPlayheadChange(clientXToFrame(e.clientX));
  };

  const startTrim = useCallback(
    (
      e: React.PointerEvent<HTMLButtonElement>,
      item: ClipLayout,
      edge: "left" | "right",
    ) => {
      e.stopPropagation();
      e.preventDefault();
      onBeginTrim();
      onSelectClip(item.clip.id);
      e.currentTarget.setPointerCapture(e.pointerId);
      trimRef.current = {
        clipId: item.clip.id,
        mediaId: item.media.id,
        edge,
        startX: e.clientX,
        origFrom: item.clip.from,
        origTo: item.clip.to,
        origDuration: item.clip.duration,
        maxFrames: item.media.pkts.length,
        effect: item.clip.effect,
      };
      onTrimPreviewChange({
        clipId: item.clip.id,
        mediaId: item.media.id,
        edge:
          item.clip.effect === "glide"
            ? "bloom"
            : edge === "left"
              ? "in"
              : "out",
        frame:
          item.clip.effect === "glide"
            ? item.clip.duration
            : edge === "left"
              ? item.clip.from
              : Math.max(0, item.clip.to - 1),
      });
    },
    [onBeginTrim, onSelectClip, onTrimPreviewChange],
  );

  const moveTrim = useCallback(
    (e: React.PointerEvent<HTMLButtonElement>) => {
      const state = trimRef.current;
      if (!state || !e.currentTarget.hasPointerCapture(e.pointerId)) return;
      const deltaFrames = Math.round(
        (e.clientX - state.startX) / pxPerFrameRef.current,
      );
      if (state.effect === "glide") {
        const nextDuration = Math.max(
          5,
          Math.min(
            600,
            state.origDuration +
              (state.edge === "right" ? deltaFrames : -deltaFrames),
          ),
        );
        onUpdateClip(state.clipId, { duration: nextDuration }, false);
        onTrimPreviewChange({
          clipId: state.clipId,
          mediaId: state.mediaId,
          edge: "bloom",
          frame: nextDuration,
        });
      } else if (state.edge === "left") {
        const nextFrom = Math.max(
          0,
          Math.min(state.origTo - 1, state.origFrom + deltaFrames),
        );
        onUpdateClip(state.clipId, { from: nextFrom }, false);
        onTrimPreviewChange({
          clipId: state.clipId,
          mediaId: state.mediaId,
          edge: "in",
          frame: nextFrom,
        });
      } else {
        const nextTo = Math.max(
          state.origFrom + 1,
          Math.min(state.maxFrames, state.origTo + deltaFrames),
        );
        onUpdateClip(state.clipId, { to: nextTo }, false);
        onTrimPreviewChange({
          clipId: state.clipId,
          mediaId: state.mediaId,
          edge: "out",
          frame: Math.max(0, nextTo - 1),
        });
      }
    },
    [onUpdateClip, onTrimPreviewChange],
  );

  const endTrim = useCallback(
    (e: React.PointerEvent<HTMLButtonElement>) => {
      const state = trimRef.current;
      if (!state) return;
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
      trimRef.current = null;
      onTrimPreviewChange(null);
    },
    [onTrimPreviewChange],
  );

  const handleSelectAndScrub = useCallback(
    (id: string, clientX: number) => {
      onSelectClip(id);
      onPlayheadChange(clientXToFrame(clientX));
    },
    [onSelectClip, onPlayheadChange, clientXToFrame],
  );

  const handleToggleSeam = useCallback(
    (clipId: string, keepKeys: boolean) => {
      onUpdateClip(clipId, { keepKeys });
    },
    [onUpdateClip],
  );

  const fitToView = () => {
    const containerW = scrollRef.current?.clientWidth ?? 800;
    const availableW = Math.max(300, containerW - 96);
    if (plan.totalFrames <= 0) return;
    const ideal = Math.max(1, Math.min(14, availableW / plan.totalFrames));
    setPxPerFrame(Number(ideal.toFixed(2)));
  };

  return (
    <section className="nle-panel nle-timeline" aria-label="Sequence timeline">
      <div className="nle-timeline-toolbar">
        <div className="nle-tl-tools">
          <button
            type="button"
            className="nle-btn nle-btn-xs"
            disabled={!canSplit}
            onClick={onSplitAtPlayhead}
            title="Split clip at playhead (S)"
          >
            <SplitIcon size={14} />
            <span>Split</span>
          </button>
          <button
            type="button"
            className="nle-btn nle-btn-xs"
            disabled={!canInsertBloom}
            onClick={onInsertBloomAtPlayhead}
            title="Insert a 60-frame bloom at the playhead delta frame (B)"
          >
            <BloomIcon size={14} />
            <span>Bloom Here</span>
          </button>
          <button
            type="button"
            className="nle-btn nle-btn-xs"
            disabled={!canClearGlitch}
            onClick={onClearGlitchAtPlayhead}
            title="Clear artifacting starting at the playhead with a smooth fade (C). Adjust fade or switch to hard snap in Inspector."
          >
            <span>Clear Here</span>
          </button>
          <button
            type="button"
            className={`nle-btn nle-btn-xs${bloomSyncTime ? " nle-btn-accent-subtle" : ""}`}
            aria-pressed={bloomSyncTime}
            onClick={onToggleBloomSyncTime}
            title={
              bloomSyncTime
                ? "Real-Time Bloom ON: skips bloomed frames in the next clip so playback does not jump back in time"
                : "Real-Time Bloom OFF: inserts bloom frames without skipping time in the next clip"
            }
          >
            <span>{bloomSyncTime ? "Sync: Real-Time" : "Sync: Insert"}</span>
          </button>
          <button
            type="button"
            className="nle-btn nle-btn-xs"
            disabled={!selectedClipId}
            onClick={onDuplicateSelected}
            title="Duplicate selected clip"
          >
            <DuplicateIcon size={14} />
            <span className="nle-hide-sm">Duplicate</span>
          </button>
          <button
            type="button"
            className="nle-btn nle-btn-xs"
            disabled={!selectedClipId}
            onClick={onDeleteSelected}
            title="Delete selected clip (Backspace)"
          >
            <TrashIcon size={14} />
            <span className="nle-hide-sm">Delete</span>
          </button>
        </div>

        <div className="nle-tl-summary nle-mono">
          <span>{plan.totalFrames} frames</span>
          <span>{formatSeconds(plan.totalDurationSec)}</span>
        </div>

        <div className="nle-tl-zoom">
          <button
            type="button"
            className="nle-icon-btn"
            onClick={() =>
              setPxPerFrame((z) => Math.max(1, Number((z * 0.75).toFixed(2))))
            }
            aria-label="Zoom out timeline"
          >
            <ZoomOutIcon size={14} />
          </button>
          <label className="nle-zoom-slider-wrap">
            <span className="sr-only">Timeline zoom</span>
            <input
              type="range"
              min={1}
              max={16}
              step={0.5}
              value={pxPerFrame}
              onChange={(e) => setPxPerFrame(e.target.valueAsNumber)}
              className="nle-range nle-range-compact"
            />
          </label>
          <button
            type="button"
            className="nle-icon-btn"
            onClick={() =>
              setPxPerFrame((z) => Math.min(16, Number((z * 1.35).toFixed(2))))
            }
            aria-label="Zoom in timeline"
          >
            <ZoomInIcon size={14} />
          </button>
          <button
            type="button"
            className="nle-btn nle-btn-xs"
            onClick={fitToView}
            disabled={plan.totalFrames === 0}
          >
            Fit
          </button>
        </div>
      </div>

      <div className="nle-timeline-scroll" ref={scrollRef}>
        <div className="nle-timeline-grid">
          <div className="nle-track-headers" aria-hidden="true">
            <div className="nle-track-header nle-ruler-corner nle-mono">TC</div>
            <div className="nle-track-header nle-v1-header">
              <span className="nle-track-badge">V1</span>
              <span className="nle-track-sub">Video</span>
            </div>
            <div className="nle-track-header nle-pkt-header">
              <span className="nle-track-badge nle-track-badge-muted">PKT</span>
              <span className="nle-track-sub">H.264</span>
            </div>
          </div>

          <div
            className="nle-tracks-stage"
            ref={trackAreaRef}
            style={{ width: `${trackWidth}px` }}
            onDragOver={(e) => {
              if (
                e.dataTransfer.types.includes("application/x-supermosh-media") ||
                e.dataTransfer.types.includes("application/x-supermosh-clip")
              ) {
                e.preventDefault();
              }
            }}
            onDrop={(e) => {
              e.preventDefault();
              const mediaId = e.dataTransfer.getData(
                "application/x-supermosh-media",
              );
              if (mediaId) {
                onDropMedia(mediaId, dragOverIndex ?? undefined);
              }
              setDragOverIndex(null);
              setDraggingClipIndex(null);
            }}
          >
            {/* Interactive Ruler Hitbox */}
            <div
              className="nle-ruler"
              role="slider"
              tabIndex={0}
              aria-label="Timeline playhead"
              aria-valuemin={0}
              aria-valuemax={Math.max(0, plan.totalFrames - 1)}
              aria-valuenow={playheadFrame}
              onPointerDown={handleRulerPointerDown}
              onPointerMove={handleRulerPointerMove}
              onKeyDown={(e) => {
                if (e.key === "ArrowRight") {
                  e.preventDefault();
                  onPlayheadChange(
                    Math.min(
                      Math.max(0, plan.totalFrames - 1),
                      playheadFrame + (e.shiftKey ? 10 : 1),
                    ),
                  );
                } else if (e.key === "ArrowLeft") {
                  e.preventDefault();
                  onPlayheadChange(
                    Math.max(0, playheadFrame - (e.shiftKey ? 10 : 1)),
                  );
                }
              }}
            />

            <TimelineTracks
              plan={plan}
              pxPerFrame={pxPerFrame}
              contentFrames={contentFrames}
              selectedClipId={selectedClipId}
              dragOverIndex={dragOverIndex}
              draggingClipIndex={draggingClipIndex}
              onSetDragOverIndex={setDragOverIndex}
              onSetDraggingClipIndex={setDraggingClipIndex}
              onSelectAndScrub={handleSelectAndScrub}
              onToggleSeam={handleToggleSeam}
              onInsertBloomCut={onInsertBloomCut}
              onStartTrim={startTrim}
              onMoveTrim={moveTrim}
              onEndTrim={endTrim}
              onReorderClips={onReorderClips}
              onDropMedia={onDropMedia}
            />

            {/* GPU-composited Playhead (zero layout reflow on playback!) */}
            <div
              className="nle-playhead"
              style={{
                transform: `translate3d(${playheadFrame * pxPerFrame - 1}px, 0, 0)`,
              }}
              aria-hidden="true"
            >
              <div className="nle-playhead-head" />
              <div className="nle-playhead-line" />
            </div>
          </div>
        </div>
      </div>
    </section>
  );
};
