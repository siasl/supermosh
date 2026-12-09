import "./Studio.css";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { AboutModal } from "./AboutModal";
import {
  buildSequencePlan,
  clampClipToMedia,
  findHighMotionDeltaFrame,
  findNearestDeltaFrame,
} from "./engine";
import { ExportModal } from "./ExportModal";
import {
  DownloadIcon,
  KeyboardIcon,
  RedoIcon,
  SwapIcon,
  UndoIcon,
} from "./Icons";
import { Inspector } from "./Inspector";
import { MediaBin } from "./MediaBin";
import { Monitor } from "./Monitor";
import { areDescriptionsEqual } from "./packetSlab";
import {
  clearSavedWorkspace,
  deleteMediaRecord,
  loadWorkspaceFromStorage,
  type PersistedProject,
  saveMediaRecord,
  saveProjectState,
} from "./projectStorage";
import { ShortcutsModal } from "./ShortcutsModal";
import { Timeline } from "./Timeline";
import {
  type ExportVideoCodec,
  type FitMode,
  type MediaItem,
  type MonitorMode,
  RESOLUTION_PRESETS,
  type TimelineClip,
  type TrimPreview,
} from "./types";
import {
  bakePlanInWorker,
  cancelWorkerJob,
  ingestMediaInWorker,
  probeMediaInWorker,
  remuxPlanInWorker,
} from "./workerPool";

