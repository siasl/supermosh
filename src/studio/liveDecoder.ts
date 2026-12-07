export type DecodableStream = {
  version: number;
  length: number;
  prevKeyIndex: Int32Array;
  getChunk: (index: number) => EncodedVideoChunk | null;
};

const MAX_CACHE_BYTES = 120 * 1024 * 1024;
const MAX_CACHE_FRAMES = 96;

/**
 * Hardware-accelerated real-time WebCodecs canvas decoder with LRU frame cache.
 * - Playback mode: streams sequential packets with VideoToolbox 1-3 frame pipeline
 *   tolerance (draws every frame >= minDrawIdx instead of dropping delayed frames).
 * - Timestamp-indexed frame matching: immune to queue drift when moshed packets
 *   drop or skip inside the H.264 decoder.
 * - Scrub / step mode: <0.2ms LRU ImageBitmap cache hit for backward stepping,
 *   burst-decodes from O(1) prevKeyIndex for arbitrary seeks, flushes only if stalled.
 */
export class LiveMoshDecoder {
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D | null;
  private decoder: VideoDecoder | null = null;
  private decoderConfig: VideoDecoderConfig | null = null;
  private useHardware = true;

  private streamVersion = -1;
  private lastFedIdx = -1;
  private lastDrawnIdx = -1;
  private drawTargetIdx = -1;
  private minDrawIdx = 0;
  private isPlaybackMode = false;
  private playbackFrameCounter = 0;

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
    this.ctx = canvas.getContext("2d", {
      alpha: false,
      desynchronized: true,
    });
    this.onDecodeError = onDecodeError;
  }

  public isCatchingUp(): boolean {
    if (!this.decoder || this.decoder.state !== "configured") return false;
    return this.decoder.decodeQueueSize > 8;
  }

  private clearFrameCache() {
    for (const bmp of this.frameCache.values()) {
      bmp.close();
    }
    this.frameCache.clear();
  }

  private storeCachedFrame(idx: number, frame: VideoFrame) {
    if (this.disposed || typeof createImageBitmap !== "function") return;
    const w = frame.displayWidth || this.canvas.width || 640;
    const h = frame.displayHeight || this.canvas.height || 360;
    this.maxCachedFrames = Math.max(
      12,
      Math.min(MAX_CACHE_FRAMES, Math.floor(MAX_CACHE_BYTES / (w * h * 4))),
    );

    const versionSnapshot = this.streamVersion;
    const clone = frame.clone();
    createImageBitmap(clone)
      .then((bmp) => {
        clone.close();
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
        clone.close();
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
      this.lastFedIdx = -1;
    }

    if (!this.decoder || this.decoder.state === "closed") {
      this.decoder = new VideoDecoder({
        output: (frame) => {
          let idx: number | undefined;
          if (this.tsToIdx.has(frame.timestamp)) {
            idx = this.tsToIdx.get(frame.timestamp);
            this.tsToIdx.delete(frame.timestamp);
          }
          const queued = this.fedQueue.shift();
          const resolvedIdx = idx ?? queued ?? this.drawTargetIdx;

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
            this.ctx.drawImage(
              frame,
              0,
              0,
              this.canvas.width,
              this.canvas.height,
            );
            this.lastDrawnIdx = resolvedIdx;
            if (this.isPlaybackMode) {
              this.minDrawIdx = Math.max(this.minDrawIdx, resolvedIdx + 1);
              this.playbackFrameCounter++;
              if (this.playbackFrameCounter % 4 === 0) {
                this.storeCachedFrame(resolvedIdx, frame);
              }
            } else {
              this.storeCachedFrame(resolvedIdx, frame);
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
          this.fedQueue.length = 0;
          this.tsToIdx.clear();
          this.lastFedIdx = -1;
          this.useHardware = false;
          if (this.targetResolve) {
            const fn = this.targetResolve;
            this.targetResolve = null;
            fn();
          }
          this.onDecodeError?.(
            err instanceof Error ? err.message : String(err),
          );
        },
      });
    }

    if (this.decoder.state === "unconfigured" || forceReset) {
      this.decoderConfig = config;
      this.decoder.configure({
        ...config,
        hardwareAcceleration: this.useHardware
          ? "prefer-hardware"
          : "no-preference",
        optimizeForLatency: true,
      });
    }
  }

  private feedIndex(stream: DecodableStream, index: number) {
    if (
      this.disposed ||
      !this.decoder ||
      this.decoder.state !== "configured"
    ) {
      return;
    }
    const chunk = stream.getChunk(index);
    if (!chunk) return;
    this.fedQueue.push(index);
    this.tsToIdx.set(chunk.timestamp, index);
    if (this.tsToIdx.size > 512) {
      const oldest = this.tsToIdx.keys().next().value;
      if (oldest !== undefined) this.tsToIdx.delete(oldest);
    }
    this.lastFedIdx = index;
    this.decoder.decode(chunk);
  }

  public requestFrame(
    stream: DecodableStream,
    config: VideoDecoderConfig,
    targetIdx: number,
    playbackMode = false,
  ): void {
    if (this.disposed || stream.length === 0) return;
    const clamped = Math.max(0, Math.min(stream.length - 1, targetIdx));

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

    // Synchronous continuous playback fast path (never stalls on GPU 1-3 frame latency!)
    if (
      playbackMode &&
      !this.isBusy &&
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
        this.isPlaybackMode = true;
        this.drawTargetIdx = clamped;
        const startIdx = this.lastFedIdx + 1;
        // Keep any already-in-flight frames eligible to draw
        if (this.minDrawIdx > startIdx) {
          this.minDrawIdx = startIdx;
        }
        for (let i = startIdx; i <= clamped; i++) {
          this.feedIndex(stream, i);
        }
        return;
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
      }

      const sameStream =
        this.streamVersion === stream.version &&
        this.decoderConfig === config &&
        this.decoder !== null &&
        this.decoder.state === "configured";

      if (
        sameStream &&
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
        targetIdx > this.lastFedIdx &&
        this.lastFedIdx >= keyIdx;

      let startIdx: number;
      if (canContinue) {
        startIdx = this.lastFedIdx + 1;
      } else {
        this.ensureDecoder(config, true);
        this.streamVersion = stream.version;
        startIdx = keyIdx;
      }

      if (!this.decoder || this.decoder.state !== "configured") {
        this.ensureDecoder(config, true);
        this.streamVersion = stream.version;
        startIdx = keyIdx;
      }

      this.isPlaybackMode = playbackMode;
      this.drawTargetIdx = targetIdx;
      this.minDrawIdx = canContinue && playbackMode
        ? Math.min(this.minDrawIdx, startIdx)
        : targetIdx;

      // Fast path during continuous playback: feed without blocking or flushing
      if (playbackMode && canContinue) {
        for (let i = startIdx; i <= targetIdx; i++) {
          this.feedIndex(stream, i);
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
        this.feedIndex(stream, i);
      }

      // In playback mode after a reset/seek, don't stall the rAF loop; frames will draw as soon as >= minDrawIdx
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
        try {
          await Promise.race([waitForTarget, this.decoder.flush()]);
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
    this.targetResolve?.();
    this.targetResolve = null;
    this.tsToIdx.clear();
    this.clearFrameCache();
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
