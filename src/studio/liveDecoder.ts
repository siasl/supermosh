export type PacketDebugInfo = {
  index: number;
  clipId?: string;
  clipName?: string;
  clipEffect?: string;
  clipKeepKeys?: boolean;
  sourceFrame?: number;
  type: "key" | "delta";
  byteLength: number;
  nalTypes: string[];
  configMatchesProject?: boolean;
};

export type EpochPreroll = {
  mediaId: string;
  prerollCount: number;
  getPrerollChunk: (
    prerollIdx: number,
    timestampUs: number,
  ) => EncodedVideoChunk | null;
};

export type FadeOverlay = {
  /** Clean-frame alpha (0..1) when using normal crossfade; superseded by moshAlpha when provided. */
  alpha: number;
  /** Moshed-frame opacity drawn over clean base (0..1). Defaults to 1 - alpha. */
  moshAlpha?: number;
  /** Canvas blend mode for drawing moshed frame over clean base (default "source-over"). */
  blendMode?: GlobalCompositeOperation;
  mediaId: string;
  sourceFrame: number;
  totalMediaFrames: number;
  getCleanChunk: (
    srcIdx: number,
    timestampUs: number,
  ) => EncodedVideoChunk | null;
  config: VideoDecoderConfig;
};

export type DecodableStream = {
  version: number;
  length: number;
  prevKeyIndex: Int32Array;
  getChunk: (index: number, timestampUs?: number) => EncodedVideoChunk | null;
  getDebugInfo?: (index: number) => PacketDebugInfo | null;
  getEpochPreroll?: (epochStartIdx: number) => EpochPreroll | null;
  getFadeOverlay?: (index: number) => FadeOverlay | null;
};

const MAX_CACHE_BYTES = 120 * 1024 * 1024;
const MAX_CACHE_FRAMES = 96;

const NAL_NAMES: Record<number, string> = {
  1: "SLICE(1)",
  2: "DPA(2)",
  3: "DPB(3)",
  4: "DPC(4)",
  5: "IDR(5)",
  6: "SEI(6)",
  7: "SPS(7)",
  8: "PPS(8)",
  9: "AUD(9)",
  12: "FILLER(12)",
};

export const parseAvccNalTypes = (data: Uint8Array): string[] => {
  const out: string[] = [];
  let offset = 0;
  while (offset + 5 <= data.byteLength && out.length < 8) {
    const len =
      ((data[offset] << 24) >>> 0) |
      (data[offset + 1] << 16) |
      (data[offset + 2] << 8) |
      data[offset + 3];
    if (len <= 0 || offset + 4 + len > data.byteLength) {
      // Fallback: check Annex-B start code 00 00 00 01 or 00 00 01
      if (
        data[0] === 0 &&
        data[1] === 0 &&
        (data[2] === 1 || (data[2] === 0 && data[3] === 1))
      ) {
        const hdr = data[2] === 1 ? data[3] : data[4];
        const t = hdr & 0x1f;
        out.push(`ANNEXB:${NAL_NAMES[t] ?? `NAL(${t})`}`);
      } else {
        out.push(`RAW(len=${len})`);
      }
      break;
    }
    const nalType = data[offset + 4] & 0x1f;
    out.push(NAL_NAMES[nalType] ?? `NAL(${nalType})`);
    offset += 4 + len;
  }
  return out;
};

const toHexPreview = (
  desc: AllowSharedBufferSource | undefined,
  maxBytes = 32,
): string => {
  if (!desc) return "(none)";
  const bytes = ArrayBuffer.isView(desc)
    ? new Uint8Array(desc.buffer, desc.byteOffset, desc.byteLength)
    : new Uint8Array(desc);
  const slice = bytes.subarray(0, Math.min(bytes.byteLength, maxBytes));
  const hex = Array.from(slice, (b) => b.toString(16).padStart(2, "0")).join(" ");
  return bytes.byteLength > maxBytes
    ? `${hex} ... (${bytes.byteLength}B)`
    : `${hex} (${bytes.byteLength}B)`;
};

const sanitizeDecoderConfig = (
  config: VideoDecoderConfig,
  accelMode: HardwareAcceleration,
): VideoDecoderConfig => {
  const clean: VideoDecoderConfig = {
    codec: config.codec,
    ...(config.codedWidth ? { codedWidth: config.codedWidth } : {}),
    ...(config.codedHeight ? { codedHeight: config.codedHeight } : {}),
    ...(config.displayAspectWidth
      ? { displayAspectWidth: config.displayAspectWidth }
      : {}),
    ...(config.displayAspectHeight
      ? { displayAspectHeight: config.displayAspectHeight }
      : {}),
    ...(config.description ? { description: config.description } : {}),
    hardwareAcceleration: accelMode,
    ...(accelMode === "prefer-hardware" ? { optimizeForLatency: true } : {}),
  };
  return clean;
};

