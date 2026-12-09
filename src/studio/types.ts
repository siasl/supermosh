import type { PacketSlab } from "./packetSlab";

export type MoshPacket = {
  readonly data: Uint8Array;
  readonly type: "key" | "delta";
  readonly timestamp: number;
  readonly duration: number;
};

export type ExportVideoCodec = "avc" | "hevc" | "vp9" | "av1";

export const EXPORT_VIDEO_CODECS: ExportVideoCodec[] = [
  "avc",
  "hevc",
  "vp9",
  "av1",
];

export type ClipEffect = "copy" | "glide" | "stretch";

export type MediaStatus = "converting" | "ready" | "error";

export type IngestMode = "direct" | "hardware" | "ffmpeg" | "cached";

export type FitMode = "contain" | "cover";

export type MediaItem = {
  id: string;
  name: string;
  file: File;
  compatibleFile?: File;
  url: string;
  poster: string;
  thumbnails: string[];
  thumbnailBlobs?: Blob[];
  packedSlab?: PacketSlab;
  pkts: MoshPacket[];
  keyframeIndices: number[];
  decoderConfig: VideoDecoderConfig | null;
  fps: number;
  durationSec: number;
  width: number;
  height: number;
  fitMode?: FitMode;
  status: MediaStatus;
  statusDetail?: string;
  progress: number;
  error: string;
  ingestMs?: number;
  ingestMode?: IngestMode;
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
  syncTime?: boolean;
  /** Max artifacting frames before clearing on a moshed clip (0/undefined = unlimited). */
  moshDuration?: number;
  /** Smooth fade-out length in frames when clearing artifacting (0 = hard snap). */
  fadeOutFrames?: number;
};

export type CompiledPacketRef = {
  clipId: string;
  mediaId: string;
  sourceFrame: number;
  pkt: MoshPacket;
  outputFrame: number;
  outputTimestamp: number;
  outputDuration: number;
  keptKeyframe: boolean;
  isBloomRepeat: boolean;
  /** True when this frame starts a clean epoch at sourceFrame > 0 (needs silent preroll 0..sourceFrame-1). */
  cleanResetPreroll?: boolean;
  /** When 0 < alpha < 1, blend clean decoded sourceFrame over moshed frame with this opacity. */
  cleanFadeAlpha?: number;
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
  cleanFadeStartOffset: number | null;
  cleanFadeLength: number;
  cleanResetOffset: number | null;
};

export type SequencePlan = {
  version: number;
  clips: ClipLayout[];
  packets: CompiledPacketRef[];
  prevKeyIndex: Int32Array;
  totalFrames: number;
  totalDurationSec: number;
  fps: number;
  requiresBake: boolean;
};

export type MonitorMode = "program" | "source";

export type TrimPreview = {
  clipId: string;
  mediaId: string;
  edge: "in" | "out" | "bloom";
  frame: number;
};

export type ResolutionPreset = {
  label: string;
  width: number;
  height: number;
  group: "landscape" | "vertical";
};

export const RESOLUTION_PRESETS: ResolutionPreset[] = [
  { label: "720p 16:9", width: 1280, height: 720, group: "landscape" },
  { label: "1080p 16:9", width: 1920, height: 1080, group: "landscape" },
  { label: "4K 16:9", width: 3840, height: 2160, group: "landscape" },
  { label: "480p 4:3", width: 640, height: 480, group: "landscape" },
  { label: "720p 9:16", width: 720, height: 1280, group: "vertical" },
  { label: "1080p 9:16", width: 1080, height: 1920, group: "vertical" },
  { label: "4K 9:16", width: 2160, height: 3840, group: "vertical" },
  { label: "4:5 Portrait", width: 1080, height: 1350, group: "vertical" },
  { label: "1:1 Square", width: 1080, height: 1080, group: "vertical" },
];
