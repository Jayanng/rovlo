import { useEffect, useState } from 'react'
import { apiBase } from '../api/client.ts'

// Public proof page for one Fiber payment hash. The README links
// every payment hash here. Fiber payments settle inside channels,
// off chain by design, so the CKB explorer never sees them; this
// page reads the stored record and the live recipient status from
// the backend and says plainly what proves what.

// Only what a public proof may show: amount, status, reference,
// time, and how strong the evidence is. The fee, the node name,
// and any backend note or evidence text stay off this page. The
// fee in particular can be the supplier share fee on a settlement
// record, which is private between the shop and its supplier.
interface ProofBody {
  paymentHash: string
  found: boolean
  amountBaseUnits?: string | null
  assetCode?: string | null
  storedStatus?: string | null
  payerStatus?: string | null
  recipientStatus?: string | null
  recipientConfirmed?: boolean
  recordedAt?: string | null
  channelState?: string
  evidence?: string | null
  liveRead?: boolean
}

// The badge follows the strongest evidence actually present in the
// response. recipientConfirmed alone is not used: the API also sets
// it from a stored or recorded Paid and from a ready channel, so it
// cannot tell a live receiving-side read from a record. A live
// recipient claim needs recipientStatus itself; a channel names its
// own state; anything else is labelled recorded or stored.
function proofBadge(proof: ProofBody): { label: string; strong: boolean } {
  if (proof.channelState) {
    return proof.channelState === 'ChannelReady'
      ? { label: '✓ Channel ready. Checked live', strong: true }
      : { label: `Channel ${proof.channelState}. Checked live`, strong: false }
  }
  if (proof.recipientStatus === 'Paid') {
    return { label: '✓ Payment confirmed. Receiving side checked live', strong: true }
  }
  if (proof.recipientStatus) {
    return { label: `Receiving side: ${proof.recipientStatus}. Checked live`, strong: false }
  }
  if (proof.evidence) {
    return {
      label: proof.storedStatus
        ? `Recorded as ${proof.storedStatus}. No live receiving side check`
        : 'Recorded evidence. No live receiving side check',
      strong: false,
    }
  }
  if (proof.storedStatus) {
    return { label: `Recorded as ${proof.storedStatus}. No live receiving side check`, strong: false }
  }
  return { label: 'Recorded evidence. No live receiving side check', strong: false }
}

function units(base: string | null | undefined): string | null {
  if (base == null) return null
  const value = BigInt(base)
  const whole = value / 100_000_000n
  const frac = (value % 100_000_000n).toString().padStart(8, '0').replace(/0+$/, '')
  return frac ? `${whole}.${frac}` : `${whole}`
}

