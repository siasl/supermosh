import { memo, useEffect } from "react";

import { CloseIcon } from "./Icons";

type ShortcutsModalProps = {
  open: boolean;
  onClose: () => void;
};

const SHORTCUTS: { keys: string; action: string }[] = [
  { keys: "Space", action: "Play or pause active monitor" },
  { keys: "Left / Right", action: "Step playhead by 1 frame" },
  { keys: "Shift + Left / Right", action: "Jump playhead by 10 frames" },
  { keys: "Home / End", action: "Jump to start or end of sequence" },
  { keys: "S", action: "Split selected clip at playhead" },
  { keys: "B", action: "Insert 60-frame bloom at current delta frame" },
  { keys: "C", action: "Clear artifacting starting at playhead" },
  { keys: "Backspace / Delete", action: "Delete selected clip" },
  { keys: "Cmd/Ctrl + Z", action: "Undo timeline edit" },
  { keys: "Cmd/Ctrl + Shift + Z", action: "Redo timeline edit" },
  { keys: "Escape", action: "Close open dialog" },
];

export const ShortcutsModal = memo(function ShortcutsModal({
  open,
  onClose,
}: ShortcutsModalProps) {
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div
      className="nle-modal-backdrop"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className="nle-modal nle-modal-sm"
        role="dialog"
        aria-modal="true"
        aria-labelledby="shortcuts-modal-title"
      >
        <div className="nle-modal-header">
          <h2 id="shortcuts-modal-title" className="nle-modal-title">
            Keyboard Shortcuts
          </h2>
          <button
            type="button"
            className="nle-icon-btn"
            onClick={onClose}
            aria-label="Close shortcuts dialog"
          >
            <CloseIcon size={16} />
          </button>
        </div>

        <div className="nle-modal-body">
          <dl className="nle-shortcut-list">
            {SHORTCUTS.map((item) => (
              <div key={item.keys} className="nle-shortcut-row">
                <dt className="nle-kbd nle-mono">{item.keys}</dt>
                <dd>{item.action}</dd>
              </div>
            ))}
          </dl>
        </div>
      </div>
    </div>
  );
});
