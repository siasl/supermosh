import { memo } from "react";

import { NumberInput } from "../v3/NumberInput";
import { findNearestDeltaFrame, formatSeconds } from "./engine";
import {
  ArrowLeftIcon,
  ArrowRightIcon,
  DuplicateIcon,
  SplitIcon,
  TrashIcon,
} from "./Icons";
import {
  ClipEffect,
  ClipLayout,
  MediaItem,
  MOSH_BLEND_MODES,
  MoshBlendMode,
  TimelineClip,
  TrimPreview,
} from "./types";

type InspectorProps = {
  selectedLayout: ClipLayout | null;
  selectedIndex: number;
  totalClips: number;
  medias: MediaItem[];
  projectWidth: number;
  projectHeight: number;
  canSplit: boolean;
  onUpdateClip: (clipId: string, patch: Partial<TimelineClip>) => void;
  onTrimPreviewChange: (preview: TrimPreview | null) => void;
  onMoveClip: (clipId: string, direction: -1 | 1) => void;
  onSplitAtPlayhead: () => void;
  onDuplicateClip: (clipId: string) => void;
  onDeleteClip: (clipId: string) => void;
};

const EFFECT_HELP: Record<ClipEffect, string> = {
  copy: "Plays frames from In to Out in order. Strip I-frames to bleed motion across the cut.",
  glide:
    "Repeats one delta frame to create a continuous pixel bloom or drift effect.",
  stretch:
    "Resamples frames at a custom speed. Values below 1x repeat delta frames for a sludgy smear.",
};

