import { useState } from 'react'

// References are shown shortened with copy on tap. Long numbers
// are never the headline. A missing reference renders nothing.
export function ShortHash({ value, label }: { value: string | null; label?: string }) {
  const [copied, setCopied] = useState(false)
  if (value === null || value === undefined || value === '') {
    return null
  }
  const hash = value
  const short = hash.length > 16 ? `${hash.slice(0, 10)}…${hash.slice(-6)}` : hash

  async function copy() {
    try {
      await navigator.clipboard.writeText(hash)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 2000)
    } catch {
      // Copy is a convenience; the shortened reference stays visible.
    }
  }

  return (
    <button
      type="button"
      className="quiet copy-hash"
      onClick={() => void copy()}
      aria-label={`${label ?? 'Reference'} ${short}. Tap to copy the full reference.`}
    >
      <code>{short}</code>
      {copied ? ' copied' : ''}
    </button>
  )
}
