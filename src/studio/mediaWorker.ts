import {
  ALL_FORMATS,
  BlobSource,
  BufferTarget,
  canEncodeVideo,
  EncodedPacket,
  EncodedPacketSink,
  EncodedVideoPacketSource,
  Input,
  Mp4OutputFormat,
  Output,
  QUALITY_HIGH,
  type VideoCodec,
  VideoSample,
  VideoSampleSink,
  VideoSampleSource,
} from "mediabunny";

import {
  areDescriptionsEqual,
  cloneDecoderConfig,
  type PacketSlab,
  packRawPacketsToSlab,
  type RawPacketInput,
  unpackSlabToPackets,
} from "./packetSlab";

type IngestRequest = {
  type: "ingest";
  jobId: string;
  file: File;
  width: number;
  height: number;
  fitMode?: "contain" | "cover";
  existingDescription?: Uint8Array | null;
  forceTranscode?: boolean;
};

type RemuxRequest = {
  type: "remux";
  jobId: string;
  packed: PacketSlab;
  decoderConfig: VideoDecoderConfig;
};

type BakeCleanMediaSlab = {
  packed: PacketSlab;
  decoderConfig: VideoDecoderConfig;
};

type BakeEpochPreroll = {
  outputFrame: number;
  mediaIndex: number;
  prerollCount: number;
};

type BakeFadeOverlay = {
  outputFrame: number;
  mediaIndex: number;
  sourceFrame: number;
  alpha: number;
  moshAlpha?: number;
  blendMode?: GlobalCompositeOperation;
};

type BakeRequest = {
  type: "bake";
  jobId: string;
  packed: PacketSlab;
  decoderConfig: VideoDecoderConfig;
  width: number;
  height: number;
  codec: VideoCodec;
  cleanMediaSlabs?: BakeCleanMediaSlab[];
  epochPrerolls?: BakeEpochPreroll[];
  fadeOverlays?: BakeFadeOverlay[];
};

type ProbeRequest = {
  type: "probe";
  jobId: string;
  file: File;
};

type CancelRequest = {
  type: "cancel";
  jobId: string;
};

type WorkerRequest =
  | ProbeRequest
  | IngestRequest
  | RemuxRequest
  | BakeRequest
  | CancelRequest;

const cancelledJobs = new Set<string>();
const FILMSTRIP_COUNT = 10;
const PROGRESS_INTERVAL_MS = 80;

class FallbackRecommendedError extends Error {
  readonly fallbackRecommended = true;
  constructor(message: string) {
    super(message);
    this.name = "FallbackRecommendedError";
  }
}

const SAFE_8BIT_FORMATS = new Set<string>([
  "I420",
  "I420A",
  "NV12",
  "RGBA",
  "RGBX",
  "BGRA",
  "BGRX",
]);

const isDirectEncodable8Bit = (frame: VideoFrame): boolean => {
  if (!frame.format || !SAFE_8BIT_FORMATS.has(frame.format)) return false;
  const transfer = frame.colorSpace?.transfer as string | null | undefined;
  if (transfer === "pq" || transfer === "hlg") return false;
  return true;
};

const buildCleanDecoderConfig = (
  sourceConfig: VideoDecoderConfig,
  hardwareAcceleration: HardwareAcceleration,
): VideoDecoderConfig => ({
  codec: sourceConfig.codec,
  ...(sourceConfig.codedWidth ? { codedWidth: sourceConfig.codedWidth } : {}),
  ...(sourceConfig.codedHeight ? { codedHeight: sourceConfig.codedHeight } : {}),
  ...(sourceConfig.displayAspectWidth
    ? { displayAspectWidth: sourceConfig.displayAspectWidth }
    : {}),
  ...(sourceConfig.displayAspectHeight
    ? { displayAspectHeight: sourceConfig.displayAspectHeight }
    : {}),
  ...(sourceConfig.description ? { description: sourceConfig.description } : {}),
  hardwareAcceleration,
});

const pickDecoderConfig = async (
  sourceConfig: VideoDecoderConfig,
): Promise<VideoDecoderConfig> => {
  const hwCandidate = buildCleanDecoderConfig(sourceConfig, "prefer-hardware");
  try {
    const hwSupport = await VideoDecoder.isConfigSupported(hwCandidate);
    if (hwSupport.supported) {
      return hwCandidate;
    }
  } catch {
    // Fall through to software/default preference
  }

  const swCandidate = buildCleanDecoderConfig(sourceConfig, "no-preference");
  try {
    const swSupport = await VideoDecoder.isConfigSupported(swCandidate);
    if (swSupport.supported) {
      return swCandidate;
    }
  } catch {
    // Handled below
  }

  throw new FallbackRecommendedError(
    `Browser WebCodecs cannot decode codec ${sourceConfig.codec}.`,
  );
};

const workerScope = self as unknown as {
  postMessage: (message: unknown, transfer?: Transferable[]) => void;
};

const postProgress = (jobId: string, progress: number) => {
  workerScope.postMessage({ type: "progress", jobId, progress });
};

