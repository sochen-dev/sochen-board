/** Stroke icons on a 24 px grid, drawn at 14 to 16 px; every one is decorative (aria-hidden). */
import type { ReactNode } from "react";

const Svg = ({ size = 15, children, sw = 2 }: { size?: number; children: ReactNode; sw?: number }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={sw} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    {children}
  </svg>
);

/** The Sochen Board mark: three lanes and the now line (main/mark.mjs). */
export const Mark = ({ size = 20 }: { size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 32 32" aria-hidden="true">
    <rect x="0.5" y="0.5" width="31" height="31" rx="7" fill="var(--hover)" />
    <g stroke="var(--ink-2)" strokeWidth="2.88" strokeLinecap="round">
      <line x1="6.64" y1="10.24" x2="16.72" y2="10.24" />
      <line x1="10.96" y1="16" x2="21.04" y2="16" />
      <line x1="6.64" y1="21.76" x2="13.84" y2="21.76" />
    </g>
    <line x1="24.64" y1="6.64" x2="24.64" y2="25.36" stroke="var(--ink)" strokeWidth="2.88" strokeLinecap="round" />
  </svg>
);

export const Search = () => <Svg size={14}><circle cx="11" cy="11" r="7" /><path d="M20 20l-4-4" /></Svg>;
export const Plus = ({ size = 14 }: { size?: number }) => <Svg size={size} sw={2.2}><path d="M12 5v14M5 12h14" /></Svg>;
export const TimelineIcon = () => <Svg><path d="M3 6h10M3 12h16M3 18h7" /></Svg>;
export const NeedsIcon = () => <Svg><circle cx="12" cy="12" r="9" /><path d="M12 7v6M12 16.5v.5" /></Svg>;
export const ThreadsIcon = () => <Svg><path d="M4 5h16v11H8l-4 4z" /></Svg>;
export const InboxIcon = () => <Svg><path d="M3 13l3-8h12l3 8v6H3z" /><path d="M3 13h5l1 3h6l1-3h5" /></Svg>;
export const WorkflowIcon = () => <Svg><circle cx="6" cy="6" r="2.5" /><circle cx="6" cy="18" r="2.5" /><circle cx="18" cy="12" r="2.5" /><path d="M8.5 6h3a3 3 0 0 1 3 3v.5M8.5 18h3a3 3 0 0 0 3-3v-.5" /></Svg>;
export const FactoryIcon = () => <Svg><path d="M3 20V10l5 3V10l5 3V6l8 4v10z" /><path d="M7 16h2M12 16h2M17 16h1" /></Svg>;
export const RepoIcon = () => <Svg><path d="M5 4h11a3 3 0 0 1 3 3v13H8a3 3 0 0 1-3-3z" /><path d="M5 17a3 3 0 0 1 3-3h11" /></Svg>;
export const TeamIcon = () => <Svg><circle cx="9" cy="8" r="3" /><path d="M3.5 19a5.5 5.5 0 0 1 11 0" /><path d="M15.5 5.2a3 3 0 0 1 0 5.6M17.5 14a5.5 5.5 0 0 1 3 5" /></Svg>;
export const AgentsIcon = () => <Svg><circle cx="12" cy="12" r="3" /><path d="M12 2v3M12 19v3M2 12h3M19 12h3M4.9 4.9l2.1 2.1M17 17l2.1 2.1M4.9 19.1 7 17M17 7l2.1-2.1" /></Svg>;
export const PlugIcon = () => <Svg><path d="M9 3v5M15 3v5M6 8h12v3a6 6 0 0 1-12 0zM12 17v4" /></Svg>;
export const SettingsIcon = () => <Svg><path d="M4 7h10M18 7h2M4 17h4M12 17h8" /><circle cx="16" cy="7" r="2" /><circle cx="10" cy="17" r="2" /></Svg>;
export const Minimize = () => <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true"><path d="M0 5.5h10" stroke="currentColor" /></svg>;
export const Maximize = () => <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true"><rect x="0.5" y="0.5" width="9" height="9" rx="1.5" fill="none" stroke="currentColor" /></svg>;
export const Restore = () => (
  <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true" fill="none" stroke="currentColor">
    <rect x="0.5" y="2.5" width="7" height="7" rx="1.2" />
    <path d="M2.5 2.5v-1a1 1 0 0 1 1-1h5a1 1 0 0 1 1 1v5a1 1 0 0 1-1 1h-1" />
  </svg>
);
export const Close = ({ size = 10 }: { size?: number }) => <svg width={size} height={size} viewBox="0 0 10 10" aria-hidden="true"><path d="M0.5 0.5l9 9M9.5 0.5l-9 9" stroke="currentColor" /></svg>;
export const Caret = () => <svg className="caret" width="10" height="10" viewBox="0 0 10 10" aria-hidden="true"><path d="M3 1.5 7 5l-4 3.5z" fill="currentColor" /></svg>;
export const Chevron = ({ open }: { open: boolean }) => (
  <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true" style={{ transform: open ? "rotate(90deg)" : undefined, transition: "transform 120ms" }}>
    <path d="M4.5 2.5 8 6l-3.5 3.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);
export const Check = () => <Svg size={14} sw={2.4}><path d="M5 12.5l4.5 4.5L19 7.5" /></Svg>;
export const Code = () => <Svg size={14}><path d="M9 7l-5 5 5 5M15 7l5 5-5 5" /></Svg>;
export const Play = () => <Svg size={13}><path d="M7 5l12 7-12 7z" /></Svg>;
export const Stop = () => <svg width="11" height="11" viewBox="0 0 10 10" aria-hidden="true"><rect x="1" y="1" width="8" height="8" rx="1.5" fill="currentColor" /></svg>;
export const Merge = () => <Svg size={14}><circle cx="6" cy="5" r="2" /><circle cx="6" cy="19" r="2" /><circle cx="18" cy="12" r="2" /><path d="M6 7v10M6 9c0 3 3 3 6 3h4" /></Svg>;
export const Key = () => <Svg size={14}><circle cx="8" cy="15" r="4" /><path d="M11 12l8-8M16 7l2 2M14 9l2 2" /></Svg>;
export const Clip = () => <Svg size={14}><path d="M20 11.5 12 19.5a5 5 0 0 1-7-7l8.5-8.5a3.3 3.3 0 0 1 4.7 4.7l-8.5 8.5a1.7 1.7 0 0 1-2.4-2.4L15 7.5" /></Svg>;
export const Copy = () => <Svg size={13}><rect x="8" y="8" width="12" height="12" rx="2" /><path d="M16 8V5a1 1 0 0 0-1-1H5a1 1 0 0 0-1 1v10a1 1 0 0 0 1 1h3" /></Svg>;
export const Lock = () => <Svg size={13}><rect x="5" y="11" width="14" height="9" rx="2" /><path d="M8 11V8a4 4 0 0 1 8 0v3" /></Svg>;
export const Folder = () => <Svg size={14}><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" /></Svg>;
export const External = () => <Svg size={13}><path d="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5" /></Svg>;
export const Up = () => <Svg size={13}><path d="M12 19V5M6 11l6-6 6 6" /></Svg>;
export const Down = () => <Svg size={13}><path d="M12 5v14M6 13l6 6 6-6" /></Svg>;
export const Bell = () => <Svg size={15}><path d="M6 16V11a6 6 0 0 1 12 0v5l1.5 2h-15zM10 20.5h4" /></Svg>;
export const BellOff = () => <Svg size={15}><path d="M6 16V11a6 6 0 0 1 9.6-4.8M18 11v5l1.5 2H7M10 20.5h4M3 3l18 18" /></Svg>;

/** The passkey glyph for the confirmation dialog. */
export const Fingerprint = () => (
  <svg width="36" height="36" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
    <path d="M7.5 4.5A8 8 0 0 1 20 11v2M4 11a8 8 0 0 1 1.3-4.4M4 15v-4" />
    <path d="M8 11a4 4 0 0 1 8 0v3a12 12 0 0 1-1.5 5.5M8 11v2.5a10 10 0 0 1-1.3 5" />
    <path d="M12 11v3a14 14 0 0 1-2 7" />
  </svg>
);

// The browser's toolbar.
export const BrowserIcon = () => <Svg><circle cx="12" cy="12" r="9" /><path d="M3 12h18M12 3c3 3 3 15 0 18M12 3c-3 3-3 15 0 18" /></Svg>;
export const ArrowLeft = () => <Svg size={14}><path d="M19 12H5M11 6l-6 6 6 6" /></Svg>;
export const ArrowRight = () => <Svg size={14}><path d="M5 12h14M13 6l6 6-6 6" /></Svg>;
export const Reload = () => <Svg size={14}><path d="M20 12a8 8 0 1 1-2.4-5.7M20 4v5h-5" /></Svg>;
export const PictureInPicture = () => <Svg size={14}><rect x="3" y="5" width="18" height="14" rx="2" /><rect x="12" y="12" width="7" height="5" rx="1" fill="currentColor" /></Svg>;
export const Pin = () => <Svg size={13}><path d="M9 4h6l-1 6 3 3H7l3-3zM12 13v7" /></Svg>;
export const OpenOut = () => <Svg size={14}><path d="M14 4h6v6M20 4l-9 9M18 14v5H5V6h5" /></Svg>;
export const Clock = () => <Svg size={14}><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></Svg>;
export const Download = () => <Svg size={14}><path d="M12 4v11M7 11l5 5 5-5M5 20h14" /></Svg>;
export const More = () => <Svg size={14} sw={2.6}><path d="M5 12h.01M12 12h.01M19 12h.01" /></Svg>;
export const Sound = () => <Svg size={12}><path d="M4 9v6h4l5 4V5L8 9zM16.5 8.5a5 5 0 0 1 0 7" /></Svg>;
