import { memo, type RefObject } from "react";

import { formatMs, formatSeconds } from "./engine";
import { PlusIcon, TrashIcon, UploadIcon } from "./Icons";
import type { MediaItem } from "./types";

type MediaBinProps = {
  medias: MediaItem[];
  projectWidth: number;
  projectHeight: number;
  activeSourceMediaId: string | null;
  fileInputRef: RefObject<HTMLInputElement | null>;
  onUploadFiles: (files: FileList | File[]) => void;
  onSelectSourceMedia: (mediaId: string) => void;
  onAddClipToTimeline: (mediaId: string) => void;
  onDeleteMedia: (mediaId: string) => void;
  onCancelConversion: (mediaId: string) => void;
  onRetryConversion: (mediaId: string) => void;
  onToggleFitMode: (mediaId: string) => void;
  onResizeAll: () => void;
};

const MODE_LABELS: Record<NonNullable<MediaItem["ingestMode"]>, string> = {
  direct: "Direct",
  hardware: "HW",
  ffmpeg: "FFmpeg",
  cached: "Cache",
};

export const MediaBin = memo(function MediaBin({
  medias,
  projectWidth,
  projectHeight,
  activeSourceMediaId,
  fileInputRef,
  onUploadFiles,
  onSelectSourceMedia,
  onAddClipToTimeline,
  onDeleteMedia,
  onCancelConversion,
  onRetryConversion,
  onToggleFitMode,
  onResizeAll,
}: MediaBinProps) {
  const anyConverting = medias.some((m) => m.status === "converting");
  const needsResizeCount = medias.filter(
    (m) =>
      m.status === "ready" &&
      (m.width !== projectWidth || m.height !== projectHeight),
  ).length;

  return (
    <aside className="nle-panel nle-bin" aria-label="Media bin">
      <div className="nle-panel-header">
        <h2 className="nle-panel-title">Media Bin</h2>
        <div className="nle-panel-header-actions">
          <span className="nle-count-tag">
            {medias.length} {medias.length === 1 ? "clip" : "clips"}
          </span>
          <button
            type="button"
            className="nle-btn nle-btn-sm nle-btn-accent-subtle"
            onClick={() => fileInputRef.current?.click()}
          >
            <UploadIcon size={14} />
            <span>Import</span>
          </button>
        </div>
      </div>

      <input
        ref={fileInputRef}
        type="file"
        accept="video/*,.mov,.qt,.mp4,.m4v,.webm,.mkv,.avi,.mts,.m2ts,.ts,.flv,.wmv,.ogv,.3gp,.gif"
        multiple
        className="sr-only"
        aria-label="Import video files"
        onChange={(e) => {
          if (e.target.files && e.target.files.length > 0) {
            onUploadFiles(e.target.files);
            e.target.value = "";
          }
        }}
      />

      {needsResizeCount > 0 && (
        <div className="nle-banner nle-banner-warn" role="status">
          <span>
            {needsResizeCount}{" "}
            {needsResizeCount === 1 ? "clip does" : "clips do"} not match{" "}
            {projectWidth}x{projectHeight}.
          </span>
          <button
            type="button"
            className="nle-btn nle-btn-xs"
            onClick={onResizeAll}
            disabled={anyConverting}
          >
            Match Size
          </button>
        </div>
      )}

      <div className="nle-bin-body">
        {medias.length === 0 ? (
          <div className="nle-empty-state">
            <p className="nle-empty-title">No footage imported</p>
            <p className="nle-empty-desc">
              Drop MP4, MOV, WebM, MKV, or AVI files anywhere here. Compatible
              clips use hardware WebCodecs; unsupported codecs auto-convert via
              FFmpeg.
            </p>
            <button
              type="button"
              className="nle-btn nle-btn-primary"
              onClick={() => fileInputRef.current?.click()}
            >
              <UploadIcon size={15} />
              <span>Import Video Files</span>
            </button>
          </div>
        ) : (
          <ul className="nle-media-list">
            {medias.map((media) => {
              const isSelected = media.id === activeSourceMediaId;
              const sizeMismatch =
                media.status === "ready" &&
                (media.width !== projectWidth ||
                  media.height !== projectHeight);

              return (
                <li
                  key={media.id}
                  className={`nle-media-card${isSelected ? " is-selected" : ""}${
                    media.status === "error" ? " is-error" : ""
                  }`}
                  draggable={media.status === "ready" && !sizeMismatch}
                  onDragStart={(e) => {
                    if (media.status !== "ready" || sizeMismatch) {
                      e.preventDefault();
                      return;
                    }
                    e.dataTransfer.setData(
                      "application/x-supermosh-media",
                      media.id,
                    );
                    e.dataTransfer.effectAllowed = "copy";
                  }}
                >
                  <button
                    type="button"
                    className="nle-media-select"
                    onClick={() => onSelectSourceMedia(media.id)}
                    aria-pressed={isSelected}
                  >
                    <div className="nle-media-thumb-wrap">
                      {media.poster ? (
                        <img
                          src={media.poster}
                          alt={`First frame of ${media.name}`}
                          width={96}
                          height={54}
                          className="nle-media-thumb"
                        />
                      ) : (
                        <div className="nle-media-thumb nle-media-thumb-placeholder">
                          <span>H.264</span>
                        </div>
                      )}
                      {media.status === "ready" && (
                        <span className="nle-media-dur">
                          {formatSeconds(media.durationSec)}
                        </span>
                      )}
                    </div>

                    <div className="nle-media-meta">
                      <span className="nle-media-name" title={media.name}>
                        {media.name}
                      </span>

                      {media.status === "converting" && (
                        <div className="nle-media-status">
                          <div className="nle-progress-track">
                            <div
                              className="nle-progress-fill"
                              style={{
                                width: `${Math.round(media.progress * 100)}%`,
                              }}
                            />
                          </div>
                          <span className="nle-mono nle-text-muted">
                            {media.statusDetail || "Worker H.264"}{" "}
                            {Math.round(media.progress * 100)}%
                          </span>
                        </div>
                      )}

                      {media.status === "ready" && (
                        <div className="nle-media-specs nle-mono">
                          <span>{media.pkts.length}f</span>
                          <span>{media.keyframeIndices.length}k</span>
                          {sizeMismatch ? (
                            <span className="nle-text-warn">
                              {media.width}x{media.height}
                            </span>
                          ) : (
                            <span className="nle-text-ok">
                              {media.ingestMs !== undefined && media.ingestMode
                                ? `${formatMs(media.ingestMs)} ${MODE_LABELS[media.ingestMode]}`
                                : `${media.width}x${media.height}`}
                            </span>
                          )}
                        </div>
                      )}

                      {media.status === "error" && (
                        <span className="nle-media-error">{media.error}</span>
                      )}
                    </div>
                  </button>

                  <div className="nle-media-actions">
                    {media.status === "converting" ? (
                      <button
                        type="button"
                        className="nle-btn nle-btn-xs"
                        onClick={() => onCancelConversion(media.id)}
                      >
                        Cancel
                      </button>
                    ) : media.status === "error" ? (
                      <>
                        <button
                          type="button"
                          className="nle-btn nle-btn-xs"
                          onClick={() => onRetryConversion(media.id)}
                        >
                          Retry
                        </button>
                        <button
                          type="button"
                          className="nle-icon-btn"
                          onClick={() => onDeleteMedia(media.id)}
                          aria-label={`Remove ${media.name}`}
                        >
                          <TrashIcon size={14} />
                        </button>
                      </>
                    ) : (
                      <>
                        <button
                          type="button"
                          className="nle-icon-btn nle-icon-btn-add"
                          onClick={() => onAddClipToTimeline(media.id)}
                          disabled={sizeMismatch}
                          title={
                            sizeMismatch
                              ? "Click Match Size before adding to timeline"
                              : "Append clip to timeline"
                          }
                          aria-label={`Add ${media.name} to timeline`}
                        >
                          <PlusIcon size={15} />
                        </button>
                        <button
                          type="button"
                          className="nle-btn nle-btn-xs nle-mono"
                          onClick={() => onToggleFitMode(media.id)}
                          title={
                            (media.fitMode ?? "contain") === "contain"
                              ? "Fit: keeps original aspect ratio (letterboxed inside timeline). Click to switch to Fill (crop)."
                              : "Fill: crops clip to fill timeline frame. Click to switch to Fit (keep aspect ratio)."
                          }
                          aria-label={`Switch ${media.name} framing between Fit and Fill`}
                        >
                          {(media.fitMode ?? "contain") === "contain"
                            ? "Fit"
                            : "Fill"}
                        </button>
                        <button
                          type="button"
                          className="nle-icon-btn"
                          onClick={() => onDeleteMedia(media.id)}
                          aria-label={`Remove ${media.name}`}
                        >
                          <TrashIcon size={14} />
                        </button>
                      </>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </aside>
  );
});