const makeId = () =>
  `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

const VIDEO_EXT_RE =
  /\.(mp4|m4v|mov|qt|webm|mkv|avi|mts|m2ts|ts|flv|wmv|ogv|3gp|3g2|mpeg|mpg|vob|gif)$/i;

const isVideoLikeFile = (file: File): boolean =>
  file.type.startsWith("video/") ||
  VIDEO_EXT_RE.test(file.name) ||
  file.type === "" ||
  file.type === "application/octet-stream";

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
  const [trimPreview, setTrimPreview] = useState<TrimPreview | null>(null);
  const [bloomSyncTime, setBloomSyncTime] = useState(true);
  const [saveStatus, setSaveStatus] = useState<
    "idle" | "saving" | "saved" | "restored" | "quota"
  >("idle");

  const [drawerTab, setDrawerTab] = useState<"media" | "inspector">("media");

  // Export (worker remux & worker direct bake) state
  const [remuxUrl, setRemuxUrl] = useState("");
  const [remuxMs, setRemuxMs] = useState<number | null>(null);
  const [isRemuxing, setIsRemuxing] = useState(false);

  const [bakedUrl, setBakedUrl] = useState("");
  const [bakeMs, setBakeMs] = useState<number | null>(null);
  const [isBaking, setIsBaking] = useState(false);
  const [bakeProgress, setBakeProgress] = useState(0);
  const [exportError, setExportError] = useState("");

  // Modals & drag state
  const [exportOpen, setExportOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [aboutOpen, setAboutOpen] = useState(false);
  const [isDraggingFiles, setIsDraggingFiles] = useState(false);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const userPickedResolutionRef = useRef(false);
  const hasHydratedRef = useRef(false);
  const mediasRef = useRef(medias);
  mediasRef.current = medias;
  const decoderConfigRef = useRef(decoderConfig);
  decoderConfigRef.current = decoderConfig;

  // Restore autosaved project + packet slabs from IndexedDB on mount (<50ms, zero re-transcode)
  useEffect(() => {
    let cancelled = false;
    void loadWorkspaceFromStorage().then((restored) => {
      if (cancelled) return;
      if (restored) {
        const { project, medias: restoredMedias } = restored;
        userPickedResolutionRef.current = project.userPickedResolution;
        setProjectWidth(project.projectWidth);
        setProjectHeight(project.projectHeight);
        setBloomSyncTime(project.bloomSyncTime);
        setDecoderConfig(project.decoderConfig);
        decoderConfigRef.current = project.decoderConfig;
        setMedias(restoredMedias);
        mediasRef.current = restoredMedias;
        setClips(project.clips);
        setPlayheadFrame(Math.max(0, project.playheadFrame));
        setSelectedClipId(project.selectedClipId);
        setActiveSourceMediaId(
          project.activeSourceMediaId ?? restoredMedias[0]?.id ?? null,
        );
        setSaveStatus("restored");
      }
      hasHydratedRef.current = true;
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const plan = useMemo(() => buildSequencePlan(clips, medias), [clips, medias]);

  // Keep playhead within valid frame bounds
  useEffect(() => {
    if (plan.totalFrames === 0 && playheadFrame !== 0) {
      setPlayheadFrame(0);
    } else if (plan.totalFrames > 0 && playheadFrame >= plan.totalFrames) {
      setPlayheadFrame(plan.totalFrames - 1);
    }
  }, [plan.totalFrames, playheadFrame]);

  // Invalidate cached export URLs when sequence changes
  const clearExportArtifacts = useCallback(() => {
    setRemuxUrl((prev) => {
      if (prev) URL.revokeObjectURL(prev);
      return "";
    });
    setRemuxMs(null);
    setBakedUrl((prev) => {
      if (prev) URL.revokeObjectURL(prev);
      return "";
    });
    setBakeMs(null);
    setExportError("");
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
      clearExportArtifacts();
    },
    [clearExportArtifacts],
  );

  const undo = useCallback(() => {
    setPast((prevPast) => {
      if (prevPast.length === 0) return prevPast;
      const previous = prevPast[prevPast.length - 1];
      setClips((current) => {
        setFuture((f) => [current, ...f.slice(0, MAX_HISTORY - 1)]);
        return previous;
      });
      clearExportArtifacts();
      return prevPast.slice(0, -1);
    });
  }, [clearExportArtifacts]);

  const redo = useCallback(() => {
    setFuture((prevFuture) => {
      if (prevFuture.length === 0) return prevFuture;
      const next = prevFuture[0];
      setClips((current) => {
        setPast((p) => [...p.slice(-(MAX_HISTORY - 1)), current]);
        return next;
      });
      clearExportArtifacts();
      return prevFuture.slice(1);
    });
  }, [clearExportArtifacts]);

  const convertMediaItem = useCallback(
    async (
      item: MediaItem,
      targetW: number,
      targetH: number,
      forceTranscode = false,
      sourceOverride?: File,
      fitModeOverride?: FitMode,
    ) => {
      const effectiveFitMode: FitMode =
        fitModeOverride ?? item.fitMode ?? "contain";

      setMedias((prev) =>
        prev.map((m) =>
          m.id === item.id
            ? {
                ...m,
                fitMode: effectiveFitMode,
                status: "converting",
                statusDetail: "Worker H.264",
                progress: 0,
                error: "",
              }
            : m,
        ),
      );

      try {
        const result = await ingestMediaInWorker(
          item.id,
          sourceOverride ?? item.file,
          targetW,
          targetH,
          decoderConfigRef.current,
          (progress) => {
            setMedias((prev) =>
              prev.map((m) => (m.id === item.id ? { ...m, progress } : m)),
            );
          },
          forceTranscode,
          (stage) => {
            setMedias((prev) =>
              prev.map((m) =>
                m.id === item.id ? { ...m, statusDetail: stage } : m,
              ),
            );
          },
          effectiveFitMode,
        );

        // If a hardware-encoded clip finishes with a different avcC description than an
        // earlier direct/ffmpeg clip, promote the hardware config and re-normalize those clips
        // so cross-clip datamoshing always shares identical SPS/PPS parameters.
        if (
          result.mode === "hardware" &&
          decoderConfigRef.current &&
          !areDescriptionsEqual(
            result.decoderConfig.description,
            decoderConfigRef.current.description,
          )
        ) {
          setDecoderConfig(result.decoderConfig);
          decoderConfigRef.current = result.decoderConfig;
          const staleClips = mediasRef.current.filter(
            (m) =>
              m.id !== item.id &&
              m.status === "ready" &&
              (m.ingestMode === "direct" || m.ingestMode === "ffmpeg") &&
              m.width === targetW &&
              m.height === targetH,
          );
          for (const d of staleClips) {
            void convertMediaItem(
              d,
              targetW,
              targetH,
              true,
              d.compatibleFile ?? d.file,
            );
          }
        } else {
          setDecoderConfig((prev) => prev ?? result.decoderConfig);
        }

        const readyItem: MediaItem = {
          ...item,
          compatibleFile: result.compatibleFile ?? item.compatibleFile,
          poster: result.poster,
          thumbnails: result.thumbnails,
          thumbnailBlobs: result.thumbnailBlobs,
          packedSlab: result.packedSlab,
          pkts: result.pkts,
          keyframeIndices: result.keyframeIndices,
          decoderConfig: result.decoderConfig,
          fps: result.fps,
          durationSec: result.durationSec,
          width: targetW,
          height: targetH,
          fitMode: effectiveFitMode,
          status: "ready",
          statusDetail: "",
          progress: 1,
          error: "",
          ingestMs: result.elapsedMs,
          ingestMode: result.mode,
        };

        setMedias((prev) =>
          prev.map((m) => (m.id === item.id ? { ...m, ...readyItem } : m)),
        );

        // Persist packet slab + thumbnails once to IndexedDB so reloads/sleep restore instantly
        void saveMediaRecord(readyItem).then((ok) => {
          if (!ok) setSaveStatus("quota");
        });
      } catch (err) {
        const message =
          err instanceof Error ? err.message : "Failed to decode video.";
        setMedias((prev) =>
          prev.map((m) =>
            m.id === item.id
              ? {
                  ...m,
                  status: "error",
                  statusDetail: "",
                  progress: 0,
                  error: message,
                }
              : m,
          ),
        );
      }
    },
    [],
  );

  // Parallel multi-file ingest across Web Workers (auto-detects vertical orientation on first clip)
  const handleUploadFiles = useCallback(
    async (files: FileList | File[]) => {
      const list = Array.from(files).filter(isVideoLikeFile);
      if (list.length === 0) return;

      let targetW = projectWidth;
      let targetH = projectHeight;

      if (mediasRef.current.length === 0 && !userPickedResolutionRef.current) {
        const probe = await probeMediaInWorker(list[0]);
        if (probe?.isVertical && targetW > targetH) {
          targetW = projectHeight;
          targetH = projectWidth;
          setProjectWidth(targetW);
          setProjectHeight(targetH);
        } else if (probe && !probe.isVertical && targetH > targetW) {
          targetW = projectHeight;
          targetH = projectWidth;
          setProjectWidth(targetW);
          setProjectHeight(targetH);
        }
      }

      const created: MediaItem[] = [];
      const existingNames = new Set(mediasRef.current.map((m) => m.name));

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
          decoderConfig: null,
          fps: 30,
          durationSec: 0,
          width: targetW,
          height: targetH,
          fitMode: "contain",
          status: "converting",
          progress: 0,
          error: "",
        });
      }

      setMedias((prev) => [...prev, ...created]);
      setActiveSourceMediaId((prev) => prev ?? created[0]?.id ?? null);

      // Dispatch all files concurrently to the worker pool
      void Promise.all(
        created.map((item) => convertMediaItem(item, targetW, targetH)),
      );
    },
    [projectWidth, projectHeight, convertMediaItem],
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
        handleUploadFiles(e.dataTransfer.files);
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

  const handleResizeAll = useCallback(async () => {
    setDecoderConfig(null);
    decoderConfigRef.current = null;
    const toResize = mediasRef.current.filter(
      (m) =>
        m.status === "ready" &&
        (m.width !== projectWidth || m.height !== projectHeight),
    );
    await Promise.all(
      toResize.map((m) =>
        convertMediaItem(m, projectWidth, projectHeight, false, undefined, m.fitMode),
      ),
    );
    clearExportArtifacts();
  }, [projectWidth, projectHeight, convertMediaItem, clearExportArtifacts]);

  const applyProjectResolution = useCallback(
    (nextW: number, nextH: number) => {
      userPickedResolutionRef.current = true;
      setProjectWidth(nextW);
      setProjectHeight(nextH);
      clearExportArtifacts();

      const toConform = mediasRef.current.filter(
        (m) => m.status === "ready" && (m.width !== nextW || m.height !== nextH),
      );
      if (toConform.length > 0) {
        setDecoderConfig(null);
        decoderConfigRef.current = null;
        void Promise.all(
          toConform.map((m) =>
            convertMediaItem(m, nextW, nextH, false, undefined, m.fitMode),
          ),
        );
      }
    },
    [clearExportArtifacts, convertMediaItem],
  );

  const handleToggleFitMode = useCallback(
    (mediaId: string) => {
      const item = mediasRef.current.find((m) => m.id === mediaId);
      if (!item || item.status !== "ready") return;
      const nextFit: FitMode =
        (item.fitMode ?? "contain") === "contain" ? "cover" : "contain";
      void convertMediaItem(
        item,
        projectWidth,
        projectHeight,
        true,
        undefined,
        nextFit,
      );
      clearExportArtifacts();
    },
    [projectWidth, projectHeight, convertMediaItem, clearExportArtifacts],
  );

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
      const media = mediasRef.current.find((m) => m.id === mediaId);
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
    [commitClips],
  );

  const updateClip = useCallback(
    (
      clipId: string,
      patch: Partial<TimelineClip>,
      recordHistory = true,
    ) => {
      commitClips(
        (prev) => {
          const idx = prev.findIndex((c) => c.id === clipId);
          if (idx === -1) return prev;

          const orig = prev[idx];
          const media = mediasRef.current.find(
            (m) => m.id === (patch.mediaId ?? orig.mediaId),
          );
          const mergedRaw = { ...orig, ...patch };
          const updated = media ? clampClipToMedia(mergedRaw, media) : mergedRaw;

          const next = [...prev];
          next[idx] = updated;

          // Keep the immediately following clip on real-world time when a Bloom's syncTime or duration changes
          const follower = next[idx + 1];
          if (
            updated.effect === "glide" &&
            follower &&
            follower.effect !== "glide"
          ) {
            let slipDelta = 0;
            const wasSynced = Boolean(orig.syncTime);
            const nowSynced = Boolean(updated.syncTime);

            if (!wasSynced && nowSynced) {
              slipDelta = updated.duration;
            } else if (wasSynced && !nowSynced) {
              slipDelta = -orig.duration;
            } else if (
              wasSynced &&
              nowSynced &&
              patch.duration !== undefined
            ) {
              slipDelta = updated.duration - orig.duration;
            }

            if (slipDelta !== 0) {
              const followerMedia = mediasRef.current.find(
                (m) => m.id === follower.mediaId,
              );
              const slippedFrom = Math.max(
                0,
                Math.min(follower.to - 1, follower.from + slipDelta),
              );
              const patchedFollower = { ...follower, from: slippedFrom };
              next[idx + 1] = followerMedia
                ? clampClipToMedia(patchedFollower, followerMedia)
                : patchedFollower;
            }
          }

          return next;
        },
        recordHistory,
      );
    },
    [commitClips],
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
      commitClips((prev) => {
        const idx = prev.findIndex((c) => c.id === clipId);
        const toIdx = idx + dir;
        if (idx === -1 || toIdx < 0 || toIdx >= prev.length) return prev;
        const next = [...prev];
        const [moved] = next.splice(idx, 1);
        next.splice(toIdx, 0, moved);
        return next;
      });
    },
    [commitClips],
  );

  const duplicateClip = useCallback(
    (clipId: string) => {
      let createdId: string | null = null;
      commitClips((prev) => {
        const idx = prev.findIndex((c) => c.id === clipId);
        if (idx === -1) return prev;
        const copy: TimelineClip = { ...prev[idx], id: makeId() };
        createdId = copy.id;
        const next = [...prev];
        next.splice(idx + 1, 0, copy);
        return next;
      });
      if (createdId) setSelectedClipId(createdId);
    },
    [commitClips],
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
      cancelWorkerJob(mediaId);
      void deleteMediaRecord(mediaId);
      setMedias((prev) => prev.filter((m) => m.id !== mediaId));
      commitClips((prev) => prev.filter((c) => c.mediaId !== mediaId));
      setActiveSourceMediaId((prev) => (prev === mediaId ? null : prev));
    },
    [commitClips],
  );

  const handleResetProject = useCallback(() => {
    if (
      mediasRef.current.length > 0 &&
      !window.confirm("Clear all clips, timeline edits, and autosaved project?")
    ) {
      return;
    }
    for (const m of mediasRef.current) {
      cancelWorkerJob(m.id);
      if (m.url) URL.revokeObjectURL(m.url);
      for (const t of m.thumbnails) URL.revokeObjectURL(t);
    }
    setMedias([]);
    setClips([]);
    setPast([]);
    setFuture([]);
    setDecoderConfig(null);
    decoderConfigRef.current = null;
    setSelectedClipId(null);
    setActiveSourceMediaId(null);
    setPlayheadFrame(0);
    setTrimPreview(null);
    userPickedResolutionRef.current = false;
    clearExportArtifacts();
    setSaveStatus("idle");
    void clearSavedWorkspace();
  }, [clearExportArtifacts]);

  const cancelConversion = useCallback((mediaId: string) => {
    cancelWorkerJob(mediaId);
    setMedias((prev) => prev.filter((m) => m.id !== mediaId));
  }, []);

  const retryConversion = useCallback(
    (mediaId: string) => {
      const item = mediasRef.current.find((m) => m.id === mediaId);
      if (item) void convertMediaItem(item, projectWidth, projectHeight);
    },
    [convertMediaItem, projectWidth, projectHeight],
  );

  const handleSelectSourceMedia = useCallback((id: string) => {
    setActiveSourceMediaId(id);
    setMonitorMode("source");
  }, []);

  const handleAddClipToTimeline = useCallback(
    (id: string) => appendClip(id),
    [appendClip],
  );

  // Active packet at playhead for Split, Bloom Here, and Clear Glitch Here
  const activePacket = plan.packets[playheadFrame] ?? null;
  const activeClipIndex = activePacket
    ? plan.clips.findIndex((cl) => cl.clip.id === activePacket.clipId)
    : -1;
  const activeClipLayout =
    activeClipIndex >= 0 ? plan.clips[activeClipIndex] : null;

  const canSplit = Boolean(
    activePacket &&
      activeClipLayout &&
      activeClipLayout.clip.effect === "copy" &&
      activeClipLayout.clip.repeat === 1 &&
      activePacket.sourceFrame > activeClipLayout.clip.from &&
      activePacket.sourceFrame < activeClipLayout.clip.to,
  );

  const canClearGlitch = Boolean(
    activePacket &&
      activeClipLayout &&
      activeClipIndex > 0 &&
      activeClipLayout.outputFrames >= 2,
  );

  const clearGlitchAtPlayhead = useCallback(() => {
    if (!activePacket || !activeClipLayout || !canClearGlitch) return;
    const orig = activeClipLayout.clip;
    const offsetInClip = Math.max(0, playheadFrame - activeClipLayout.startFrame);
    const defaultFade =
      orig.fadeOutFrames !== undefined
        ? orig.fadeOutFrames
        : Math.min(15, Math.max(2, activeClipLayout.outputFrames - offsetInClip - 1));

    if (offsetInClip <= 0) {
      updateClip(orig.id, {
        keepKeys: true,
        moshDuration: 0,
        fadeOutFrames: defaultFade,
      });
    } else {
      updateClip(orig.id, {
        keepKeys: false,
        moshDuration: offsetInClip,
        fadeOutFrames: defaultFade,
      });
    }
    setSelectedClipId(orig.id);
    setDrawerTab("inspector");
  }, [activePacket, activeClipLayout, canClearGlitch, playheadFrame, updateClip]);

  const splitAtPlayhead = useCallback(() => {
    if (!activePacket || !activeClipLayout || !canSplit) return;
    const splitSourceFrame = activePacket.sourceFrame;
    const orig = activeClipLayout.clip;
    const leftLen = Math.max(1, splitSourceFrame - orig.from);
    const origMosh = orig.moshDuration ?? 0;

    const leftClip: TimelineClip = {
      ...orig,
      to: splitSourceFrame,
      moshDuration: origMosh > 0 && origMosh < leftLen ? origMosh : 0,
    };
    const rightClip: TimelineClip = {
      ...orig,
      id: makeId(),
      from: splitSourceFrame,
      keepKeys: false,
      moshDuration: origMosh > leftLen ? origMosh - leftLen : 0,
    };

    commitClips((prev) => {
      const idx = prev.findIndex((c) => c.id === orig.id);
      if (idx === -1) return prev;
      const next = [...prev];
      next.splice(idx, 1, leftClip, rightClip);
      return next;
    });
    setSelectedClipId(rightClip.id);
  }, [activePacket, activeClipLayout, canSplit, commitClips]);

  const canInsertBloom = Boolean(activePacket && activeClipLayout);

  const insertBloomAtPlayhead = useCallback(() => {
    if (!activePacket || !activeClipLayout) return;
    const media = activeClipLayout.media;
    const targetFrame =
      media.pkts[activePacket.sourceFrame]?.type === "key"
        ? findNearestDeltaFrame(media.pkts, activePacket.sourceFrame)
        : activePacket.sourceFrame;

    const orig = activeClipLayout.clip;
    const bloomDuration = 60;
    const bloomClip: TimelineClip = {
      id: makeId(),
      mediaId: media.id,
      effect: "glide",
      from: targetFrame,
      to: Math.min(media.pkts.length, targetFrame + 1),
      rate: 1,
      duration: bloomDuration,
      repeat: 1,
      keepKeys: false,
      syncTime: bloomSyncTime,
    };

    commitClips((prev) => {
      const idx = prev.findIndex((c) => c.id === orig.id);
      if (idx === -1) return prev;
      const next = [...prev];
      if (
        orig.effect === "copy" &&
        orig.repeat === 1 &&
        activePacket.sourceFrame > orig.from &&
        activePacket.sourceFrame < orig.to
      ) {
        const left: TimelineClip = { ...orig, to: activePacket.sourceFrame };
        const rightFrom = bloomSyncTime
          ? activePacket.sourceFrame + bloomDuration
          : activePacket.sourceFrame;

        if (rightFrom < orig.to) {
          const right: TimelineClip = {
            ...orig,
            id: makeId(),
            from: rightFrom,
            keepKeys: false,
          };
          next.splice(idx, 1, left, bloomClip, right);
        } else {
          // Real-time bloom reaches the end of this clip; clamp bloom duration to remaining frames
          const remaining = Math.max(5, orig.to - activePacket.sourceFrame);
          next.splice(idx, 1, left, { ...bloomClip, duration: remaining });
        }
      } else {
        next.splice(idx + 1, 0, bloomClip);
        const follower = next[idx + 2];
        if (bloomSyncTime && follower && follower.effect !== "glide") {
          next[idx + 2] = {
            ...follower,
            from: Math.min(follower.to - 1, follower.from + bloomDuration),
          };
        }
      }
      return next;
    });
    setSelectedClipId(bloomClip.id);
  }, [activePacket, activeClipLayout, bloomSyncTime, commitClips]);

  const insertBloomCut = useCallback(
    (incomingClipId: string) => {
      const incomingLayout = plan.clips.find(
        (cl) => cl.clip.id === incomingClipId,
      );
      if (!incomingLayout) return;

      const media = incomingLayout.media;
      const bestDelta = findHighMotionDeltaFrame(
        media.pkts,
        incomingLayout.clip.from,
        incomingLayout.clip.to,
      );
      const bridgeDuration = 30;

      const bloomBridge: TimelineClip = {
        id: makeId(),
        mediaId: media.id,
        effect: "glide",
        from: bestDelta,
        to: Math.min(media.pkts.length, bestDelta + 1),
        rate: 1,
        duration: bridgeDuration,
        repeat: 1,
        keepKeys: false,
        syncTime: bloomSyncTime,
      };

      commitClips((prev) => {
        const idx = prev.findIndex((c) => c.id === incomingClipId);
        if (idx <= 0) return prev;
        const next = [...prev];
        const incoming = next[idx];
        if (bloomSyncTime && incoming.effect !== "glide") {
          next[idx] = {
            ...incoming,
            from: Math.min(incoming.to - 1, incoming.from + bridgeDuration),
          };
        }
        next.splice(idx, 0, bloomBridge);
        return next;
      });
      setSelectedClipId(bloomBridge.id);
      setDrawerTab("inspector");
      setMonitorMode("program");
      setPlayheadFrame(Math.max(0, incomingLayout.startFrame - 5));
    },
    [plan.clips, bloomSyncTime, commitClips],
  );

  // Active decoder config: prefer first clip's config, fallback to project config
  const activeDecoderConfig =
    plan.clips[0]?.media.decoderConfig ?? decoderConfig;

  // Instant Worker Remux for raw MP4 download
  const handleRemux = useCallback(async (): Promise<string | null> => {
    if (!activeDecoderConfig || plan.totalFrames === 0) return null;
    setIsRemuxing(true);
    setExportError("");
    try {
      const res = await remuxPlanInWorker(plan, activeDecoderConfig);
      setRemuxUrl((prev) => {
        if (prev) URL.revokeObjectURL(prev);
        return res.url;
      });
      setRemuxMs(res.elapsedMs);
      setIsRemuxing(false);
      return res.url;
    } catch (err) {
      setExportError(
        err instanceof Error ? err.message : "Failed to assemble MP4.",
      );
      setIsRemuxing(false);
      return null;
    }
  }, [activeDecoderConfig, plan]);

  // Direct Worker Hardware Bake (no intermediate MP4 roundtrip!)
  const handleBake = useCallback(
    async (codec: ExportVideoCodec) => {
      if (!activeDecoderConfig || plan.totalFrames === 0) return;
      setIsBaking(true);
      setBakeProgress(0);
      setExportError("");
      try {
        const res = await bakePlanInWorker(
          plan,
          activeDecoderConfig,
          projectWidth,
          projectHeight,
          codec,
          setBakeProgress,
        );
        setBakedUrl((prev) => {
          if (prev) URL.revokeObjectURL(prev);
          return res.url;
        });
        setBakeMs(res.elapsedMs);
      } catch (err) {
        setExportError(
          err instanceof Error
            ? err.message
            : "Bake failed. Try AVC output codec.",
        );
      } finally {
        setIsBaking(false);
      }
    },
    [activeDecoderConfig, plan, projectWidth, projectHeight],
  );

  // Build latest lightweight project snapshot (2-5 KB) for IndexedDB autosave
  const readyMediaOrderKey = useMemo(
    () =>
      medias
        .filter((m) => m.status === "ready")
        .map((m) => m.id)
        .join(","),
    [medias],
  );

  const latestProjectRef = useRef<PersistedProject | null>(null);
  latestProjectRef.current = {
    version: 1,
    savedAt: Date.now(),
    projectWidth,
    projectHeight,
    userPickedResolution: userPickedResolutionRef.current,
    bloomSyncTime,
    decoderConfig: activeDecoderConfig,
    clips,
    mediaOrder: readyMediaOrderKey ? readyMediaOrderKey.split(",") : [],
    playheadFrame,
    selectedClipId,
    activeSourceMediaId,
  };

  // Debounced autosave on any timeline/project change
  useEffect(() => {
    if (!hasHydratedRef.current) return;
    if (!readyMediaOrderKey && clips.length === 0) return;

    setSaveStatus("saving");
    const timer = window.setTimeout(() => {
      const snap = latestProjectRef.current;
      if (!snap) return;
      void saveProjectState({ ...snap, savedAt: Date.now() }).then((ok) => {
        setSaveStatus(ok ? "saved" : "quota");
      });
    }, 350);

    return () => window.clearTimeout(timer);
  }, [
    projectWidth,
    projectHeight,
    bloomSyncTime,
    activeDecoderConfig,
    clips,
    readyMediaOrderKey,
    selectedClipId,
    activeSourceMediaId,
  ]);

  // Flush immediately before tab sleep/hide/discard, and warn only if a clip is mid-conversion
  useEffect(() => {
    const flushNow = () => {
      if (!hasHydratedRef.current) return;
      const snap = latestProjectRef.current;
      if (!snap || (snap.mediaOrder.length === 0 && snap.clips.length === 0)) {
        return;
      }
      void saveProjectState({ ...snap, savedAt: Date.now() });
    };

    const onVisChange = () => {
      if (document.visibilityState === "hidden") flushNow();
    };
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      flushNow();
      if (mediasRef.current.some((m) => m.status === "converting")) {
        e.preventDefault();
        e.returnValue = "";
      }
    };

    document.addEventListener("visibilitychange", onVisChange);
    window.addEventListener("pagehide", flushNow);
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => {
      document.removeEventListener("visibilitychange", onVisChange);
      window.removeEventListener("pagehide", flushNow);
      window.removeEventListener("beforeunload", onBeforeUnload);
    };
  }, []);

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

      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "y") {
        if (isInput) return;
        e.preventDefault();
        redo();
        return;
      }

      if (isInput || exportOpen || shortcutsOpen || aboutOpen) return;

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
        case "c":
        case "C":
          if (canClearGlitch) {
            e.preventDefault();
            clearGlitchAtPlayhead();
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
    aboutOpen,
    plan.totalFrames,
    canSplit,
    splitAtPlayhead,
    canInsertBloom,
    insertBloomAtPlayhead,
    canClearGlitch,
    clearGlitchAtPlayhead,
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

  const handleInsertSourceClip = useCallback(
    (mediaId: string, from: number, to: number, effect: "copy" | "glide") =>
      appendClip(mediaId, { from, to, effect }),
    [appendClip],
  );

  const handleSelectTimelineClip = useCallback((id: string) => {
    setSelectedClipId(id);
    setDrawerTab("inspector");
  }, []);

  const handleTimelinePlayhead = useCallback((frame: number) => {
    setMonitorMode("program");
    setPlayheadFrame(frame);
  }, []);

  const handleDropMediaOnTimeline = useCallback(
    (mediaId: string, idx?: number) =>
      appendClip(mediaId, { insertAtIndex: idx }),
    [appendClip],
  );

  const handleDuplicateSelected = useCallback(() => {
    if (selectedClipId) duplicateClip(selectedClipId);
  }, [selectedClipId, duplicateClip]);

  const handleDeleteSelected = useCallback(() => {
    if (selectedClipId) deleteClip(selectedClipId);
  }, [selectedClipId, deleteClip]);
  const handleCloseExport = useCallback(() => setExportOpen(false), []);
  const handleCloseShortcuts = useCallback(() => setShortcutsOpen(false), []);
  const handleCloseAbout = useCallback(() => setAboutOpen(false), []);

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
            <button
              type="button"
              className="nle-nav-link"
              onClick={() => setAboutOpen(true)}
            >
              About
            </button>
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
                applyProjectResolution(preset.width, preset.height);
              }
            }}
          >
            <optgroup label="Landscape">
              {RESOLUTION_PRESETS.filter((p) => p.group === "landscape").map(
                (p) => (
                  <option key={p.label} value={p.label}>
                    {p.label} ({p.width}x{p.height})
                  </option>
                ),
              )}
            </optgroup>
            <optgroup label="Vertical / Social">
              {RESOLUTION_PRESETS.filter((p) => p.group === "vertical").map(
                (p) => (
                  <option key={p.label} value={p.label}>
                    {p.label} ({p.width}x{p.height})
                  </option>
                ),
              )}
            </optgroup>
            {currentPresetValue === "custom" && (
              <option value="custom">
                Custom ({projectWidth}x{projectHeight})
              </option>
            )}
          </select>

          <button
            type="button"
            className={`nle-icon-btn${projectHeight > projectWidth ? " is-toggled" : ""}`}
            onClick={() => {
              applyProjectResolution(projectHeight, projectWidth);
            }}
            aria-pressed={projectHeight > projectWidth}
            aria-label="Swap portrait and landscape orientation"
            title={
              projectHeight > projectWidth
                ? "Vertical active (click to switch to landscape)"
                : "Landscape active (click to switch to vertical)"
            }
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
          {saveStatus !== "idle" && (
            <span
              className={`nle-count-tag nle-mono${
                saveStatus === "quota" ? " nle-text-warn" : ""
              }`}
              title={
                saveStatus === "quota"
                  ? "Browser storage limit reached; edits stay in RAM only"
                  : "Project and media clips autosave locally in IndexedDB"
              }
            >
              {saveStatus === "saving"
                ? "Saving..."
                : saveStatus === "restored"
                  ? "Restored"
                  : saveStatus === "quota"
                    ? "RAM only"
                    : "Saved"}
            </span>
          )}

          <button
            type="button"
            className="nle-btn nle-btn-sm"
            disabled={medias.length === 0 && clips.length === 0}
            onClick={handleResetProject}
            title="Clear current project and autosaved clips"
          >
            <span>New</span>
          </button>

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
            className="nle-btn nle-btn-sm nle-btn-primary"
            disabled={plan.totalFrames === 0 || hasMismatch || !activeDecoderConfig}
            onClick={() => setExportOpen(true)}
          >
            <DownloadIcon size={14} />
            <span>Export</span>
          </button>
        </div>
      </header>

      {/* Main NLE Workspace */}
      <main className="nle-workspace">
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
            onUploadFiles={handleUploadFiles}
            onSelectSourceMedia={handleSelectSourceMedia}
            onAddClipToTimeline={handleAddClipToTimeline}
            onDeleteMedia={deleteMedia}
            onCancelConversion={cancelConversion}
            onRetryConversion={retryConversion}
            onToggleFitMode={handleToggleFitMode}
            onResizeAll={handleResizeAll}
          />

          <Monitor
            mode={monitorMode}
            onModeChange={setMonitorMode}
            plan={plan}
            decoderConfig={activeDecoderConfig}
            playheadFrame={playheadFrame}
            onPlayheadChange={setPlayheadFrame}
            sourceMedia={sourceMedia}
            medias={medias}
            trimPreview={trimPreview}
            projectWidth={projectWidth}
            projectHeight={projectHeight}
            onInsertSourceClip={handleInsertSourceClip}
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
            onTrimPreviewChange={setTrimPreview}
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
          canClearGlitch={canClearGlitch}
          onSelectClip={handleSelectTimelineClip}
          onPlayheadChange={handleTimelinePlayhead}
          onUpdateClip={updateClip}
          onBeginTrim={recordHistorySnapshot}
          onTrimPreviewChange={setTrimPreview}
          onReorderClips={reorderClips}
          onDropMedia={handleDropMediaOnTimeline}
          onSplitAtPlayhead={splitAtPlayhead}
          onInsertBloomAtPlayhead={insertBloomAtPlayhead}
          onClearGlitchAtPlayhead={clearGlitchAtPlayhead}
          onInsertBloomCut={insertBloomCut}
          bloomSyncTime={bloomSyncTime}
          onToggleBloomSyncTime={() => setBloomSyncTime((v) => !v)}
          onDuplicateSelected={handleDuplicateSelected}
          onDeleteSelected={handleDeleteSelected}
        />
      </main>

      <ExportModal
        open={exportOpen}
        onClose={handleCloseExport}
        plan={plan}
        projectWidth={projectWidth}
        projectHeight={projectHeight}
        remuxUrl={remuxUrl}
        remuxMs={remuxMs}
        isRemuxing={isRemuxing}
        isBaking={isBaking}
        bakeProgress={bakeProgress}
        bakedUrl={bakedUrl}
        bakeMs={bakeMs}
        exportError={exportError}
        onRemux={handleRemux}
        onBake={handleBake}
      />

      <ShortcutsModal
        open={shortcutsOpen}
        onClose={handleCloseShortcuts}
      />

      <AboutModal open={aboutOpen} onClose={handleCloseAbout} />

      {isDraggingFiles && (
        <div className="nle-drop-overlay" aria-hidden="true">
          <div className="nle-drop-box">
            <strong>Drop videos to import</strong>
            <span>
              Multiple files encode in parallel using Web Workers and hardware
              WebCodecs.
            </span>
          </div>
        </div>
      )}
    </div>
  );
};