const pickEncoderConfig = async (
  width: number,
  height: number,
): Promise<VideoEncoderConfig> => {
  const pixels = width * height;
  // Uniform level + 30fps encoder config per resolution so cross-clip SPS/PPS (avcC) match identically.
  // Prefer software OpenH264 first because it encodes true single-reference (max_num_ref_frames=1)
  // Constrained Baseline H.264, which blooms cleanly and avoids macOS VideoToolbox's 5-ref DPB errors.
  const levelHex = pixels > 2_097_152 ? "33" : "2a";
  const bitrate = Math.max(
    2_000_000,
    Math.min(18_000_000, Math.round(pixels * 5.5)),
  );
  const framerate = 30;

  const candidates: VideoEncoderConfig[] = [
    {
      codec: `avc1.4200${levelHex}`,
      width,
      height,
      bitrate,
      framerate,
      hardwareAcceleration: "prefer-software",
      latencyMode: "realtime",
      avc: { format: "avc" },
    },
    {
      codec: `avc1.42c0${levelHex}`,
      width,
      height,
      bitrate,
      framerate,
      hardwareAcceleration: "prefer-software",
      latencyMode: "realtime",
      avc: { format: "avc" },
    },
    {
      codec: `avc1.42c0${levelHex}`,
      width,
      height,
      bitrate,
      framerate,
      hardwareAcceleration: "no-preference",
      latencyMode: "quality",
      avc: { format: "avc" },
    },
    {
      codec: `avc1.42e0${levelHex}`,
      width,
      height,
      bitrate,
      framerate,
      hardwareAcceleration: "prefer-hardware",
      latencyMode: "realtime",
      avc: { format: "avc" },
    },
    {
      codec: `avc1.4d40${levelHex}`,
      width,
      height,
      bitrate,
      framerate,
      hardwareAcceleration: "no-preference",
      latencyMode: "realtime",
      avc: { format: "avc" },
    },
  ];

  for (const cfg of candidates) {
    try {
      const support = await VideoEncoder.isConfigSupported(cfg);
      if (support.supported && support.config) {
        return { ...cfg, ...support.config, avc: { format: "avc" } };
      }
    } catch {
      // Try next candidate
    }
  }

  throw new Error(
    `No supported H.264 encoder config for ${width}x${height} in this browser.`,
  );
};

const drawFittedFrame = (
  source: VideoFrame | VideoSample,
  srcW: number,
  srcH: number,
  canvas: OffscreenCanvas,
  ctx: OffscreenCanvasRenderingContext2D,
  fitMode: "contain" | "cover",
) => {
  ctx.fillStyle = "#000000";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  const scale =
    fitMode === "contain"
      ? Math.min(canvas.width / srcW, canvas.height / srcH)
      : Math.max(canvas.width / srcW, canvas.height / srcH);
  const drawW = srcW * scale;
  const drawH = srcH * scale;
  const dx = (canvas.width - drawW) / 2;
  const dy = (canvas.height - drawH) / 2;
  if ("draw" in source) {
    source.draw(ctx, dx, dy, drawW, drawH);
  } else {
    ctx.drawImage(source, dx, dy, drawW, drawH);
  }
};

const getThumbSize = (width: number, height: number) => {
  const maxSide = 96;
  if (height > width) {
    return {
      thumbW: Math.max(32, Math.round((maxSide * width) / height)),
      thumbH: maxSide,
    };
  }
  return {
    thumbW: maxSide,
    thumbH: Math.max(32, Math.round((maxSide * height) / width)),
  };
};

const handleProbe = async (req: ProbeRequest) => {
  const input = new Input({
    formats: ALL_FORMATS,
    source: new BlobSource(req.file),
  });
  const track = await input.getPrimaryVideoTrack();
  if (!track) {
    workerScope.postMessage({ type: "probe_done", jobId: req.jobId, probe: null });
    return;
  }
  const [codedW, codedH, rotation] = await Promise.all([
    track.getCodedWidth(),
    track.getCodedHeight(),
    track.getRotation(),
  ]);
  const rotated = rotation === 90 || rotation === 270;
  const displayWidth = rotated ? codedH : codedW;
  const displayHeight = rotated ? codedW : codedH;
  workerScope.postMessage({
    type: "probe_done",
    jobId: req.jobId,
    probe: {
      codedWidth: codedW,
      codedHeight: codedH,
      displayWidth,
      displayHeight,
      rotation,
      isVertical: displayHeight > displayWidth,
    },
  });
};

const captureThumbnailsFromTrack = async (
  track: NonNullable<Awaited<ReturnType<Input["getPrimaryVideoTrack"]>>>,
  duration: number,
  width: number,
  height: number,
): Promise<Blob[]> => {
  const { thumbW, thumbH } = getThumbSize(width, height);
  const canvas = new OffscreenCanvas(thumbW, thumbH);
  const ctx = canvas.getContext("2d", { alpha: false });
  if (!ctx) return [];

  const sink = new VideoSampleSink(track);
  const count = Math.min(FILMSTRIP_COUNT, Math.max(1, Math.ceil(duration * 2)));
  const timestamps = Array.from({ length: count }, (_, i) =>
    Math.max(0, (i / Math.max(1, count)) * Math.max(0.01, duration - 0.05)),
  );

  const blobs: Blob[] = [];
  for await (const sample of sink.samplesAtTimestamps(timestamps)) {
    if (!sample) continue;
    drawFittedFrame(
      sample,
      sample.displayWidth || sample.codedWidth || thumbW,
      sample.displayHeight || sample.codedHeight || thumbH,
      canvas,
      ctx,
      "contain",
    );
    sample.close();
    blobs.push(
      await canvas.convertToBlob({ type: "image/jpeg", quality: 0.65 }),
    );
  }
  return blobs;
};