/**
 * Companion clean-stream decoder used ONLY during smooth glitch fade-out windows.
 * Decodes un-moshed frames from a media's own I-frame with 3-frame playback lookahead
 * and an LRU ImageBitmap cache so playback fades run at 60fps with zero flushes.
 */
class CleanFrameProvider {
  private decoder: VideoDecoder | null = null;
  private accelMode: HardwareAcceleration = "prefer-hardware";
  private activeMediaId = "";
  private activeConfig: VideoDecoderConfig | null = null;
  private lastFedSrc = -1;
  private keyRequired = true;
  private tsSeq = 0;
  private tsToSrc = new Map<number, number>();
  private fedSrcQueue: number[] = [];
  private cache = new Map<string, ImageBitmap>();
  private waiters = new Map<string, ((bmp: ImageBitmap | null) => void)[]>();
  private disposed = false;

  public peekCached(mediaId: string, sourceFrame: number): ImageBitmap | null {
    const key = `${mediaId}:${sourceFrame}`;
    const hit = this.cache.get(key) ?? null;
    if (hit) {
      this.cache.delete(key);
      this.cache.set(key, hit);
    }
    return hit;
  }

  private resolveWaiters(key: string, bmp: ImageBitmap | null) {
    const list = this.waiters.get(key);
    if (!list) return;
    this.waiters.delete(key);
    for (const fn of list) fn(bmp);
  }

  private resolveAllWaiters(bmp: ImageBitmap | null) {
    for (const [key, list] of this.waiters) {
      for (const fn of list) fn(bmp);
      this.waiters.delete(key);
    }
  }

  private resetDecoder(config: VideoDecoderConfig, mediaId: string) {
    if (this.decoder) {
      try {
        if (this.decoder.state !== "closed") this.decoder.close();
      } catch {
        // ignore
      }
      this.decoder = null;
    }
    this.tsToSrc.clear();
    this.fedSrcQueue.length = 0;
    this.lastFedSrc = -1;
    this.keyRequired = true;
    this.tsSeq = 0;
    this.activeMediaId = mediaId;
    this.activeConfig = config;

    const capturedMediaId = mediaId;
    this.decoder = new VideoDecoder({
      output: (frame) => {
        let srcIdx: number | undefined;
        if (this.tsToSrc.has(frame.timestamp)) {
          srcIdx = this.tsToSrc.get(frame.timestamp);
          this.tsToSrc.delete(frame.timestamp);
        }
        const queued = this.fedSrcQueue.shift();
        const resolvedSrc = srcIdx ?? queued ?? -1;

        if (this.disposed || resolvedSrc < 0 || typeof createImageBitmap !== "function") {
          frame.close();
          return;
        }

        const key = `${capturedMediaId}:${resolvedSrc}`;
        // Only materialize bitmaps that are awaited or near the active playback window
        const needsBitmap =
          this.waiters.has(key) ||
          this.lastFedSrc - resolvedSrc <= 8;

        if (!needsBitmap) {
          frame.close();
          return;
        }

        createImageBitmap(frame)
          .then((bmp) => {
            frame.close();
            if (this.disposed) {
              bmp.close();
              return;
            }
            const prev = this.cache.get(key);
            if (prev) {
              prev.close();
              this.cache.delete(key);
            }
            this.cache.set(key, bmp);
            while (this.cache.size > 36) {
              const oldest = this.cache.keys().next().value;
              if (oldest === undefined) break;
              this.cache.get(oldest)?.close();
              this.cache.delete(oldest);
            }
            this.resolveWaiters(key, bmp);
          })
          .catch(() => {
            frame.close();
            this.resolveWaiters(key, null);
          });
      },
      error: () => {
        this.tsToSrc.clear();
        this.fedSrcQueue.length = 0;
        this.lastFedSrc = -1;
        this.keyRequired = true;
        if (this.accelMode === "prefer-hardware") {
          this.accelMode = "prefer-software";
        } else if (this.accelMode === "prefer-software") {
          this.accelMode = "no-preference";
        }
        this.resolveAllWaiters(null);
      },
    });

    const tiers: HardwareAcceleration[] =
      this.accelMode === "prefer-hardware"
        ? ["prefer-hardware", "prefer-software", "no-preference"]
        : this.accelMode === "prefer-software"
          ? ["prefer-software", "no-preference"]
          : ["no-preference"];

    for (const mode of tiers) {
      try {
        this.decoder.configure(sanitizeDecoderConfig(config, mode));
        this.accelMode = mode;
        return;
      } catch {
        // try next tier
      }
    }
  }

