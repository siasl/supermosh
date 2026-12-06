import {
  ALL_FORMATS,
  BlobSource,
  BufferSource,
  BufferTarget,
  CanvasSource,
  EncodedPacket,
  EncodedPacketSink,
  EncodedVideoPacketSource,
  Input,
  Mp4OutputFormat,
  Output,
  QUALITY_HIGH,
  QUALITY_VERY_HIGH,
  UrlSource,
  type VideoCodec,
  VideoSampleSink,
  VideoSampleSource,
} from "mediabunny";

import type {
  ClipLayout,
  CompiledPacketRef,
  MediaItem,
  SequencePlan,
  TimelineClip,
} from "./types";

const BASELINE_H264_CODEC = "avc1.42c02a";
const FILMSTRIP_COUNT = 10;

export class CancelledError extends Error {
  constructor() {
    super("Cancelled");
    this.name = "CancelledError";
  }
}

export const computeIndicesForClip = (clip: TimelineClip): number[] => {
  switch (clip.effect) {
    case "copy": {
      const len = Math.max(1, clip.to - clip.from);
      return Array.from({ length: len }, (_, i) => clip.from + i);
    }
    case "glide": {
      const len = Math.max(1, clip.duration);
      return Array.from({ length: len }, () => clip.from);
    }
    case "stretch": {
      const safeRate = Math.max(0.05, clip.rate);
      const len = Math.max(1, Math.floor((clip.to - clip.from) / safeRate));
      return Array.from({ length: len }, (_, i) =>
        Math.floor(clip.from + i * safeRate),
      );
    }
  }
};

export const findKeyframeIndices = (pkts: EncodedPacket[]): number[] => {
  const out: number[] = [];
  for (let i = 0; i < pkts.length; i++) {
    if (pkts[i].type === "key") out.push(i);
  }
  return out;
};

export const findNearestDeltaFrame = (
  pkts: EncodedPacket[],
  startFrame: number,
): number => {
  if (pkts.length === 0) return 0;
  for (let offset = 1; offset < pkts.length; offset++) {
    const forward = startFrame + offset;
    if (forward < pkts.length && pkts[forward].type === "delta") {
      return forward;
    }
    const backward = startFrame - offset;
    if (backward >= 0 && pkts[backward].type === "delta") {
      return backward;
    }
  }
  return Math.min(startFrame, pkts.length - 1);
};

export const clampClipToMedia = (
  clip: TimelineClip,
  media: MediaItem,
): TimelineClip => {
  const maxIdx = Math.max(0, media.pkts.length - 1);
  const from = Math.max(0, Math.min(clip.from, maxIdx));
  let to = clip.to;
  if (clip.effect === "copy" || clip.effect === "stretch") {
    to = Math.max(from + 1, Math.min(clip.to, media.pkts.length));
  } else {
    to = Math.max(from + 1, Math.min(clip.to, media.pkts.length));
  }
  const duration = Math.max(1, Math.min(600, Math.round(clip.duration)));
  const repeat = Math.max(1, Math.min(50, Math.round(clip.repeat)));
  const rate = Math.max(0.05, Math.min(8, Number(clip.rate.toFixed(2))));
  return { ...clip, from, to, duration, repeat, rate };
};