const handleIngest = async (req: IngestRequest) => {
  const t0 = performance.now();
  const {
    jobId,
    file,
    width,
    height,
    fitMode = "contain",
    existingDescription,
    forceTranscode,
  } = req;

  const input = new Input({
    formats: ALL_FORMATS,
    source: new BlobSource(file),
  });

  let track: Awaited<ReturnType<Input["getPrimaryVideoTrack"]>>;
  try {
    track = await input.getPrimaryVideoTrack();
  } catch (err) {
    throw new FallbackRecommendedError(
      `Unsupported container format (${err instanceof Error ? err.message : String(err)}).`,
    );
  }
  if (!track) {
    throw new FallbackRecommendedError("No readable video track found in this container.");
  }
  const canDecode = await track.canDecode();
  if (!canDecode) {
    throw new FallbackRecommendedError(
      "This browser cannot decode the video codec directly.",
    );
  }

  const sourceDecoderConfig = await track.getDecoderConfig();
  if (!sourceDecoderConfig) {
    throw new FallbackRecommendedError(
      "Could not read WebCodecs decoder config from video track.",
    );
  }

  const [codedW, codedH, rotation, durationRaw, packetStats] =
    await Promise.all([
      track.getCodedWidth(),
      track.getCodedHeight(),
      track.getRotation(),
      track.computeDuration(),
      track.computePacketStats(120),
    ]);

  const duration = Math.max(0.033, durationRaw || 1);
  const estimatedFps = Math.max(
    1,
    Math.min(
      120,
      Math.round(
        isFinite(packetStats.averagePacketRate) &&
          packetStats.averagePacketRate > 0
          ? packetStats.averagePacketRate
          : 30,
      ),
    ),
  );

  // Fast Path: Already Constrained/Baseline H.264 at exact dimensions, 0 rotation, compatible SPS/PPS
  const isBaselineH264 = /^avc1\.42/i.test(sourceDecoderConfig.codec);
  const dimsMatch = codedW === width && codedH === height && rotation === 0;
  const descCompatible =
    !existingDescription ||
    areDescriptionsEqual(sourceDecoderConfig.description, existingDescription);

  if (!forceTranscode && isBaselineH264 && dimsMatch && descCompatible) {
    const pktSink = new EncodedPacketSink(track);
    const directPackets: RawPacketInput[] = [];
    let prevTs = -Infinity;
    let monotonic = true;

    for await (const pkt of pktSink.packets()) {
      if (cancelledJobs.has(jobId)) return;
      if (pkt.timestamp < prevTs - 0.0005) {
        monotonic = false;
        break;
      }
      prevTs = pkt.timestamp;
      directPackets.push({
        data: pkt.data,
        isKey: pkt.type === "key",
        timestamp: pkt.timestamp,
        duration: pkt.duration || 1 / estimatedFps,
      });
    }

    if (monotonic && directPackets.length > 0) {
      postProgress(jobId, 0.7);
      const thumbnails = await captureThumbnailsFromTrack(
        track,
        duration,
        width,
        height,
      );
      if (cancelledJobs.has(jobId)) return;

      const { packed, transferables } = packRawPacketsToSlab(directPackets);
      const totalDur = directPackets.reduce((a, p) => a + p.duration, 0);
      const fps =
        totalDur > 0 ? Math.max(1, Math.round(directPackets.length / totalDur)) : estimatedFps;
      const elapsedMs = Math.round(performance.now() - t0);

      postProgress(jobId, 1);
      workerScope.postMessage(
        {
          type: "ingest_done",
          jobId,
          mode: "direct",
          elapsedMs,
          packed,
          decoderConfig: cloneDecoderConfig(sourceDecoderConfig),
          thumbnails,
          fps,
          durationSec: totalDur,
        },
        transferables,
      );
      return;
    }
  }

  // Pipelined WebCodecs Transcode Path (GPU decode + single-ref Baseline H.264 encode, 1 keyframe at frame 0!)
  const encoderConfig = await pickEncoderConfig(width, height);

  const encodedPackets: RawPacketInput[] = [];
  let outputDecoderConfig: VideoDecoderConfig | null = null;
  let fatalError: Error | null = null;

  const needsCanvasResize =
    codedW !== width || codedH !== height || rotation !== 0;

  let resizeCanvas: OffscreenCanvas | null = null;
  let resizeCtx: OffscreenCanvasRenderingContext2D | null = null;
  if (needsCanvasResize) {
    resizeCanvas = new OffscreenCanvas(width, height);
    resizeCtx = resizeCanvas.getContext("2d", { alpha: false });
  }

  const { thumbW, thumbH } = getThumbSize(width, height);
  const thumbPromises: Promise<Blob>[] = [];
  const thumbIntervalSec = duration / FILMSTRIP_COUNT;
  let nextThumbSec = 0;

  const captureThumbFromSource = (
    source: VideoFrame | OffscreenCanvas,
    srcW: number,
    srcH: number,
  ) => {
    const tc = new OffscreenCanvas(thumbW, thumbH);
    const tctx = tc.getContext("2d", { alpha: false });
    if (!tctx) return;
    const scale = Math.max(thumbW / srcW, thumbH / srcH);
    const dw = srcW * scale;
    const dh = srcH * scale;
    tctx.drawImage(source, (thumbW - dw) / 2, (thumbH - dh) / 2, dw, dh);
    thumbPromises.push(
      tc.convertToBlob({ type: "image/jpeg", quality: 0.65 }),
    );
  };

  let encodeDequeueWaiter: (() => void) | null = null;
  let decodeDequeueWaiter: (() => void) | null = null;

  const encoder = new VideoEncoder({
    output: (chunk, meta) => {
      if (meta?.decoderConfig && (!outputDecoderConfig || !outputDecoderConfig.description)) {
        outputDecoderConfig = cloneDecoderConfig(meta.decoderConfig);
      }
      const data = new Uint8Array(chunk.byteLength);
      chunk.copyTo(data);
      encodedPackets.push({
        data,
        isKey: chunk.type === "key",
        timestamp: chunk.timestamp / 1_000_000,
        duration: (chunk.duration ?? Math.round(1_000_000 / estimatedFps)) / 1_000_000,
      });
    },
    error: (err) => {
      fatalError = err instanceof Error ? err : new Error(String(err));
      encodeDequeueWaiter?.();
      decodeDequeueWaiter?.();
    },
  });

  encoder.addEventListener("dequeue", () => {
    if (encodeDequeueWaiter) {
      const fn = encodeDequeueWaiter;
      encodeDequeueWaiter = null;
      fn();
    }
  });

  encoder.configure(encoderConfig);

  let decodedFrameIndex = 0;
  let lastProgressAt = 0;

  const decoder = new VideoDecoder({
    output: (frame) => {
      try {
        if (fatalError || cancelledJobs.has(jobId)) {
          frame.close();
          return;
        }

        const tsSec = frame.timestamp / 1_000_000;
        // Single I-frame at frame 0 only (matching Supermosh V2 -g 99999999) so stripping I-frames
        // never triggers mid-clip frame_num resets or post-IDR intra-macroblock bloom freezes.
        const isKey = decodedFrameIndex === 0;
        decodedFrameIndex++;

        const shouldCaptureThumb =
          thumbPromises.length < FILMSTRIP_COUNT && tsSec >= nextThumbSec;
        if (shouldCaptureThumb) {
          nextThumbSec = (thumbPromises.length + 1) * thumbIntervalSec;
        }

        // Zero-copy passthrough only for 8-bit SDR frames at exact dimensions; 10-bit/HDR/rotated/scaled frames normalize via 8-bit canvas
        if (
          !needsCanvasResize &&
          isDirectEncodable8Bit(frame) &&
          frame.displayWidth === width &&
          frame.displayHeight === height
        ) {
          if (shouldCaptureThumb) {
            captureThumbFromSource(
              frame,
              frame.displayWidth || frame.codedWidth || thumbW,
              frame.displayHeight || frame.codedHeight || thumbH,
            );
          }
          encoder.encode(frame, { keyFrame: isKey });
          frame.close();
        } else {
          if (!resizeCanvas || !resizeCtx) {
            resizeCanvas = new OffscreenCanvas(width, height);
            resizeCtx = resizeCanvas.getContext("2d", { alpha: false });
          }
          if (resizeCtx) {
            if (rotation !== 0) {
              resizeCtx.fillStyle = "#000000";
              resizeCtx.fillRect(0, 0, width, height);
              resizeCtx.save();
              resizeCtx.translate(width / 2, height / 2);
              resizeCtx.rotate((rotation * Math.PI) / 180);
              const rotated = rotation === 90 || rotation === 270;
              const srcW = frame.codedWidth;
              const srcH = frame.codedHeight;
              const targetW = rotated ? height : width;
              const targetH = rotated ? width : height;
              const scale =
                fitMode === "contain"
                  ? Math.min(targetW / srcW, targetH / srcH)
                  : Math.max(targetW / srcW, targetH / srcH);
              const dw = srcW * scale;
              const dh = srcH * scale;
              resizeCtx.drawImage(frame, -dw / 2, -dh / 2, dw, dh);
              resizeCtx.restore();
            } else {
              drawFittedFrame(
                frame,
                frame.displayWidth || frame.codedWidth,
                frame.displayHeight || frame.codedHeight,
                resizeCanvas,
                resizeCtx,
                fitMode,
              );
            }
            // Capture upright, cropped thumbnail directly from normalized resizeCanvas
            if (shouldCaptureThumb) {
              captureThumbFromSource(resizeCanvas, width, height);
            }
            const resizedFrame = new VideoFrame(resizeCanvas, {
              timestamp: frame.timestamp,
              duration:
                frame.duration ?? Math.round(1_000_000 / estimatedFps),
            });
            frame.close();
            encoder.encode(resizedFrame, { keyFrame: isKey });
            resizedFrame.close();
          } else {
            frame.close();
          }
        }

        const now = performance.now();
        if (now - lastProgressAt >= PROGRESS_INTERVAL_MS) {
          lastProgressAt = now;
          postProgress(jobId, Math.min(0.95, (tsSec / duration) * 0.95));
        }
      } catch (err) {
        frame.close();
        fatalError = err instanceof Error ? err : new Error(String(err));
      }
    },
    error: (err) => {
      fatalError = err instanceof Error ? err : new Error(String(err));
      decodeDequeueWaiter?.();
      encodeDequeueWaiter?.();
    },
  });

  decoder.addEventListener("dequeue", () => {
    if (decodeDequeueWaiter) {
      const fn = decodeDequeueWaiter;
      decodeDequeueWaiter = null;
      fn();
    }
  });

  const resolvedDecoderConfig = await pickDecoderConfig(sourceDecoderConfig);
  decoder.configure(resolvedDecoderConfig);

  const pktSink = new EncodedPacketSink(track);
  let seenFirstKey = false;

  try {
    for await (const pkt of pktSink.packets()) {
      if (cancelledJobs.has(jobId)) {
        decoder.close();
        encoder.close();
        return;
      }
      if (fatalError) throw fatalError;
      if (!seenFirstKey) {
        if (pkt.type !== "key") continue;
        seenFirstKey = true;
      }

      // Pipelined backpressure: keep up to 10 frames in flight across GPU decode + encode
      while (
        !fatalError &&
        !cancelledJobs.has(jobId) &&
        (decoder.decodeQueueSize >= 10 || encoder.encodeQueueSize >= 10)
      ) {
        await new Promise<void>((resolve) => {
          if (encoder.encodeQueueSize >= 10) {
            encodeDequeueWaiter = resolve;
          } else {
            decodeDequeueWaiter = resolve;
          }
          setTimeout(resolve, 16);
        });
      }

      if (cancelledJobs.has(jobId)) {
        decoder.close();
        encoder.close();
        return;
      }
      if (fatalError) throw fatalError;

      decoder.decode(pkt.toEncodedVideoChunk());
    }

    await decoder.flush();
    decoder.close();
    await encoder.flush();
    encoder.close();
  } catch (err) {
    try {
      if (decoder.state !== "closed") decoder.close();
    } catch {
      // ignore
    }
    try {
      if (encoder.state !== "closed") encoder.close();
    } catch {
      // ignore
    }
    if (err instanceof FallbackRecommendedError) throw err;
    throw new FallbackRecommendedError(
      err instanceof Error ? err.message : String(err),
    );
  }

  const finalErr = fatalError as Error | null;
  if (finalErr) {
    throw new FallbackRecommendedError(finalErr.message);
  }
  if (cancelledJobs.has(jobId)) return;

  if (encodedPackets.length === 0) {
    throw new Error("Encoder produced zero video frames.");
  }

  const finalDecoderConfig: VideoDecoderConfig = outputDecoderConfig ?? {
    codec: encoderConfig.codec,
    codedWidth: width,
    codedHeight: height,
  };

  // Normalize durations cleanly if encoder omitted last duration
  const defaultDur = 1 / estimatedFps;
  for (let i = 0; i < encodedPackets.length; i++) {
    if (encodedPackets[i].duration <= 0) {
      const next = encodedPackets[i + 1];
      encodedPackets[i].duration =
        next && next.timestamp > encodedPackets[i].timestamp
          ? next.timestamp - encodedPackets[i].timestamp
          : defaultDur;
    }
  }

  const thumbnails = await Promise.all(thumbPromises);
  const { packed, transferables } = packRawPacketsToSlab(encodedPackets);
  const totalDur = encodedPackets.reduce((a, p) => a + p.duration, 0);
  const fps =
    totalDur > 0
      ? Math.max(1, Math.round(encodedPackets.length / totalDur))
      : estimatedFps;
  const elapsedMs = Math.round(performance.now() - t0);

  postProgress(jobId, 1);
  workerScope.postMessage(
    {
      type: "ingest_done",
      jobId,
      mode: "hardware",
      elapsedMs,
      packed,
      decoderConfig: finalDecoderConfig,
      thumbnails,
      fps,
      durationSec: totalDur,
    },
    transferables,
  );
};

