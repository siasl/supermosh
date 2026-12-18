import { CancelledError } from "./engine";
import {
  cancelFfmpegFallbackJob,
  transcodeWithFfmpegFallback,
} from "./ffmpegFallback";
import {
  cloneDecoderConfig,
  type PacketSlab,
  packRawPacketsToSlab,
  type RawPacketInput,
  toDescriptionBytes,
  unpackSlabToPackets,
} from "./packetSlab";
import type {
  ExportVideoCodec,
  FitMode,
  IngestMode,
  MoshPacket,
  SequencePlan,
} from "./types";

export type WorkerIngestResult = {
  poster: string;
  thumbnails: string[];
  thumbnailBlobs: Blob[];
  packedSlab: PacketSlab;
  pkts: MoshPacket[];
  keyframeIndices: number[];
  decoderConfig: VideoDecoderConfig;
  fps: number;
  durationSec: number;
  elapsedMs: number;
  mode: IngestMode;
  compatibleFile?: File;
};

export type WorkerBinaryResult = {
  url: string;
  elapsedMs: number;
};

type CachedIngest = {
  poster: string;
  thumbnails: string[];
  thumbnailBlobs: Blob[];
  packedSlab: PacketSlab;
  pkts: MoshPacket[];
  keyframeIndices: number[];
  decoderConfig: VideoDecoderConfig;
  fps: number;
  durationSec: number;
  compatibleFile?: File;
};

export type WorkerProbeResult = {
  codedWidth: number;
  codedHeight: number;
  displayWidth: number;
  displayHeight: number;
  rotation: number;
  isVertical: boolean;
};

type WorkerEvent =
  | { type: "probe_done"; jobId: string; probe: WorkerProbeResult | null }
  | { type: "progress"; jobId: string; progress: number }
  | {
      type: "ingest_done";
      jobId: string;
      mode: "direct" | "hardware";
      elapsedMs: number;
      packed: PacketSlab;
      decoderConfig: VideoDecoderConfig;
      thumbnails: Blob[];
      fps: number;
      durationSec: number;
    }
  | {
      type: "remux_done";
      jobId: string;
      buffer: ArrayBuffer;
      elapsedMs: number;
    }
  | {
      type: "bake_done";
      jobId: string;
      buffer: ArrayBuffer;
      elapsedMs: number;
    }
  | {
      type: "error";
      jobId: string;
      error: string;
      fallbackRecommended?: boolean;
    };

const ingestCache = new Map<string, CachedIngest>();
const activeWorkers = new Map<string, Worker>();
const cancelledPoolJobs = new Set<string>();

const makeCacheKey = (
  file: File,
  width: number,
  height: number,
  fitMode: FitMode,
) =>
  `v3-1ref:${file.name}:${file.size}:${file.lastModified}:${width}x${height}:${fitMode}`;

const createWorker = () =>
  new Worker(new URL("./mediaWorker.ts", import.meta.url), {
    type: "module",
  });

const MAX_CONCURRENCY =
  typeof navigator !== "undefined"
    ? Math.max(2, Math.min(3, Math.floor((navigator.hardwareConcurrency || 4) / 2)))
    : 2;

let runningCount = 0;
const waitQueue: (() => void)[] = [];

const acquireSlot = async () => {
  if (runningCount < MAX_CONCURRENCY) {
    runningCount++;
    return;
  }
  await new Promise<void>((resolve) => waitQueue.push(resolve));
  runningCount++;
};

const releaseSlot = () => {
  runningCount = Math.max(0, runningCount - 1);
  const next = waitQueue.shift();
  if (next) next();
};

