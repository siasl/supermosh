import { useEffect, useMemo, useRef, useState } from "react";

import {
  buildPrevKeyIndex,
  findNearestDeltaFrame,
  formatTimecode,
} from "./engine";
import {
  BloomIcon,
  LoopIcon,
  PauseIcon,
  PlayIcon,
  PlusIcon,
  SkipEndIcon,
  SkipStartIcon,
  StepBackIcon,
  StepForwardIcon,
} from "./Icons";
import {
  type DecodableStream,
  LiveMoshDecoder,
  parseAvccNalTypes,
} from "./liveDecoder";
import { areDescriptionsEqual } from "./packetSlab";
import type {
  MediaItem,
  MonitorMode,
  SequencePlan,
  TrimPreview,
} from "./types";

type MonitorProps = {
  mode: MonitorMode;
  onModeChange: (mode: MonitorMode) => void;
  plan: SequencePlan;
  decoderConfig: VideoDecoderConfig | null;
  playheadFrame: number;
  onPlayheadChange: (frame: number) => void;
  sourceMedia: MediaItem | null;
  medias: MediaItem[];
  trimPreview: TrimPreview | null;
  projectWidth: number;
  projectHeight: number;
  onInsertSourceClip: (
    mediaId: string,
    from: number,
    to: number,
    effect: "copy" | "glide",
  ) => void;
};

let sourceStreamVersionCounter = 100_000;

const buildMediaDecodableStream = (media: MediaItem): DecodableStream => {
  const pkts = media.pkts;
  const prevKeyIndex = buildPrevKeyIndex(pkts);
  const version = sourceStreamVersionCounter++;
  return {
    version,
    length: pkts.length,
    prevKeyIndex,
    getChunk: (i: number) => {
      const pkt = pkts[i];
      if (!pkt) return null;
      return new EncodedVideoChunk({
        type: pkt.type,
        timestamp: i * 1000,
        duration: Math.max(1, Math.round(pkt.duration * 1_000_000)),
        data: pkt.data,
      });
    },
    getDebugInfo: (i: number) => {
      const pkt = pkts[i];
      if (!pkt) return null;
      return {
        index: i,
        clipName: media.name,
        sourceFrame: i,
        type: pkt.type,
        byteLength: pkt.data.byteLength,
        nalTypes: parseAvccNalTypes(pkt.data),
      };
    },
  };
};