const handleRemux = async (req: RemuxRequest) => {
  const t0 = performance.now();
  const { jobId, packed, decoderConfig } = req;
  const packets = unpackSlabToPackets(packed);

  const source = new EncodedVideoPacketSource("avc");
  const output = new Output({
    target: new BufferTarget(),
    format: new Mp4OutputFormat(),
  });
  output.addVideoTrack(source);
  await output.start();

  // Pass decoderConfig once on packet 0, zero requestAnimationFrame stalls!
  for (let i = 0; i < packets.length; i++) {
    const p = packets[i];
    const ep = new EncodedPacket(p.data, p.type, p.timestamp, p.duration);
    if (i === 0) {
      await source.add(ep, { decoderConfig });
    } else {
      await source.add(ep);
    }
  }

  await output.finalize();
  const buffer = output.target.buffer;
  if (!buffer) throw new Error("Failed to assemble MP4 output.");

  const elapsedMs = Math.round(performance.now() - t0);
  workerScope.postMessage(
    { type: "remux_done", jobId, buffer, elapsedMs },
    [buffer],
  );
};

const pickBakeEncodeOptions = async (
  codec: VideoCodec,
  width: number,
  height: number,
): Promise<{
  hardwareAcceleration: HardwareAcceleration;
  latencyMode?: LatencyMode;
}> => {
  try {
    if (
      await canEncodeVideo(codec, {
        width,
        height,
        quality: QUALITY_HIGH,
        hardwareAcceleration: "prefer-hardware",
        latencyMode: "realtime",
      })
    ) {
      return {
        hardwareAcceleration: "prefer-hardware",
        latencyMode: "realtime",
      };
    }
  } catch {
    // Fall through to portable options
  }

  try {
    if (
      await canEncodeVideo(codec, {
        width,
        height,
        quality: QUALITY_HIGH,
        hardwareAcceleration: "no-preference",
        latencyMode: "realtime",
      })
    ) {
      return {
        hardwareAcceleration: "no-preference",
        latencyMode: "realtime",
      };
    }
  } catch {
    // Fall through to default latencyMode
  }

  return { hardwareAcceleration: "no-preference" };
};