  private feedRange(overlay: FadeOverlay, fromSrc: number, toSrc: number) {
    if (!this.decoder || this.decoder.state !== "configured") return;
    for (let s = fromSrc; s <= toSrc; s++) {
      const ts = ++this.tsSeq * 1000;
      const chunk = overlay.getCleanChunk(s, ts);
      if (!chunk) continue;
      if (this.keyRequired && chunk.type !== "key") return;
      this.fedSrcQueue.push(s);
      this.tsToSrc.set(chunk.timestamp, s);
      if (this.tsToSrc.size > 512) {
        const oldest = this.tsToSrc.keys().next().value;
        if (oldest !== undefined) this.tsToSrc.delete(oldest);
      }
      this.lastFedSrc = s;
      try {
        this.decoder.decode(chunk);
        if (chunk.type === "key") this.keyRequired = false;
      } catch {
        this.keyRequired = true;
        this.lastFedSrc = -1;
        return;
      }
    }
  }

  public prefetch(overlay: FadeOverlay) {
    if (this.disposed) return;
    if (
      this.activeMediaId !== overlay.mediaId ||
      this.activeConfig !== overlay.config ||
      !this.decoder ||
      this.decoder.state !== "configured" ||
      this.keyRequired
    ) {
      return;
    }
    const lookaheadEnd = Math.min(
      overlay.totalMediaFrames - 1,
      overlay.sourceFrame + 4,
    );
    if (lookaheadEnd > this.lastFedSrc) {
      this.feedRange(overlay, this.lastFedSrc + 1, lookaheadEnd);
    }
  }

  public async getCleanBitmap(
    overlay: FadeOverlay,
    playbackMode: boolean,
  ): Promise<ImageBitmap | null> {
    if (this.disposed || typeof createImageBitmap !== "function") return null;
    const cached = this.peekCached(overlay.mediaId, overlay.sourceFrame);
    if (cached) {
      if (playbackMode) this.prefetch(overlay);
      return cached;
    }

    const canContinue =
      this.activeMediaId === overlay.mediaId &&
      this.activeConfig === overlay.config &&
      this.decoder !== null &&
      this.decoder.state === "configured" &&
      !this.keyRequired &&
      overlay.sourceFrame > this.lastFedSrc;

    if (!canContinue) {
      this.resetDecoder(overlay.config, overlay.mediaId);
    }

    if (!this.decoder || this.decoder.state !== "configured") return null;

    const key = `${overlay.mediaId}:${overlay.sourceFrame}`;
    const waitPromise = new Promise<ImageBitmap | null>((resolve) => {
      const list = this.waiters.get(key) ?? [];
      list.push(resolve);
      this.waiters.set(key, list);
    });

    const startSrc = canContinue ? this.lastFedSrc + 1 : 0;
    const feedEnd = playbackMode
      ? Math.min(overlay.totalMediaFrames - 1, overlay.sourceFrame + 4)
      : overlay.sourceFrame;

    if (feedEnd >= startSrc) {
      this.feedRange(overlay, startSrc, feedEnd);
    }

    // Wait briefly for target bitmap
    const firstResult = await Promise.race([
      waitPromise,
      new Promise<"timeout">((r) => setTimeout(() => r("timeout"), playbackMode ? 24 : 20)),
    ]);

    if (firstResult !== "timeout") {
      return firstResult;
    }

    // Flush if scrub mode OR at the very tail of the media where lookahead cannot push out VideoToolbox
    const nearTail = overlay.sourceFrame >= overlay.totalMediaFrames - 4;
    if (
      (!playbackMode || nearTail) &&
      this.decoder &&
      this.decoder.state === "configured"
    ) {
      this.keyRequired = true;
      try {
        await this.decoder.flush();
      } catch {
        // ignore
      }
      return this.peekCached(overlay.mediaId, overlay.sourceFrame);
    }

    return this.peekCached(overlay.mediaId, overlay.sourceFrame);
  }

