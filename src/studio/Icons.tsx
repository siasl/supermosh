import type { SVGProps } from "react";

type IconProps = SVGProps<SVGSVGElement> & { size?: number };

const base = (size = 16): SVGProps<SVGSVGElement> => ({
  width: size,
  height: size,
  viewBox: "0 0 24 24",
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 1.75,
  strokeLinecap: "round",
  strokeLinejoin: "round",
  "aria-hidden": true,
});

export const PlayIcon = ({ size, ...rest }: IconProps) => (
  <svg {...base(size)} {...rest}>
    <polygon points="6 4 20 12 6 20 6 4" fill="currentColor" stroke="none" />
  </svg>
);

export const PauseIcon = ({ size, ...rest }: IconProps) => (
  <svg {...base(size)} {...rest}>
    <rect x="6" y="4" width="4" height="16" fill="currentColor" stroke="none" />
    <rect x="14" y="4" width="4" height="16" fill="currentColor" stroke="none" />
  </svg>
);

export const StepBackIcon = ({ size, ...rest }: IconProps) => (
  <svg {...base(size)} {...rest}>
    <line x1="6" y1="5" x2="6" y2="19" />
    <polygon points="18 6 9 12 18 18 18 6" fill="currentColor" stroke="none" />
  </svg>
);

export const StepForwardIcon = ({ size, ...rest }: IconProps) => (
  <svg {...base(size)} {...rest}>
    <line x1="18" y1="5" x2="18" y2="19" />
    <polygon points="6 6 15 12 6 18 6 6" fill="currentColor" stroke="none" />
  </svg>
);

export const SkipStartIcon = ({ size, ...rest }: IconProps) => (
  <svg {...base(size)} {...rest}>
    <line x1="5" y1="5" x2="5" y2="19" />
    <polyline points="19 18 10 12 19 6" />
  </svg>
);

export const SkipEndIcon = ({ size, ...rest }: IconProps) => (
  <svg {...base(size)} {...rest}>
    <line x1="19" y1="5" x2="19" y2="19" />
    <polyline points="5 6 14 12 5 18" />
  </svg>
);

export const SplitIcon = ({ size, ...rest }: IconProps) => (
  <svg {...base(size)} {...rest}>
    <line x1="12" y1="3" x2="12" y2="21" strokeDasharray="3 2" />
    <polyline points="7 8 3 12 7 16" />
    <polyline points="17 8 21 12 17 16" />
  </svg>
);

export const BloomIcon = ({ size, ...rest }: IconProps) => (
  <svg {...base(size)} {...rest}>
    <rect x="3" y="6" width="5" height="12" rx="1" />
    <rect x="10" y="6" width="4" height="12" rx="1" opacity="0.7" />
    <rect x="16" y="6" width="3" height="12" rx="1" opacity="0.45" />
    <line x1="21" y1="6" x2="21" y2="18" opacity="0.3" />
  </svg>
);

export const DuplicateIcon = ({ size, ...rest }: IconProps) => (
  <svg {...base(size)} {...rest}>
    <rect x="8" y="8" width="12" height="12" rx="1.5" />
    <path d="M16 8V5.5A1.5 1.5 0 0 0 14.5 4h-9A1.5 1.5 0 0 0 4 5.5v9A1.5 1.5 0 0 0 5.5 16H8" />
  </svg>
);

export const TrashIcon = ({ size, ...rest }: IconProps) => (
  <svg {...base(size)} {...rest}>
    <polyline points="3 6 5 6 21 6" />
    <path d="M8 6V4h8v2" />
    <path d="M19 6l-1 14H6L5 6" />
  </svg>
);

export const UndoIcon = ({ size, ...rest }: IconProps) => (
  <svg {...base(size)} {...rest}>
    <polyline points="9 14 4 9 9 4" />
    <path d="M20 20v-7a4 4 0 0 0-4-4H4" />
  </svg>
);

export const RedoIcon = ({ size, ...rest }: IconProps) => (
  <svg {...base(size)} {...rest}>
    <polyline points="15 14 20 9 15 4" />
    <path d="M4 20v-7a4 4 0 0 1 4-4h12" />
  </svg>
);