type UnpackedCleanMedia = {
  packets: ReturnType<typeof unpackSlabToPackets>;
  decoderConfig: VideoDecoderConfig;
};

/**
 * Sequential clean-frame decoder used inside Bake worker ONLY when smooth glitch fade-outs are active.
 */
class WorkerCleanDecoder {
  private cleanMedias: UnpackedCleanMedia[];
  private decoderAccel: HardwareAcceleration;
  private decoder: VideoDecoder | null = null;
  private activeMediaIdx = -1;
  private lastFedSrc = -1;
  private keyRequired = true;
  private tsSeq = 0;
  private tsToSrc = new Map<number, number>();
  private fedSrcQueue: number[] = [];
  private decodedFrames = new Map<number, VideoFrame>();
  private frameNotify: (() => void) | null = null;
  private decodeError: Error | null = null;

  constructor(
    cleanMedias: UnpackedCleanMedia[],
    decoderAccel: HardwareAcceleration,
  ) {
    this.cleanMedias = cleanMedias;
    this.decoderAccel = decoderAccel;
  }

  private notify() {
    const fn = this.frameNotify;
    this.frameNotify = null;
    if (fn) fn();
  }

  private closeBuffer() {
    for (const f of this.decodedFrames.values()) {
      try {
        f.close();
      } catch {
        // ignore
      }
    }
    this.decodedFrames.clear();
  }

