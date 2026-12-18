import type {
  ClipLayout,
  CompiledPacketRef,
  MediaItem,
  MoshBlendMode,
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
  const moshDuration =
    clip.moshDuration !== undefined
      ? Math.max(0, Math.min(6000, Math.round(clip.moshDuration)))
      : undefined;
  const fadeOutFrames =
    clip.fadeOutFrames !== undefined
      ? Math.max(0, Math.min(300, Math.round(clip.fadeOutFrames)))
      : undefined;
  const resetEverySec =
    clip.resetEverySec !== undefined
      ? Math.max(0, Math.min(30, Number(clip.resetEverySec.toFixed(1))))
      : undefined;
  const moshIntensity =
    clip.moshIntensity !== undefined
      ? Math.max(0, Math.min(1, Number(clip.moshIntensity.toFixed(2))))
      : undefined;
  const healRate =
    clip.healRate !== undefined
      ? Math.max(0, Math.min(1, Number(clip.healRate.toFixed(2))))
      : undefined;
  return {
    ...clip,
    from,
    to,
    duration,
    repeat,
    rate,
    ...(moshDuration !== undefined ? { moshDuration } : {}),
    ...(fadeOutFrames !== undefined ? { fadeOutFrames } : {}),
    ...(resetEverySec !== undefined ? { resetEverySec } : {}),
    ...(moshIntensity !== undefined ? { moshIntensity } : {}),
    ...(healRate !== undefined ? { healRate } : {}),
  };
};