export const buildSequencePlan = (
  clips: TimelineClip[],
  medias: MediaItem[],
): SequencePlan => {
  const mediaMap = new Map(medias.map((m) => [m.id, m]));
  const layoutClips: ClipLayout[] = [];
  const compiled: CompiledPacketRef[] = [];

  let currentFrame = 0;
  let nextTimestamp = 0;
  let primaryFps = 30;

  for (let clipIdx = 0; clipIdx < clips.length; clipIdx++) {
    const rawClip = clips[clipIdx];
    const media = mediaMap.get(rawClip.mediaId);
    if (!media || media.pkts.length === 0) continue;

    if (layoutClips.length === 0 && media.fps > 0) {
      primaryFps = media.fps;
    }

    const clip = clampClipToMedia(rawClip, media);
    const clipStartFrame = currentFrame;
    const clipStartSec = nextTimestamp;
    const keptKeyframeOffsets: number[] = [];
    const strippedKeyframeOffsets: number[] = [];
    let autoPrependedKeyframe = false;

    const repeatCount = Math.max(1, clip.repeat);
    const isVeryFirstOutputClip = layoutClips.length === 0;

    for (let r = 0; r < repeatCount; r++) {
      const indices = computeIndicesForClip(clip);

      // First emitted packet of the entire sequence must start on a keyframe
      if (isVeryFirstOutputClip && r === 0 && indices.length > 0) {
        const firstPkt = media.pkts[indices[0]];
        if (firstPkt && firstPkt.type !== "key") {
          const prevKey =
            media.keyframeIndices.filter((k) => k < indices[0]).slice(-1)[0] ??
            0;
          indices.unshift(prevKey);
          autoPrependedKeyframe = true;
        }
      }

      for (let j = 0; j < indices.length; j++) {
        const sourceFrame = Math.max(
          0,
          Math.min(indices[j], media.pkts.length - 1),
        );
        const pkt = media.pkts[sourceFrame];
        if (!pkt) continue;

        const isSequenceStart = compiled.length === 0;
        const keep = isSequenceStart || pkt.type === "delta" || clip.keepKeys;

        if (!keep) {
          // Record the offset where a keyframe was stripped for the visual packet ribbon
          strippedKeyframeOffsets.push(currentFrame - clipStartFrame);
          continue;
        }

        const rate = clip.effect === "stretch" ? clip.rate : 1;
        const baseDur =
          pkt.duration > 0 ? pkt.duration : 1 / Math.max(1, media.fps);
        const duration = baseDur * rate;
        const timestamp = nextTimestamp;
        nextTimestamp += duration;

        const keptKeyframe = pkt.type === "key";
        if (keptKeyframe) {
          keptKeyframeOffsets.push(currentFrame - clipStartFrame);
        }

        compiled.push({
          clipId: clip.id,
          mediaId: media.id,
          sourceFrame,
          pkt,
          outputFrame: currentFrame,
          outputTimestamp: timestamp,
          outputDuration: duration,
          keptKeyframe,
          isBloomRepeat: clip.effect === "glide",
        });

        currentFrame++;
      }
    }

    const bloomIsKeyframe =
      clip.effect === "glide" && media.pkts[clip.from]?.type === "key";

    layoutClips.push({
      clip,
      media,
      startFrame: clipStartFrame,
      endFrame: currentFrame,
      outputFrames: Math.max(1, currentFrame - clipStartFrame),
      startSec: clipStartSec,
      endSec: nextTimestamp,
      keptKeyframeOffsets,
      strippedKeyframeOffsets,
      autoPrependedKeyframe,
      bloomIsKeyframe,
    });
  }

  return {
    clips: layoutClips,
    packets: compiled,
    totalFrames: currentFrame,
    totalDurationSec: nextTimestamp,
    fps: primaryFps,
  };
};