  private reset(mediaIndex: number) {
    if (this.decoder) {
      try {
        if (this.decoder.state !== "closed") this.decoder.close();
      } catch {
        // ignore
      }
      this.decoder = null;
    }
    this.closeBuffer();
    this.tsToSrc.clear();
    this.fedSrcQueue.length = 0;
    this.lastFedSrc = -1;
    this.keyRequired = true;
    this.tsSeq = 0;
    this.decodeError = null;
    this.activeMediaIdx = mediaIndex;

    const media = this.cleanMedias[mediaIndex];
    if (!media) return;

    this.decoder = new VideoDecoder({
      output: (frame) => {
        let src: number | undefined;
        if (this.tsToSrc.has(frame.timestamp)) {
          src = this.tsToSrc.get(frame.timestamp);
          this.tsToSrc.delete(frame.timestamp);
        }
        const queued = this.fedSrcQueue.shift();
        const resolved = src ?? queued ?? -1;
        if (resolved < 0 || this.decodeError) {
          frame.close();
          return;
        }
        const prev = this.decodedFrames.get(resolved);
        if (prev) prev.close();
        this.decodedFrames.set(resolved, frame);
        this.notify();
      },
      error: (err) => {
        this.decodeError = err instanceof Error ? err : new Error(String(err));
        this.notify();
      },
    });

    this.decoder.configure(
      buildCleanDecoderConfig(media.decoderConfig, this.decoderAccel),
    );
  }

  public async decodeCleanFrame(
    mediaIndex: number,
    sourceFrame: number,
  ): Promise<VideoFrame | null> {
    const media = this.cleanMedias[mediaIndex];
    if (!media || media.packets.length === 0) return null;
    const targetSrc = Math.max(0, Math.min(media.packets.length - 1, sourceFrame));

    // Discard buffered frames older than targetSrc to bound GPU memory
    if (this.activeMediaIdx === mediaIndex) {
      for (const [k, f] of this.decodedFrames) {
        if (k < targetSrc) {
          f.close();
          this.decodedFrames.delete(k);
        }
      }
      const existing = this.decodedFrames.get(targetSrc);
      if (existing) {
        this.decodedFrames.delete(targetSrc);
        return existing;
      }
    }

    const canContinue =
      this.activeMediaIdx === mediaIndex &&
      this.decoder !== null &&
      this.decoder.state === "configured" &&
      !this.keyRequired &&
      !this.decodeError &&
      targetSrc > this.lastFedSrc;

    if (!canContinue) {
      this.reset(mediaIndex);
    }

    if (!this.decoder || this.decoder.state !== "configured") return null;

    const startSrc = canContinue ? this.lastFedSrc + 1 : 0;
    const feedEnd = Math.min(media.packets.length - 1, targetSrc + 4);

    for (let s = startSrc; s <= feedEnd; s++) {
      const pkt = media.packets[s];
      if (!pkt) continue;
      if (this.keyRequired && pkt.type !== "key") break;
      const ts = ++this.tsSeq * 1000;
      this.fedSrcQueue.push(s);
      this.tsToSrc.set(ts, s);
      this.lastFedSrc = s;
      this.decoder.decode(
        new EncodedVideoChunk({
          type: pkt.type,
          timestamp: ts,
          duration: Math.max(1, Math.round(pkt.duration * 1_000_000)),
          data: pkt.data,
        }),
      );
      if (pkt.type === "key") this.keyRequired = false;
    }

    // Wait briefly for lookahead to push targetSrc out without flushing
    let attempts = 0;
    while (!this.decodedFrames.has(targetSrc) && !this.decodeError && attempts < 20) {
      attempts++;
      await new Promise<void>((resolve) => {
        this.frameNotify = resolve;
        setTimeout(resolve, 10);
      });
    }

    if (
      !this.decodedFrames.has(targetSrc) &&
      !this.decodeError &&
      this.decoder.state === "configured"
    ) {
      this.keyRequired = true;
      await this.decoder.flush();
    }

    for (const [k, f] of this.decodedFrames) {
      if (k < targetSrc) {
        f.close();
        this.decodedFrames.delete(k);
      }
    }
    const result = this.decodedFrames.get(targetSrc) ?? null;
    if (result) this.decodedFrames.delete(targetSrc);
    return result;
  }

  public dispose() {
    this.closeBuffer();
    this.tsToSrc.clear();
    this.fedSrcQueue.length = 0;
    if (this.decoder) {
      try {
        if (this.decoder.state !== "closed") this.decoder.close();
      } catch {
        // ignore
      }
      this.decoder = null;
    }
  }
}