const smoothstep = (t: number): number => {
  const c = Math.max(0, Math.min(1, t));
  return c * c * (3 - 2 * c);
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
  let requiresBake = false;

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
    const clipFps = Math.max(1, media.fps);
    const defaultDur = 1 / clipFps;
    const rate = clip.effect === "stretch" ? clip.rate : 1;
    const isBloom = clip.effect === "glide";

    // Precompute how many frames this clip will emit when not stripping keyframes at clean boundaries
    const rawTotalFrames = repeatCount * indices.length;
    const requestedFade = Math.max(0, Math.round(clip.fadeOutFrames ?? 0));
    const requestedMoshLimit = Math.max(0, Math.round(clip.moshDuration ?? 0));
    const requestedResetSec = Math.max(0, clip.resetEverySec ?? 0);
    const baseIntensity =
      clip.moshIntensity !== undefined ? clip.moshIntensity : 1;
    const healRate = clip.healRate ?? 0;
    const blendMode: MoshBlendMode = clip.blendMode ?? "source-over";

    // Determine glitch-clear / fade / periodic-reset schedule
    let cleanFadeStartOffset: number | null = null;
    let cleanFadeLength = 0;
    let cleanResetOffset: number | null = null;
    let resetIntervalFrames = 0;

    if (!isVeryFirstOutputClip && rawTotalFrames > 0) {
      if (clip.keepKeys) {
        // Clean Cut: optionally fade smoothly from previous mosh into clean video
        if (requestedFade > 0 && rawTotalFrames >= 2) {
          cleanFadeStartOffset = 0;
          cleanFadeLength = Math.min(requestedFade, rawTotalFrames - 1);
          cleanResetOffset = cleanFadeLength;
        } else {
          cleanResetOffset = 0;
        }
      } else if (requestedMoshLimit > 0) {
        // Count emitted delta frames before mosh limit to avoid overshooting clip length
        let estimatedEmitted = 0;
        for (let r = 0; r < repeatCount; r++) {
          for (let j = 0; j < indices.length; j++) {
            const sf = Math.max(0, Math.min(indices[j], maxPktIdx));
            if (media.pkts[sf]?.type === "delta" || estimatedEmitted >= requestedMoshLimit) {
              estimatedEmitted++;
            }
          }
        }
        if (requestedMoshLimit < estimatedEmitted) {
          const remaining = estimatedEmitted - requestedMoshLimit;
          if (requestedFade > 0 && remaining >= 2) {
            cleanFadeStartOffset = requestedMoshLimit;
            cleanFadeLength = Math.min(requestedFade, remaining - 1);
            cleanResetOffset = requestedMoshLimit + cleanFadeLength;
          } else {
            cleanResetOffset = requestedMoshLimit;
          }
        }
      } else if (requestedResetSec > 0) {
        resetIntervalFrames = Math.max(
          2,
          Math.round((requestedResetSec * clipFps) / Math.max(0.05, rate)),
        );
      }
    } else if (
      isVeryFirstOutputClip &&
      !clip.keepKeys &&
      requestedResetSec > 0 &&
      (isBloom || clip.effect === "stretch" || repeatCount > 1)
    ) {
      resetIntervalFrames = Math.max(
        2,
        Math.round((requestedResetSec * clipFps) / Math.max(0.05, rate)),
      );
    }

    const periodicFadeLen =
      resetIntervalFrames > 0 && requestedFade > 0
        ? Math.min(requestedFade, resetIntervalFrames - 1)
        : 0;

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
        const origPkt = media.pkts[sourceFrame];
        if (!origPkt) continue;

        const isSequenceStart = compiled.length === 0;
        const offsetInClip = currentFrame - clipStartFrame;

        const inOneShotFade =
          cleanFadeStartOffset !== null &&
          cleanFadeLength > 0 &&
          offsetInClip >= cleanFadeStartOffset &&
          offsetInClip < cleanFadeStartOffset + cleanFadeLength;
        const isOneShotReset =
          cleanResetOffset !== null && offsetInClip === cleanResetOffset;
        const isAfterOneShotReset =
          cleanResetOffset !== null && offsetInClip > cleanResetOffset;

        const isPeriodicReset =
          resetIntervalFrames > 0 &&
          offsetInClip > 0 &&
          offsetInClip % resetIntervalFrames === 0;
        const posInPeriodicCycle =
          resetIntervalFrames > 0 ? offsetInClip % resetIntervalFrames : 0;
        const inPeriodicFade =
          periodicFadeLen > 0 &&
          posInPeriodicCycle >= resetIntervalFrames - periodicFadeLen;

        const inFadeZone = inOneShotFade || inPeriodicFade;
        const isCleanResetFrame = isOneShotReset || isPeriodicReset;

        let pkt = origPkt;
        let keptKeyframe = false;
        let cleanResetPreroll = false;
        let fadeOutProgress = 0;

        if (isSequenceStart) {
          keptKeyframe = origPkt.type === "key";
        } else if (inFadeZone) {
          // Keep moshed layer running underneath (avoid flashing a hard I-frame on fade frame 0)
          if (origPkt.type === "key") {
            const deltaIdx = findNearestDeltaFrame(media.pkts, sourceFrame);
            pkt = media.pkts[deltaIdx] ?? origPkt;
          }
          if (inOneShotFade) {
            const fadeStep = offsetInClip - cleanFadeStartOffset!;
            fadeOutProgress = smoothstep((fadeStep + 1) / (cleanFadeLength + 1));
          } else {
            const fadeStep =
              posInPeriodicCycle - (resetIntervalFrames - periodicFadeLen);
            fadeOutProgress = smoothstep((fadeStep + 1) / (periodicFadeLen + 1));
          }
          requiresBake = true;
        } else if (isCleanResetFrame) {
          if (origPkt.type === "key") {
            keptKeyframe = true;
          } else {
            // Mid-clip clean reset at a delta frame: preroll media.pkts[0..sourceFrame-1] silently
            cleanResetPreroll = true;
            requiresBake = true;
          }
        } else if (isAfterOneShotReset) {
          // Already inside the clean epoch: keep any natural keyframes too
          keptKeyframe = origPkt.type === "key";
        } else {
          // Pure mosh zone
          const keep = origPkt.type === "delta" || clip.keepKeys;
          if (!keep) {
            strippedKeyframeOffsets.push(offsetInClip);
            continue;
          }
          keptKeyframe = origPkt.type === "key";
        }

        // Compute effective moshed-layer opacity & blend mode over clean source
        let moshAlpha: number | undefined;
        let cleanFadeAlpha: number | undefined;
        let activeBlendMode: MoshBlendMode | undefined;

        const canComposite =
          !isSequenceStart &&
          !isCleanResetFrame &&
          !isAfterOneShotReset &&
          (!isVeryFirstOutputClip || isBloom || clip.effect === "stretch" || repeatCount > 1);

        if (canComposite) {
          let weight = baseIntensity;
          if (fadeOutProgress > 0) {
            weight *= 1 - fadeOutProgress;
          }
          if (healRate > 0) {
            const cycleOffset =
              resetIntervalFrames > 0
                ? offsetInClip % resetIntervalFrames
                : offsetInClip;
            const elapsedSec = (cycleOffset * rate) / clipFps;
            weight *= Math.exp(-(healRate * 2.5) * elapsedSec);
          }
          const clampedWeight = Math.max(0, Math.min(1, weight));
          if (clampedWeight < 0.999 || blendMode !== "source-over") {
            moshAlpha = clampedWeight;
            cleanFadeAlpha = 1 - clampedWeight;
            activeBlendMode = blendMode;
            requiresBake = true;
          }
        }

        const baseDur = pkt.duration > 0 ? pkt.duration : defaultDur;
        const duration = baseDur * rate;
        const timestamp = nextTimestamp;
        nextTimestamp += duration;

        if (keptKeyframe || cleanResetPreroll) {
          keptKeyframeOffsets.push(offsetInClip);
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
          ...(cleanResetPreroll ? { cleanResetPreroll: true } : {}),
          ...(cleanFadeAlpha !== undefined ? { cleanFadeAlpha } : {}),
          ...(moshAlpha !== undefined ? { moshAlpha } : {}),
          ...(activeBlendMode !== undefined ? { blendMode: activeBlendMode } : {}),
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
      cleanFadeStartOffset,
      cleanFadeLength,
      cleanResetOffset,
    });
  }

  // Precompute O(1) nearest preceding decodable epoch start (real I-frame OR mid-clip clean reset)
  const prevKeyIndex = new Int32Array(compiled.length);
  let lastKey = 0;
  for (let i = 0; i < compiled.length; i++) {
    if (compiled[i].keptKeyframe || compiled[i].cleanResetPreroll) {
      lastKey = i;
    }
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
    requiresBake,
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