export const Monitor = ({
  mode,
  onModeChange,
  plan,
  decoderConfig,
  playheadFrame,
  onPlayheadChange,
  sourceMedia,
  medias,
  trimPreview,
  projectWidth,
  projectHeight,
  onInsertSourceClip,
}: MonitorProps) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const decoderRef = useRef<LiveMoshDecoder | null>(null);

  const [isPlaying, setIsPlaying] = useState(false);
  const [loop, setLoop] = useState(true);
  const [decodeWarning, setDecodeWarning] = useState("");

  // Source monitor state
  const [sourceFrame, setSourceFrame] = useState(0);
  const [sourceIn, setSourceIn] = useState(0);
  const [sourceOut, setSourceOut] = useState(60);

  // Build O(1) DecodableStream for Program (strict monotonic timestamps, clean preroll & fade overlays)
  const programStream = useMemo<DecodableStream>(() => {
    const packets = plan.packets;
    const clipById = new Map(plan.clips.map((cl) => [cl.clip.id, cl]));
    const mediaById = new Map(plan.clips.map((cl) => [cl.media.id, cl.media]));
    const projectDesc = decoderConfig?.description;
    return {
      version: plan.version,
      length: packets.length,
      prevKeyIndex: plan.prevKeyIndex,
      getChunk: (i: number, timestampUs?: number) => {
        const ref = packets[i];
        if (!ref) return null;
        return new EncodedVideoChunk({
          type: ref.keptKeyframe ? "key" : "delta",
          timestamp: timestampUs ?? i * 1000,
          duration: Math.max(1, Math.round(ref.outputDuration * 1_000_000)),
          data: ref.pkt.data,
        });
      },
      getEpochPreroll: (epochStartIdx: number) => {
        const ref = packets[epochStartIdx];
        if (!ref || !ref.cleanResetPreroll || ref.sourceFrame <= 0) return null;
        const media = mediaById.get(ref.mediaId);
        if (!media || media.pkts.length === 0) return null;
        return {
          mediaId: media.id,
          prerollCount: ref.sourceFrame,
          getPrerollChunk: (p: number, timestampUs: number) => {
            const pkt = media.pkts[p];
            if (!pkt) return null;
            return new EncodedVideoChunk({
              type: pkt.type,
              timestamp: timestampUs,
              duration: Math.max(1, Math.round(pkt.duration * 1_000_000)),
              data: pkt.data,
            });
          },
        };
      },
      getFadeOverlay: (i: number) => {
        const ref = packets[i];
        if (!ref) return null;
        const hasComposite =
          ref.moshAlpha !== undefined ||
          (ref.cleanFadeAlpha !== undefined &&
            ref.cleanFadeAlpha > 0 &&
            ref.cleanFadeAlpha < 1);
        if (!hasComposite) return null;
        const media = mediaById.get(ref.mediaId);
        const cfg = media?.decoderConfig ?? decoderConfig;
        if (!media || media.pkts.length === 0 || !cfg) return null;
        const moshAlpha =
          ref.moshAlpha !== undefined
            ? ref.moshAlpha
            : 1 - (ref.cleanFadeAlpha ?? 0);
        return {
          alpha: 1 - moshAlpha,
          moshAlpha,
          blendMode: ref.blendMode ?? "source-over",
          mediaId: media.id,
          sourceFrame: ref.sourceFrame,
          totalMediaFrames: media.pkts.length,
          config: cfg,
          getCleanChunk: (srcIdx: number, timestampUs: number) => {
            const pkt = media.pkts[srcIdx];
            if (!pkt) return null;
            return new EncodedVideoChunk({
              type: pkt.type,
              timestamp: timestampUs,
              duration: Math.max(1, Math.round(pkt.duration * 1_000_000)),
              data: pkt.data,
            });
          },
        };
      },
      getDebugInfo: (i: number) => {
        const ref = packets[i];
        if (!ref) return null;
        const layout = clipById.get(ref.clipId);
        return {
          index: i,
          clipId: ref.clipId,
          clipName: layout?.media.name,
          clipEffect: layout?.clip.effect,
          clipKeepKeys: layout?.clip.keepKeys,
          sourceFrame: ref.sourceFrame,
          type: ref.keptKeyframe ? "key" : "delta",
          byteLength: ref.pkt.data.byteLength,
          nalTypes: parseAvccNalTypes(ref.pkt.data),
          configMatchesProject:
            projectDesc && layout?.media.decoderConfig?.description
              ? areDescriptionsEqual(
                  projectDesc,
                  layout.media.decoderConfig.description,
                )
              : undefined,
        };
      },
    };
  }, [plan, decoderConfig]);

  // Build O(1) DecodableStream for Source clip scrubbing
  const sourceStream = useMemo<DecodableStream | null>(() => {
    if (!sourceMedia || sourceMedia.pkts.length === 0) return null;
    return buildMediaDecodableStream(sourceMedia);
  }, [sourceMedia?.id, sourceMedia?.name, sourceMedia?.pkts]);

  // Memoized DecodableStream for live Final Cut Pro-style trim edge preview
  const trimMedia = useMemo(
    () =>
      trimPreview
        ? medias.find((m) => m.id === trimPreview.mediaId) ?? null
        : null,
    [medias, trimPreview?.mediaId],
  );

  const trimMediaStream = useMemo<DecodableStream | null>(() => {
    if (!trimMedia || trimMedia.pkts.length === 0) return null;
    return buildMediaDecodableStream(trimMedia);
  }, [trimMedia?.id, trimMedia?.name, trimMedia?.pkts]);

  const trimBloomLayout = useMemo(
    () =>
      trimPreview && trimPreview.edge === "bloom"
        ? plan.clips.find((cl) => cl.clip.id === trimPreview.clipId) ?? null
        : null,
    [plan.clips, trimPreview?.clipId, trimPreview?.edge],
  );

  // Pause playback automatically when user starts trimming an edge
  useEffect(() => {
    if (trimPreview && isPlaying) {
      setIsPlaying(false);
    }
  }, [trimPreview, isPlaying]);

  // Reset source marks when switching source clip
  useEffect(() => {
    if (!sourceMedia) return;
    setSourceFrame(0);
    setSourceIn(0);
    setSourceOut(Math.max(1, sourceMedia.pkts.length));
    setIsPlaying(false);
  }, [sourceMedia?.id, sourceMedia?.pkts.length]);

  useEffect(() => {
    setIsPlaying(false);
    setDecodeWarning("");
  }, [mode]);

  // Initialize LiveMoshDecoder once per mounted canvas
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const instance = new LiveMoshDecoder(canvas, (msg) => {
      setDecodeWarning(msg);
    });
    decoderRef.current = instance;
    return () => {
      instance.dispose();
      decoderRef.current = null;
    };
  }, []);

  // Decode current frame when paused/scrubbing or live-previewing a trim handle
  useEffect(() => {
    const dec = decoderRef.current;
    if (!dec) return;

    // Live trim preview takes priority while dragging a clip's In/Out/Bloom handle
    if (trimPreview) {
      if (trimPreview.edge === "bloom") {
        if (decoderConfig && programStream.length > 0 && trimBloomLayout) {
          const target = Math.max(
            0,
            Math.min(programStream.length - 1, trimBloomLayout.endFrame - 1),
          );
          setDecodeWarning("");
          dec.requestFrame(programStream, decoderConfig, target, false);
        }
        return;
      }
      if (trimMediaStream && trimMedia?.decoderConfig) {
        const target = Math.max(
          0,
          Math.min(trimMediaStream.length - 1, trimPreview.frame),
        );
        setDecodeWarning("");
        dec.requestFrame(
          trimMediaStream,
          trimMedia.decoderConfig,
          target,
          false,
        );
      }
      return;
    }

    if (isPlaying) return;

    if (mode === "program") {
      if (!decoderConfig || programStream.length === 0) return;
      setDecodeWarning("");
      dec.requestFrame(programStream, decoderConfig, playheadFrame, false);
    } else if (
      mode === "source" &&
      sourceStream &&
      sourceMedia?.decoderConfig
    ) {
      setDecodeWarning("");
      dec.requestFrame(
        sourceStream,
        sourceMedia.decoderConfig,
        sourceFrame,
        false,
      );
    }
  }, [
    trimPreview,
    trimMediaStream,
    trimMedia?.decoderConfig,
    trimBloomLayout,
    mode,
    decoderConfig,
    programStream,
    playheadFrame,
    sourceStream,
    sourceMedia?.decoderConfig,
    sourceFrame,
    isPlaying,
  ]);

  // Timestamp-accurate requestAnimationFrame playback loop driving LiveMoshDecoder directly
  const playheadRef = useRef(playheadFrame);
  playheadRef.current = playheadFrame;
  const sourceFrameRef = useRef(sourceFrame);
  sourceFrameRef.current = sourceFrame;

  useEffect(() => {
    if (!isPlaying) return;
    const dec = decoderRef.current;

    if (mode === "program") {
      if (plan.totalFrames === 0 || !decoderConfig) {
        setIsPlaying(false);
        return;
      }
      const startFrame = Math.max(
        0,
        Math.min(plan.totalFrames - 1, playheadRef.current),
      );
      const startOffsetSec = plan.packets[startFrame]?.outputTimestamp ?? 0;
      const totalDur = Math.max(0.033, plan.totalDurationSec);

      // Kick off initial frame decode immediately before first rAF
      if (dec) {
        dec.requestFrame(programStream, decoderConfig, startFrame, true);
      }

      let rafId = 0;
      let lastNow = performance.now();
      let elapsedSec = startOffsetSec;
      let lastIdx = startFrame;

      const tick = (now: number) => {
        const dt = Math.min(0.1, Math.max(0, (now - lastNow) / 1000));
        lastNow = now;

        // Backpressure: hold playback clock while GPU catches up from a deep keyframe burst
        if (!dec?.isCatchingUp()) {
          elapsedSec += dt;
        }

        if (elapsedSec >= totalDur) {
          if (loop) {
            elapsedSec = elapsedSec % totalDur;
          } else {
            const endIdx = plan.totalFrames - 1;
            dec?.requestFrame(programStream, decoderConfig, endIdx, true);
            onPlayheadChange(endIdx);
            setIsPlaying(false);
            return;
          }
        }

        // Binary search packet index for exact stretch/bloom timing
        let lo = 0;
        let hi = plan.packets.length - 1;
        while (lo < hi) {
          const mid = (lo + hi + 1) >> 1;
          if (plan.packets[mid].outputTimestamp <= elapsedSec + 0.002) {
            lo = mid;
          } else {
            hi = mid - 1;
          }
        }

        if (lo !== lastIdx) {
          lastIdx = lo;
          dec?.requestFrame(programStream, decoderConfig, lo, true);
          onPlayheadChange(lo);
        }
        rafId = requestAnimationFrame(tick);
      };

      rafId = requestAnimationFrame(tick);
      return () => cancelAnimationFrame(rafId);
    }

    if (
      mode === "source" &&
      sourceMedia &&
      sourceStream &&
      sourceMedia.decoderConfig &&
      sourceMedia.pkts.length > 0
    ) {
      const pkts = sourceMedia.pkts;
      const srcConfig = sourceMedia.decoderConfig;
      const startIdx = Math.max(
        0,
        Math.min(pkts.length - 1, sourceFrameRef.current),
      );
      const baseTs = pkts[0]?.timestamp ?? 0;
      const startOffsetSec = (pkts[startIdx]?.timestamp ?? baseTs) - baseTs;
      const totalDur = Math.max(0.033, sourceMedia.durationSec);

      if (dec) {
        dec.requestFrame(sourceStream, srcConfig, startIdx, true);
      }

      let rafId = 0;
      let lastNow = performance.now();
      let elapsedSec = startOffsetSec;
      let lastIdx = startIdx;

      const tick = (now: number) => {
        const dt = Math.min(0.1, Math.max(0, (now - lastNow) / 1000));
        lastNow = now;

        if (!dec?.isCatchingUp()) {
          elapsedSec += dt;
        }

        if (elapsedSec >= totalDur) {
          if (loop) {
            elapsedSec = elapsedSec % totalDur;
          } else {
            const endIdx = pkts.length - 1;
            dec?.requestFrame(sourceStream, srcConfig, endIdx, true);
            setSourceFrame(endIdx);
            setIsPlaying(false);
            return;
          }
        }

        const targetTs = baseTs + elapsedSec;
        let lo = 0;
        let hi = pkts.length - 1;
        while (lo < hi) {
          const mid = (lo + hi + 1) >> 1;
          if (pkts[mid].timestamp <= targetTs + 0.002) {
            lo = mid;
          } else {
            hi = mid - 1;
          }
        }

        if (lo !== lastIdx) {
          lastIdx = lo;
          dec?.requestFrame(sourceStream, srcConfig, lo, true);
          setSourceFrame(lo);
        }
        rafId = requestAnimationFrame(tick);
      };

      rafId = requestAnimationFrame(tick);
      return () => cancelAnimationFrame(rafId);
    }
  }, [
    isPlaying,
    mode,
    plan,
    programStream,
    decoderConfig,
    loop,
    sourceMedia,
    sourceStream,
    onPlayheadChange,
  ]);

  // Listen for Spacebar play/pause
  useEffect(() => {
    const onTogglePlay = () => {
      if (mode === "program" && plan.totalFrames === 0) return;
      if (mode === "source" && (!sourceMedia || sourceMedia.pkts.length === 0))
        return;
      setIsPlaying((prev) => {
        if (!prev) {
          if (mode === "program" && playheadRef.current >= plan.totalFrames - 1) {
            playheadRef.current = 0;
            onPlayheadChange(0);
          } else if (
            mode === "source" &&
            sourceMedia &&
            sourceFrameRef.current >= sourceMedia.pkts.length - 1
          ) {
            sourceFrameRef.current = 0;
            setSourceFrame(0);
          }
        }
        return !prev;
      });
    };
    window.addEventListener("supermosh:toggle-play", onTogglePlay);
    return () =>
      window.removeEventListener("supermosh:toggle-play", onTogglePlay);
  }, [mode, plan.totalFrames, sourceMedia, onPlayheadChange]);

  const togglePlay = () => {
    if (mode === "program" && plan.totalFrames === 0) return;
    if (mode === "source" && (!sourceMedia || sourceMedia.pkts.length === 0))
      return;
    if (!isPlaying) {
      if (mode === "program" && playheadFrame >= plan.totalFrames - 1) {
        playheadRef.current = 0;
        onPlayheadChange(0);
      } else if (
        mode === "source" &&
        sourceMedia &&
        sourceFrame >= sourceMedia.pkts.length - 1
      ) {
        sourceFrameRef.current = 0;
        setSourceFrame(0);
      }
    }
    setIsPlaying((p) => !p);
  };

  const stepFrame = (delta: number) => {
    setIsPlaying(false);
    if (mode === "program") {
      if (plan.totalFrames === 0) return;
      onPlayheadChange(
        Math.max(0, Math.min(plan.totalFrames - 1, playheadFrame + delta)),
      );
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

  const activePacket =
    plan.packets[
      Math.max(0, Math.min(playheadFrame, Math.max(0, plan.packets.length - 1)))
    ] ?? null;

  const displayFps =
    trimPreview && trimPreview.edge !== "bloom" && trimMedia
      ? trimMedia.fps
      : mode === "source" && sourceMedia
        ? sourceMedia.fps
        : plan.fps;
  const displayFrame = trimPreview
    ? trimPreview.edge === "bloom"
      ? Math.max(0, (trimBloomLayout?.endFrame ?? 1) - 1)
      : trimPreview.frame
    : mode === "source"
      ? sourceFrame
      : playheadFrame;
  const displayTotal =
    trimPreview && trimPreview.edge !== "bloom" && trimMedia
      ? trimMedia.pkts.length
      : mode === "source"
        ? sourceMedia?.pkts.length ?? 0
        : plan.totalFrames;

  const currentPacketType = trimPreview
    ? trimPreview.edge === "bloom"
      ? "delta"
      : trimMedia?.pkts[trimPreview.frame]?.type ?? null
    : mode === "source"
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

  const showCanvas =
    Boolean(trimPreview && (trimMediaStream || (trimBloomLayout && decoderConfig))) ||
    (mode === "program" && plan.totalFrames > 0 && Boolean(decoderConfig)) ||
    (mode === "source" &&
      Boolean(sourceMedia) &&
      (sourceMedia?.pkts.length ?? 0) > 0);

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
          {trimPreview ? (
            <span
              className="nle-status-pill nle-status-info nle-mono"
              title="Live trim edge preview (releases back to playhead)"
            >
              {trimPreview.edge === "in"
                ? `TRIM IN · f${trimPreview.frame}`
                : trimPreview.edge === "out"
                  ? `TRIM OUT · f${trimPreview.frame}`
                  : `TRIM BLOOM · ${trimPreview.frame}f`}
            </span>
          ) : (
            <span
              className="nle-count-tag nle-mono"
              title="Active sequence frame dimensions"
            >
              {projectHeight > projectWidth
                ? `Vertical ${projectWidth}x${projectHeight}`
                : projectHeight === projectWidth
                  ? `Square ${projectWidth}x${projectHeight}`
                  : `${projectWidth}x${projectHeight}`}
            </span>
          )}
          {!trimPreview && mode === "program" && plan.totalFrames > 0 && (
            <span
              className="nle-status-pill nle-status-ok"
              title="Real-time WebCodecs hardware H.264 decoder active"
            >
              Live Mosh
            </span>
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

      <div
        className="nle-viewport"
        data-orientation={
          projectHeight > projectWidth
            ? "portrait"
            : projectHeight === projectWidth
              ? "square"
              : "landscape"
        }
      >
        {decodeWarning && (
          <div className="nle-viewport-error" role="status">
            <span>Decoder recovered: {decodeWarning}</span>
          </div>
        )}

        <div className="nle-stage">
          <canvas
            ref={canvasRef}
            width={projectWidth}
            height={projectHeight}
            className="nle-video"
            data-orientation={
              projectHeight > projectWidth
                ? "portrait"
                : projectHeight === projectWidth
                  ? "square"
                  : "landscape"
            }
            style={{
              aspectRatio: `${projectWidth} / ${projectHeight}`,
              display: showCanvas ? "block" : "none",
            }}
          />
        </div>

        {!showCanvas && mode === "program" && (
          <div className="nle-empty-state">
            <p className="nle-empty-title">Timeline is empty</p>
            <p className="nle-empty-desc">
              Import footage in the Media Bin and click + or drag a clip onto
              track V1 below. Datamosh preview renders live in hardware as you
              edit.
            </p>
          </div>
        )}

        {!showCanvas && mode === "source" && (
          <div className="nle-empty-state">
            <p className="nle-empty-title">No source clip selected</p>
            <p className="nle-empty-desc">
              Click any ready clip in the Media Bin to scrub frames, mark In and
              Out points, or insert a bloom frame directly.
            </p>
          </div>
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
                  setSourceOut(
                    Math.min(sourceMedia.pkts.length, sourceFrame + 1),
                  );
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
          <span className="nle-tc">
            {formatTimecode(displayFrame, displayFps)}
          </span>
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