export const Inspector = memo(function Inspector({
  selectedLayout,
  selectedIndex,
  totalClips,
  medias,
  projectWidth,
  projectHeight,
  canSplit,
  onUpdateClip,
  onTrimPreviewChange,
  onMoveClip,
  onSplitAtPlayhead,
  onDuplicateClip,
  onDeleteClip,
}: InspectorProps) {
  const validMedias = medias.filter(
    (m) =>
      m.status === "ready" &&
      m.width === projectWidth &&
      m.height === projectHeight,
  );

  return (
    <aside className="nle-panel nle-inspector" aria-label="Clip inspector">
      <div className="nle-panel-header">
        <h2 className="nle-panel-title">Inspector</h2>
        {selectedLayout && (
          <span className="nle-count-tag nle-mono">
            Clip {selectedIndex + 1} / {totalClips}
          </span>
        )}
      </div>

      <div className="nle-inspector-body">
        {!selectedLayout ? (
          <div className="nle-empty-state">
            <p className="nle-empty-title">No clip selected</p>
            <p className="nle-empty-desc">
              Select a clip on track V1 to edit its mosh mode, trim points,
              speed, or keyframe behavior.
            </p>
          </div>
        ) : (
          <>
            {/* Source + Quick Actions */}
            <div className="nle-field-group">
              <div className="nle-field-row">
                <label htmlFor="inspector-source" className="nle-label">
                  Source clip
                </label>
                <span className="nle-mono nle-text-muted">
                  {selectedLayout.outputFrames}f (
                  {formatSeconds(
                    selectedLayout.endSec - selectedLayout.startSec,
                  )}
                  )
                </span>
              </div>
              <select
                id="inspector-source"
                className="nle-select"
                value={selectedLayout.clip.mediaId}
                onChange={(e) => {
                  const nextMedia = validMedias.find(
                    (m) => m.id === e.target.value,
                  );
                  if (!nextMedia) return;
                  onUpdateClip(selectedLayout.clip.id, {
                    mediaId: nextMedia.id,
                    from: 0,
                    to: nextMedia.pkts.length,
                  });
                }}
              >
                {validMedias.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.name} ({m.pkts.length}f)
                  </option>
                ))}
              </select>

              <div className="nle-action-strip">
                <button
                  type="button"
                  className="nle-btn nle-btn-xs"
                  disabled={selectedIndex <= 0}
                  onClick={() => onMoveClip(selectedLayout.clip.id, -1)}
                  title="Move clip earlier"
                >
                  <ArrowLeftIcon size={13} />
                  <span>Left</span>
                </button>
                <button
                  type="button"
                  className="nle-btn nle-btn-xs"
                  disabled={selectedIndex >= totalClips - 1}
                  onClick={() => onMoveClip(selectedLayout.clip.id, 1)}
                  title="Move clip later"
                >
                  <span>Right</span>
                  <ArrowRightIcon size={13} />
                </button>
                <button
                  type="button"
                  className="nle-btn nle-btn-xs"
                  disabled={!canSplit}
                  onClick={onSplitAtPlayhead}
                  title="Split clip at playhead (S)"
                >
                  <SplitIcon size={13} />
                  <span>Split</span>
                </button>
                <button
                  type="button"
                  className="nle-icon-btn"
                  onClick={() => onDuplicateClip(selectedLayout.clip.id)}
                  aria-label="Duplicate clip"
                  title="Duplicate clip"
                >
                  <DuplicateIcon size={14} />
                </button>
                <button
                  type="button"
                  className="nle-icon-btn nle-icon-btn-danger"
                  onClick={() => onDeleteClip(selectedLayout.clip.id)}
                  aria-label="Delete clip"
                  title="Delete clip (Backspace)"
                >
                  <TrashIcon size={14} />
                </button>
              </div>
            </div>

            {/* Mosh / Keyframe Behavior + Glitch Duration & Fade Out */}
            <div className="nle-field-group">
              <span className="nle-label">Keyframe handling (Mosh switch)</span>
              {selectedIndex === 0 ? (
                <p className="nle-help-text">
                  First clip anchors the sequence with an initial I-frame.
                  {selectedLayout.autoPrependedKeyframe
                    ? " Closest preceding keyframe will be prepended automatically."
                    : ""}
                </p>
              ) : (
                <div className="nle-seg-group nle-seg-full">
                  <button
                    type="button"
                    className={`nle-seg-btn${
                      !selectedLayout.clip.keepKeys ? " is-active is-mosh" : ""
                    }`}
                    aria-pressed={!selectedLayout.clip.keepKeys}
                    onClick={() =>
                      onUpdateClip(selectedLayout.clip.id, { keepKeys: false })
                    }
                  >
                    Mosh (Strip I-frames)
                  </button>
                  <button
                    type="button"
                    className={`nle-seg-btn${
                      selectedLayout.clip.keepKeys ? " is-active" : ""
                    }`}
                    aria-pressed={selectedLayout.clip.keepKeys}
                    onClick={() =>
                      onUpdateClip(selectedLayout.clip.id, { keepKeys: true })
                    }
                  >
                    Clean Cut
                  </button>
                </div>
              )}
              {selectedIndex > 0 && (
                <p className="nle-help-text">
                  {selectedLayout.clip.keepKeys
                    ? selectedLayout.clip.from > 0
                      ? "Resets cleanly back to normal video at this split point."
                      : "I-frames are preserved so the image resets cleanly at this cut."
                    : "I-frames are removed so this clip's motion vectors drag the previous image."}
                </p>
              )}

              {/* Artifacting duration, periodic reset & smooth fade-out controls */}
              {selectedIndex > 0 && selectedLayout.outputFrames >= 2 && (
                <div className="nle-subpanel">
                  {!selectedLayout.clip.keepKeys ? (
                    <>
                      <div className="nle-field-row">
                        <span className="nle-label">Artifacting duration</span>
                        {(selectedLayout.clip.moshDuration ?? 0) > 0 && (
                          <span className="nle-mono nle-text-muted">
                            {formatSeconds(
                              (selectedLayout.clip.moshDuration ?? 0) /
                                Math.max(1, selectedLayout.media.fps),
                            )}
                          </span>
                        )}
                        {!(selectedLayout.clip.moshDuration ?? 0) &&
                          (selectedLayout.clip.resetEverySec ?? 0) > 0 && (
                            <span className="nle-mono nle-text-muted">
                              every {selectedLayout.clip.resetEverySec}s
                            </span>
                          )}
                      </div>
                      <div className="nle-seg-group nle-seg-full">
                        <button
                          type="button"
                          className={`nle-seg-btn${
                            !(selectedLayout.clip.moshDuration ?? 0) &&
                            !(selectedLayout.clip.resetEverySec ?? 0)
                              ? " is-active"
                              : ""
                          }`}
                          aria-pressed={
                            !(selectedLayout.clip.moshDuration ?? 0) &&
                            !(selectedLayout.clip.resetEverySec ?? 0)
                          }
                          onClick={() =>
                            onUpdateClip(selectedLayout.clip.id, {
                              moshDuration: 0,
                              resetEverySec: 0,
                            })
                          }
                        >
                          Full clip
                        </button>
                        <button
                          type="button"
                          className={`nle-seg-btn${
                            (selectedLayout.clip.moshDuration ?? 0) > 0
                              ? " is-active is-clean"
                              : ""
                          }`}
                          aria-pressed={(selectedLayout.clip.moshDuration ?? 0) > 0}
                          onClick={() => {
                            const defaultLimit = Math.max(
                              1,
                              Math.min(
                                30,
                                Math.floor(selectedLayout.outputFrames / 2),
                              ),
                            );
                            onUpdateClip(selectedLayout.clip.id, {
                              moshDuration: defaultLimit,
                              resetEverySec: 0,
                              fadeOutFrames:
                                selectedLayout.clip.fadeOutFrames ?? 15,
                            });
                          }}
                        >
                          Clear after
                        </button>
                        <button
                          type="button"
                          className={`nle-seg-btn${
                            !(selectedLayout.clip.moshDuration ?? 0) &&
                            (selectedLayout.clip.resetEverySec ?? 0) > 0
                              ? " is-active is-clean"
                              : ""
                          }`}
                          aria-pressed={
                            !(selectedLayout.clip.moshDuration ?? 0) &&
                            (selectedLayout.clip.resetEverySec ?? 0) > 0
                          }
                          onClick={() =>
                            onUpdateClip(selectedLayout.clip.id, {
                              moshDuration: 0,
                              resetEverySec:
                                (selectedLayout.clip.resetEverySec ?? 0) > 0
                                  ? selectedLayout.clip.resetEverySec
                                  : 2.0,
                              fadeOutFrames:
                                selectedLayout.clip.fadeOutFrames ?? 0,
                            })
                          }
                        >
                          Reset every
                        </button>
                      </div>

                      {!(selectedLayout.clip.moshDuration ?? 0) &&
                        (selectedLayout.clip.resetEverySec ?? 0) > 0 && (() => {
                          const resetSec =
                            selectedLayout.clip.resetEverySec ?? 2.0;
                          const fadeFrames =
                            selectedLayout.clip.fadeOutFrames ?? 0;
                          const intervalFrames = Math.max(
                            2,
                            Math.round(
                              resetSec * Math.max(1, selectedLayout.media.fps),
                            ),
                          );
                          const maxFade = Math.max(
                            2,
                            Math.min(120, intervalFrames - 1),
                          );

                          return (
                            <>
                              <div className="nle-field-row">
                                <label
                                  htmlFor="inspector-reset-every"
                                  className="nle-label"
                                >
                                  Reset interval (sec)
                                </label>
                                <span className="nle-mono nle-text-muted">
                                  {resetSec.toFixed(1)}s ({intervalFrames}f)
                                </span>
                              </div>
                              <div className="nle-slider-row">
                                <input
                                  id="inspector-reset-every"
                                  type="range"
                                  className="nle-range"
                                  min={0.5}
                                  max={30}
                                  step={0.5}
                                  value={resetSec}
                                  onChange={(e) =>
                                    onUpdateClip(selectedLayout.clip.id, {
                                      resetEverySec: e.target.valueAsNumber,
                                    })
                                  }
                                />
                                <NumberInput
                                  value={resetSec}
                                  min={0.5}
                                  max={30}
                                  step={0.5}
                                  onChange={(resetEverySec) =>
                                    onUpdateClip(selectedLayout.clip.id, {
                                      resetEverySec,
                                    })
                                  }
                                />
                              </div>

                              <div className="nle-field-row">
                                <span className="nle-label">Reset style</span>
                              </div>
                              <div className="nle-seg-group nle-seg-full">
                                <button
                                  type="button"
                                  className={`nle-seg-btn${
                                    fadeFrames === 0 ? " is-active" : ""
                                  }`}
                                  aria-pressed={fadeFrames === 0}
                                  onClick={() =>
                                    onUpdateClip(selectedLayout.clip.id, {
                                      fadeOutFrames: 0,
                                    })
                                  }
                                >
                                  Hard snap
                                </button>
                                <button
                                  type="button"
                                  className={`nle-seg-btn${
                                    fadeFrames > 0 ? " is-active is-clean" : ""
                                  }`}
                                  aria-pressed={fadeFrames > 0}
                                  onClick={() =>
                                    onUpdateClip(selectedLayout.clip.id, {
                                      fadeOutFrames: Math.min(maxFade, 10),
                                    })
                                  }
                                >
                                  Smooth fade
                                </button>
                              </div>

                              {fadeFrames > 0 && (
                                <>
                                  <div className="nle-field-row">
                                    <label
                                      htmlFor="inspector-periodic-fade"
                                      className="nle-label"
                                    >
                                      Fade length (frames)
                                    </label>
                                    <span className="nle-mono nle-text-muted">
                                      {Math.min(maxFade, fadeFrames)}f
                                    </span>
                                  </div>
                                  <div className="nle-slider-row">
                                    <input
                                      id="inspector-periodic-fade"
                                      type="range"
                                      className="nle-range"
                                      min={2}
                                      max={maxFade}
                                      value={Math.min(maxFade, fadeFrames)}
                                      onChange={(e) =>
                                        onUpdateClip(selectedLayout.clip.id, {
                                          fadeOutFrames: e.target.valueAsNumber,
                                        })
                                      }
                                    />
                                    <NumberInput
                                      value={Math.min(maxFade, fadeFrames)}
                                      min={2}
                                      max={maxFade}
                                      onChange={(fadeOutFrames) =>
                                        onUpdateClip(selectedLayout.clip.id, {
                                          fadeOutFrames,
                                        })
                                      }
                                    />
                                  </div>
                                </>
                              )}
                            </>
                          );
                        })()}

                      {(selectedLayout.clip.moshDuration ?? 0) > 0 && (() => {
                        const maxMosh = Math.max(
                          1,
                          selectedLayout.outputFrames - 1,
                        );
                        const curMosh = Math.min(
                          maxMosh,
                          selectedLayout.clip.moshDuration ?? 1,
                        );
                        const fadeFrames =
                          selectedLayout.clip.fadeOutFrames ?? 0;
                        const maxFade = Math.max(
                          2,
                          Math.min(180, selectedLayout.outputFrames - curMosh),
                        );

                        return (
                          <>
                            <div className="nle-field-row">
                              <label
                                htmlFor="inspector-mosh-dur"
                                className="nle-label"
                              >
                                Keep glitch for (frames)
                              </label>
                              <span className="nle-mono nle-text-muted">
                                {curMosh}f (
                                {formatSeconds(
                                  curMosh /
                                    Math.max(1, selectedLayout.media.fps),
                                )}
                                )
                              </span>
                            </div>
                            <div className="nle-slider-row">
                              <input
                                id="inspector-mosh-dur"
                                type="range"
                                className="nle-range"
                                min={1}
                                max={maxMosh}
                                value={curMosh}
                                onChange={(e) =>
                                  onUpdateClip(selectedLayout.clip.id, {
                                    moshDuration: e.target.valueAsNumber,
                                  })
                                }
                              />
                              <NumberInput
                                value={curMosh}
                                min={1}
                                max={maxMosh}
                                onChange={(moshDuration) =>
                                  onUpdateClip(selectedLayout.clip.id, {
                                    moshDuration,
                                  })
                                }
                              />
                            </div>

                            <div className="nle-field-row">
                              <span className="nle-label">How it clears</span>
                            </div>
                            <div className="nle-seg-group nle-seg-full">
                              <button
                                type="button"
                                className={`nle-seg-btn${
                                  fadeFrames === 0 ? " is-active" : ""
                                }`}
                                aria-pressed={fadeFrames === 0}
                                onClick={() =>
                                  onUpdateClip(selectedLayout.clip.id, {
                                    fadeOutFrames: 0,
                                  })
                                }
                              >
                                Hard snap
                              </button>
                              <button
                                type="button"
                                className={`nle-seg-btn${
                                  fadeFrames > 0 ? " is-active is-clean" : ""
                                }`}
                                aria-pressed={fadeFrames > 0}
                                onClick={() =>
                                  onUpdateClip(selectedLayout.clip.id, {
                                    fadeOutFrames: Math.min(maxFade, 15),
                                  })
                                }
                              >
                                Smooth fade
                              </button>
                            </div>

                            {fadeFrames > 0 && (
                              <>
                                <div className="nle-field-row">
                                  <label
                                    htmlFor="inspector-fade-len"
                                    className="nle-label"
                                  >
                                    Fade length (frames)
                                  </label>
                                  <span className="nle-mono nle-text-muted">
                                    {formatSeconds(
                                      Math.min(maxFade, fadeFrames) /
                                        Math.max(1, selectedLayout.media.fps),
                                    )}
                                  </span>
                                </div>
                                <div className="nle-slider-row">
                                  <input
                                    id="inspector-fade-len"
                                    type="range"
                                    className="nle-range"
                                    min={2}
                                    max={maxFade}
                                    value={Math.min(maxFade, fadeFrames)}
                                    onChange={(e) =>
                                      onUpdateClip(selectedLayout.clip.id, {
                                        fadeOutFrames: e.target.valueAsNumber,
                                      })
                                    }
                                  />
                                  <NumberInput
                                    value={Math.min(maxFade, fadeFrames)}
                                    min={2}
                                    max={maxFade}
                                    onChange={(fadeOutFrames) =>
                                      onUpdateClip(selectedLayout.clip.id, {
                                        fadeOutFrames,
                                      })
                                    }
                                  />
                                </div>
                              </>
                            )}
                          </>
                        );
                      })()}
                    </>
                  ) : (
                    (() => {
                      const fadeFrames =
                        selectedLayout.clip.fadeOutFrames ?? 0;
                      const maxFade = Math.max(
                        2,
                        Math.min(180, selectedLayout.outputFrames - 1),
                      );
                      return (
                        <>
                          <div className="nle-field-row">
                            <span className="nle-label">Clean transition</span>
                          </div>
                          <div className="nle-seg-group nle-seg-full">
                            <button
                              type="button"
                              className={`nle-seg-btn${
                                fadeFrames === 0 ? " is-active" : ""
                              }`}
                              aria-pressed={fadeFrames === 0}
                              onClick={() =>
                                onUpdateClip(selectedLayout.clip.id, {
                                  fadeOutFrames: 0,
                                })
                              }
                            >
                              Hard snap
                            </button>
                            <button
                              type="button"
                              className={`nle-seg-btn${
                                fadeFrames > 0 ? " is-active is-clean" : ""
                              }`}
                              aria-pressed={fadeFrames > 0}
                              onClick={() =>
                                onUpdateClip(selectedLayout.clip.id, {
                                  fadeOutFrames: Math.min(maxFade, 15),
                                })
                              }
                            >
                              Smooth fade
                            </button>
                          </div>

                          {fadeFrames > 0 && (
                            <>
                              <div className="nle-field-row">
                                <label
                                  htmlFor="inspector-cut-fade-len"
                                  className="nle-label"
                                >
                                  Fade length (frames)
                                </label>
                                <span className="nle-mono nle-text-muted">
                                  {formatSeconds(
                                    Math.min(maxFade, fadeFrames) /
                                      Math.max(1, selectedLayout.media.fps),
                                  )}
                                </span>
                              </div>
                              <div className="nle-slider-row">
                                <input
                                  id="inspector-cut-fade-len"
                                  type="range"
                                  className="nle-range"
                                  min={2}
                                  max={maxFade}
                                  value={Math.min(maxFade, fadeFrames)}
                                  onChange={(e) =>
                                    onUpdateClip(selectedLayout.clip.id, {
                                      fadeOutFrames: e.target.valueAsNumber,
                                    })
                                  }
                                />
                                <NumberInput
                                  value={Math.min(maxFade, fadeFrames)}
                                  min={2}
                                  max={maxFade}
                                  onChange={(fadeOutFrames) =>
                                    onUpdateClip(selectedLayout.clip.id, {
                                      fadeOutFrames,
                                    })
                                  }
                                />
                              </div>
                            </>
                          )}
                        </>
                      );
                    })()
                  )}
                </div>
              )}
            </div>

            {/* Mosh Mix & Recovery (Intensity, Heal, Blend Mode) */}
            {(selectedIndex > 0 ||
              selectedLayout.clip.effect !== "copy" ||
              selectedLayout.clip.repeat > 1) &&
              (() => {
                const intensityPct = Math.round(
                  (selectedLayout.clip.moshIntensity ?? 1) * 100,
                );
                const healPct = Math.round(
                  (selectedLayout.clip.healRate ?? 0) * 100,
                );
                const blendMode: MoshBlendMode =
                  selectedLayout.clip.blendMode ?? "source-over";
                const isCustomMix =
                  intensityPct < 100 ||
                  healPct > 0 ||
                  blendMode !== "source-over";

                return (
                  <div className="nle-field-group">
                    <div className="nle-field-row">
                      <span className="nle-label">Mosh mix &amp; recovery</span>
                      {isCustomMix && (
                        <button
                          type="button"
                          className="nle-btn nle-btn-xs"
                          onClick={() =>
                            onUpdateClip(selectedLayout.clip.id, {
                              moshIntensity: 1,
                              healRate: 0,
                              blendMode: "source-over",
                            })
                          }
                        >
                          Reset
                        </button>
                      )}
                    </div>

                    <div className="nle-field-row">
                      <label
                        htmlFor="inspector-mosh-intensity"
                        className="nle-label"
                      >
                        Intensity
                      </label>
                      <span className="nle-mono nle-text-muted">
                        {intensityPct}%
                      </span>
                    </div>
                    <input
                      id="inspector-mosh-intensity"
                      type="range"
                      className="nle-range"
                      min={0}
                      max={100}
                      value={intensityPct}
                      onChange={(e) =>
                        onUpdateClip(selectedLayout.clip.id, {
                          moshIntensity: e.target.valueAsNumber / 100,
                        })
                      }
                    />

                    <div className="nle-field-row">
                      <label
                        htmlFor="inspector-mosh-heal"
                        className="nle-label"
                      >
                        Heal
                      </label>
                      <span className="nle-mono nle-text-muted">
                        {healPct === 0 ? "Off" : `${healPct}%`}
                      </span>
                    </div>
                    <input
                      id="inspector-mosh-heal"
                      type="range"
                      className="nle-range"
                      min={0}
                      max={100}
                      value={healPct}
                      onChange={(e) =>
                        onUpdateClip(selectedLayout.clip.id, {
                          healRate: e.target.valueAsNumber / 100,
                        })
                      }
                    />

                    <div className="nle-field-row">
                      <label
                        htmlFor="inspector-blend-mode"
                        className="nle-label"
                      >
                        Blend mode
                      </label>
                      <select
                        id="inspector-blend-mode"
                        className="nle-select nle-select-compact"
                        value={blendMode}
                        onChange={(e) =>
                          onUpdateClip(selectedLayout.clip.id, {
                            blendMode: e.target.value as MoshBlendMode,
                          })
                        }
                      >
                        {MOSH_BLEND_MODES.map((m) => (
                          <option key={m.value} value={m.value}>
                            {m.label}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>
                );
              })()}

            {/* Clip Effect Mode */}
            <div className="nle-field-group">
              <span className="nle-label">Packet mode</span>
              <div className="nle-seg-group nle-seg-full">
                {(
                  [
                    { id: "copy", label: "Play" },
                    { id: "glide", label: "Bloom" },
                    { id: "stretch", label: "Stretch" },
                  ] as const
                ).map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    className={`nle-seg-btn${
                      selectedLayout.clip.effect === opt.id ? " is-active" : ""
                    }`}
                    aria-pressed={selectedLayout.clip.effect === opt.id}
                    onClick={() => {
                      const patch: Partial<TimelineClip> = { effect: opt.id };
                      if (
                        opt.id === "glide" &&
                        selectedLayout.media.pkts[selectedLayout.clip.from]
                          ?.type === "key"
                      ) {
                        patch.from = findNearestDeltaFrame(
                          selectedLayout.media.pkts,
                          selectedLayout.clip.from,
                        );
                      }
                      onUpdateClip(selectedLayout.clip.id, patch);
                    }}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
              <p className="nle-help-text">
                {EFFECT_HELP[selectedLayout.clip.effect]}
              </p>
            </div>

            {/* Effect-specific controls */}
            {selectedLayout.clip.effect === "glide" ? (
              <div className="nle-field-group">
                <div className="nle-field-row">
                  <label htmlFor="inspector-bloom-frame" className="nle-label">
                    Delta frame to repeat
                  </label>
                  <span className="nle-mono nle-text-muted">
                    0 to {selectedLayout.media.pkts.length - 1}
                  </span>
                </div>
                <div className="nle-slider-row">
                  <input
                    id="inspector-bloom-frame"
                    type="range"
                    className="nle-range"
                    min={0}
                    max={Math.max(0, selectedLayout.media.pkts.length - 1)}
                    value={selectedLayout.clip.from}
                    onChange={(e) =>
                      onUpdateClip(selectedLayout.clip.id, {
                        from: e.target.valueAsNumber,
                      })
                    }
                  />
                  <NumberInput
                    value={selectedLayout.clip.from}
                    min={0}
                    max={Math.max(0, selectedLayout.media.pkts.length - 1)}
                    onChange={(from) =>
                      onUpdateClip(selectedLayout.clip.id, { from })
                    }
                  />
                </div>

                {selectedLayout.bloomIsKeyframe && (
                  <div className="nle-inline-alert nle-banner-warn" role="alert">
                    <span>
                      Frame {selectedLayout.clip.from} is an I-frame. Repeating
                      it will freeze instead of blooming.
                    </span>
                    <button
                      type="button"
                      className="nle-btn nle-btn-xs"
                      onClick={() =>
                        onUpdateClip(selectedLayout.clip.id, {
                          from: findNearestDeltaFrame(
                            selectedLayout.media.pkts,
                            selectedLayout.clip.from,
                          ),
                        })
                      }
                    >
                      Pick Delta Frame
                    </button>
                  </div>
                )}

                <div className="nle-field-row">
                  <label htmlFor="inspector-bloom-len" className="nle-label">
                    Bloom duration (frames)
                  </label>
                  <NumberInput
                    value={selectedLayout.clip.duration}
                    min={1}
                    max={600}
                    onChange={(duration) =>
                      onUpdateClip(selectedLayout.clip.id, { duration })
                    }
                  />
                </div>
                <input
                  id="inspector-bloom-len"
                  type="range"
                  className="nle-range"
                  min={5}
                  max={240}
                  value={Math.min(240, selectedLayout.clip.duration)}
                  onChange={(e) =>
                    onUpdateClip(selectedLayout.clip.id, {
                      duration: e.target.valueAsNumber,
                    })
                  }
                />

                <div className="nle-field-row" style={{ marginTop: 8 }}>
                  <span className="nle-label">After bloom timing</span>
                </div>
                <div className="nle-seg-group nle-seg-full">
                  <button
                    type="button"
                    className={`nle-seg-btn${
                      selectedLayout.clip.syncTime ? " is-active is-mosh" : ""
                    }`}
                    aria-pressed={Boolean(selectedLayout.clip.syncTime)}
                    onClick={() =>
                      onUpdateClip(selectedLayout.clip.id, { syncTime: true })
                    }
                  >
                    Real-Time (No Jump)
                  </button>
                  <button
                    type="button"
                    className={`nle-seg-btn${
                      !selectedLayout.clip.syncTime ? " is-active" : ""
                    }`}
                    aria-pressed={!selectedLayout.clip.syncTime}
                    onClick={() =>
                      onUpdateClip(selectedLayout.clip.id, { syncTime: false })
                    }
                  >
                    Pause / Insert
                  </button>
                </div>
                <p className="nle-help-text">
                  {selectedLayout.clip.syncTime
                    ? `Skips ${selectedLayout.clip.duration}f in the next clip so playback stays on real-world time.`
                    : "Resumes the next clip from the exact frame where the bloom began."}
                </p>
              </div>
            ) : (
              <div className="nle-field-group">
                <div className="nle-field-row">
                  <label htmlFor="inspector-in-frame" className="nle-label">
                    In frame
                  </label>
                  <NumberInput
                    value={selectedLayout.clip.from}
                    min={0}
                    max={Math.max(0, selectedLayout.clip.to - 1)}
                    onChange={(from) =>
                      onUpdateClip(selectedLayout.clip.id, { from })
                    }
                  />
                </div>
                <input
                  id="inspector-in-frame"
                  type="range"
                  className="nle-range"
                  min={0}
                  max={Math.max(0, selectedLayout.clip.to - 1)}
                  value={selectedLayout.clip.from}
                  onPointerDown={() =>
                    onTrimPreviewChange({
                      clipId: selectedLayout.clip.id,
                      mediaId: selectedLayout.media.id,
                      edge: "in",
                      frame: selectedLayout.clip.from,
                    })
                  }
                  onChange={(e) => {
                    const nextFrom = e.target.valueAsNumber;
                    onUpdateClip(selectedLayout.clip.id, { from: nextFrom });
                    onTrimPreviewChange({
                      clipId: selectedLayout.clip.id,
                      mediaId: selectedLayout.media.id,
                      edge: "in",
                      frame: nextFrom,
                    });
                  }}
                  onPointerUp={() => onTrimPreviewChange(null)}
                  onPointerCancel={() => onTrimPreviewChange(null)}
                  onBlur={() => onTrimPreviewChange(null)}
                />

                <div className="nle-field-row">
                  <label htmlFor="inspector-out-frame" className="nle-label">
                    Out frame
                  </label>
                  <NumberInput
                    value={selectedLayout.clip.to}
                    min={selectedLayout.clip.from + 1}
                    max={selectedLayout.media.pkts.length}
                    onChange={(to) =>
                      onUpdateClip(selectedLayout.clip.id, { to })
                    }
                  />
                </div>
                <input
                  id="inspector-out-frame"
                  type="range"
                  className="nle-range"
                  min={selectedLayout.clip.from + 1}
                  max={selectedLayout.media.pkts.length}
                  value={selectedLayout.clip.to}
                  onPointerDown={() =>
                    onTrimPreviewChange({
                      clipId: selectedLayout.clip.id,
                      mediaId: selectedLayout.media.id,
                      edge: "out",
                      frame: Math.max(0, selectedLayout.clip.to - 1),
                    })
                  }
                  onChange={(e) => {
                    const nextTo = e.target.valueAsNumber;
                    onUpdateClip(selectedLayout.clip.id, { to: nextTo });
                    onTrimPreviewChange({
                      clipId: selectedLayout.clip.id,
                      mediaId: selectedLayout.media.id,
                      edge: "out",
                      frame: Math.max(0, nextTo - 1),
                    });
                  }}
                  onPointerUp={() => onTrimPreviewChange(null)}
                  onPointerCancel={() => onTrimPreviewChange(null)}
                  onBlur={() => onTrimPreviewChange(null)}
                />

                {selectedLayout.clip.effect === "stretch" && (
                  <>
                    <div className="nle-field-row">
                      <label htmlFor="inspector-rate" className="nle-label">
                        Speed multiplier
                      </label>
                      <NumberInput
                        value={selectedLayout.clip.rate}
                        min={0.05}
                        max={4}
                        step={0.05}
                        onChange={(rate) =>
                          onUpdateClip(selectedLayout.clip.id, { rate })
                        }
                      />
                    </div>
                    <input
                      id="inspector-rate"
                      type="range"
                      className="nle-range"
                      min={0.1}
                      max={3}
                      step={0.05}
                      value={Math.min(3, selectedLayout.clip.rate)}
                      onChange={(e) =>
                        onUpdateClip(selectedLayout.clip.id, {
                          rate: e.target.valueAsNumber,
                        })
                      }
                    />
                    <div className="nle-preset-row">
                      {[0.25, 0.5, 1.5, 2].map((r) => (
                        <button
                          key={r}
                          type="button"
                          className={`nle-btn nle-btn-xs${
                            selectedLayout.clip.rate === r
                              ? " nle-btn-accent-subtle"
                              : ""
                          }`}
                          onClick={() =>
                            onUpdateClip(selectedLayout.clip.id, { rate: r })
                          }
                        >
                          {r}x
                        </button>
                      ))}
                    </div>
                  </>
                )}
              </div>
            )}

            {/* Repeat */}
            <div className="nle-field-group">
              <div className="nle-field-row">
                <label htmlFor="inspector-repeat" className="nle-label">
                  Repeat clip
                </label>
                <div className="nle-inline-num">
                  <NumberInput
                    value={selectedLayout.clip.repeat}
                    min={1}
                    max={50}
                    onChange={(repeat) =>
                      onUpdateClip(selectedLayout.clip.id, { repeat })
                    }
                  />
                  <span className="nle-text-muted">times</span>
                </div>
              </div>
              <input
                id="inspector-repeat"
                type="range"
                className="nle-range"
                min={1}
                max={12}
                value={Math.min(12, selectedLayout.clip.repeat)}
                onChange={(e) =>
                  onUpdateClip(selectedLayout.clip.id, {
                    repeat: e.target.valueAsNumber,
                  })
                }
              />
            </div>
          </>
        )}
      </div>
    </aside>
  );
});
