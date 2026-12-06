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
  IngestMode,
  MoshPacket,
  SequencePlan,
} from "./types";

export type WorkerIngestResult = {
  poster: string;
  thumbnails: string[];
  pkts: MoshPacket[];
  keyframeIndices: number[];
  decoderConfig: VideoDecoderConfig;
  fps: number;
  durationSec: number;
  elapsedMs: number;
  mode: IngestMode;
};

export type WorkerBinaryResult = {
  url: string;
  elapsedMs: number;
};

type CachedIngest = {
  poster: string;
  thumbnails: string[];
  pkts: MoshPacket[];
  keyframeIndices: number[];
  decoderConfig: VideoDecoderConfig;
  fps: number;
  durationSec: number;
};

type WorkerEvent =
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
  | { type: "error"; jobId: string; error: string };

const ingestCache = new Map<string, CachedIngest>();
const activeWorkers = new Map<string, Worker>();

const makeCacheKey = (file: File, width: number, height: number) =>
  `${file.name}:${file.size}:${file.lastModified}:${width}x${height}`;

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

export const cancelWorkerJob = (jobId: string) => {
  const worker = activeWorkers.get(jobId);
  if (worker) {
    worker.postMessage({ type: "cancel", jobId });
    worker.terminate();
    activeWorkers.delete(jobId);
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
): Promise<WorkerIngestResult> => {
  const cacheKey = `${makeCacheKey(file, width, height)}:${forceTranscode ? "hw" : "auto"}`;
  const cached = ingestCache.get(cacheKey);
  if (cached) {
    onProgress(1);
    return {
      ...cached,
      elapsedMs: 1,
      mode: "cached",
    };
  }

  await acquireSlot();
  try {
    const worker = createWorker();
    activeWorkers.set(jobId, worker);

    return await new Promise<WorkerIngestResult>((resolve, reject) => {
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
          const result: CachedIngest = {
            poster,
            thumbnails,
            pkts,
            keyframeIndices,
            decoderConfig: msg.decoderConfig,
            fps: msg.fps,
            durationSec: msg.durationSec,
          };
          ingestCache.set(cacheKey, result);
          resolve({
            ...result,
            elapsedMs: msg.elapsedMs,
            mode: msg.mode,
          });
        } else if (msg.type === "error") {
          cleanup();
          reject(new Error(msg.error));
        }
      };

      worker.onerror = (err) => {
        cleanup();
        reject(new Error(err.message || "Media worker failed."));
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
        existingDescription: existingDesc,
        forceTranscode,
      });
    });
  } finally {
    releaseSlot();
  }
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
      },
      transferables,
    );
  });
};
