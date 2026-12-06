import { useEffect, useState } from "react";
import { VIDEO_CODECS, VideoCodec } from "mediabunny";

import { formatSeconds } from "./engine";
import { CloseIcon, DownloadIcon, RenderIcon } from "./Icons";
import { SequencePlan } from "./types";

type ExportModalProps = {
  open: boolean;
  onClose: () => void;
  plan: SequencePlan;
  projectWidth: number;
  projectHeight: number;
  renderedUrl: string;
  isRenderStale: boolean;
  isRendering: boolean;
  isBaking: boolean;
  bakeProgress: number;
  bakedUrl: string;
  exportError: string;
  onRender: () => Promise<string | null>;
  onBake: (codec: VideoCodec) => Promise<void>;
};

export const ExportModal = ({
  open,
  onClose,
  plan,
  projectWidth,
  projectHeight,
  renderedUrl,
  isRenderStale,
  isRendering,
  isBaking,
  bakeProgress,
  bakedUrl,
  exportError,
  onRender,
  onBake,
}: ExportModalProps) => {
  const [codec, setCodec] = useState<VideoCodec>("avc");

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

  const rawReady = Boolean(renderedUrl) && !isRenderStale;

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

          {/* Option 1: Raw moshed MP4 */}
          <div className="nle-export-card">
            <div className="nle-export-card-head">
              <h3>Raw Moshed Bitstream (.mp4)</h3>
              <span className="nle-count-tag">Instant</span>
            </div>
            <p className="nle-help-text">
              Downloads the remuxed H.264 stream with stripped keyframes intact.
              Fastest option, though glitch playback can vary across video
              players and social platforms.
            </p>
            <div className="nle-export-card-actions">
              {!rawReady ? (
                <button
                  type="button"
                  className="nle-btn nle-btn-primary"
                  disabled={isRendering || plan.totalFrames === 0}
                  onClick={() => {
                    void onRender();
                  }}
                >
                  <RenderIcon size={14} />
                  <span>{isRendering ? "Remuxing..." : "Render Raw MP4"}</span>
                </button>
              ) : (
                <a
                  href={renderedUrl}
                  download={`Supermosh_raw_${stamp}.mp4`}
                  className="nle-btn nle-btn-primary"
                >
                  <DownloadIcon size={14} />
                  <span>Download Raw MP4</span>
                </a>
              )}
            </div>
          </div>

          {/* Option 2: Baked MP4 */}
          <div className="nle-export-card">
            <div className="nle-export-card-head">
              <h3>Baked Standard Video (.mp4)</h3>
              <span className="nle-count-tag nle-text-ok">Recommended</span>
            </div>
            <p className="nle-help-text">
              Decodes the moshed frames and re-encodes them into a clean,
              standard MP4 so the exact glitch you see uploads cleanly to
              Premiere, Resolve, YouTube, and Instagram.
            </p>

            <div className="nle-field-row">
              <label htmlFor="export-codec" className="nle-label">
                Output codec
              </label>
              <select
                id="export-codec"
                className="nle-select nle-select-compact"
                value={codec}
                onChange={(e) => setCodec(e.target.value as VideoCodec)}
                disabled={isBaking}
              >
                {VIDEO_CODECS.map((c) => (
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
                  Baking frames {Math.round(bakeProgress * 100)}%
                </span>
              </div>
            )}

            <div className="nle-export-card-actions">
              <button
                type="button"
                className="nle-btn"
                disabled={isBaking || isRendering || plan.totalFrames === 0}
                onClick={() => {
                  void onBake(codec);
                }}
              >
                <RenderIcon size={14} />
                <span>
                  {isBaking ? "Baking..." : bakedUrl ? "Re-bake MP4" : "Bake Compatible MP4"}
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
};