const runBakeAttempt = async (
  jobId: string,
  packets: ReturnType<typeof unpackSlabToPackets>,
  decoderConfig: VideoDecoderConfig,
  decoderAccel: HardwareAcceleration,
  encodeOpts: {
    hardwareAcceleration: HardwareAcceleration;
    latencyMode?: LatencyMode;
  },
  width: number,
  height: number,
  codec: VideoCodec,
  cleanMedias: UnpackedCleanMedia[],
  epochPrerolls: BakeEpochPreroll[],
  fadeOverlays: BakeFadeOverlay[],
): Promise<ArrayBuffer> => {
  const output = new Output({
    format: new Mp4OutputFormat(),
    target: new BufferTarget(),
  });

  const sampleSource = new VideoSampleSource({
    codec,
    quality: QUALITY_HIGH,
    ...encodeOpts,
    keyFrameInterval: 2,
    transform: { width, height, fit: "contain" },
  });

  output.addVideoTrack(sampleSource);
  await output.start();

  const prerollMap = new Map<number, BakeEpochPreroll>();
  for (const p of epochPrerolls) prerollMap.set(p.outputFrame, p);

  const fadeMap = new Map<number, BakeFadeOverlay>();
  for (const f of fadeOverlays) fadeMap.set(f.outputFrame, f);

  const cleanDecoder =
    fadeMap.size > 0 && cleanMedias.length > 0
      ? new WorkerCleanDecoder(cleanMedias, decoderAccel)
      : null;

  let blendCanvas: OffscreenCanvas | null = null;
  let blendCtx: OffscreenCanvasRenderingContext2D | null = null;
  if (fadeMap.size > 0) {
    blendCanvas = new OffscreenCanvas(width, height);
    blendCtx = blendCanvas.getContext("2d", { alpha: false });
  }

  // Decoupled async queue so VideoDecoder runs ahead while VideoSampleSource encodes
  type FedEntry = { outputFrame: number; timestamp: number; duration: number } | null;
  const frameQueue: {
    frame: VideoFrame;
    outputFrame: number;
    timestamp: number;
    duration: number;
  }[] = [];
  const fedEntries: FedEntry[] = [];
  const tsToEntry = new Map<number, FedEntry>();
  let tsSeq = 0;

  let queueNotify: (() => void) | null = null;
  let decodeDone = false;
  let fatalError: Error | null = null;
  let decodeDequeueWaiter: (() => void) | null = null;

  const notifyQueue = () => {
    const fn = queueNotify;
    queueNotify = null;
    if (fn) fn();
  };

  const notifyDequeue = () => {
    const fn = decodeDequeueWaiter;
    decodeDequeueWaiter = null;
    if (fn) fn();
  };

  const drainQueuedFrames = () => {
    while (frameQueue.length > 0) {
      const leftover = frameQueue.shift();
      try {
        leftover?.frame.close();
      } catch {
        // ignore
      }
    }
  };

  const decoder = new VideoDecoder({
    output: (frame) => {
      if (fatalError) {
        frame.close();
        return;
      }
      let entry: FedEntry | undefined;
      if (tsToEntry.has(frame.timestamp)) {
        entry = tsToEntry.get(frame.timestamp);
        tsToEntry.delete(frame.timestamp);
      }
      const queued = fedEntries.shift();
      const resolved = entry !== undefined ? entry : queued;

      // Silent preroll frame for mid-clip clean reset: close immediately without encoding
      if (resolved === null) {
        frame.close();
        return;
      }

      frameQueue.push({
        frame,
        outputFrame: resolved ? resolved.outputFrame : -1,
        timestamp: resolved ? resolved.timestamp : frame.timestamp / 1_000_000,
        duration:
          resolved && resolved.duration > 0
            ? resolved.duration
            : (frame.duration ?? 33_333) / 1_000_000,
      });
      notifyQueue();
    },
    error: (err) => {
      fatalError = err instanceof Error ? err : new Error(String(err));
      notifyQueue();
      notifyDequeue();
    },
  });

  decoder.addEventListener("dequeue", notifyDequeue);
  decoder.configure(buildCleanDecoderConfig(decoderConfig, decoderAccel));

  const total = packets.length;
  let bakedCount = 0;
  let lastProgressAt = 0;

  // Consumer: wraps VideoFrame directly (zero-copy) or composites smooth glitch fade-out -> encoder.
  // Never rejects unhandled: stores any encode error in consumerError and returns cleanly.
  let consumerError: Error | null = null;
  const consumerPromise = (async () => {
    try {
      while (true) {
        if (fatalError) return;
        const item = frameQueue.shift();
        if (!item) {
          if (decodeDone) break;
          await new Promise<void>((resolve) => {
            queueNotify = resolve;
          });
          continue;
        }

        const fade = fadeMap.get(item.outputFrame);
        if (fade && cleanDecoder && blendCanvas && blendCtx) {
          const cleanFrame = await cleanDecoder.decodeCleanFrame(
            fade.mediaIndex,
            fade.sourceFrame,
          );
          let blendedFrame: VideoFrame | null = null;
          try {
            const moshAlpha =
              fade.moshAlpha !== undefined ? fade.moshAlpha : 1 - fade.alpha;
            const blendMode = fade.blendMode ?? "source-over";
            blendCtx.globalCompositeOperation = "source-over";
            blendCtx.globalAlpha = 1;
            if (cleanFrame) {
              blendCtx.drawImage(cleanFrame, 0, 0, width, height);
              if (moshAlpha > 0) {
                blendCtx.globalCompositeOperation = blendMode;
                blendCtx.globalAlpha = moshAlpha;
                blendCtx.drawImage(item.frame, 0, 0, width, height);
              }
            } else {
              blendCtx.drawImage(item.frame, 0, 0, width, height);
            }
            blendCtx.globalCompositeOperation = "source-over";
            blendCtx.globalAlpha = 1;
            blendedFrame = new VideoFrame(blendCanvas, {
              timestamp: Math.round(item.timestamp * 1_000_000),
              duration: Math.max(1, Math.round(item.duration * 1_000_000)),
            });
            const sample = new VideoSample(blendedFrame, {
              timestamp: item.timestamp,
              duration: item.duration,
            });
            try {
              await sampleSource.add(sample);
            } finally {
              sample.close();
            }
          } finally {
            blendedFrame?.close();
            cleanFrame?.close();
            item.frame.close();
          }
        } else {
          const sample = new VideoSample(item.frame, {
            timestamp: item.timestamp,
            duration: item.duration,
          });
          try {
            await sampleSource.add(sample);
          } finally {
            sample.close();
            item.frame.close();
          }
        }

        bakedCount++;
        const now = performance.now();
        if (
          now - lastProgressAt >= PROGRESS_INTERVAL_MS ||
          bakedCount === total
        ) {
          lastProgressAt = now;
          postProgress(jobId, Math.min(0.98, bakedCount / total));
        }
      }
    } catch (err) {
      consumerError = err instanceof Error ? err : new Error(String(err));
      fatalError = consumerError;
      notifyDequeue();
    }
  })();

  // Producer: feeds moshed packets (plus silent preroll for mid-clip clean resets) into VideoDecoder
  try {
    for (let i = 0; i < total; i++) {
      if (fatalError) throw fatalError;

      // Mid-clip clean reset epoch: flush prior frames and silently decode cleanMedia[0..prerollCount-1]
      const preroll = prerollMap.get(i);
      if (preroll) {
        const cleanMedia = cleanMedias[preroll.mediaIndex];
        if (cleanMedia && cleanMedia.packets.length > 0) {
          await decoder.flush();
          if (fatalError) throw fatalError;
          const count = Math.min(preroll.prerollCount, cleanMedia.packets.length);
          for (let p = 0; p < count; p++) {
            if (fatalError) throw fatalError;
            while (!fatalError && decoder.decodeQueueSize >= 10) {
              await new Promise<void>((resolve) => {
                decodeDequeueWaiter = resolve;
                setTimeout(resolve, 12);
              });
            }
            if (fatalError) throw fatalError;
            const pp = cleanMedia.packets[p];
            const ts = ++tsSeq * 1000;
            fedEntries.push(null);
            tsToEntry.set(ts, null);
            decoder.decode(
              new EncodedVideoChunk({
                type: pp.type,
                timestamp: ts,
                duration: Math.max(1, Math.round(pp.duration * 1_000_000)),
                data: pp.data,
              }),
            );
          }
        }
      }

      while (
        !fatalError &&
        (decoder.decodeQueueSize >= 10 || frameQueue.length >= 12)
      ) {
        await new Promise<void>((resolve) => {
          decodeDequeueWaiter = resolve;
          setTimeout(resolve, 12);
        });
      }
      if (fatalError) throw fatalError;
      const pkt = packets[i];
      const ts = ++tsSeq * 1000;
      const entry: FedEntry = {
        outputFrame: i,
        timestamp: pkt.timestamp,
        duration: pkt.duration,
      };
      fedEntries.push(entry);
      tsToEntry.set(ts, entry);
      decoder.decode(
        new EncodedVideoChunk({
          type: pkt.type,
          timestamp: ts,
          duration: Math.max(1, Math.round(pkt.duration * 1_000_000)),
          data: pkt.data,
        }),
      );
    }
    if (fatalError) throw fatalError;
    await decoder.flush();
  } finally {
    decodeDone = true;
    notifyQueue();
    try {
      if (decoder.state !== "closed") decoder.close();
    } catch {
      // ignore
    }
    await consumerPromise;
    drainQueuedFrames();
    cleanDecoder?.dispose();
  }

  if (consumerError) throw consumerError;
  if (fatalError) throw fatalError;

  await output.finalize();
  const buffer = output.target.buffer;
  if (!buffer) throw new Error("Bake produced an empty MP4 buffer.");
  return buffer;
};