export function ProofPage({ paymentHash }: { paymentHash: string }) {
  const [proof, setProof] = useState<ProofBody | null>(null)
  const [state, setState] = useState<'loading' | 'found' | 'missing' | 'error'>('loading')

  useEffect(() => {
    let live = true
    setState('loading')
    fetch(`${apiBase()}/proof/${paymentHash}`)
      .then(async (res) => {
        if (!live) return
        if (res.status === 404) {
          setState('missing')
          return
        }
        if (!res.ok) throw new Error('proof read failed')
        setProof((await res.json()) as ProofBody)
        setState('found')
      })
      .catch(() => {
        if (live) setState('error')
      })
    return () => {
      live = false
    }
  }, [paymentHash])

  const amount = units(proof?.amountBaseUnits)
  const badge = proof ? proofBadge(proof) : null
  const [copied, setCopied] = useState(false)
  const shortReference =
    paymentHash.length > 18 ? `${paymentHash.slice(0, 10)}…${paymentHash.slice(-6)}` : paymentHash

  async function copyReference() {
    try {
      await navigator.clipboard.writeText(paymentHash)
      setCopied(true)
    } catch {
      setCopied(false)
    }
  }

  return (
    <main className="resp-proof" style={{ maxWidth: 640, margin: '0 auto', padding: '32px 20px 64px' }}>
      <a className="backlink" href="#/">
        ← Back to rovlo
      </a>
      <h1 style={{ fontSize: 34, fontWeight: 900, margin: '18px 0 6px' }}>Payment proof</h1>
      <p style={{ color: '#55555f', lineHeight: 1.6, margin: 0 }}>
        The badge names the strongest evidence this page could read: the receiving side checked live, a
        recorded status, or a channel state checked live.
      </p>

      <section
        style={{
          background: '#fff',
          border: '1px solid #e4e4e8',
          borderRadius: 20,
          padding: 22,
          marginTop: 24,
        }}
      >
        <p style={{ margin: 0, fontSize: 12, fontWeight: 800, letterSpacing: 1, color: '#7c3aed' }}>
          FIBER PAYMENT
        </p>
        <p style={{ color: '#55555f', fontSize: 13, margin: '10px 0 0' }}>Reference</p>
        <p
          style={{
            fontFamily: 'ui-monospace, monospace',
            fontSize: 13,
            wordBreak: 'break-all',
            margin: '2px 0 0',
          }}
        >
          {shortReference}{' '}
          <button type="button" className="linkbtn" onClick={() => void copyReference()}>
            {copied ? 'Copied' : 'Copy reference'}
          </button>
        </p>

        {state === 'loading' && <p role="status">Reading the live record…</p>}
        {state === 'missing' && (
          <p role="alert" style={{ lineHeight: 1.6 }}>
            No Rovlo payment or channel carries that hash. Check the hash and try again.
          </p>
        )}
        {state === 'error' && (
          <p role="alert" style={{ lineHeight: 1.6 }}>
            The proof could not be read just now. Try again in a minute.
          </p>
        )}

        {state === 'found' && proof && (
          <>
            <div
              style={{
                display: 'inline-block',
                marginTop: 16,
                padding: '6px 14px',
                borderRadius: 999,
                fontWeight: 800,
                background: badge?.strong ? '#c6f24e' : '#f0f0f3',
                color: '#101014',
              }}
            >
              {badge?.label}
            </div>
            <dl style={{ margin: '20px 0 0', display: 'grid', gap: 12 }}>
              {amount && (
                <div>
                  <dt style={{ color: '#55555f', fontSize: 13 }}>Amount</dt>
                  <dd style={{ margin: 0, fontWeight: 800, fontSize: 20 }}>
                    {amount} {proof.assetCode ?? ''}
                  </dd>
                </div>
              )}
              {proof.recipientStatus && (
                <div>
                  <dt style={{ color: '#55555f', fontSize: 13 }}>Receiving side</dt>
                  <dd style={{ margin: 0, fontWeight: 700 }}>{proof.recipientStatus} · Checked live</dd>
                </div>
              )}
              {proof.payerStatus && (
                <div>
                  <dt style={{ color: '#55555f', fontSize: 13 }}>Payer side</dt>
                  <dd style={{ margin: 0, fontWeight: 700 }}>{proof.payerStatus} · Checked live</dd>
                </div>
              )}
              {proof.storedStatus && (
                <div>
                  <dt style={{ color: '#55555f', fontSize: 13 }}>
                    Recorded status
                  </dt>
                  <dd style={{ margin: 0, fontWeight: 700 }}>{proof.storedStatus}</dd>
                </div>
              )}
              {proof.recordedAt && (
                <div>
                  <dt style={{ color: '#55555f', fontSize: 13 }}>When</dt>
                  <dd style={{ margin: 0, fontWeight: 700 }}>{proof.recordedAt}</dd>
                </div>
              )}
            </dl>
            {proof.evidence && (
              <p style={{ lineHeight: 1.6, margin: '20px 0 0' }}>
                <strong>Recorded evidence.</strong> This status comes from the record of the payment.
                {proof.recipientStatus
                  ? ' The receiving side also answers live above.'
                  : ' It is not a live check of the receiving side.'}
              </p>
            )}
          </>
        )}
      </section>

      <p style={{ color: '#55555f', lineHeight: 1.6, marginTop: 20 }}>
        On-chain transactions, like channel funding, open in the CKB testnet explorer from the README.
        Payments inside channels are shown here with the evidence named: payment confirmed only where
        the receiving side still answers live, recorded evidence labelled recorded, and channel state
        checked live.
      </p>
    </main>
  )
}
