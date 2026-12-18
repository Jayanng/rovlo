// The Hand-off r: one stroke, the leg releases the supplier-share dot.
// Exact accepted geometry. On light surfaces the r and wordmark are
// ink with a purple dot; on ink surfaces they are white with a lime dot.
const INK = '#101014'
const PURPLE = '#7c3aed'
const LIME = '#c6f24e'
const WHITE = '#ffffff'
const MARK_PATH = 'M49 206 L49 112 C49 82 68 64 95 64 C123 64 141 82 141 110 L141 116 L175 150'

export function BrandMark({ dark = false, size = 30 }: { dark?: boolean; size?: number }) {
  return (
    <svg className="brand-mark-svg" width={size} height={(size * 174) / 193} viewBox="33 48 193 174" aria-hidden="true" focusable="false">
      <path d={MARK_PATH} fill="none" stroke={dark ? WHITE : INK} strokeWidth="32" strokeLinecap="round" strokeLinejoin="round" />
      <circle cx="209" cy="184" r="17" fill={dark ? LIME : PURPLE} />
    </svg>
  )
}

export function BrandLockup({ dark = false }: { dark?: boolean }) {
  const colour = dark ? WHITE : INK
  const dot = dark ? LIME : PURPLE
  const s = 160 / 174
  return (
    <svg className="brand-lockup-svg" width="128" height={(128 * 234) / 845.5} viewBox="0 0 845.5 234" role="img" aria-label="rovlo" focusable="false">
      <g transform="translate(32 32)">
        <g transform={`translate(${(-33 * s).toFixed(2)} ${(170 - 222 * s).toFixed(2)}) scale(${s.toFixed(4)})`}>
          <path d={MARK_PATH} fill="none" stroke={colour} strokeWidth="32" strokeLinecap="round" strokeLinejoin="round" />
          <circle cx="209" cy="184" r="17" fill={dot} />
        </g>
        <g transform={`translate(${(193 * s + 36 - 13).toFixed(2)} -30)`} fill="none" stroke={colour} strokeWidth="26" strokeLinecap="round" strokeLinejoin="round">
          <path d="M26 187 L26 93" />
          <path d="M26 118 C26 98 44 93 57 93 C75 93 88 104 88 124 L88 140" />
          <circle cx="178" cy="140" r="47" />
          <path d="M272 93 L322 187 L372 93" />
          <path d="M416 187 L416 43" />
          <circle cx="518" cy="140" r="47" />
        </g>
      </g>
    </svg>
  )
}