export const probeMediaInWorker = async (
  file: File,
): Promise<WorkerProbeResult | null> => {
  const jobId = `probe-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const worker = createWorker();
  return await new Promise<WorkerProbeResult | null>((resolve) => {
    const timer = setTimeout(() => {
      worker.terminate();
      resolve(null);
    }, 2500);

    const finish = (res: WorkerProbeResult | null) => {
      clearTimeout(timer);
      worker.terminate();
      resolve(res);
    };

    worker.onmessage = (evt: MessageEvent<WorkerEvent>) => {
      const msg = evt.data;
      if (msg.jobId !== jobId) return;
      if (msg.type === "probe_done") {
        finish(msg.probe);
      } else if (msg.type === "error") {
        finish(null);
      }
    };

    worker.onerror = () => finish(null);
    worker.postMessage({ type: "probe", jobId, file });
  });
};

export const cancelWorkerJob = (jobId: string) => {
  cancelledPoolJobs.add(jobId);
  cancelFfmpegFallbackJob(jobId);
  const worker = activeWorkers.get(jobId);
  if (worker) {
    worker.postMessage({ type: "cancel", jobId });
    worker.terminate();
    activeWorkers.delete(jobId);
  }
};

type WorkerAttempt =
  | { ok: true; result: WorkerIngestResult }
  | { ok: false; error: Error; fallbackRecommended: boolean };

const runWorkerIngestOnce = async (
  jobId: string,
  file: File,
  width: number,
  height: number,
  existingDecoderConfig: VideoDecoderConfig | null,
  onProgress: (p: number) => void,
  forceTranscode: boolean,
  fitMode: FitMode,
): Promise<WorkerAttempt> => {
  await acquireSlot();
  try {
    if (cancelledPoolJobs.has(jobId)) {
      return { ok: false, error: new CancelledError(), fallbackRecommended: false };
    }

    const worker = createWorker();
    activeWorkers.set(jobId, worker);

    return await new Promise<WorkerAttempt>((resolve) => {
      const cleanup = () => {
        if (activeWorkers.get(jobId) === worker) {
          activeWorkers.delete(jobId);
        }
        worker.terminate();
      };

      worker.onmessage = (evt: MessageEvent<WorkerEvent>) => {
        const msg = evt.data;
        if (msg.jobId !== jobId) return;

        if (msg.type === "progress") {
          onProgress(msg.progress);
        } else if (msg.type === "ingest_done") {
          cleanup();
          const pkts = unpackSlabToPackets(msg.packed);
          const keyframeIndices: number[] = [];
          for (let i = 0; i < pkts.length; i++) {
            if (pkts[i].type === "key") keyframeIndices.push(i);
          }
          const thumbnails = msg.thumbnails.map((b) => URL.createObjectURL(b));
          const poster = thumbnails[0] ?? "";
          resolve({
            ok: true,
            result: {
              poster,
              thumbnails,
              thumbnailBlobs: msg.thumbnails,
              packedSlab: msg.packed,
              pkts,
              keyframeIndices,
              decoderConfig: msg.decoderConfig,
              fps: msg.fps,
              durationSec: msg.durationSec,
              elapsedMs: msg.elapsedMs,
              mode: msg.mode,
            },
          });
        } else if (msg.type === "error") {
          cleanup();
          resolve({
            ok: false,
            error: new Error(msg.error),
            fallbackRecommended: Boolean(msg.fallbackRecommended),
          });
        }
      };

      worker.onerror = (err) => {
        cleanup();
        resolve({
          ok: false,
          error: new Error(err.message || "Media worker failed."),
          fallbackRecommended: false,
        });
      };

      const existingDesc = existingDecoderConfig
        ? toDescriptionBytes(existingDecoderConfig.description)?.slice() ?? null
        : null;

      worker.postMessage({
        type: "ingest",
        jobId,
        file,
        width,
        height,
        fitMode,
        existingDescription: existingDesc,
        forceTranscode,
      });
    });
  } finally {
    releaseSlot();
  }
};

export const ingestMediaInWorker = async (
  jobId: string,
  file: File,
  width: number,
  height: number,
  existingDecoderConfig: VideoDecoderConfig | null,
  onProgress: (p: number) => void,
  forceTranscode = false,
  onStage?: (stage: string) => void,
  fitMode: FitMode = "contain",
): Promise<WorkerIngestResult> => {
  cancelledPoolJobs.delete(jobId);

  const cacheKey = `${makeCacheKey(file, width, height, fitMode)}:${forceTranscode ? "hw" : "auto"}`;
  const cached = ingestCache.get(cacheKey);
  if (cached) {
    onProgress(1);
    return {
      ...cached,
      elapsedMs: 1,
      mode: "cached",
    };
  }

  const t0 = performance.now();
  onStage?.("Worker H.264");

  const firstAttempt = await runWorkerIngestOnce(
    jobId,
    file,
    width,
    height,
    existingDecoderConfig,
    onProgress,
    forceTranscode,
    fitMode,
  );

  if (firstAttempt.ok) {
    const { elapsedMs, mode, ...cacheable } = firstAttempt.result;
    ingestCache.set(cacheKey, cacheable);
    return { ...cacheable, elapsedMs, mode };
  }

  if (cancelledPoolJobs.has(jobId) || !firstAttempt.fallbackRecommended) {
    cancelledPoolJobs.delete(jobId);
    throw firstAttempt.error;
  }

  // Automatic lazy FFmpeg.wasm fallback for incompatible containers/codecs (ProRes, MJPEG, 10-bit, AVI, MKV, etc.)
  const compatibleFile = await transcodeWithFfmpegFallback(
    jobId,
    file,
    width,
    height,
    onProgress,
    onStage,
    fitMode,
  );

  if (cancelledPoolJobs.has(jobId)) {
    cancelledPoolJobs.delete(jobId);
    throw new CancelledError();
  }

  onStage?.("Extracting packets");
  const secondAttempt = await runWorkerIngestOnce(
    jobId,
    compatibleFile,
    width,
    height,
    existingDecoderConfig,
    (p) => onProgress(0.85 + p * 0.15),
    forceTranscode,
    fitMode,
  );

  if (!secondAttempt.ok) {
    throw secondAttempt.error;
  }

  const totalElapsedMs = Math.round(performance.now() - t0);
  const { elapsedMs: _innerMs, mode: _innerMode, ...base } = secondAttempt.result;
  void _innerMs;
  void _innerMode;

  const finalCached: CachedIngest = {
    ...base,
    compatibleFile,
  };
  ingestCache.set(cacheKey, finalCached);

  return {
    ...finalCached,
    elapsedMs: totalElapsedMs,
    mode: "ffmpeg",
  };
};

const packSequencePlan = (plan: SequencePlan) => {
  const raw: RawPacketInput[] = new Array(plan.packets.length);
  for (let i = 0; i < plan.packets.length; i++) {
    const ref = plan.packets[i];
    raw[i] = {
      data: ref.pkt.data,
      isKey: ref.keptKeyframe,
      timestamp: ref.outputTimestamp,
      duration: ref.outputDuration,
    };
  }
  return packRawPacketsToSlab(raw);
};

export const remuxPlanInWorker = async (
  plan: SequencePlan,
  decoderConfig: VideoDecoderConfig,
): Promise<WorkerBinaryResult> => {
  const jobId = `remux-${Date.now()}`;
  const worker = createWorker();
  const { packed, transferables } = packSequencePlan(plan);

  return await new Promise<WorkerBinaryResult>((resolve, reject) => {
    const cleanup = () => worker.terminate();

    worker.onmessage = (evt: MessageEvent<WorkerEvent>) => {
      const msg = evt.data;
      if (msg.jobId !== jobId) return;
      if (msg.type === "remux_done") {
        cleanup();
        const url = URL.createObjectURL(
          new Blob([msg.buffer], { type: "video/mp4" }),
        );
        resolve({ url, elapsedMs: msg.elapsedMs });
      } else if (msg.type === "error") {
        cleanup();
        reject(new Error(msg.error));
      }
    };

    worker.onerror = (err) => {
      cleanup();
      reject(new Error(err.message || "Remux worker failed."));
    };

    worker.postMessage(
      {
        type: "remux",
        jobId,
        packed,
        decoderConfig: cloneDecoderConfig(decoderConfig),
      },
      transferables,
    );
  });
};

export const bakePlanInWorker = async (
  plan: SequencePlan,
  decoderConfig: VideoDecoderConfig,
  width: number,
  height: number,
  codec: ExportVideoCodec,
  onProgress: (p: number) => void,
): Promise<WorkerBinaryResult> => {
  const jobId = `bake-${Date.now()}`;
  const worker = createWorker();
  const { packed, transferables } = packSequencePlan(plan);

  // Collect clean media slabs ONLY for medias referenced by mid-clip clean resets or glitch fade-outs
  const mediaById = new Map(plan.clips.map((cl) => [cl.media.id, cl.media]));
  const cleanMediaIndexMap = new Map<string, number>();
  const cleanMediaSlabs: {
    packed: PacketSlab;
    decoderConfig: VideoDecoderConfig;
  }[] = [];
  const epochPrerolls: {
    outputFrame: number;
    mediaIndex: number;
    prerollCount: number;
  }[] = [];
  const fadeOverlays: {
    outputFrame: number;
    mediaIndex: number;
    sourceFrame: number;
    alpha: number;
    moshAlpha: number;
    blendMode: GlobalCompositeOperation;
  }[] = [];

  const ensureCleanMediaIndex = (mediaId: string): number => {
    const existing = cleanMediaIndexMap.get(mediaId);
    if (existing !== undefined) return existing;
    const media = mediaById.get(mediaId);
    if (!media || media.pkts.length === 0) return -1;
    const raw: RawPacketInput[] = media.pkts.map((p) => ({
      data: p.data,
      isKey: p.type === "key",
      timestamp: p.timestamp,
      duration: p.duration,
    }));
    const packedClean = packRawPacketsToSlab(raw);
    transferables.push(...packedClean.transferables);
    const idx = cleanMediaSlabs.length;
    cleanMediaIndexMap.set(mediaId, idx);
    cleanMediaSlabs.push({
      packed: packedClean.packed,
      decoderConfig: cloneDecoderConfig(media.decoderConfig ?? decoderConfig),
    });
    return idx;
  };

  for (let i = 0; i < plan.packets.length; i++) {
    const ref = plan.packets[i];
    if (ref.cleanResetPreroll && ref.sourceFrame > 0) {
      const mIdx = ensureCleanMediaIndex(ref.mediaId);
      if (mIdx >= 0) {
        epochPrerolls.push({
          outputFrame: i,
          mediaIndex: mIdx,
          prerollCount: ref.sourceFrame,
        });
      }
    }
    const hasComposite =
      ref.moshAlpha !== undefined ||
      (ref.cleanFadeAlpha !== undefined &&
        ref.cleanFadeAlpha > 0 &&
        ref.cleanFadeAlpha < 1);
    if (hasComposite) {
      const mIdx = ensureCleanMediaIndex(ref.mediaId);
      if (mIdx >= 0) {
        const moshAlpha =
          ref.moshAlpha !== undefined
            ? ref.moshAlpha
            : 1 - (ref.cleanFadeAlpha ?? 0);
        fadeOverlays.push({
          outputFrame: i,
          mediaIndex: mIdx,
          sourceFrame: ref.sourceFrame,
          alpha: 1 - moshAlpha,
          moshAlpha,
          blendMode: ref.blendMode ?? "source-over",
        });
      }
    }
  }

  return await new Promise<WorkerBinaryResult>((resolve, reject) => {
    const cleanup = () => worker.terminate();

    worker.onmessage = (evt: MessageEvent<WorkerEvent>) => {
      const msg = evt.data;
      if (msg.jobId !== jobId) return;
      if (msg.type === "progress") {
        onProgress(msg.progress);
      } else if (msg.type === "bake_done") {
        cleanup();
        const url = URL.createObjectURL(
          new Blob([msg.buffer], { type: "video/mp4" }),
        );
        resolve({ url, elapsedMs: msg.elapsedMs });
      } else if (msg.type === "error") {
        cleanup();
        reject(new Error(msg.error));
      }
    };

    worker.onerror = (err) => {
      cleanup();
      reject(new Error(err.message || "Bake worker failed."));
    };

    worker.postMessage(
      {
        type: "bake",
        jobId,
        packed,
        decoderConfig: cloneDecoderConfig(decoderConfig),
        width,
        height,
        codec,
        cleanMediaSlabs,
        epochPrerolls,
        fadeOverlays,
      },
      transferables,
    );
  });
};
