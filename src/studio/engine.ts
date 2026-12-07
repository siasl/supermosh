import type {
  ClipLayout,
  CompiledPacketRef,
  MediaItem,
  MoshPacket,
  SequencePlan,
  TimelineClip,
} from "./types";

let sequenceVersionCounter = 1;

export class CancelledError extends Error {
  constructor() {
    super("Cancelled");
    this.name = "CancelledError";
  }
}

export const computeIndicesForClip = (clip: TimelineClip): Int32Array => {
  switch (clip.effect) {
    case "copy": {
      const len = Math.max(1, clip.to - clip.from);
      const out = new Int32Array(len);
      for (let i = 0; i < len; i++) out[i] = clip.from + i;
      return out;
    }
    case "glide": {
      const len = Math.max(1, clip.duration);
      const out = new Int32Array(len);
      out.fill(clip.from);
      return out;
    }
    case "stretch": {
      const safeRate = Math.max(0.05, clip.rate);
      const len = Math.max(1, Math.floor((clip.to - clip.from) / safeRate));
      const out = new Int32Array(len);
      for (let i = 0; i < len; i++) {
        out[i] = Math.floor(clip.from + i * safeRate);
      }
      return out;
    }
  }
};

export const findKeyframeIndices = (pkts: MoshPacket[]): number[] => {
  const out: number[] = [];
  for (let i = 0; i < pkts.length; i++) {
    if (pkts[i].type === "key") out.push(i);
  }
  return out;
};

export const buildPrevKeyIndex = (pkts: MoshPacket[]): Int32Array => {
  const out = new Int32Array(pkts.length);
  let lastKey = 0;
  for (let i = 0; i < pkts.length; i++) {
    if (pkts[i].type === "key") lastKey = i;
    out[i] = lastKey;
  }
  return out;
};

