import { useEffect, useRef, useState } from "react";

import { findNearestDeltaFrame, formatTimecode } from "./engine";
import {
  BloomIcon,
  LoopIcon,
  PauseIcon,
  PlayIcon,
  PlusIcon,
  RenderIcon,
  SkipEndIcon,
  SkipStartIcon,
  StepBackIcon,
  StepForwardIcon,
} from "./Icons";
import { MediaItem, MonitorMode, SequencePlan } from "./types";

type MonitorProps = {
  mode: MonitorMode;
  onModeChange: (mode: MonitorMode) => void;
  plan: SequencePlan;
  medias: MediaItem[];
  playheadFrame: number;
  onPlayheadChange: (frame: number) => void;
  renderedUrl: string;
  isRenderStale: boolean;
  isRendering: boolean;
  renderProgress: number;
  renderError: string;
  onRender: () => void;
  sourceMedia: MediaItem | null;
  projectWidth: number;
  projectHeight: number;
  onInsertSourceClip: (
    mediaId: string,
    from: number,
    to: number,
    effect: "copy" | "glide",
  ) => void;
};

export const Monitor = ({
  mode,
  onModeChange,
  plan,
  medias,
  playheadFrame,
  onPlayheadChange,
  renderedUrl,
  isRenderStale,
  isRendering,
  renderProgress,
  renderError,
  onRender,
  sourceMedia,
  projectWidth,
  projectHeight,
  onInsertSourceClip,
}: MonitorProps) => {
  const programVideoRef = useRef<HTMLVideoElement | null>(null);
  const roughVideoRef = useRef<HTMLVideoElement | null>(null);
  const sourceVideoRef = useRef<HTMLVideoElement | null>(null);

  const [isPlaying, setIsPlaying] = useState(false);
  const [loop, setLoop] = useState(true);

  // Source monitor in/out marks
  const [sourceFrame, setSourceFrame] = useState(0);
  const [sourceIn, setSourceIn] = useState(0);
  const [sourceOut, setSourceOut] = useState(60);

  // Reset source marks when switching source clip
  useEffect(() => {
    if (!sourceMedia) return;
    setSourceFrame(0);
    setSourceIn(0);
    setSourceOut(Math.max(1, sourceMedia.pkts.length));
    setIsPlaying(false);
  }, [sourceMedia?.id, sourceMedia?.pkts.length]);

  // Stop playback when switching monitor modes or rendering
  useEffect(() => {
    setIsPlaying(false);
  }, [mode, isRendering]);

  const activePacket =
    plan.packets[
      Math.max(0, Math.min(playheadFrame, Math.max(0, plan.packets.length - 1)))
    ] ?? null;

  const roughMedia = activePacket
    ? medias.find((m) => m.id === activePacket.mediaId) ?? null
    : null;

  const useRenderedVideo = Boolean(renderedUrl) && !isRenderStale;

  // Sync rendered video element to playhead when paused / scrubbed
  useEffect(() => {
    if (mode !== "program" || !useRenderedVideo) return;
    const vid = programVideoRef.current;
    if (!vid || isPlaying) return;
    const targetTime = activePacket?.outputTimestamp ?? 0;
    if (Math.abs(vid.currentTime - targetTime) > 0.012) {
      vid.currentTime = targetTime;
    }
  }, [mode, useRenderedVideo, playheadFrame, activePacket?.outputTimestamp, isPlaying]);

  // Sync rough-cut preview video element to active source frame
  useEffect(() => {
    if (mode !== "program" || useRenderedVideo) return;
    const vid = roughVideoRef.current;
    if (!vid || !activePacket || !roughMedia) return;
    const targetTime = activePacket.pkt.timestamp;
    if (isFinite(targetTime) && Math.abs(vid.currentTime - targetTime) > 0.015) {
      vid.currentTime = targetTime;
    }
  }, [mode, useRenderedVideo, activePacket, roughMedia]);

  // Sync source monitor video element to sourceFrame
  useEffect(() => {
    if (mode !== "source" || !sourceMedia) return;
    const vid = sourceVideoRef.current;
    if (!vid || isPlaying) return;
    const pkt = sourceMedia.pkts[sourceFrame];
    if (pkt && Math.abs(vid.currentTime - pkt.timestamp) > 0.012) {
      vid.currentTime = pkt.timestamp;
    }
  }, [mode, sourceMedia, sourceFrame, isPlaying]);

  // Playback loop for rendered program, rough-cut program, and source monitor
  useEffect(() => {
    if (!isPlaying) return;

    if (mode === "program" && useRenderedVideo) {
      const vid = programVideoRef.current;
      if (!vid) return;
      vid.play().catch(() => setIsPlaying(false));
      let raf = 0;
      const tick = () => {
        if (!vid || vid.paused) return;
        const t = vid.currentTime;
        // Binary search or scan for closest packet by timestamp
        let lo = 0;
        let hi = plan.packets.length - 1;
        while (lo < hi) {
          const mid = (lo + hi + 1) >> 1;
          if (plan.packets[mid].outputTimestamp <= t + 0.004) {
            lo = mid;
          } else {
            hi = mid - 1;
          }
        }
        onPlayheadChange(lo);
        raf = requestAnimationFrame(tick);
      };
      raf = requestAnimationFrame(tick);
      return () => {
        cancelAnimationFrame(raf);
        vid.pause();
      };
    }

    if (mode === "program" && !useRenderedVideo) {
      if (plan.totalFrames === 0) {
        setIsPlaying(false);
        return;
      }
      const intervalMs = 1000 / Math.max(1, plan.fps);
      let current = playheadFrame;
      const id = window.setInterval(() => {
        current++;
        if (current >= plan.totalFrames) {
          if (loop) {
            current = 0;
          } else {
            setIsPlaying(false);
            return;
          }
        }
        onPlayheadChange(current);
      }, intervalMs);
      return () => window.clearInterval(id);
    }

    if (mode === "source" && sourceMedia) {
      const vid = sourceVideoRef.current;
      if (!vid) return;
      vid.play().catch(() => setIsPlaying(false));
      let raf = 0;
      const tick = () => {
        if (!vid || vid.paused) return;
        const t = vid.currentTime;
        let lo = 0;
        let hi = sourceMedia.pkts.length - 1;
        while (lo < hi) {
          const mid = (lo + hi + 1) >> 1;
          if (sourceMedia.pkts[mid].timestamp <= t + 0.004) {
            lo = mid;
          } else {
            hi = mid - 1;
          }
        }
        setSourceFrame(lo);
        raf = requestAnimationFrame(tick);
      };
      raf = requestAnimationFrame(tick);
      return () => {
        cancelAnimationFrame(raf);
        vid.pause();
      };
    }
  }, [
    isPlaying,
    mode,
    useRenderedVideo,
    plan.packets,
    plan.totalFrames,
    plan.fps,
    loop,
    sourceMedia,
  ]);

  // Listen for Spacebar play/pause from parent via custom event
  useEffect(() => {
    const onTogglePlay = () => {
      if (mode === "program" && plan.totalFrames === 0) return;
      if (mode === "source" && (!sourceMedia || sourceMedia.pkts.length === 0))
        return;
      setIsPlaying((prev) => !prev);
    };
    window.addEventListener("supermosh:toggle-play", onTogglePlay);
    return () =>
      window.removeEventListener("supermosh:toggle-play", onTogglePlay);
  }, [mode, plan.totalFrames, sourceMedia]);

  const togglePlay = () => {
    if (mode === "program" && plan.totalFrames === 0) return;
    if (mode === "source" && (!sourceMedia || sourceMedia.pkts.length === 0))
      return;
    if (!isPlaying) {
      if (mode === "program" && playheadFrame >= plan.totalFrames - 1) {
        onPlayheadChange(0);
      } else if (
        mode === "source" &&
        sourceMedia &&
        sourceFrame >= sourceMedia.pkts.length - 1
      ) {
        setSourceFrame(0);
      }
    }
    setIsPlaying((p) => !p);
  };

  const stepFrame = (delta: number) => {
    setIsPlaying(false);
    if (mode === "program") {
      if (plan.totalFrames === 0) return;
      const next = Math.max(
        0,
        Math.min(plan.totalFrames - 1, playheadFrame + delta),
      );
      onPlayheadChange(next);
    } else if (sourceMedia && sourceMedia.pkts.length > 0) {
      setSourceFrame((f) =>
        Math.max(0, Math.min(sourceMedia.pkts.length - 1, f + delta)),
      );
    }
  };

  const jumpStart = () => {
    setIsPlaying(false);
    if (mode === "program") onPlayheadChange(0);
    else setSourceFrame(0);
  };

  const jumpEnd = () => {
    setIsPlaying(false);
    if (mode === "program")
      onPlayheadChange(Math.max(0, plan.totalFrames - 1));
    else if (sourceMedia)
      setSourceFrame(Math.max(0, sourceMedia.pkts.length - 1));
  };

  const displayFps =
    mode === "source" && sourceMedia ? sourceMedia.fps : plan.fps;
  const displayFrame = mode === "source" ? sourceFrame : playheadFrame;
  const displayTotal =
    mode === "source" ? sourceMedia?.pkts.length ?? 0 : plan.totalFrames;

  const currentPacketType =
    mode === "source"
      ? sourceMedia?.pkts[sourceFrame]?.type ?? null
      : activePacket
        ? activePacket.keptKeyframe
          ? "key"
          : "delta"
        : null;

  const sourceReady =
    sourceMedia &&
    sourceMedia.status === "ready" &&
    sourceMedia.width === projectWidth &&
    sourceMedia.height === projectHeight;

  return (
    <section className="nle-panel nle-monitor" aria-label="Video monitor">
      <div className="nle-panel-header nle-monitor-header">
        <div className="nle-seg-group" role="tablist" aria-label="Monitor mode">
          <button
            type="button"
            role="tab"
            aria-selected={mode === "program"}
            className={`nle-seg-btn${mode === "program" ? " is-active" : ""}`}
            onClick={() => onModeChange("program")}
          >
            Program
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === "source"}
            className={`nle-seg-btn${mode === "source" ? " is-active" : ""}`}
            onClick={() => onModeChange("source")}
          >
            Source{sourceMedia ? `: ${sourceMedia.name}` : ""}
          </button>
        </div>

        <div className="nle-monitor-status">
          {mode === "program" && plan.totalFrames > 0 && (
            <>
              {isRendering ? (
                <span className="nle-status-pill nle-status-info">
                  Remuxing {Math.round(renderProgress * 100)}%
                </span>
              ) : useRenderedVideo ? (
                <span className="nle-status-pill nle-status-ok">
                  Rendered Mosh
                </span>
              ) : (
                <button
                  type="button"
                  className="nle-btn nle-btn-xs nle-btn-primary"
                  onClick={onRender}
                >
                  <RenderIcon size={13} />
                  <span>Render Mosh Preview</span>
                </button>
              )}
            </>
          )}
          {currentPacketType && (
            <span
              className={`nle-pkt-tag ${
                currentPacketType === "key" ? "is-key" : "is-delta"
              }`}
              title={
                currentPacketType === "key"
                  ? "Keyframe (I-frame): resets the image"
                  : "Delta frame (P-frame): carries motion vectors"
              }
            >
              {currentPacketType === "key" ? "I-FRAME" : "P-FRAME"}
            </span>
          )}
        </div>
      </div>

      <div className="nle-viewport">
        {renderError && mode === "program" && (
          <div className="nle-viewport-error" role="alert">
            <span>Render error: {renderError}</span>
          </div>
        )}

        {mode === "program" ? (
          plan.totalFrames === 0 ? (
            <div className="nle-empty-state">
              <p className="nle-empty-title">Timeline is empty</p>
              <p className="nle-empty-desc">
                Import footage in the Media Bin and click + or drag a clip onto
                track V1 below to start editing.
              </p>
            </div>
          ) : useRenderedVideo ? (
            <video
              ref={programVideoRef}
              key={renderedUrl}
              src={renderedUrl}
              className="nle-video"
              style={{ aspectRatio: `${projectWidth} / ${projectHeight}` }}
              muted
              loop={loop}
              playsInline
              onEnded={() => {
                if (!loop) setIsPlaying(false);
              }}
            />
          ) : roughMedia ? (
            <div className="nle-rough-wrap">
              <video
                ref={roughVideoRef}
                key={roughMedia.url}
                src={roughMedia.url}
                className="nle-video"
                style={{ aspectRatio: `${projectWidth} / ${projectHeight}` }}
                muted
                playsInline
                preload="auto"
              />
              <div className="nle-rough-caption">
                Rough cut preview. Click Render Mosh to view real H.264 glitching.
              </div>
            </div>
          ) : null
        ) : !sourceMedia ? (
          <div className="nle-empty-state">
            <p className="nle-empty-title">No source clip selected</p>
            <p className="nle-empty-desc">
              Click any clip in the Media Bin to inspect its frames, mark In and
              Out points, or insert a bloom frame directly.
            </p>
          </div>
        ) : (
          <video
            ref={sourceVideoRef}
            key={sourceMedia.url}
            src={sourceMedia.url}
            className="nle-video"
            style={{ aspectRatio: `${projectWidth} / ${projectHeight}` }}
            muted
            loop={loop}
            playsInline
            preload="auto"
            onEnded={() => {
              if (!loop) setIsPlaying(false);
            }}
          />
        )}
      </div>

      {/* Source monitor scrubber & In/Out insert controls */}
      {mode === "source" && sourceMedia && sourceMedia.pkts.length > 0 && (
        <div className="nle-source-bar">
          <label className="nle-source-scrub-label">
            <span className="sr-only">Source frame scrubber</span>
            <input
              type="range"
              min={0}
              max={Math.max(0, sourceMedia.pkts.length - 1)}
              value={sourceFrame}
              onChange={(e) => {
                setIsPlaying(false);
                setSourceFrame(e.target.valueAsNumber);
              }}
              className="nle-range"
            />
          </label>
          <div className="nle-source-actions">
            <button
              type="button"
              className="nle-btn nle-btn-xs"
              onClick={() => {
                setSourceIn(sourceFrame);
                if (sourceOut <= sourceFrame) {
                  setSourceOut(Math.min(sourceMedia.pkts.length, sourceFrame + 1));
                }
              }}
            >
              Mark In ({sourceIn})
            </button>
            <button
              type="button"
              className="nle-btn nle-btn-xs"
              onClick={() => {
                const nextOut = Math.max(sourceIn + 1, sourceFrame + 1);
                setSourceOut(Math.min(sourceMedia.pkts.length, nextOut));
              }}
            >
              Mark Out ({sourceOut})
            </button>
            <button
              type="button"
              className="nle-btn nle-btn-xs nle-btn-accent-subtle"
              disabled={!sourceReady}
              onClick={() =>
                onInsertSourceClip(sourceMedia.id, sourceIn, sourceOut, "copy")
              }
            >
              <PlusIcon size={13} />
              <span>Insert Range</span>
            </button>
            <button
              type="button"
              className="nle-btn nle-btn-xs"
              disabled={!sourceReady}
              onClick={() => {
                const target =
                  sourceMedia.pkts[sourceFrame]?.type === "key"
                    ? findNearestDeltaFrame(sourceMedia.pkts, sourceFrame)
                    : sourceFrame;
                onInsertSourceClip(sourceMedia.id, target, target + 1, "glide");
              }}
              title="Insert a 60-frame bloom repeating the current delta frame"
            >
              <BloomIcon size={13} />
              <span>Insert Bloom</span>
            </button>
          </div>
        </div>
      )}

      {/* Transport bar */}
      <div className="nle-transport">
        <div className="nle-transport-time nle-mono">
          <span className="nle-tc">{formatTimecode(displayFrame, displayFps)}</span>
          <span className="nle-frame-counter">
            F {displayTotal > 0 ? displayFrame + 1 : 0} / {displayTotal}
          </span>
        </div>

        <div className="nle-transport-controls">
          <button
            type="button"
            className="nle-icon-btn"
            onClick={jumpStart}
            disabled={displayTotal === 0}
            aria-label="Jump to start"
            title="Jump to start (Home)"
          >
            <SkipStartIcon size={15} />
          </button>
          <button
            type="button"
            className="nle-icon-btn"
            onClick={() => stepFrame(-1)}
            disabled={displayTotal === 0}
            aria-label="Step back one frame"
            title="Previous frame (Left arrow)"
          >
            <StepBackIcon size={15} />
          </button>
          <button
            type="button"
            className="nle-icon-btn nle-play-btn"
            onClick={togglePlay}
            disabled={displayTotal === 0}
            aria-label={isPlaying ? "Pause" : "Play"}
            title="Play / Pause (Space)"
          >
            {isPlaying ? <PauseIcon size={16} /> : <PlayIcon size={16} />}
          </button>
          <button
            type="button"
            className="nle-icon-btn"
            onClick={() => stepFrame(1)}
            disabled={displayTotal === 0}
            aria-label="Step forward one frame"
            title="Next frame (Right arrow)"
          >
            <StepForwardIcon size={15} />
          </button>
          <button
            type="button"
            className="nle-icon-btn"
            onClick={jumpEnd}
            disabled={displayTotal === 0}
            aria-label="Jump to end"
            title="Jump to end (End)"
          >
            <SkipEndIcon size={15} />
          </button>
        </div>

        <div className="nle-transport-right">
          <button
            type="button"
            className={`nle-icon-btn${loop ? " is-toggled" : ""}`}
            onClick={() => setLoop((l) => !l)}
            aria-pressed={loop}
            aria-label="Toggle loop playback"
            title="Loop playback"
          >
            <LoopIcon size={15} />
          </button>
        </div>
      </div>
    </section>
  );
};
