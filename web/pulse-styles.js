export const PULSE_W = 300
export const PULSE_H = 124
export const PULSE_R = 14
export const PULSE_LEN = 2 * (PULSE_W + PULSE_H) - 8 * PULSE_R + 2 * Math.PI * PULSE_R

const alignedTop = 'max(calc(var(--dsh-frame-overlay-top, 20px) + 52px), calc(var(--ar-view-top, 0px) + 12px + env(safe-area-inset-top, 0px)))'
const anchor = {
  position: 'absolute',
  top: alignedTop,
  left: 'calc(var(--ar-anchor-x, 50%) + (env(safe-area-inset-left, 0px) - env(safe-area-inset-right, 0px)) / 2)',
  transform: 'translateX(-50%)',
  maxWidth: 'max(0px, calc(var(--ar-anchor-width, 100%) - 24px - env(safe-area-inset-left, 0px) - env(safe-area-inset-right, 0px)))',
  maxHeight: `max(0px, calc(var(--ar-view-bottom, 100%) - ${alignedTop} - 12px - env(safe-area-inset-bottom, 0px)))`,
  boxSizing: 'border-box',
}

export const pulseStyles = {
  pulse: {
    ...anchor,
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    padding: '3px 10px',
    borderRadius: 999,
    fontSize: 11.5,
    lineHeight: 1.45,
    fontVariantNumeric: 'tabular-nums',
    whiteSpace: 'normal',
    userSelect: 'none',
    cursor: 'pointer',
  },
  glow: {
    ...anchor,
    width: 320,
    minHeight: `min(${PULSE_H}px, var(--ar-card-height))`,
    padding: '12px 18px 10px',
    borderRadius: 14,
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    gap: 4,
    overflow: 'auto',
  },
  glowTitle: {
    display: 'flex',
    alignItems: 'center',
    gap: 6,
    fontSize: 11,
    fontWeight: 500,
    letterSpacing: '.09em',
    textAlign: 'center',
    color: 'var(--ar-ink)',
  },
  glowDot: {
    width: 6,
    height: 6,
    borderRadius: 999,
    background: 'currentColor',
    boxShadow: '0 0 9px currentColor',
  },
  glowClock: {
    fontSize: 'var(--ar-clock-size, 38px)',
    lineHeight: 1.05,
    fontWeight: 650,
    letterSpacing: '-.01em',
    fontVariantNumeric: 'tabular-nums',
    textAlign: 'center',
    color: 'var(--ar-ink)',
  },
  glowSvg: {
    position: 'absolute',
    top: 0,
    left: 0,
    pointerEvents: 'none',
    overflow: 'visible',
  },
  glowFoot: {
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    marginTop: 2,
    fontSize: 11.5,
    color: 'var(--dsw-alias-label-tertiary, rgba(127,127,127,.85))',
    width: '100%',
    textAlign: 'center',
    overflowWrap: 'anywhere',
  },
  glowLink: {
    appearance: 'none',
    borderRadius: 999,
    font: 'inherit',
    fontSize: 11.5,
    lineHeight: 1.45,
    cursor: 'pointer',
    transition: 'background .15s ease, border-color .15s ease',
  },
}

const css = `
.ar-restart-surface {
  --ar-card-height: max(0px, calc(var(--ar-view-bottom, 100%) - ${alignedTop} - 12px - env(safe-area-inset-bottom, 0px)));
  --ar-surface: var(--dsw-alias-bg-layer-2, #f7f8fb);
  --ar-ink: var(--dsw-alias-label-primary, #181b22);
  --ar-border: var(--dsw-alias-border-l2, #9ba1ad);
  background: var(--ar-surface);
  color: var(--ar-ink);
  border: 1px solid var(--ar-border);
  box-shadow: 0 10px 32px rgba(11, 15, 29, .22);
  overflow-wrap: anywhere;
}
[data-ds-dark-theme] .ar-restart-surface {
  --ar-surface: var(--dsw-alias-bg-layer-2, #272a32);
  --ar-ink: var(--dsw-alias-label-primary, #f3f4f7);
  --ar-border: var(--dsw-alias-border-l2, #707786);
}
.ar-restart-surface[data-auto-resume="pulse-pill"] {
  min-height: min(36px, var(--ar-card-height));
  overflow: auto;
}
.ar-restart-actions {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: 6px;
}
.ar-restart-actions button {
  min-height: 32px;
  padding: 4px 12px;
  border: 1px solid var(--ar-border);
  background: var(--dsw-alias-bg-layer-1, var(--ar-surface));
  color: var(--ar-ink);
  white-space: normal;
}
.ar-restart-actions button:focus-visible, .ar-restart-surface:focus-visible {
  outline: 2px solid var(--ar-ink);
  outline-offset: -2px;
}
.ar-restart-actions button:disabled { opacity: .65; cursor: default; }
.ar-restart-progress { transition: stroke-dashoffset 1s linear, stroke 1s linear; }
@supports ((backdrop-filter: blur(12px)) or (-webkit-backdrop-filter: blur(12px))) and (background: color-mix(in srgb, white, transparent)) {
  .ar-restart-surface {
    background: color-mix(in srgb, var(--ar-surface) 86%, transparent);
    -webkit-backdrop-filter: blur(12px) saturate(125%);
    backdrop-filter: blur(12px) saturate(125%);
  }
}
@media (prefers-reduced-transparency: reduce), (forced-colors: active) {
  .ar-restart-surface {
    background: var(--ar-surface);
    -webkit-backdrop-filter: none;
    backdrop-filter: none;
  }
}
@media (prefers-reduced-motion: reduce) {
  .ar-restart-progress { transition: none; }
}
@media (max-width: 600px), (pointer: coarse) {
  .ar-restart-actions button {
    min-height: 44px;
    min-width: 44px;
  }
  .ar-restart-surface[data-auto-resume="pulse-pill"] { min-height: min(44px, var(--ar-card-height)); }
  .ar-restart-surface[data-auto-resume="pulse"] { padding: 8px 10px; }
  .ar-restart-surface { --ar-clock-size: clamp(27px, 7vw, 34px); }
}
`

export function mountPulseStyles() {
  if (typeof document === 'undefined') return
  const style = document.createElement('style')
  style.textContent = css
  document.head.append(style)
  return () => style.remove()
}
