import "./Studio.css";

import { VideoCodec } from "mediabunny";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";

import {
  bakeMoshVideo,
  buildSequencePlan,
  CancelledError,
  clampClipToMedia,
  findNearestDeltaFrame,
  remuxMoshToMp4,
  transcodeAndExtractMedia,
} from "./engine";
import { ExportModal } from "./ExportModal";
import {
  DownloadIcon,
  KeyboardIcon,
  RedoIcon,
  RenderIcon,
  SwapIcon,
  UndoIcon,
} from "./Icons";
import { Inspector } from "./Inspector";
import { MediaBin } from "./MediaBin";
import { Monitor } from "./Monitor";
import { ShortcutsModal } from "./ShortcutsModal";
import { Timeline } from "./Timeline";
import {
  MediaItem,
  MonitorMode,
  RESOLUTION_PRESETS,
  TimelineClip,
} from "./types";

const makeId = () =>
  `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

const MAX_HISTORY = 50;

export const Studio = () => {
  const [projectWidth, setProjectWidth] = useState(1280);
  const [projectHeight, setProjectHeight] = useState(720);

  const [medias, setMedias] = useState<MediaItem[]>([]);
  const [decoderConfig, setDecoderConfig] = useState<VideoDecoderConfig | null>(
    null,
  );
  const [clips, setClips] = useState<TimelineClip[]>([]);
  const [past, setPast] = useState<TimelineClip[][]>([]);
  const [future, setFuture] = useState<TimelineClip[][]>([]);

  const [selectedClipId, setSelectedClipId] = useState<string | null>(null);
  const [activeSourceMediaId, setActiveSourceMediaId] = useState<string | null>(
    null,
  );
  const [monitorMode, setMonitorMode] = useState<MonitorMode>("program");
  const [playheadFrame, setPlayheadFrame] = useState(0);

  // Mobile / tablet side-panel tab
  const [drawerTab, setDrawerTab] = useState<"media" | "inspector">("media");

  // Render & bake state
  const [renderedUrl, setRenderedUrl] = useState("");
  const [bakedUrl, setBakedUrl] = useState("");
  const [isRenderStale, setIsRenderStale] = useState(true);
  const [isRendering, setIsRendering] = useState(false);
  const [renderProgress, setRenderProgress] = useState(0);
  const [renderError, setRenderError] = useState("");
  const [isBaking, setIsBaking] = useState(false);
  const [bakeProgress, setBakeProgress] = useState(0);

  // Modals & drag state
  const [exportOpen, setExportOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [isDraggingFiles, setIsDraggingFiles] = useState(false);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const cancelledIdsRef = useRef<Set<string>>(new Set());

  const plan = useMemo(() => buildSequencePlan(clips, medias), [clips, medias]);

  // Keep playhead within valid frame bounds
  useEffect(() => {
    if (plan.totalFrames === 0 && playheadFrame !== 0) {
      setPlayheadFrame(0);
    } else if (plan.totalFrames > 0 && playheadFrame >= plan.totalFrames) {
      setPlayheadFrame(plan.totalFrames - 1);
    }
  }, [plan.totalFrames, playheadFrame]);

  // Mark render stale whenever clips change
  const markStale = useCallback(() => {
    setIsRenderStale(true);
    setBakedUrl((prev) => {
      if (prev) URL.revokeObjectURL(prev);
      return "";
    });
  }, []);

  const recordHistorySnapshot = useCallback(() => {
    setClips((current) => {
      setPast((h) => [...h.slice(-(MAX_HISTORY - 1)), current]);
      setFuture([]);
      return current;
    });
  }, []);

  const commitClips = useCallback(
    (
      updater: (prev: TimelineClip[]) => TimelineClip[],
      recordHistory = true,
    ) => {
      setClips((prev) => {
        const next = updater(prev);
        if (recordHistory) {
          setPast((h) => [...h.slice(-(MAX_HISTORY - 1)), prev]);
          setFuture([]);
        }
        return next;
      });
      markStale();
    },
    [markStale],
  );

  const undo = useCallback(() => {
    setPast((prevPast) => {
      if (prevPast.length === 0) return prevPast;
      const previous = prevPast[prevPast.length - 1];
      setClips((current) => {
        setFuture((f) => [current, ...f.slice(0, MAX_HISTORY - 1)]);
        return previous;
      });
      markStale();
      return prevPast.slice(0, -1);
    });
  }, [markStale]);

  const redo = useCallback(() => {
    setFuture((prevFuture) => {
      if (prevFuture.length === 0) return prevFuture;
      const next = prevFuture[0];
      setClips((current) => {
        setPast((p) => [...p.slice(-(MAX_HISTORY - 1)), current]);
        return next;
      });
      markStale();
      return prevFuture.slice(1);
    });
  }, [markStale]);

  const convertMediaItem = useCallback(
    async (item: MediaItem, targetW: number, targetH: number) => {
      cancelledIdsRef.current.delete(item.id);
      setMedias((prev) =>
        prev.map((m) =>
          m.id === item.id
            ? { ...m, status: "converting", progress: 0, error: "" }
            : m,
        ),
      );

      try {
        const result = await transcodeAndExtractMedia(
          item.file,
          targetW,
          targetH,
          (progress) => {
            setMedias((prev) =>
              prev.map((m) => (m.id === item.id ? { ...m, progress } : m)),
            );
          },
          () => cancelledIdsRef.current.has(item.id),
        );

        setDecoderConfig(result.decoderConfig);
        setMedias((prev) =>
          prev.map((m) =>
            m.id === item.id
              ? {
                  ...m,
                  poster: result.poster,
                  thumbnails: result.thumbnails,
                  pkts: result.pkts,
                  keyframeIndices: result.keyframeIndices,
                  fps: result.fps,
                  durationSec: result.durationSec,
                  width: targetW,
                  height: targetH,
                  status: "ready",
                  progress: 1,
                  error: "",
                }
              : m,
          ),
        );
      } catch (err) {
        if (err instanceof CancelledError) {
          setMedias((prev) => prev.filter((m) => m.id !== item.id));
          cancelledIdsRef.current.delete(item.id);
          return;
        }
        const message =
          err instanceof Error ? err.message : "Failed to decode video.";
        setMedias((prev) =>
          prev.map((m) =>
            m.id === item.id
              ? { ...m, status: "error", progress: 0, error: message }
              : m,
          ),
        );
      }
    },
    [],
  );

  const handleUploadFiles = useCallback(
    async (files: FileList | File[]) => {
      const list = Array.from(files).filter((f) => f.type.startsWith("video/"));
      if (list.length === 0) return;

      const created: MediaItem[] = [];
      const existingNames = new Set(medias.map((m) => m.name));

      for (const file of list) {
        let name = file.name;
        let suffix = 1;
        while (existingNames.has(name)) {
          name = `${file.name} (${suffix++})`;
        }
        existingNames.add(name);

        created.push({
          id: makeId(),
          name,
          file,
          url: URL.createObjectURL(file),
          poster: "",
          thumbnails: [],
          pkts: [],
          keyframeIndices: [],
          fps: 30,
          durationSec: 0,
          width: projectWidth,
          height: projectHeight,
          status: "converting",
          progress: 0,
          error: "",
        });
      }

      setMedias((prev) => [...prev, ...created]);
      if (!activeSourceMediaId && created[0]) {
        setActiveSourceMediaId(created[0].id);
      }

      for (const item of created) {
        await convertMediaItem(item, projectWidth, projectHeight);
      }
    },
    [medias, projectWidth, projectHeight, activeSourceMediaId, convertMediaItem],
  );

  // Global file drag-and-drop overlay
  useEffect(() => {
    const hasFiles = (e: DragEvent) =>
      Array.from(e.dataTransfer?.types ?? []).includes("Files");

    const onDragOver = (e: DragEvent) => {
      if (hasFiles(e)) e.preventDefault();
    };
    const onDragEnter = (e: DragEvent) => {
      if (hasFiles(e)) setIsDraggingFiles(true);
    };
    const onDragLeave = (e: DragEvent) => {
      if (e.relatedTarget === null) setIsDraggingFiles(false);
    };
    const onDrop = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      setIsDraggingFiles(false);
      if (e.dataTransfer?.files?.length) {
        void handleUploadFiles(e.dataTransfer.files);
      }
    };

    window.addEventListener("dragover", onDragOver);
    window.addEventListener("dragenter", onDragEnter);
    window.addEventListener("dragleave", onDragLeave);
    window.addEventListener("drop", onDrop);
    return () => {
      window.removeEventListener("dragover", onDragOver);
      window.removeEventListener("dragenter", onDragEnter);
      window.removeEventListener("dragleave", onDragLeave);
      window.removeEventListener("drop", onDrop);
    };
  }, [handleUploadFiles]);

  const handleResizeAll = async () => {
    for (const media of medias) {
      if (
        media.status === "ready" &&
        (media.width !== projectWidth || media.height !== projectHeight)
      ) {
        await convertMediaItem(media, projectWidth, projectHeight);
      }
    }
    markStale();
  };

  const appendClip = useCallback(
    (
      mediaId: string,
      opts?: {
        from?: number;
        to?: number;
        effect?: "copy" | "glide";
        insertAtIndex?: number;
      },
    ) => {
      const media = medias.find((m) => m.id === mediaId);
      if (!media || media.status !== "ready" || media.pkts.length === 0) return;

      const effect = opts?.effect ?? "copy";
      const from = opts?.from ?? 0;
      const to = opts?.to ?? media.pkts.length;

      const newClip: TimelineClip = clampClipToMedia(
        {
          id: makeId(),
          mediaId,
          effect,
          from,
          to,
          rate: 0.5,
          duration: 60,
          repeat: 1,
          keepKeys: false,
        },
        media,
      );

      commitClips((prev) => {
        if (
          opts?.insertAtIndex !== undefined &&
          opts.insertAtIndex >= 0 &&
          opts.insertAtIndex <= prev.length
        ) {
          const next = [...prev];
          next.splice(opts.insertAtIndex, 0, newClip);
          return next;
        }
        return [...prev, newClip];
      });
      setSelectedClipId(newClip.id);
      setMonitorMode("program");
    },
    [medias, commitClips],
  );

  const updateClip = useCallback(
    (
      clipId: string,
      patch: Partial<TimelineClip>,
      recordHistory = true,
    ) => {
      commitClips(
        (prev) =>
          prev.map((c) => {
            if (c.id !== clipId) return c;
            const media = medias.find((m) => m.id === (patch.mediaId ?? c.mediaId));
            const merged = { ...c, ...patch };
            return media ? clampClipToMedia(merged, media) : merged;
          }),
        recordHistory,
      );
    },
    [commitClips, medias],
  );

  const reorderClips = useCallback(
    (fromIdx: number, toIdx: number) => {
      commitClips((prev) => {
        if (
          fromIdx < 0 ||
          toIdx < 0 ||
          fromIdx >= prev.length ||
          toIdx >= prev.length
        ) {
          return prev;
        }
        const next = [...prev];
        const [moved] = next.splice(fromIdx, 1);
        next.splice(toIdx, 0, moved);
        return next;
      });
    },
    [commitClips],
  );

  const moveClipBy = useCallback(
    (clipId: string, dir: -1 | 1) => {
      const idx = clips.findIndex((c) => c.id === clipId);
      if (idx === -1) return;
      reorderClips(idx, idx + dir);
    },
    [clips, reorderClips],
  );

  const duplicateClip = useCallback(
    (clipId: string) => {
      const idx = clips.findIndex((c) => c.id === clipId);
      if (idx === -1) return;
      const copy: TimelineClip = { ...clips[idx], id: makeId() };
      commitClips((prev) => {
        const next = [...prev];
        next.splice(idx + 1, 0, copy);
        return next;
      });
      setSelectedClipId(copy.id);
    },
    [clips, commitClips],
  );

  const deleteClip = useCallback(
    (clipId: string) => {
      commitClips((prev) => prev.filter((c) => c.id !== clipId));
      setSelectedClipId((prev) => (prev === clipId ? null : prev));
    },
    [commitClips],
  );

  const deleteMedia = useCallback(
    (mediaId: string) => {
      cancelledIdsRef.current.add(mediaId);
      setMedias((prev) => prev.filter((m) => m.id !== mediaId));
      commitClips((prev) => prev.filter((c) => c.mediaId !== mediaId));
      setActiveSourceMediaId((prev) => (prev === mediaId ? null : prev));
    },
    [commitClips],
  );

  // Active packet at playhead for Split & Bloom Here
  const activePacket = plan.packets[playheadFrame] ?? null;
  const activeClipLayout = activePacket
    ? plan.clips.find((cl) => cl.clip.id === activePacket.clipId) ?? null
    : null;

  const canSplit = Boolean(
    activePacket &&
      activeClipLayout &&
      activeClipLayout.clip.effect === "copy" &&
      activeClipLayout.clip.repeat === 1 &&
      activePacket.sourceFrame > activeClipLayout.clip.from &&
      activePacket.sourceFrame < activeClipLayout.clip.to,
  );

  const splitAtPlayhead = useCallback(() => {
    if (!activePacket || !activeClipLayout || !canSplit) return;
    const splitSourceFrame = activePacket.sourceFrame;
    const orig = activeClipLayout.clip;
    const idx = clips.findIndex((c) => c.id === orig.id);
    if (idx === -1) return;

    const leftClip: TimelineClip = {
      ...orig,
      to: splitSourceFrame,
    };
    const rightClip: TimelineClip = {
      ...orig,
      id: makeId(),
      from: splitSourceFrame,
      keepKeys: false,
    };

    commitClips((prev) => {
      const next = [...prev];
      next.splice(idx, 1, leftClip, rightClip);
      return next;
    });
    setSelectedClipId(rightClip.id);
  }, [activePacket, activeClipLayout, canSplit, clips, commitClips]);

  const canInsertBloom = Boolean(activePacket && activeClipLayout);

  const insertBloomAtPlayhead = useCallback(() => {
    if (!activePacket || !activeClipLayout) return;
    const media = activeClipLayout.media;
    const targetFrame =
      media.pkts[activePacket.sourceFrame]?.type === "key"
        ? findNearestDeltaFrame(media.pkts, activePacket.sourceFrame)
        : activePacket.sourceFrame;

    const orig = activeClipLayout.clip;
    const idx = clips.findIndex((c) => c.id === orig.id);
    if (idx === -1) return;

    const bloomClip: TimelineClip = {
      id: makeId(),
      mediaId: media.id,
      effect: "glide",
      from: targetFrame,
      to: Math.min(media.pkts.length, targetFrame + 1),
      rate: 1,
      duration: 60,
      repeat: 1,
      keepKeys: false,
    };

    // If splitting mid-copy clip, insert the bloom right between left and right halves
    if (
      orig.effect === "copy" &&
      orig.repeat === 1 &&
      activePacket.sourceFrame > orig.from &&
      activePacket.sourceFrame < orig.to
    ) {
      const left: TimelineClip = { ...orig, to: activePacket.sourceFrame };
      const right: TimelineClip = {
        ...orig,
        id: makeId(),
        from: activePacket.sourceFrame,
        keepKeys: false,
      };
      commitClips((prev) => {
        const next = [...prev];
        next.splice(idx, 1, left, bloomClip, right);
        return next;
      });
    } else {
      commitClips((prev) => {
        const next = [...prev];
        next.splice(idx + 1, 0, bloomClip);
        return next;
      });
    }
    setSelectedClipId(bloomClip.id);
  }, [activePacket, activeClipLayout, clips, commitClips]);

  // Render (remux) mosh MP4
  const handleRender = useCallback(async (): Promise<string | null> => {
    if (!decoderConfig || plan.totalFrames === 0) return null;
    setIsRendering(true);
    setRenderProgress(0);
    setRenderError("");
    try {
      const url = await remuxMoshToMp4(plan, decoderConfig, setRenderProgress);
      setRenderedUrl((prev) => {
        if (prev) URL.revokeObjectURL(prev);
        return url;
      });
      setIsRenderStale(false);
      setMonitorMode("program");
      setIsRendering(false);
      return url;
    } catch (err) {
      setRenderError(
        err instanceof Error ? err.message : "Failed to render datamosh.",
      );
      setIsRendering(false);
      return null;
    }
  }, [decoderConfig, plan]);

  const handleBake = useCallback(
    async (codec: VideoCodec) => {
      setRenderError("");
      let sourceUrl = renderedUrl;
      if (!sourceUrl || isRenderStale) {
        const fresh = await handleRender();
        if (!fresh) return;
        sourceUrl = fresh;
      }
      setIsBaking(true);
      setBakeProgress(0);
      try {
        const outUrl = await bakeMoshVideo(
          sourceUrl,
          projectWidth,
          projectHeight,
          codec,
          plan.totalFrames,
          setBakeProgress,
        );
        setBakedUrl(outUrl);
      } catch (err) {
        setRenderError(
          err instanceof Error
            ? err.message
            : "Re-encode failed. Try AVC codec.",
        );
      } finally {
        setIsBaking(false);
      }
    },
    [
      renderedUrl,
      isRenderStale,
      handleRender,
      projectWidth,
      projectHeight,
      plan.totalFrames,
    ],
  );

  // Global NLE keyboard shortcuts
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const isInput =
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "SELECT" ||
          target.tagName === "TEXTAREA" ||
          target.isContentEditable);

      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "z") {
        if (isInput) return;
        e.preventDefault();
        if (e.shiftKey) redo();
        else undo();
        return;
      }

      if (isInput || exportOpen || shortcutsOpen) return;

      switch (e.key) {
        case " ":
          e.preventDefault();
          window.dispatchEvent(new CustomEvent("supermosh:toggle-play"));
          break;
        case "ArrowLeft":
          e.preventDefault();
          setPlayheadFrame((f) => Math.max(0, f - (e.shiftKey ? 10 : 1)));
          break;
        case "ArrowRight":
          e.preventDefault();
          setPlayheadFrame((f) =>
            Math.min(
              Math.max(0, plan.totalFrames - 1),
              f + (e.shiftKey ? 10 : 1),
            ),
          );
          break;
        case "Home":
          e.preventDefault();
          setPlayheadFrame(0);
          break;
        case "End":
          e.preventDefault();
          setPlayheadFrame(Math.max(0, plan.totalFrames - 1));
          break;
        case "s":
        case "S":
          if (canSplit) {
            e.preventDefault();
            splitAtPlayhead();
          }
          break;
        case "b":
        case "B":
          if (canInsertBloom) {
            e.preventDefault();
            insertBloomAtPlayhead();
          }
          break;
        case "Backspace":
        case "Delete":
          if (selectedClipId) {
            e.preventDefault();
            deleteClip(selectedClipId);
          }
          break;
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    undo,
    redo,
    exportOpen,
    shortcutsOpen,
    plan.totalFrames,
    canSplit,
    splitAtPlayhead,
    canInsertBloom,
    insertBloomAtPlayhead,
    selectedClipId,
    deleteClip,
  ]);

  const selectedIndex = plan.clips.findIndex(
    (cl) => cl.clip.id === selectedClipId,
  );
  const selectedLayout = selectedIndex >= 0 ? plan.clips[selectedIndex] : null;
  const sourceMedia =
    medias.find((m) => m.id === activeSourceMediaId) ?? null;
  const hasMismatch = medias.some(
    (m) =>
      m.status === "ready" &&
      (m.width !== projectWidth || m.height !== projectHeight),
  );

  const currentPresetValue =
    RESOLUTION_PRESETS.find(
      (p) => p.width === projectWidth && p.height === projectHeight,
    )?.label ?? "custom";

  return (
    <div className="nle-shell">
      {/* Top NLE Header Bar */}
      <header className="nle-topbar">
        <div className="nle-topbar-left">
          <h1 className="nle-brand">
            <span className="nle-brand-mark" aria-hidden="true" />
            <span>SUPERMOSH</span>
            <span className="nle-brand-sub">Studio</span>
          </h1>

          <nav className="nle-topbar-nav" aria-label="Workspace navigation">
            <Link to="/about" className="nle-nav-link">
              About
            </Link>
            <Link to="/v2" className="nle-nav-link">
              Legacy V2
            </Link>
          </nav>
        </div>

        <div className="nle-topbar-center">
          <label htmlFor="res-preset" className="sr-only">
            Sequence resolution
          </label>
          <select
            id="res-preset"
            className="nle-select nle-select-compact nle-mono"
            value={currentPresetValue}
            onChange={(e) => {
              const preset = RESOLUTION_PRESETS.find(
                (p) => p.label === e.target.value,
              );
              if (preset) {
                setProjectWidth(preset.width);
                setProjectHeight(preset.height);
                markStale();
              }
            }}
          >
            {RESOLUTION_PRESETS.map((p) => (
              <option key={p.label} value={p.label}>
                {p.label} ({p.width}x{p.height})
              </option>
            ))}
            {currentPresetValue === "custom" && (
              <option value="custom">
                Custom ({projectWidth}x{projectHeight})
              </option>
            )}
          </select>

          <button
            type="button"
            className="nle-icon-btn"
            onClick={() => {
              setProjectWidth(projectHeight);
              setProjectHeight(projectWidth);
              markStale();
            }}
            aria-label="Swap portrait and landscape orientation"
            title="Flip orientation (portrait / landscape)"
          >
            <SwapIcon size={14} />
          </button>

          <div className="nle-divider" aria-hidden="true" />

          <button
            type="button"
            className="nle-icon-btn"
            onClick={undo}
            disabled={past.length === 0}
            aria-label="Undo"
            title="Undo (Cmd/Ctrl+Z)"
          >
            <UndoIcon size={15} />
          </button>
          <button
            type="button"
            className="nle-icon-btn"
            onClick={redo}
            disabled={future.length === 0}
            aria-label="Redo"
            title="Redo (Cmd/Ctrl+Shift+Z)"
          >
            <RedoIcon size={15} />
          </button>
        </div>

        <div className="nle-topbar-right">
          <button
            type="button"
            className="nle-icon-btn"
            onClick={() => setShortcutsOpen(true)}
            aria-label="Keyboard shortcuts"
            title="Keyboard shortcuts"
          >
            <KeyboardIcon size={15} />
          </button>

          <button
            type="button"
            className="nle-btn nle-btn-sm"
            disabled={
              isRendering || plan.totalFrames === 0 || hasMismatch || !decoderConfig
            }
            onClick={() => {
              void handleRender();
            }}
          >
            <RenderIcon size={14} />
            <span>
              {isRendering
                ? `${Math.round(renderProgress * 100)}%`
                : isRenderStale
                  ? "Render"
                  : "Rendered"}
            </span>
          </button>

          <button
            type="button"
            className="nle-btn nle-btn-sm nle-btn-primary"
            disabled={plan.totalFrames === 0 || hasMismatch}
            onClick={() => setExportOpen(true)}
          >
            <DownloadIcon size={14} />
            <span>Export</span>
          </button>
        </div>
      </header>

      {/* Main NLE Workspace */}
      <main className="nle-workspace">
        {/* Tablet/mobile switcher for Media Bin vs Inspector */}
        <div
          className="nle-drawer-tabs"
          role="tablist"
          aria-label="Editor panels"
        >
          <button
            type="button"
            role="tab"
            aria-selected={drawerTab === "media"}
            className={`nle-seg-btn${drawerTab === "media" ? " is-active" : ""}`}
            onClick={() => setDrawerTab("media")}
          >
            Media Bin ({medias.length})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={drawerTab === "inspector"}
            className={`nle-seg-btn${
              drawerTab === "inspector" ? " is-active" : ""
            }`}
            onClick={() => setDrawerTab("inspector")}
          >
            Inspector{selectedLayout ? ": Clip" : ""}
          </button>
        </div>

        <div className="nle-upper" data-drawer-tab={drawerTab}>
          <MediaBin
            medias={medias}
            projectWidth={projectWidth}
            projectHeight={projectHeight}
            activeSourceMediaId={activeSourceMediaId}
            fileInputRef={fileInputRef}
            onUploadFiles={(f) => {
              void handleUploadFiles(f);
            }}
            onSelectSourceMedia={(id) => {
              setActiveSourceMediaId(id);
              setMonitorMode("source");
            }}
            onAddClipToTimeline={(id) => appendClip(id)}
            onDeleteMedia={deleteMedia}
            onCancelConversion={(id) => {
              cancelledIdsRef.current.add(id);
            }}
            onRetryConversion={(id) => {
              const item = medias.find((m) => m.id === id);
              if (item) void convertMediaItem(item, projectWidth, projectHeight);
            }}
            onResizeAll={() => {
              void handleResizeAll();
            }}
          />

          <Monitor
            mode={monitorMode}
            onModeChange={setMonitorMode}
            plan={plan}
            medias={medias}
            playheadFrame={playheadFrame}
            onPlayheadChange={setPlayheadFrame}
            renderedUrl={renderedUrl}
            isRenderStale={isRenderStale}
            isRendering={isRendering}
            renderProgress={renderProgress}
            renderError={renderError}
            onRender={() => {
              void handleRender();
            }}
            sourceMedia={sourceMedia}
            projectWidth={projectWidth}
            projectHeight={projectHeight}
            onInsertSourceClip={(mediaId, from, to, effect) =>
              appendClip(mediaId, { from, to, effect })
            }
          />

          <Inspector
            selectedLayout={selectedLayout}
            selectedIndex={selectedIndex}
            totalClips={plan.clips.length}
            medias={medias}
            projectWidth={projectWidth}
            projectHeight={projectHeight}
            canSplit={canSplit}
            onUpdateClip={updateClip}
            onMoveClip={moveClipBy}
            onSplitAtPlayhead={splitAtPlayhead}
            onDuplicateClip={duplicateClip}
            onDeleteClip={deleteClip}
          />
        </div>

        <Timeline
          plan={plan}
          playheadFrame={playheadFrame}
          selectedClipId={selectedClipId}
          canSplit={canSplit}
          canInsertBloom={canInsertBloom}
          onSelectClip={(id) => {
            setSelectedClipId(id);
            setDrawerTab("inspector");
          }}
          onPlayheadChange={(frame) => {
            setMonitorMode("program");
            setPlayheadFrame(frame);
          }}
          onUpdateClip={updateClip}
          onBeginTrim={recordHistorySnapshot}
          onReorderClips={reorderClips}
          onDropMedia={(mediaId, idx) =>
            appendClip(mediaId, { insertAtIndex: idx })
          }
          onSplitAtPlayhead={splitAtPlayhead}
          onInsertBloomAtPlayhead={insertBloomAtPlayhead}
          onDuplicateSelected={() => {
            if (selectedClipId) duplicateClip(selectedClipId);
          }}
          onDeleteSelected={() => {
            if (selectedClipId) deleteClip(selectedClipId);
          }}
        />
      </main>

      <ExportModal
        open={exportOpen}
        onClose={() => setExportOpen(false)}
        plan={plan}
        projectWidth={projectWidth}
        projectHeight={projectHeight}
        renderedUrl={renderedUrl}
        isRenderStale={isRenderStale}
        isRendering={isRendering}
        isBaking={isBaking}
        bakeProgress={bakeProgress}
        bakedUrl={bakedUrl}
        exportError={renderError}
        onRender={handleRender}
        onBake={handleBake}
      />

      <ShortcutsModal
        open={shortcutsOpen}
        onClose={() => setShortcutsOpen(false)}
      />

      {isDraggingFiles && (
        <div className="nle-drop-overlay" aria-hidden="true">
          <div className="nle-drop-box">
            <strong>Drop videos to import</strong>
            <span>Clips will convert to baseline H.264 locally in your browser.</span>
          </div>
        </div>
      )}
    </div>
  );
};