const handleBake = async (req: BakeRequest) => {
  const t0 = performance.now();
  const {
    jobId,
    packed,
    decoderConfig,
    width,
    height,
    codec,
    cleanMediaSlabs = [],
    epochPrerolls = [],
    fadeOverlays = [],
  } = req;
  const packets = unpackSlabToPackets(packed);
  if (packets.length === 0) throw new Error("No packets to bake.");

  const cleanMedias: UnpackedCleanMedia[] = cleanMediaSlabs.map((slab) => ({
    packets: unpackSlabToPackets(slab.packed),
    decoderConfig: slab.decoderConfig,
  }));

  const encodeOpts = await pickBakeEncodeOptions(codec, width, height);

  // Try prefer-software first (most tolerant on Windows/Linux Chrome), then cleanly retry
  // no-preference / prefer-hardware (macOS Chrome & Safari reject prefer-software on configure()).
  const decoderTiers: HardwareAcceleration[] = [
    "prefer-software",
    "no-preference",
    "prefer-hardware",
  ];

  let buffer: ArrayBuffer | null = null;
  let lastErr: unknown = null;

  for (const accel of decoderTiers) {
    try {
      buffer = await runBakeAttempt(
        jobId,
        packets,
        decoderConfig,
        accel,
        encodeOpts,
        width,
        height,
        codec,
        cleanMedias,
        epochPrerolls,
        fadeOverlays,
      );
      break;
    } catch (err) {
      lastErr = err;
      // Retry next decoder acceleration tier
    }
  }

  if (!buffer) {
    throw lastErr instanceof Error
      ? lastErr
      : new Error(String(lastErr ?? "Bake failed."));
  }

  const elapsedMs = Math.round(performance.now() - t0);
  postProgress(jobId, 1);
  workerScope.postMessage(
    { type: "bake_done", jobId, buffer, elapsedMs },
    [buffer],
  );
};

self.onmessage = async (evt: MessageEvent<WorkerRequest>) => {
  const req = evt.data;
  if (req.type === "cancel") {
    cancelledJobs.add(req.jobId);
    return;
  }

  try {
    if (req.type === "probe") {
      await handleProbe(req);
    } else if (req.type === "ingest") {
      await handleIngest(req);
    } else if (req.type === "remux") {
      await handleRemux(req);
    } else if (req.type === "bake") {
      await handleBake(req);
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const fallbackRecommended = err instanceof FallbackRecommendedError;
    workerScope.postMessage({
      type: "error",
      jobId: req.jobId,
      error: message,
      fallbackRecommended,
    });
  } finally {
    cancelledJobs.delete(req.jobId);
  }
};