export const formatTimecode = (frame: number, fps: number): string => {
  const safeFps = Math.max(1, Math.round(fps || 30));
  const clamped = Math.max(0, Math.floor(frame));
  const totalSeconds = Math.floor(clamped / safeFps);
  const ff = clamped % safeFps;
  const ss = totalSeconds % 60;
  const mm = Math.floor(totalSeconds / 60);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(mm)}:${pad(ss)}:${pad(ff)}`;
};

export const formatSeconds = (seconds: number): string => {
  if (!isFinite(seconds) || seconds < 0) return "0.0s";
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  const m = Math.floor(seconds / 60);
  const s = (seconds % 60).toFixed(1).padStart(4, "0");
  return `${m}m ${s}s`;
};

const drawCoverToCanvas = (
  sample: {
    codedWidth: number;
    codedHeight: number;
    displayWidth?: number;
    displayHeight?: number;
    draw: (
      ctx: OffscreenCanvasRenderingContext2D,
      dx: number,
      dy: number,
      dw?: number,
      dh?: number,
    ) => void;
  },
  canvas: OffscreenCanvas,
  ctx: OffscreenCanvasRenderingContext2D,
) => {
  const srcW = sample.displayWidth || sample.codedWidth || canvas.width;
  const srcH = sample.displayHeight || sample.codedHeight || canvas.height;
  const scale = Math.max(canvas.width / srcW, canvas.height / srcH);
  const drawW = srcW * scale;
  const drawH = srcH * scale;
  const dx = (canvas.width - drawW) / 2;
  const dy = (canvas.height - drawH) / 2;
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  sample.draw(ctx, dx, dy, drawW, drawH);
};

export type ExtractedMediaResult = {
  poster: string;
  thumbnails: string[];
  pkts: EncodedPacket[];
  keyframeIndices: number[];
  decoderConfig: VideoDecoderConfig;
  fps: number;
  durationSec: number;
};

const runEncodePass = async (
  file: File,
  width: number,
  height: number,
  useBaselineCodecString: boolean,
  onProgress: (p: number) => void,
  isCancelled: () => boolean,
): Promise<{
  buffer: ArrayBuffer;
  poster: string;
  thumbnails: string[];
}> => {
  const input = new Input({
    formats: ALL_FORMATS,
    source: new BlobSource(file),
  });
  const track = await input.getPrimaryVideoTrack();
  if (!track) throw new Error("No video track found in this file.");
  const canDecode = await track.canDecode();
  if (!canDecode) {
    throw new Error(
      "This browser cannot decode the video codec in this file. Try an MP4/H.264 or WebM clip.",
    );
  }

  const duration = (await track.computeDuration()) || 1;
  const sink = new VideoSampleSink(track);

  const output = new Output({
    format: new Mp4OutputFormat(),
    target: new BufferTarget(),
  });

  const sampleSource = new VideoSampleSource({
    codec: "avc",
    ...(useBaselineCodecString ? { fullCodecString: BASELINE_H264_CODEC } : {}),
    quality: QUALITY_HIGH,
    keyFrameInterval: 2,
    transform: {
      width,
      height,
      fit: "cover",
    },
  });

  output.addVideoTrack(sampleSource);
  await output.start();

  const thumbW = 128;
  const thumbH = Math.max(36, Math.round((thumbW * height) / width));
  const thumbCanvas = new OffscreenCanvas(thumbW, thumbH);
  const thumbCtx = thumbCanvas.getContext("2d");

  const thumbnails: string[] = [];
  let poster = "";
  const thumbInterval = duration / FILMSTRIP_COUNT;
  let nextThumbAt = 0;

  for await (const sample of sink.samples()) {
    if (isCancelled()) {
      sample.close();
      throw new CancelledError();
    }

    if (thumbCtx && (!poster || sample.timestamp >= nextThumbAt)) {
      if (thumbnails.length < FILMSTRIP_COUNT) {
        drawCoverToCanvas(sample, thumbCanvas, thumbCtx);
        const blob = await thumbCanvas.convertToBlob({
          type: "image/jpeg",
          quality: 0.72,
        });
        const url = URL.createObjectURL(blob);
        if (!poster) poster = url;
        thumbnails.push(url);
        nextThumbAt = thumbnails.length * thumbInterval;
      }
    }

    await sampleSource.add(sample);
    onProgress(Math.min(0.88, (sample.timestamp / duration) * 0.88));
    sample.close();
  }

  await output.finalize();
  const buffer = output.target.buffer;
  if (!buffer) throw new Error("Encoder produced an empty output buffer.");

  return { buffer, poster, thumbnails };
};

export const transcodeAndExtractMedia = async (
  file: File,
  width: number,
  height: number,
  onProgress: (p: number) => void,
  isCancelled: () => boolean,
): Promise<ExtractedMediaResult> => {
  let passResult: { buffer: ArrayBuffer; poster: string; thumbnails: string[] };

  try {
    passResult = await runEncodePass(
      file,
      width,
      height,
      true,
      onProgress,
      isCancelled,
    );
  } catch (err) {
    if (err instanceof CancelledError) throw err;
    // Fallback if this browser's WebCodecs rejects constrained baseline codec string
    passResult = await runEncodePass(
      file,
      width,
      height,
      false,
      onProgress,
      isCancelled,
    );
  }

  if (isCancelled()) throw new CancelledError();

  const demuxInput = new Input({
    formats: ALL_FORMATS,
    source: new BufferSource(passResult.buffer),
  });
  const track = await demuxInput.getPrimaryVideoTrack();
  if (!track) throw new Error("Failed to read encoded video track.");

  const decoderConfig = await track.getDecoderConfig();
  if (!decoderConfig) throw new Error("Failed to extract H.264 decoder config.");

  const sink = new EncodedPacketSink(track);
  const pkts: EncodedPacket[] = [];
  for await (const pkt of sink.packets()) {
    if (isCancelled()) throw new CancelledError();
    pkts.push(pkt);
  }

  if (pkts.length === 0) {
    throw new Error("No video frames could be extracted from this file.");
  }

  const keyframeIndices = findKeyframeIndices(pkts);
  const totalDur = pkts.reduce((acc, p) => acc + (p.duration || 0), 0);
  const fps = totalDur > 0 ? Math.round(pkts.length / totalDur) : 30;

  onProgress(1);

  return {
    poster: passResult.poster,
    thumbnails: passResult.thumbnails,
    pkts,
    keyframeIndices,
    decoderConfig,
    fps: Math.max(1, fps),
    durationSec: totalDur,
  };
};

export const remuxMoshToMp4 = async (
  plan: SequencePlan,
  decoderConfig: VideoDecoderConfig,
  onProgress: (p: number) => void,
): Promise<string> => {
  if (plan.packets.length === 0) {
    throw new Error("Timeline has no frames to render.");
  }

  const source = new EncodedVideoPacketSource("avc");
  const output = new Output({
    target: new BufferTarget(),
    format: new Mp4OutputFormat(),
  });
  output.addVideoTrack(source);
  await output.start();

  const total = plan.packets.length;
  for (let i = 0; i < total; i++) {
    const ref = plan.packets[i];
    const packet = new EncodedPacket(
      ref.pkt.data,
      ref.pkt.type,
      ref.outputTimestamp,
      ref.outputDuration,
    );
    await source.add(packet, { decoderConfig });
    if (i % 60 === 0 || i === total - 1) {
      onProgress((i + 1) / total);
      await new Promise((r) => requestAnimationFrame(r));
    }
  }

  await output.finalize();
  const buffer = output.target.buffer;
  if (!buffer) throw new Error("Failed to assemble MP4 output.");

  return URL.createObjectURL(new Blob([buffer], { type: "video/mp4" }));
};

export const bakeMoshVideo = async (
  moshUrl: string,
  width: number,
  height: number,
  codec: VideoCodec,
  totalFrames: number,
  onProgress: (p: number) => void,
): Promise<string> => {
  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("OffscreenCanvas 2D context unavailable.");

  const source = new CanvasSource(canvas, {
    codec,
    quality: QUALITY_VERY_HIGH,
  });

  const input = new Input({
    formats: ALL_FORMATS,
    source: new UrlSource(moshUrl),
  });
  const track = await input.getPrimaryVideoTrack();
  if (!track) throw new Error("Rendered video track not found.");

  const sink = new VideoSampleSink(track);
  const output = new Output({
    format: new Mp4OutputFormat(),
    target: new BufferTarget(),
  });
  output.addVideoTrack(source);
  await output.start();

  let i = 0;
  const denom = Math.max(1, totalFrames);
  for await (const sample of sink.samples()) {
    sample.draw(ctx, 0, 0, width, height);
    await source.add(sample.timestamp, sample.duration);
    sample.close();
    i++;
    onProgress(Math.min(0.99, i / denom));
  }

  await output.finalize();
  const buffer = output.target.buffer;
  if (!buffer) throw new Error("Re-encode produced an empty file.");
  onProgress(1);
  return URL.createObjectURL(new Blob([buffer], { type: "video/mp4" }));
};
