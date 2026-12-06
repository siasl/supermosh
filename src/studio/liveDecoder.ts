export type DecodableStream = {
  version: number;
  length: number;
  prevKeyIndex: Int32Array;
  getChunk: (index: number) => EncodedVideoChunk | null;
};

const MAX_CACHE_BYTES = 140 * 1024 * 1024;
const MAX_CACHE_FRAMES = 96;

/**
 * Hardware-accelerated real-time WebCodecs canvas decoder with LRU frame cache.
 * - Cached frame hit (backward scrub / short loop): <0.2ms direct ImageBitmap blit.
 * - Sequential forward playback / +1 step: decodes 1 single delta packet (<1ms).
 * - Arbitrary scrub / edit change: burst-decodes from O(1) prevKeyIndex to target,
 *   dropping intermediate VideoFrames, avoiding unnecessary pipeline flushes,
 *   and coalescing rapid scrub events (latest-wins).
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

  private fedQueue: number[] = [];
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
      this.lastFedIdx = -1;
    }

    if (!this.decoder || this.decoder.state === "closed") {
      this.decoder = new VideoDecoder({
        output: (frame) => {
          const idx = this.fedQueue.shift() ?? this.drawTargetIdx;
          if (!this.disposed && this.ctx && idx === this.drawTargetIdx) {
            if (
              this.canvas.width !== frame.displayWidth ||
              this.canvas.height !== frame.displayHeight
            ) {
              this.canvas.width = frame.displayWidth || this.canvas.width;
              this.canvas.height = frame.displayHeight || this.canvas.height;
            }
            this.ctx.drawImage(
              frame,
              0,
              0,
              this.canvas.width,
              this.canvas.height,
            );
            this.lastDrawnIdx = idx;
            this.storeCachedFrame(idx, frame);
          }
          frame.close();

          if (idx >= this.drawTargetIdx && this.targetResolve) {
            const fn = this.targetResolve;
            this.targetResolve = null;
            fn();
          }
        },
        error: (err) => {
          this.fedQueue.length = 0;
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

  public requestFrame(
    stream: DecodableStream,
    config: VideoDecoderConfig,
    targetIdx: number,
    playbackMode = false,
  ): void {
    if (this.disposed || stream.length === 0) return;
    const clamped = Math.max(0, Math.min(stream.length - 1, targetIdx));

    // Instant <0.2ms LRU cache hit (handles backward stepping & short loops!)
    if (
      this.streamVersion === stream.version &&
      this.decoderConfig === config
    ) {
      const cached = this.frameCache.get(clamped);
      if (cached) {
        // Refresh LRU recency
        this.frameCache.delete(clamped);
        this.frameCache.set(clamped, cached);
        this.drawBitmap(cached, clamped);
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

      this.drawTargetIdx = targetIdx;

      // Fast path during continuous playback: feed 1 packet without flushing
      if (playbackMode && canContinue && targetIdx === startIdx) {
        const chunk = stream.getChunk(targetIdx);
        if (chunk && this.decoder && this.decoder.state === "configured") {
          this.fedQueue.push(targetIdx);
          this.lastFedIdx = targetIdx;
          this.decoder.decode(chunk);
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
        if (
          this.disposed ||
          !this.decoder ||
          this.decoder.state !== "configured"
        ) {
          break;
        }
        const chunk = stream.getChunk(i);
        if (!chunk) continue;
        this.fedQueue.push(i);
        this.lastFedIdx = i;
        this.decoder.decode(chunk);
      }

      // Avoid draining hardware pipeline with flush() unless frame doesn't arrive within 14ms
      await Promise.race([
        waitForTarget,
        new Promise<void>((r) => setTimeout(r, 14)),
      ]);

      if (
        !resolved &&
        !playbackMode &&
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
