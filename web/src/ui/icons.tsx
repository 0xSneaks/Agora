// Inline SVG icons, Material-style (24px grid, currentColor). Licensed under GPL-3.0.
// Stroke icons at weight 2 with round caps/joins; StopIcon is filled.
// Decorative by default (aria-hidden) — label the surrounding button.

import type { ComponentChildren } from 'preact';

export interface IconProps {
  size?: number;
  class?: string;
}

function Svg({ size = 22, class: cls, children }: IconProps & { children: ComponentChildren }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="2"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
      focusable="false"
      class={cls}
      style={{ flex: 'none', display: 'block' }}
    >
      {children}
    </svg>
  );
}

export function MenuIcon(p: IconProps) {
  return (
    <Svg {...p}>
      <path d="M4 6h16M4 12h16M4 18h16" />
    </Svg>
  );
}

export function EditIcon(p: IconProps) {
  return (
    <Svg {...p}>
      <path d="M12 20h9" />
      <path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z" />
    </Svg>
  );
}

export function TrashIcon(p: IconProps) {
  return (
    <Svg {...p}>
      <path d="M3 6h18" />
      <path d="M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2" />
      <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" />
      <path d="M10 11v6M14 11v6" />
    </Svg>
  );
}

/** 8-tooth cog outline, generated so the teeth stay even. */
function cogPath(cx = 12, cy = 12, outer = 9.6, inner = 7.4, teeth = 8): string {
  const pts: string[] = [];
  const step = (Math.PI * 2) / teeth;
  // Per tooth: valley, flank up, tip, flank down (fractions of one step).
  const profile: [number, number][] = [
    [0, inner],
    [0.28, inner],
    [0.4, outer],
    [0.6, outer],
    [0.72, inner],
  ];
  for (let t = 0; t < teeth; t++) {
    for (const [frac, r] of profile) {
      const a = (t + frac) * step - Math.PI / 2;
      pts.push(`${(cx + r * Math.cos(a)).toFixed(2)} ${(cy + r * Math.sin(a)).toFixed(2)}`);
    }
  }
  return `M${pts.join('L')}Z`;
}

export function SettingsIcon(p: IconProps) {
  return (
    <Svg {...p}>
      <path d={cogPath()} />
      <circle cx="12" cy="12" r="3.2" />
    </Svg>
  );
}

export function SendIcon(p: IconProps) {
  return (
    <Svg {...p}>
      <path d="M22 2 11 13" />
      <path d="M22 2 15 22l-4-9-9-4Z" />
    </Svg>
  );
}

export function PlusIcon(p: IconProps) {
  return (
    <Svg {...p}>
      <path d="M12 5v14M5 12h14" />
    </Svg>
  );
}

export function StopIcon({ size = 22, class: cls }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="currentColor"
      aria-hidden="true"
      focusable="false"
      class={cls}
      style={{ flex: 'none', display: 'block' }}
    >
      <rect x="6" y="6" width="12" height="12" rx="2" />
    </svg>
  );
}

export function SearchIcon(p: IconProps) {
  return (
    <Svg {...p}>
      <circle cx="11" cy="11" r="7" />
      <path d="m21 21-4.35-4.35" />
    </Svg>
  );
}

export function PinIcon(p: IconProps) {
  return (
    <Svg {...p}>
      <path d="M9 3h6v7l3 3H6l3-3Z" />
      <path d="M12 13v8" />
    </Svg>
  );
}

export function CloseIcon(p: IconProps) {
  return (
    <Svg {...p}>
      <path d="M18 6 6 18M6 6l12 12" />
    </Svg>
  );
}

export function CheckIcon(p: IconProps) {
  return (
    <Svg {...p}>
      <path d="M20 6 9 17l-5-5" />
    </Svg>
  );
}

const CHEVRON_ROTATION = { right: 0, down: 90, left: 180, up: 270 } as const;

export function ChevronIcon({ direction = 'right', ...p }: IconProps & { direction?: keyof typeof CHEVRON_ROTATION }) {
  return (
    <Svg {...p}>
      <path d="m9 5 7 7-7 7" transform={`rotate(${CHEVRON_ROTATION[direction]} 12 12)`} />
    </Svg>
  );
}

export function ChevronRightIcon(p: IconProps) {
  return <ChevronIcon direction="right" {...p} />;
}

export function ChevronDownIcon(p: IconProps) {
  return <ChevronIcon direction="down" {...p} />;
}

export function ChevronLeftIcon(p: IconProps) {
  return <ChevronIcon direction="left" {...p} />;
}

export function ChevronUpIcon(p: IconProps) {
  return <ChevronIcon direction="up" {...p} />;
}

export function AttachmentIcon(p: IconProps) {
  return (
    <Svg {...p}>
      <path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48" />
    </Svg>
  );
}

export function ToolsIcon(p: IconProps) {
  return (
    <Svg {...p}>
      <path d="M14.7 6.3a4.5 4.5 0 0 0-6 6L3 18l3 3 5.7-5.7a4.5 4.5 0 0 0 6-6L14 13l-3-3 3.7-3.7Z" />
    </Svg>
  );
}

/** Alias matching the Material "build"/wrench naming. */
export const WrenchIcon = ToolsIcon;

export function CopyIcon(p: IconProps) {
  return (
    <Svg {...p}>
      <rect x="9" y="9" width="12" height="12" rx="2" />
      <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
    </Svg>
  );
}

export function RefreshIcon(p: IconProps) {
  return (
    <Svg {...p}>
      <path d="M23 4v6h-6" />
      <path d="M1 20v-6h6" />
      <path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15" />
    </Svg>
  );
}
