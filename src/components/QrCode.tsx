import { useEffect, useState } from 'react'
import QRCode from 'qrcode'

// A real QR code drawn from the payment request itself, generated
// at 480 pixels or larger and displayed at the requested size (240
// by default), so the modules stay sharp on low-density screens.
// The code carries the payment request only — never a phone number.
// The copy button copies the full payment request, or the text the
// caller passes for copying. The payload is never printed under the
// code. Loading and
// failure are separate states: the failure message never flashes
// during the first draw.
export function QrCode({ value, size = 240, copyText, copyLabel = 'Copy payment request', copiedLabel = 'Copied', alt }: { value: string; size?: number; copyText?: string; copyLabel?: string; copiedLabel?: string; alt?: string }) {
  const [src, setSrc] = useState<string | null>(null)
  const [failed, setFailed] = useState(false)
  const [copied, setCopied] = useState(false)
  // The image is drawn at twice the display size, never below 480
  // pixels, so a screenshot of the rendered element still decodes.
  const drawSize = Math.max(size * 2, 480)
  const shown = copyText ?? value

  useEffect(() => {
    let live = true
    setSrc(null)
    setFailed(false)
    setCopied(false)
    QRCode.toDataURL(value, {
      width: drawSize,
      margin: 2,
      color: { dark: '#14201B', light: '#FFFFFF' },
    })
      .then((url) => {
        if (live) setSrc(url)
      })
      .catch(() => {
        if (live) setFailed(true)
      })
    return () => {
      live = false
    }
  }, [value, size, drawSize])

  async function copy() {
    try {
      await navigator.clipboard.writeText(shown)
      setCopied(true)
    } catch {
      setCopied(false)
    }
  }

  return (
    <div>
      {src !== null ? (
        <img
          className="qr-img"
          src={src}
          width={size}
          height={size}
          alt={alt ?? "Payment request code. Ask the customer to scan it with their wallet."}
        />
      ) : failed ? (
        <p role="alert">The code could not be drawn. Use the copy button below instead.</p>
      ) : (
        <p role="status" aria-live="polite">
          Drawing the payment request code…
        </p>
      )}
      <p>
        <button type="button" className="secondary" onClick={() => void copy()}>
          {copied ? copiedLabel : copyLabel}
        </button>
      </p>
    </div>
  )
}