export const findNearestDeltaFrame = (
  pkts: MoshPacket[],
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

/**
 * Picks a strong-motion P-frame inside [from, to) while avoiding post-keyframe frames
 * and pure-intra scene-cut outliers (which freeze instead of blooming when repeated).
 */
export const findHighMotionDeltaFrame = (
  pkts: MoshPacket[],
  from: number,
  to: number,
): number => {
  if (pkts.length === 0) return 0;
  const start = Math.max(0, Math.min(from, pkts.length - 1));
  const end = Math.max(start + 1, Math.min(to, pkts.length));
  const searchEnd = Math.min(end, start + 120);

  const candidates: { idx: number; bytes: number }[] = [];
  let framesSinceKey = 99;
  for (let i = start; i < searchEnd; i++) {
    if (pkts[i].type === "key") {
      framesSinceKey = 0;
      continue;
    }
    framesSinceKey++;
    // Skip first 3 frames right after a keyframe (often intra-heavy recovery frames)
    if (framesSinceKey <= 3) continue;
    candidates.push({ idx: i, bytes: pkts[i].data.byteLength });
  }

  if (candidates.length > 0) {
    // Sort by payload size and pick ~80th percentile: strong motion vectors, avoids huge intra-block outliers
    candidates.sort((a, b) => a.bytes - b.bytes);
    const targetPos = Math.min(
      candidates.length - 1,
      Math.floor(candidates.length * 0.8),
    );
    return candidates[targetPos].idx;
  }

  return findNearestDeltaFrame(pkts, start);
};

export const clampClipToMedia = (
  clip: TimelineClip,
  media: MediaItem,
): TimelineClip => {
  const maxIdx = Math.max(0, media.pkts.length - 1);
  const from = Math.max(0, Math.min(clip.from, maxIdx));
  const to = Math.max(from + 1, Math.min(clip.to, media.pkts.length));
  const duration = Math.max(1, Math.min(600, Math.round(clip.duration)));
  const repeat = Math.max(1, Math.min(50, Math.round(clip.repeat)));
  const rate = Math.max(0.05, Math.min(8, Number(clip.rate.toFixed(2))));
  return { ...clip, from, to, duration, repeat, rate };
};

export const buildSequencePlan = (
  clips: TimelineClip[],
  medias: MediaItem[],
): SequencePlan => {
  const mediaMap = new Map<string, MediaItem>();
  for (let i = 0; i < medias.length; i++) {
    mediaMap.set(medias[i].id, medias[i]);
  }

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
    const indices = computeIndicesForClip(clip);
    const maxPktIdx = media.pkts.length - 1;
    const defaultDur = 1 / Math.max(1, media.fps);
    const rate = clip.effect === "stretch" ? clip.rate : 1;
    const isBloom = clip.effect === "glide";

    for (let r = 0; r < repeatCount; r++) {
      // First emitted packet of the entire sequence must start on a keyframe
      if (isVeryFirstOutputClip && r === 0 && indices.length > 0) {
        const firstIdx = Math.max(0, Math.min(indices[0], maxPktIdx));
        const firstPkt = media.pkts[firstIdx];
        if (firstPkt && firstPkt.type !== "key") {
          let prevKey = 0;
          for (let k = 0; k < media.keyframeIndices.length; k++) {
            const candidate = media.keyframeIndices[k];
            if (candidate < firstIdx) prevKey = candidate;
            else break;
          }
          const anchorPkt = media.pkts[prevKey];
          if (anchorPkt) {
            const dur =
              (anchorPkt.duration > 0 ? anchorPkt.duration : defaultDur) * rate;
            keptKeyframeOffsets.push(0);
            compiled.push({
              clipId: clip.id,
              mediaId: media.id,
              sourceFrame: prevKey,
              pkt: anchorPkt,
              outputFrame: currentFrame,
              outputTimestamp: nextTimestamp,
              outputDuration: dur,
              keptKeyframe: true,
              isBloomRepeat: false,
            });
            nextTimestamp += dur;
            currentFrame++;
            autoPrependedKeyframe = true;
          }
        }
      }

      for (let j = 0; j < indices.length; j++) {
        const rawIdx = indices[j];
        const sourceFrame =
          rawIdx < 0 ? 0 : rawIdx > maxPktIdx ? maxPktIdx : rawIdx;
        const pkt = media.pkts[sourceFrame];
        if (!pkt) continue;

        const isSequenceStart = compiled.length === 0;
        const keep = isSequenceStart || pkt.type === "delta" || clip.keepKeys;

        if (!keep) {
          strippedKeyframeOffsets.push(currentFrame - clipStartFrame);
          continue;
        }

        const baseDur = pkt.duration > 0 ? pkt.duration : defaultDur;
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
          isBloomRepeat: isBloom,
        });

        currentFrame++;
      }
    }

    const bloomIsKeyframe =
      isBloom && media.pkts[clip.from]?.type === "key";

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

  // Precompute O(1) nearest preceding active I-frame table for instant WebCodecs seeking
  const prevKeyIndex = new Int32Array(compiled.length);
  let lastKey = 0;
  for (let i = 0; i < compiled.length; i++) {
    if (compiled[i].keptKeyframe) lastKey = i;
    prevKeyIndex[i] = lastKey;
  }

  return {
    version: sequenceVersionCounter++,
    clips: layoutClips,
    packets: compiled,
    prevKeyIndex,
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
  const pad = (n: number) => (n < 10 ? `0${n}` : `${n}`);
  return `${pad(mm)}:${pad(ss)}:${pad(ff)}`;
};

export const formatSeconds = (seconds: number): string => {
  if (!isFinite(seconds) || seconds < 0) return "0.0s";
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  const m = Math.floor(seconds / 60);
  const s = (seconds % 60).toFixed(1).padStart(4, "0");
  return `${m}m ${s}s`;
};

export const formatMs = (ms: number): string => {
  if (ms < 1000) return `${Math.max(1, Math.round(ms))}ms`;
  return `${(ms / 1000).toFixed(2)}s`;
};