  public dispose() {
    this.disposed = true;
    this.resolveAllWaiters(null);
    this.tsToSrc.clear();
    this.fedSrcQueue.length = 0;
    for (const bmp of this.cache.values()) {
      bmp.close();
    }
    this.cache.clear();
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

/**
 * Real-time WebCodecs canvas decoder with LRU frame cache & tolerant software fallback.
 * - Enforces W3C WebCodecs [[key chunk required]] after configure() and flush().
 * - Tolerates macOS VideoToolbox 1-3 frame pipeline latency during playback.
 * - Supports mid-clip clean-reset epochs (silent preroll) and smooth glitch fade-out blending.
 * - Logs full packet/NAL/seam diagnostics to console on any decode error.
 * - Automatically falls back to Chrome's tolerant FFmpeg software decoder ("prefer-software")
 *   when strict hardware VideoToolbox rejects a moshed seam or frame_num gap.
 */
export class LiveMoshDecoder {
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D | null;
  private decoder: VideoDecoder | null = null;
  private decoderConfig: VideoDecoderConfig | null = null;
  private accelMode: HardwareAcceleration = "prefer-hardware";
  private keyRequired = true;

  private streamVersion = -1;
  private lastFedIdx = -1;
  private lastDrawnIdx = -1;
  private drawTargetIdx = -1;
  private minDrawIdx = 0;
  private isPlaybackMode = false;
  private playbackFrameCounter = 0;
  private tsSeq = 0;

  private cleanProvider: CleanFrameProvider | null = null;
  private pendingFadeMap = new Map<
    number,
    { bmp: ImageBitmap; moshAlpha: number; blendMode: GlobalCompositeOperation }
  >();

  private recentFed: PacketDebugInfo[] = [];
  private poisonIndices = new Set<number>();
  private loggedErrors = new Set<string>();

  private lastRequest: {
    stream: DecodableStream;
    config: VideoDecoderConfig;
    targetIdx: number;
    playbackMode: boolean;
  } | null = null;
  private retriedSoftwareForVersion = -1;

  private fedQueue: number[] = [];
  private tsToIdx = new Map<number, number>();
  private targetResolve: (() => void) | null = null;

  // Memory-bounded LRU frame cache keyed by frame index for current streamVersion
  private frameCache = new Map<number, ImageBitmap>();
  private maxCachedFrames = 48;

  private isBusy = false;
  private pendingRequest: {
    stream: DecodableStream;
    config: VideoDecoderConfig;
    targetIdx: number;
    playbackMode: boolean;
  } | null = null;

  private disposed = false;
  private onDecodeError?: (msg: string) => void;

  constructor(
    canvas: HTMLCanvasElement,
    onDecodeError?: (msg: string) => void,
  ) {
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d", { alpha: false });
    this.onDecodeError = onDecodeError;
  }

  public isCatchingUp(): boolean {
    if (!this.decoder || this.decoder.state !== "configured") return false;
    return this.decoder.decodeQueueSize > 8;
  }

  private buildDiagnosticPayload(err: unknown, mode: string) {
    const req = this.lastRequest;
    const failedIdx = this.lastFedIdx >= 0 ? this.lastFedIdx : this.drawTargetIdx;
    const prevKey =
      req && failedIdx >= 0 && req.stream.prevKeyIndex[failedIdx] !== undefined
        ? req.stream.prevKeyIndex[failedIdx]
        : 0;
    const currentPacket =
      req?.stream.getDebugInfo?.(failedIdx) ??
      this.recentFed[this.recentFed.length - 1] ??
      null;

    return {
      errorName: err instanceof Error ? err.name : typeof err,
      errorMessage: err instanceof Error ? err.message : String(err),
      decoderAcceleration: mode,
      playbackMode: this.isPlaybackMode,
      streamVersion: this.streamVersion,
      failedFrameIndex: failedIdx,
      drawTargetIdx: this.drawTargetIdx,
      lastDrawnIdx: this.lastDrawnIdx,
      prevKeyIndex: prevKey,
      framesSinceKeyframe: Math.max(0, failedIdx - prevKey),
      currentPacket,
      decoderConfig: this.decoderConfig
        ? {
            codec: this.decoderConfig.codec,
            codedWidth: this.decoderConfig.codedWidth,
            codedHeight: this.decoderConfig.codedHeight,
            descriptionHex: toHexPreview(this.decoderConfig.description),
          }
        : null,
      recentFedPackets: [...this.recentFed],
    };
  }

  private clearFrameCache() {
    for (const bmp of this.frameCache.values()) {
      bmp.close();
    }
    this.frameCache.clear();
  }

  private storeCachedFrame(idx: number, source: VideoFrame | HTMLCanvasElement) {
    if (this.disposed || typeof createImageBitmap !== "function") return;
    const isFrame = "displayWidth" in source;
    const w = isFrame
      ? source.displayWidth || this.canvas.width || 640
      : source.width || 640;
    const h = isFrame
      ? source.displayHeight || this.canvas.height || 360
      : source.height || 360;
    this.maxCachedFrames = Math.max(
      12,
      Math.min(MAX_CACHE_FRAMES, Math.floor(MAX_CACHE_BYTES / (w * h * 4))),
    );

    const versionSnapshot = this.streamVersion;
    const clone = isFrame ? source.clone() : null;
    createImageBitmap(clone ?? (source as HTMLCanvasElement))
      .then((bmp) => {
        clone?.close();
        if (this.disposed || this.streamVersion !== versionSnapshot) {
          bmp.close();
          return;
        }
        const existing = this.frameCache.get(idx);
        if (existing) {
          existing.close();
          this.frameCache.delete(idx);
        }
        this.frameCache.set(idx, bmp);
        while (this.frameCache.size > this.maxCachedFrames) {
          const oldestKey = this.frameCache.keys().next().value;
          if (oldestKey === undefined) break;
          this.frameCache.get(oldestKey)?.close();
          this.frameCache.delete(oldestKey);
        }
      })
      .catch(() => {
        clone?.close();
      });
  }

  private drawBitmap(bmp: ImageBitmap, idx: number) {
    if (!this.ctx || this.disposed) return;
    if (
      this.canvas.width !== bmp.width ||
      this.canvas.height !== bmp.height
    ) {
      this.canvas.width = bmp.width;
      this.canvas.height = bmp.height;
    }
    this.ctx.drawImage(bmp, 0, 0, this.canvas.width, this.canvas.height);
    this.lastDrawnIdx = idx;
  }

  private ensureDecoder(config: VideoDecoderConfig, forceReset: boolean) {
    if (this.disposed) return;

    if (forceReset && this.decoder) {
      try {
        if (this.decoder.state !== "closed") {
          this.decoder.close();
        }
      } catch {
        // ignore
      }
      this.decoder = null;
      this.fedQueue.length = 0;
      this.tsToIdx.clear();
      this.recentFed.length = 0;
      this.lastFedIdx = -1;
      this.tsSeq = 0;
      this.keyRequired = true;
    }

    if (!this.decoder || this.decoder.state === "closed") {
      this.keyRequired = true;
      this.decoder = new VideoDecoder({
        output: (frame) => {
          let idx: number | undefined;
          if (this.tsToIdx.has(frame.timestamp)) {
            idx = this.tsToIdx.get(frame.timestamp);
            this.tsToIdx.delete(frame.timestamp);
          }
          const queued = this.fedQueue.shift();
          const resolvedIdx = idx ?? queued ?? this.drawTargetIdx;

          // Silent preroll frames (used for mid-clip clean resets) are never drawn or cached
          if (resolvedIdx < 0) {
            frame.close();
            return;
          }

          const shouldDraw = this.isPlaybackMode
            ? resolvedIdx >= this.minDrawIdx
            : resolvedIdx === this.drawTargetIdx;

          if (!this.disposed && this.ctx && shouldDraw) {
            if (
              frame.displayWidth > 0 &&
              frame.displayHeight > 0 &&
              (this.canvas.width !== frame.displayWidth ||
                this.canvas.height !== frame.displayHeight)
            ) {
              this.canvas.width = frame.displayWidth;
              this.canvas.height = frame.displayHeight;
            }
            // Composite clean base + moshed top when Intensity, Heal, Fade, or Blend Mode is active
            const fadeEntry = this.pendingFadeMap.get(resolvedIdx);
            let compositedFade = false;
            if (fadeEntry) {
              this.pendingFadeMap.delete(resolvedIdx);
              try {
                if (fadeEntry.bmp.width > 0 && fadeEntry.bmp.height > 0) {
                  this.ctx.globalCompositeOperation = "source-over";
                  this.ctx.globalAlpha = 1;
                  this.ctx.drawImage(
                    fadeEntry.bmp,
                    0,
                    0,
                    this.canvas.width,
                    this.canvas.height,
                  );
                  if (fadeEntry.moshAlpha > 0) {
                    this.ctx.globalCompositeOperation = fadeEntry.blendMode;
                    this.ctx.globalAlpha = fadeEntry.moshAlpha;
                    this.ctx.drawImage(
                      frame,
                      0,
                      0,
                      this.canvas.width,
                      this.canvas.height,
                    );
                  }
                  this.ctx.globalCompositeOperation = "source-over";
                  this.ctx.globalAlpha = 1;
                  compositedFade = true;
                }
              } catch {
                this.ctx.globalCompositeOperation = "source-over";
                this.ctx.globalAlpha = 1;
              }
            }
            if (!compositedFade) {
              this.ctx.globalCompositeOperation = "source-over";
              this.ctx.globalAlpha = 1;
              this.ctx.drawImage(
                frame,
                0,
                0,
                this.canvas.width,
                this.canvas.height,
              );
            }

            this.lastDrawnIdx = resolvedIdx;
            if (this.isPlaybackMode) {
              this.minDrawIdx = Math.max(this.minDrawIdx, resolvedIdx + 1);
              this.playbackFrameCounter++;
              if (this.playbackFrameCounter % 4 === 0) {
                this.storeCachedFrame(
                  resolvedIdx,
                  compositedFade ? this.canvas : frame,
                );
              }
            } else {
              this.storeCachedFrame(
                resolvedIdx,
                compositedFade ? this.canvas : frame,
              );
            }
          }
          frame.close();

          if (resolvedIdx >= this.drawTargetIdx && this.targetResolve) {
            const fn = this.targetResolve;
            this.targetResolve = null;
            fn();
          }
        },
        error: (err) => {
          const prevMode = this.accelMode;
          const diag = this.buildDiagnosticPayload(err, prevMode);
          const failedIdx = diag.failedFrameIndex;

          this.fedQueue.length = 0;
          this.tsToIdx.clear();
          this.lastFedIdx = -1;
          this.keyRequired = true;

          const nextMode: HardwareAcceleration | null =
            prevMode === "prefer-hardware"
              ? "prefer-software"
              : prevMode === "prefer-software"
                ? "no-preference"
                : null;
          if (nextMode) {
            this.accelMode = nextMode;
          }

          if (this.targetResolve) {
            const fn = this.targetResolve;
            this.targetResolve = null;
            fn();
          }

          // Automatically degrade prefer-hardware -> prefer-software -> no-preference and retry once per tier
          if (
            nextMode &&
            !this.disposed &&
            this.lastRequest &&
            this.retriedSoftwareForVersion !==
              this.lastRequest.stream.version * 10 +
                (nextMode === "prefer-software" ? 1 : 2)
          ) {
            console.warn(
              `[Supermosh LiveMoshDecoder] Decoder (${prevMode}) hit a seam error; switching to ${nextMode}.`,
              diag,
            );
            this.retriedSoftwareForVersion =
              this.lastRequest.stream.version * 10 +
              (nextMode === "prefer-software" ? 1 : 2);
            const retry = this.lastRequest;
            queueMicrotask(() => {
              if (!this.disposed) {
                this.requestFrame(
                  retry.stream,
                  retry.config,
                  retry.targetIdx,
                  retry.playbackMode,
                );
              }
            });
            return;
          }

          // If a specific delta packet poisoned the decoder, mark it skipped for this stream version
          // so playback rolls cleanly past it instead of looping 30 errors/sec.
          if (
            failedIdx > 0 &&
            diag.currentPacket?.type === "delta" &&
            !this.poisonIndices.has(failedIdx) &&
            this.poisonIndices.size < 32
          ) {
            this.poisonIndices.add(failedIdx);
            const errKey = `${this.streamVersion}:${failedIdx}:${diag.errorName}`;
            if (!this.loggedErrors.has(errKey)) {
              this.loggedErrors.add(errKey);
              console.warn(
                `[Supermosh LiveMoshDecoder] Skipping corrupt delta packet at frame ${failedIdx} to keep playback running.`,
                diag,
              );
            }
            if (!this.disposed && this.lastRequest) {
              const retry = this.lastRequest;
              queueMicrotask(() => {
                if (!this.disposed) {
                  this.requestFrame(
                    retry.stream,
                    retry.config,
                    retry.targetIdx,
                    retry.playbackMode,
                  );
                }
              });
            }
            return;
          }

          const errKey = `${this.streamVersion}:${failedIdx}:${diag.errorName}`;
          if (!this.loggedErrors.has(errKey)) {
            this.loggedErrors.add(errKey);
            console.error(
              "[Supermosh LiveMoshDecoder] Decode error (details below):",
              diag,
            );
          }
          const msg = err instanceof Error ? err.message : String(err);
          this.onDecodeError?.(
            `Frame ${failedIdx}: ${msg} (full trace in DevTools Console)`,
          );
        },
      });
    }

    if (this.decoder.state === "unconfigured" || forceReset) {
      this.decoderConfig = config;
      this.keyRequired = true;
      const tiers: HardwareAcceleration[] =
        this.accelMode === "prefer-hardware"
          ? ["prefer-hardware", "prefer-software", "no-preference"]
          : this.accelMode === "prefer-software"
            ? ["prefer-software", "no-preference"]
            : ["no-preference"];

      let configured = false;
      let lastCfgErr: unknown = null;
      for (const mode of tiers) {
        try {
          this.decoder.configure(sanitizeDecoderConfig(config, mode));
          this.accelMode = mode;
          configured = true;
          break;
        } catch (cfgErr) {
          lastCfgErr = cfgErr;
          console.warn(
            `[Supermosh LiveMoshDecoder] Configure with ${mode} failed; trying next fallback.`,
            cfgErr,
          );
        }
      }
      if (!configured && lastCfgErr) {
        throw lastCfgErr;
      }
    }
  }

  private feedPreroll(preroll: EpochPreroll): boolean {
    if (
      this.disposed ||
      !this.decoder ||
      this.decoder.state !== "configured"
    ) {
      return false;
    }
    for (let p = 0; p < preroll.prerollCount; p++) {
      const ts = ++this.tsSeq * 1000;
      const chunk = preroll.getPrerollChunk(p, ts);
      if (!chunk) continue;
      if (this.keyRequired && chunk.type !== "key") {
        return false;
      }
      try {
        this.fedQueue.push(-1);
        this.tsToIdx.set(chunk.timestamp, -1);
        if (this.tsToIdx.size > 2048) {
          const oldest = this.tsToIdx.keys().next().value;
          if (oldest !== undefined) this.tsToIdx.delete(oldest);
        }
        this.decoder.decode(chunk);
        if (chunk.type === "key") {
          this.keyRequired = false;
        }
      } catch {
        this.keyRequired = true;
        this.lastFedIdx = -1;
        return false;
      }
    }
    return true;
  }

  private feedIndex(stream: DecodableStream, index: number): boolean {
    if (
      this.disposed ||
      !this.decoder ||
      this.decoder.state !== "configured"
    ) {
      return false;
    }
    if (this.poisonIndices.has(index)) {
      this.lastFedIdx = index;
      return true;
    }
    const ts = ++this.tsSeq * 1000;
    const chunk = stream.getChunk(index, ts);
    if (!chunk) return true;
    if (this.keyRequired && chunk.type !== "key") {
      return false;
    }
    try {
      const dbg = stream.getDebugInfo?.(index) ?? {
        index,
        type: chunk.type,
        byteLength: chunk.byteLength,
        nalTypes: [],
      };
      this.recentFed.push(dbg);
      if (this.recentFed.length > 12) {
        this.recentFed.shift();
      }
      this.fedQueue.push(index);
      this.tsToIdx.set(chunk.timestamp, index);
      if (this.tsToIdx.size > 2048) {
        const oldest = this.tsToIdx.keys().next().value;
        if (oldest !== undefined) this.tsToIdx.delete(oldest);
      }
      this.lastFedIdx = index;
      this.decoder.decode(chunk);
      if (chunk.type === "key") {
        this.keyRequired = false;
      }
      return true;
    } catch (err) {
      const diag = this.buildDiagnosticPayload(err, this.accelMode);
      console.warn(
        "[Supermosh LiveMoshDecoder] Synchronous decode() exception; resetting decoder from keyframe.",
        diag,
      );
      this.keyRequired = true;
      this.lastFedIdx = -1;
      return false;
    }
  }

  public requestFrame(
    stream: DecodableStream,
    config: VideoDecoderConfig,
    targetIdx: number,
    playbackMode = false,
  ): void {
    if (this.disposed || stream.length === 0) return;
    const clamped = Math.max(0, Math.min(stream.length - 1, targetIdx));
    this.lastRequest = { stream, config, targetIdx: clamped, playbackMode };

    // In scrub/step mode, serve instantly (<0.2ms) from LRU ImageBitmap cache
    if (
      !playbackMode &&
      this.streamVersion === stream.version &&
      this.decoderConfig === config
    ) {
      const cached = this.frameCache.get(clamped);
      if (cached) {
        this.frameCache.delete(clamped);
        this.frameCache.set(clamped, cached);
        this.isPlaybackMode = false;
        this.drawBitmap(cached, clamped);
        return;
      }
    }

    // Synchronous continuous playback fast path (only when decoder does NOT require a keyframe!)
    if (
      playbackMode &&
      !this.isBusy &&
      !this.keyRequired &&
      this.streamVersion === stream.version &&
      this.decoderConfig === config &&
      this.decoder !== null &&
      this.decoder.state === "configured"
    ) {
      const keyIdx =
        stream.prevKeyIndex[clamped] !== undefined
          ? Math.max(0, stream.prevKeyIndex[clamped])
          : 0;

      if (clamped > this.lastFedIdx && this.lastFedIdx >= keyIdx) {
        // Check if any frame in [lastFedIdx+1 .. clamped] needs a fade overlay that isn't cached yet
        const startIdx = this.lastFedIdx + 1;
        let fadeReady = true;
        for (let i = startIdx; i <= clamped; i++) {
          const fade = stream.getFadeOverlay?.(i);
          if (fade) {
            const hit = this.cleanProvider?.peekCached(
              fade.mediaId,
              fade.sourceFrame,
            );
            if (!hit) {
              fadeReady = false;
              break;
            }
            this.pendingFadeMap.set(i, {
              bmp: hit,
              moshAlpha:
                fade.moshAlpha !== undefined ? fade.moshAlpha : 1 - fade.alpha,
              blendMode: fade.blendMode ?? "source-over",
            });
            this.cleanProvider?.prefetch(fade);
          }
        }

        if (fadeReady) {
          this.isPlaybackMode = true;
          this.drawTargetIdx = clamped;
          if (this.minDrawIdx > startIdx) {
            this.minDrawIdx = startIdx;
          }
          let allFed = true;
          for (let i = startIdx; i <= clamped; i++) {
            if (!this.feedIndex(stream, i)) {
              allFed = false;
              break;
            }
          }
          if (allFed) return;
        }
      }
    }

    if (this.isBusy) {
      this.pendingRequest = { stream, config, targetIdx: clamped, playbackMode };
      return;
    }

    void this.runDecode(stream, config, clamped, playbackMode);
  }

  private async runDecode(
    stream: DecodableStream,
    config: VideoDecoderConfig,
    targetIdx: number,
    playbackMode: boolean,
  ): Promise<void> {
    this.isBusy = true;

    try {
      if (this.streamVersion !== stream.version || this.decoderConfig !== config) {
        this.clearFrameCache();
        this.pendingFadeMap.clear();
        this.poisonIndices.clear();
        this.loggedErrors.clear();
      }

      const sameStream =
        this.streamVersion === stream.version &&
        this.decoderConfig === config &&
        this.decoder !== null &&
        this.decoder.state === "configured";

      if (
        sameStream &&
        !this.keyRequired &&
        targetIdx === this.lastFedIdx &&
        targetIdx === this.lastDrawnIdx
      ) {
        this.isPlaybackMode = playbackMode;
        if (playbackMode) {
          this.minDrawIdx = targetIdx + 1;
        }
        return;
      }

      const keyIdx =
        stream.prevKeyIndex[targetIdx] !== undefined
          ? Math.max(0, stream.prevKeyIndex[targetIdx])
          : 0;

      const canContinue =
        sameStream &&
        !this.keyRequired &&
        targetIdx > this.lastFedIdx &&
        this.lastFedIdx >= keyIdx;

      let startIdx: number;
      let needsEpochPreroll = false;
      if (canContinue) {
        startIdx = this.lastFedIdx + 1;
      } else {
        this.ensureDecoder(config, true);
        this.streamVersion = stream.version;
        startIdx = keyIdx;
        needsEpochPreroll = true;
      }

      if (!this.decoder || this.decoder.state !== "configured") {
        this.ensureDecoder(config, true);
        this.streamVersion = stream.version;
        startIdx = keyIdx;
        needsEpochPreroll = true;
      }

      // Prepare clean fade-out overlay bitmaps BEFORE feeding the moshed frame(s)
      const fadeStart = playbackMode ? startIdx : targetIdx;
      for (let i = fadeStart; i <= targetIdx; i++) {
        const fade = stream.getFadeOverlay?.(i);
        if (fade) {
          if (!this.cleanProvider) {
            this.cleanProvider = new CleanFrameProvider();
          }
          const bmp = await this.cleanProvider.getCleanBitmap(fade, playbackMode);
          if (bmp && !this.disposed) {
            this.pendingFadeMap.set(i, {
              bmp,
              moshAlpha:
                fade.moshAlpha !== undefined ? fade.moshAlpha : 1 - fade.alpha,
              blendMode: fade.blendMode ?? "source-over",
            });
          }
        }
      }

      // If starting a mid-clip clean-reset epoch (sourceFrame > 0), decode silent preroll first
      if (needsEpochPreroll) {
        const preroll = stream.getEpochPreroll?.(keyIdx);
        if (preroll && preroll.prerollCount > 0) {
          if (!this.feedPreroll(preroll)) {
            return;
          }
        }
      }

      this.isPlaybackMode = playbackMode;
      this.drawTargetIdx = targetIdx;
      this.minDrawIdx = canContinue && playbackMode
        ? Math.min(this.minDrawIdx, startIdx)
        : targetIdx;

      // Fast path during continuous playback: feed without blocking or flushing
      if (playbackMode && canContinue) {
        for (let i = startIdx; i <= targetIdx; i++) {
          if (!this.feedIndex(stream, i)) break;
        }
        return;
      }

      let resolved = false;
      const waitForTarget = new Promise<void>((resolve) => {
        this.targetResolve = () => {
          resolved = true;
          resolve();
        };
      });

      for (let i = startIdx; i <= targetIdx; i++) {
        if (!this.feedIndex(stream, i)) break;
      }

      // In playback mode after a reset/seek, don't stall rAF or flush() (flush forces keyRequired!)
      if (playbackMode) {
        await Promise.race([
          waitForTarget,
          new Promise<void>((r) => setTimeout(r, 8)),
        ]);
        return;
      }

      // Scrub / step mode: wait briefly, then flush if hardware decoder buffered the last frame
      await Promise.race([
        waitForTarget,
        new Promise<void>((r) => setTimeout(r, 16)),
      ]);

      if (
        !resolved &&
        this.decoder &&
        this.decoder.state === "configured"
      ) {
        this.keyRequired = true;
        try {
          await this.decoder.flush();
        } catch {
          // Decoder may have reset mid-scrub
        }
      }
    } finally {
      this.targetResolve = null;
      this.isBusy = false;

      if (!this.disposed && this.pendingRequest) {
        const next = this.pendingRequest;
        this.pendingRequest = null;
        void this.runDecode(
          next.stream,
          next.config,
          next.targetIdx,
          next.playbackMode,
        );
      }
    }
  }

  public dispose() {
    this.disposed = true;
    this.pendingRequest = null;
    this.lastRequest = null;
    this.targetResolve?.();
    this.targetResolve = null;
    this.tsToIdx.clear();
    this.pendingFadeMap.clear();
    this.recentFed.length = 0;
    this.clearFrameCache();
    this.cleanProvider?.dispose();
    this.cleanProvider = null;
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
