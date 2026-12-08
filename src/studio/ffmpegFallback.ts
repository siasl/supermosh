import type { FFmpeg } from "@ffmpeg/ffmpeg";

import { CancelledError } from "./engine";
import type { FitMode } from "./types";

let ffmpegInstance: FFmpeg | null = null;
let ffmpegLoadPromise: Promise<FFmpeg> | null = null;
let activeJobId: string | null = null;
const cancelledFallbackJobs = new Set<string>();

// Serialize FFmpeg.wasm exec calls since one WASM instance handles one command at a time
let queueTail: Promise<void> = Promise.resolve();

const BASE_PREFIX = (import.meta.env.BASE_URL || "/").replace(/\/$/, "");

const FFMPEG_CORE_BASES = [
  ...(import.meta.env.DEV ? ["/node_modules/@ffmpeg/core/dist/esm"] : []),
  BASE_PREFIX || ".",
  "https://unpkg.com/@ffmpeg/core@0.12.10/dist/esm",
  "https://cdn.jsdelivr.net/npm/@ffmpeg/core@0.12.10/dist/esm",
];

const getExtension = (filename: string): string => {
  const match = filename.toLowerCase().match(/\.([a-z0-9]{2,5})$/);
  return match ? match[1] : "bin";
};

const loadFfmpeg = async (onStage?: (stage: string) => void): Promise<FFmpeg> => {
  if (ffmpegInstance) return ffmpegInstance;
  if (ffmpegLoadPromise) return ffmpegLoadPromise;

  ffmpegLoadPromise = (async () => {
    onStage?.("Loading FFmpeg fallback");
    const [{ FFmpeg: FFmpegCtor }, { toBlobURL }] = await Promise.all([
      import("@ffmpeg/ffmpeg"),
      import("@ffmpeg/util"),
    ]);

    const ffmpeg = new FFmpegCtor();
    let lastErr: unknown = null;

    for (const base of FFMPEG_CORE_BASES) {
      try {
        const [coreURL, wasmURL] = await Promise.all([
          toBlobURL(`${base}/ffmpeg-core.js`, "text/javascript"),
          toBlobURL(`${base}/ffmpeg-core.wasm`, "application/wasm"),
        ]);
        await ffmpeg.load({ coreURL, wasmURL });
        ffmpegInstance = ffmpeg;
        return ffmpeg;
      } catch (err) {
        lastErr = err;
      }
    }

    ffmpegLoadPromise = null;
    throw new Error(
      `Failed to load FFmpeg fallback (${lastErr instanceof Error ? lastErr.message : String(lastErr)}).`,
    );
  })();

  return ffmpegLoadPromise;
};

export const cancelFfmpegFallbackJob = (jobId: string) => {
  cancelledFallbackJobs.add(jobId);
  if (activeJobId === jobId && ffmpegInstance) {
    try {
      ffmpegInstance.terminate();
    } catch {
      // ignore
    }
    ffmpegInstance = null;
    ffmpegLoadPromise = null;
    activeJobId = null;
  }
};

export const transcodeWithFfmpegFallback = async (
  jobId: string,
  file: File,
  width: number,
  height: number,
  onProgress: (p: number) => void,
  onStage?: (stage: string) => void,
  fitMode: FitMode = "contain",
): Promise<File> => {
  const previous = queueTail;
  let releaseQueue: () => void = () => {};
  queueTail = new Promise<void>((resolve) => {
    releaseQueue = resolve;
  });

  await previous;

  try {
    if (cancelledFallbackJobs.has(jobId)) {
      throw new CancelledError();
    }

    const ffmpeg = await loadFfmpeg(onStage);
    if (cancelledFallbackJobs.has(jobId)) {
      throw new CancelledError();
    }

    const { fetchFile } = await import("@ffmpeg/util");
    activeJobId = jobId;
    onStage?.("FFmpeg fallback");

    const safeId = jobId.replace(/[^a-zA-Z0-9_-]/g, "");
    const ext = getExtension(file.name);
    const inputName = `in_${safeId}.${ext}`;
    const outputName = `out_${safeId}.mp4`;

    const handleProgress = (evt: { progress: number }) => {
      if (activeJobId !== jobId) return;
      const clamped = Math.max(0, Math.min(1, evt.progress || 0));
      onProgress(clamped * 0.85);
    };

    ffmpeg.on("progress", handleProgress);

    try {
      await ffmpeg.writeFile(inputName, await fetchFile(file));

      if (cancelledFallbackJobs.has(jobId)) {
        throw new CancelledError();
      }

      const evenW = Math.max(2, Math.round(width / 2) * 2);
      const evenH = Math.max(2, Math.round(height / 2) * 2);
      const level = evenW * evenH > 2_097_152 ? "5.1" : "4.2";
      const vf =
        fitMode === "contain"
          ? `scale=${evenW}:${evenH}:force_original_aspect_ratio=decrease,pad=${evenW}:${evenH}:(ow-iw)/2:(oh-ih)/2:black,setsar=1`
          : `scale=${evenW}:${evenH}:force_original_aspect_ratio=increase,crop=${evenW}:${evenH},setsar=1`;
      const exitCode = await ffmpeg.exec([
        "-i",
        inputName,
        "-an",
        "-vf",
        vf,
        "-c:v",
        "libx264",
        "-profile:v",
        "baseline",
        "-level",
        level,
        "-preset",
        "ultrafast",
        "-crf",
        "18",
        "-bf",
        "0",
        "-refs",
        "1",
        "-g",
        "999999",
        "-keyint_min",
        "999999",
        "-sc_threshold",
        "0",
        "-pix_fmt",
        "yuv420p",
        "-movflags",
        "+faststart",
        outputName,
      ]);

      if (cancelledFallbackJobs.has(jobId)) {
        throw new CancelledError();
      }
      if (exitCode !== 0) {
        throw new Error(`FFmpeg could not convert ${file.name} (exit ${exitCode}).`);
      }

      const raw = await ffmpeg.readFile(outputName);
      if (!(raw instanceof Uint8Array) || raw.byteLength === 0) {
        throw new Error("FFmpeg produced an empty MP4 file.");
      }

      const copy = new Uint8Array(raw.byteLength);
      copy.set(raw);
      const baseName = file.name.replace(/\.[^.]+$/, "");
      return new File([copy], `${baseName}.mp4`, {
        type: "video/mp4",
        lastModified: file.lastModified,
      });
    } finally {
      ffmpeg.off("progress", handleProgress);
      if (activeJobId === jobId) activeJobId = null;
      try {
        await ffmpeg.deleteFile(inputName);
      } catch {
        // ignore
      }
      try {
        await ffmpeg.deleteFile(outputName);
      } catch {
        // ignore
      }
    }
  } finally {
    cancelledFallbackJobs.delete(jobId);
    releaseQueue();
  }
};