export const UploadIcon = ({ size, ...rest }: IconProps) => (
  <svg {...base(size)} {...rest}>
    <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
    <polyline points="17 8 12 3 7 8" />
    <line x1="12" y1="3" x2="12" y2="15" />
  </svg>
);

export const PlusIcon = ({ size, ...rest }: IconProps) => (
  <svg {...base(size)} {...rest}>
    <line x1="12" y1="5" x2="12" y2="19" />
    <line x1="5" y1="12" x2="19" y2="12" />
  </svg>
);

export const DownloadIcon = ({ size, ...rest }: IconProps) => (
  <svg {...base(size)} {...rest}>
    <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
    <polyline points="7 10 12 15 17 10" />
    <line x1="12" y1="15" x2="12" y2="3" />
  </svg>
);

export const RenderIcon = ({ size, ...rest }: IconProps) => (
  <svg {...base(size)} {...rest}>
    <rect x="3" y="4" width="18" height="16" rx="2" />
    <polygon points="10 9 16 12 10 15 10 9" fill="currentColor" stroke="none" />
  </svg>
);

export const KeyframeIcon = ({ size, ...rest }: IconProps) => (
  <svg {...base(size)} {...rest}>
    <polygon points="12 4 20 12 12 20 4 12 12 4" />
  </svg>
);

export const MoshSeamIcon = ({ size, ...rest }: IconProps) => (
  <svg {...base(size)} {...rest}>
    <path d="M4 6h5l3 6-3 6H4" />
    <path d="M20 6h-5l-3 6 3 6h5" />
  </svg>
);

export const ZoomInIcon = ({ size, ...rest }: IconProps) => (
  <svg {...base(size)} {...rest}>
    <circle cx="11" cy="11" r="7" />
    <line x1="21" y1="21" x2="16.65" y2="16.65" />
    <line x1="11" y1="8" x2="11" y2="14" />
    <line x1="8" y1="11" x2="14" y2="11" />
  </svg>
);

export const ZoomOutIcon = ({ size, ...rest }: IconProps) => (
  <svg {...base(size)} {...rest}>
    <circle cx="11" cy="11" r="7" />
    <line x1="21" y1="21" x2="16.65" y2="16.65" />
    <line x1="8" y1="11" x2="14" y2="11" />
  </svg>
);

export const SwapIcon = ({ size, ...rest }: IconProps) => (
  <svg {...base(size)} {...rest}>
    <polyline points="7 3 3 7 7 11" />
    <line x1="3" y1="7" x2="16" y2="7" />
    <polyline points="17 13 21 17 17 21" />
    <line x1="21" y1="17" x2="8" y2="17" />
  </svg>
);

export const KeyboardIcon = ({ size, ...rest }: IconProps) => (
  <svg {...base(size)} {...rest}>
    <rect x="2" y="5" width="20" height="14" rx="2" />
    <line x1="6" y1="9" x2="6.01" y2="9" />
    <line x1="10" y1="9" x2="10.01" y2="9" />
    <line x1="14" y1="9" x2="14.01" y2="9" />
    <line x1="18" y1="9" x2="18.01" y2="9" />
    <line x1="7" y1="15" x2="17" y2="15" />
  </svg>
);

export const CloseIcon = ({ size, ...rest }: IconProps) => (
  <svg {...base(size)} {...rest}>
    <line x1="6" y1="6" x2="18" y2="18" />
    <line x1="18" y1="6" x2="6" y2="18" />
  </svg>
);

export const LoopIcon = ({ size, ...rest }: IconProps) => (
  <svg {...base(size)} {...rest}>
    <polyline points="17 2 21 6 17 10" />
    <path d="M3 11V9a4 4 0 0 1 4-4h14" />
    <polyline points="7 22 3 18 7 14" />
    <path d="M21 13v2a4 4 0 0 1-4 4H3" />
  </svg>
);

export const ArrowLeftIcon = ({ size, ...rest }: IconProps) => (
  <svg {...base(size)} {...rest}>
    <polyline points="15 18 9 12 15 6" />
  </svg>
);

export const ArrowRightIcon = ({ size, ...rest }: IconProps) => (
  <svg {...base(size)} {...rest}>
    <polyline points="9 18 15 12 9 6" />
  </svg>
);
