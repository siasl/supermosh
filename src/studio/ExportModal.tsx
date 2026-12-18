import { memo, useEffect, useState } from "react";

import { formatMs, formatSeconds } from "./engine";
import { CloseIcon, DownloadIcon, RenderIcon } from "./Icons";
import {
  EXPORT_VIDEO_CODECS,
  type ExportVideoCodec,
  type SequencePlan,
} from "./types";

type ExportModalProps = {
  open: boolean;
  onClose: () => void;
  plan: SequencePlan;
  projectWidth: number;
  projectHeight: number;
  remuxUrl: string;
  remuxMs: number | null;
  isRemuxing: boolean;
  isBaking: boolean;
  bakeProgress: number;
  bakedUrl: string;
  bakeMs: number | null;
  exportError: string;
  onRemux: () => Promise<string | null>;
  onBake: (codec: ExportVideoCodec) => Promise<void>;
};

export const ExportModal = memo(function ExportModal({
  open,
  onClose,
  plan,
  projectWidth,
  projectHeight,
  remuxUrl,
  remuxMs,
  isRemuxing,
  isBaking,
  bakeProgress,
  bakedUrl,
  bakeMs,
  exportError,
  onRemux,
  onBake,
}: ExportModalProps) {
  const [codec, setCodec] = useState<ExportVideoCodec>("avc");

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  const stamp = `${new Date().toLocaleDateString("sv")}_${new Date()
    .toLocaleTimeString("sv")
    .replaceAll(":", "-")}`;

  return (
    <div
      className="nle-modal-backdrop"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className="nle-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="export-modal-title"
      >
        <div className="nle-modal-header">
          <h2 id="export-modal-title" className="nle-modal-title">
            Export Sequence
          </h2>
          <button
            type="button"
            className="nle-icon-btn"
            onClick={onClose}
            aria-label="Close export dialog"
          >
            <CloseIcon size={16} />
          </button>
        </div>

        <div className="nle-modal-body">
          <div className="nle-export-summary nle-mono">
            <div>
              <span className="nle-text-muted">Resolution</span>
              <strong>
                {projectWidth}x{projectHeight}
              </strong>
            </div>
            <div>
              <span className="nle-text-muted">Frames</span>
              <strong>{plan.totalFrames}</strong>
            </div>
            <div>
              <span className="nle-text-muted">Duration</span>
              <strong>{formatSeconds(plan.totalDurationSec)}</strong>
            </div>
          </div>

          {exportError && (
            <div className="nle-banner nle-banner-error" role="alert">
              {exportError}
            </div>
          )}

          {/* Option 1: Raw moshed MP4 (Worker zero-sleep remux) */}
          <div className="nle-export-card">
            <div className="nle-export-card-head">
              <h3>Raw Moshed Bitstream (.mp4)</h3>
              <span className="nle-count-tag nle-mono">
                {remuxMs !== null ? formatMs(remuxMs) : "Zero re-encode"}
              </span>
            </div>
            <p className="nle-help-text">
              Remuxes the raw H.264 packets with stripped keyframes directly in
              a background worker. Fastest option, though playback can vary
              across external video players.
            </p>
            {plan.requiresBake && (
              <div className="nle-inline-alert nle-banner-warn" role="status">
                <span>
                  This sequence uses glitch fades, mid-clip resets, heal,
                  intensity, or blend modes. Use Baked Standard Video below to
                  preserve them in the exported file.
                </span>
              </div>
            )}
            <div className="nle-export-card-actions">
              {!remuxUrl ? (
                <button
                  type="button"
                  className={
                    plan.requiresBake ? "nle-btn" : "nle-btn nle-btn-primary"
                  }
                  disabled={isRemuxing || plan.totalFrames === 0}
                  onClick={() => {
                    void onRemux();
                  }}
                >
                  <RenderIcon size={14} />
                  <span>{isRemuxing ? "Remuxing..." : "Build Raw MP4"}</span>
                </button>
              ) : (
                <a
                  href={remuxUrl}
                  download={`Supermosh_raw_${stamp}.mp4`}
                  className={
                    plan.requiresBake ? "nle-btn" : "nle-btn nle-btn-primary"
                  }
                >
                  <DownloadIcon size={14} />
                  <span>Download Raw MP4</span>
                </a>
              )}
            </div>
          </div>

          {/* Option 2: Baked MP4 (Direct Worker GPU decode -> GPU encode) */}
          <div className="nle-export-card">
            <div className="nle-export-card-head">
              <h3>Baked Standard Video (.mp4)</h3>
              <span className="nle-count-tag nle-text-ok nle-mono">
                {bakeMs !== null
                  ? `Baked in ${formatMs(bakeMs)}`
                  : plan.requiresBake
                    ? "Required for fades/resets"
                    : "Recommended"}
              </span>
            </div>
            <p className="nle-help-text">
              Decodes and re-encodes directly from memory inside a hardware
              WebCodecs worker so the exact datamosh, smooth fades, and mid-clip
              resets upload cleanly to Premiere, Resolve, YouTube, and
              Instagram.
            </p>

            <div className="nle-field-row">
              <label htmlFor="export-codec" className="nle-label">
                Output codec
              </label>
              <select
                id="export-codec"
                className="nle-select nle-select-compact"
                value={codec}
                onChange={(e) => setCodec(e.target.value as ExportVideoCodec)}
                disabled={isBaking}
              >
                {EXPORT_VIDEO_CODECS.map((c) => (
                  <option key={c} value={c}>
                    {c.toUpperCase()}
                  </option>
                ))}
              </select>
            </div>

            {isBaking && (
              <div className="nle-media-status">
                <div className="nle-progress-track">
                  <div
                    className="nle-progress-fill"
                    style={{ width: `${Math.round(bakeProgress * 100)}%` }}
                  />
                </div>
                <span className="nle-mono nle-text-muted">
                  Worker baking frames {Math.round(bakeProgress * 100)}%
                </span>
              </div>
            )}

            <div className="nle-export-card-actions">
              <button
                type="button"
                className={
                  plan.requiresBake && !bakedUrl
                    ? "nle-btn nle-btn-primary"
                    : "nle-btn"
                }
                disabled={isBaking || isRemuxing || plan.totalFrames === 0}
                onClick={() => {
                  void onBake(codec);
                }}
              >
                <RenderIcon size={14} />
                <span>
                  {isBaking
                    ? "Baking..."
                    : bakedUrl
                      ? "Re-bake MP4"
                      : "Bake Compatible MP4"}
                </span>
              </button>
              {bakedUrl && !isBaking && (
                <a
                  href={bakedUrl}
                  download={`Supermosh_baked_${stamp}.mp4`}
                  className="nle-btn nle-btn-primary"
                >
                  <DownloadIcon size={14} />
                  <span>Download Baked MP4</span>
                </a>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
});
