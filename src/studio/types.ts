import { EncodedPacket } from "mediabunny";

export type ClipEffect = "copy" | "glide" | "stretch";

export type MediaStatus = "converting" | "ready" | "error";

export type MediaItem = {
  id: string;
  name: string;
  file: File;
  url: string;
  poster: string;
  thumbnails: string[];
  pkts: EncodedPacket[];
  keyframeIndices: number[];
  fps: number;
  durationSec: number;
  width: number;
  height: number;
  status: MediaStatus;
  progress: number;
  error: string;
};

export type TimelineClip = {
  id: string;
  mediaId: string;
  effect: ClipEffect;
  from: number;
  to: number;
  rate: number;
  duration: number;
  repeat: number;
  keepKeys: boolean;
};

export type CompiledPacketRef = {
  clipId: string;
  mediaId: string;
  sourceFrame: number;
  pkt: EncodedPacket;
  outputFrame: number;
  outputTimestamp: number;
  outputDuration: number;
  keptKeyframe: boolean;
  isBloomRepeat: boolean;
};

export type ClipLayout = {
  clip: TimelineClip;
  media: MediaItem;
  startFrame: number;
  endFrame: number;
  outputFrames: number;
  startSec: number;
  endSec: number;
  keptKeyframeOffsets: number[];
  strippedKeyframeOffsets: number[];
  autoPrependedKeyframe: boolean;
  bloomIsKeyframe: boolean;
};

export type SequencePlan = {
  clips: ClipLayout[];
  packets: CompiledPacketRef[];
  totalFrames: number;
  totalDurationSec: number;
  fps: number;
};

export type MonitorMode = "program" | "source";

export type ResolutionPreset = {
  label: string;
  width: number;
  height: number;
};

export const RESOLUTION_PRESETS: ResolutionPreset[] = [
  { label: "480p", width: 640, height: 480 },
  { label: "720p", width: 1280, height: 720 },
  { label: "1080p", width: 1920, height: 1080 },
  { label: "4K", width: 3840, height: 2160 },
];
