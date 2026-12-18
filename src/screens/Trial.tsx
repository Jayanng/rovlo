import { useEffect, useState } from 'react'
import { ccc } from '@ckb-ccc/connector-react'
import '../trial.css'
import { client, explorerTxUrl, loadPublicConfig, ServiceError } from '../api/client'
import type { TrialClaim } from '../api/client'
import { RVD_ASSET, CKB_ASSET } from '../api/assets'
import { TRIAL_CLAIM_UNKNOWN_WORDS } from '../api/paylink'
import { formatMoney } from '../api/money'
import { shortAddress, useWalletAddress } from '../components/Wallet'

// The landing claim is a faucet only. It sends trial RVD and
// testnet CKB to the customer's own wallet and stops there:
// paying happens on the shop pay page, reached by scanning the
// shop QR code and connecting the same wallet there. No sale
// is created or paid from this page.

const CLAIM_KEY = 'rovlo-trial-claim'
const CLAIM_RVD = '10000000000'
const CLAIM_CKB = '17000000000'

function readStoredClaim(): TrialClaim | null {
  try {
    const raw = window.localStorage.getItem(CLAIM_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<TrialClaim>
    if (
      typeof parsed.trialToken === 'string' &&
      typeof parsed.address === 'string' &&
      typeof parsed.nextClaimAt === 'string'
    ) {
      return {
        trialToken: parsed.trialToken,
        address: parsed.address,
        amountRvdBaseUnits: String(parsed.amountRvdBaseUnits ?? CLAIM_RVD),
        amountCkbBaseUnits: String(parsed.amountCkbBaseUnits ?? CLAIM_CKB),
        txHash: typeof parsed.txHash === 'string' ? parsed.txHash : '',
        nextClaimAt: parsed.nextClaimAt,
      }
    }
    return null
  } catch {
    return null
  }
}

function storeClaim(claim: TrialClaim | null) {
  try {
    if (claim === null) window.localStorage.removeItem(CLAIM_KEY)
    else window.localStorage.setItem(CLAIM_KEY, JSON.stringify(claim))
  } catch {
    // A browser that blocks storage still runs the claim for this visit.
  }
}

function countdownText(nextClaimAt: string, now: number): string {
  const ms = Date.parse(nextClaimAt) - now
  if (!Number.isFinite(ms) || ms <= 0) return 'now'
  const minutes = Math.ceil(ms / 60000)
  const hours = Math.floor(minutes / 60)
  const rest = minutes % 60
  if (hours <= 0) return `in ${rest}m`
  return `in ${String(hours).padStart(2, '0')}h ${String(rest).padStart(2, '0')}m`
}

export default function Trial() {
  const { open, wallet } = ccc.useCcc()
  const signer = ccc.useSigner()
  const connectedAddress = useWalletAddress()
  const [pasted, setPasted] = useState('')
  const [claim, setClaim] = useState<TrialClaim | null>(() => readStoredClaim())
  const [claiming, setClaiming] = useState(false)
  const [claimUnknownFor, setClaimUnknownFor] = useState<string | null>(null)
  const [invalid, setInvalid] = useState<string | null>(null)
  const [alreadyNext, setAlreadyNext] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [now, setNow] = useState(() => Date.now())
  const [explorerReady, setExplorerReady] = useState(false)

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30000)
    return () => window.clearInterval(timer)
  }, [])

  useEffect(() => {
    void loadPublicConfig()
      .then(() => setExplorerReady(true))
      .catch(() => setExplorerReady(false))
  }, [])

  async function doClaim() {
    const address = (connectedAddress ?? pasted).trim()
    setError(null)
    setInvalid(null)
    setAlreadyNext(null)
    if (!address) {
      setInvalid('Connect a wallet, or paste a CKB testnet address to claim to.')
      return
    }
    if (!address.startsWith('ckt1')) {
      setInvalid('That does not look like a CKB testnet address. Check it and try again. Nothing was sent.')
      return
    }
    try {
      const clientCcc = signer?.client ?? new ccc.ClientPublicTestnet()
      await ccc.Address.fromString(address, clientCcc)
    } catch {
      setInvalid('That does not look like a CKB testnet address. Check it and try again. Nothing was sent.')
      return
    }
    setClaiming(true)
    try {
      const result = await client.claimTrial(address)
      const stored: TrialClaim = {
        trialToken: result.trialToken,
        address: result.address,
        amountRvdBaseUnits: String(result.amountRvdBaseUnits),
        amountCkbBaseUnits: String(result.amountCkbBaseUnits),
        txHash: result.txHash,
        nextClaimAt: result.nextClaimAt,
      }
      setClaim(stored)
      storeClaim(stored)
    } catch (caught: unknown) {
      if (caught instanceof ServiceError) {
        const details = caught.details ?? {}
        const nextClaimAt =
          typeof details.nextClaimAt === 'string'
            ? details.nextClaimAt
            : caught.retryAfterSeconds !== null
              ? new Date(Date.now() + caught.retryAfterSeconds * 1000).toISOString()
              : null
        const already =
          caught.status === 409 ||
          caught.status === 429 ||
          /already|claimed|cooldown|wait/i.test(`${caught.code} ${caught.message}`)
        if (already && nextClaimAt) {
          setAlreadyNext(nextClaimAt)
        } else if (caught.status === 400 && /address|invalid/i.test(`${caught.code} ${caught.message}`)) {
          setInvalid('That does not look like a CKB testnet address. Check it and try again. Nothing was sent.')
        } else if (caught.status === 503) {
          setError('Claims are not available on this service right now. Nothing was sent.')
        } else if (caught.code === 'service_unreachable') {
          setClaimUnknownFor(address.toLowerCase())
          setError(TRIAL_CLAIM_UNKNOWN_WORDS)
        } else {
          setClaimUnknownFor(address.toLowerCase())
          setError(TRIAL_CLAIM_UNKNOWN_WORDS)
        }
      } else {
        setClaimUnknownFor(address.toLowerCase())
        setError(TRIAL_CLAIM_UNKNOWN_WORDS)
      }
    } finally {
      setClaiming(false)
    }
  }

  const nextClaimText = claim ? countdownText(claim.nextClaimAt, now) : null
  const alreadyText = alreadyNext ? countdownText(alreadyNext, now) : null
  const claimBlocked = alreadyNext !== null && Date.parse(alreadyNext) > now
  const txUrl = claim?.txHash && explorerReady ? explorerTxUrl(claim.txHash) : null
  const claimedHere = claim !== null && Date.parse(claim.nextClaimAt) > now

  return (
    <main className="trial-page">
      <a className="trial-back" href="#/">
        ← Back to rovlo
      </a>

      <h1>Claim trial RVD to your wallet</h1>
      <p className="trial-sub">
        This page only claims. The RVD and testnet CKB go to your own wallet on CKB testnet, and
        nothing is paid from here.
      </p>
      <div className="trial-card trial-center">
        <div className="trial-big">
          100 <small>RVD</small>
        </div>
        <p className="trial-sub">
          Plus 170 testnet CKB for capacity and fees.
          <br />
          Trial unit. No cash value. One claim per wallet every 24 hours.
        </p>
      </div>

      {connectedAddress ? (
        <div className="trial-card">
          <div className="trial-row">
            <span>Connected wallet</span>
            <b title={connectedAddress}>
              {wallet?.name ? `${wallet.name} · ` : ''}
              {shortAddress(connectedAddress)}
            </b>
          </div>
          <p className="trial-note">The claim goes to this wallet. Connecting moves no funds.</p>
        </div>
      ) : (
        <>
          <button type="button" className="trial-btn trial-wide" onClick={() => open()}>
            Connect wallet
          </button>
          <p className="trial-note trial-center">
            JoyID with a passkey is recommended. Rabby works second. Connecting moves no funds.
          </p>
          <div className="trial-card">
            <label htmlFor="trial-address">Or paste a CKB testnet address</label>
            <input
              id="trial-address"
              value={pasted}
              onChange={(event) => setPasted(event.target.value)}
              placeholder="Paste your CKB testnet address"
              autoComplete="off"
              spellCheck={false}
            />
            <p className="trial-note">
              Pasting an address can receive the claim. To pay a shop afterwards, connect that
              same wallet on the shop pay page so you can sign.
            </p>
          </div>
        </>
      )}

      <div className="trial-card">
        <div className="trial-step">
          <div className="trial-num">1</div>
          <div>
            <b>Claim here</b>
            <span>100 RVD and 170 testnet CKB land in your wallet.</span>
          </div>
        </div>
        <div className="trial-step">
          <div className="trial-num">2</div>
          <div>
            <b>Scan the shop QR code</b>
            <span>The shop sets the amount. The pay page shows that exact amount.</span>
          </div>
        </div>
        <div className="trial-step">
          <div className="trial-num">3</div>
          <div>
            <b>Connect the same wallet there</b>
            <span>Use the claimed balance, make it ready to pay, and pay the shop.</span>
          </div>
        </div>
      </div>

      {claiming && (
        <div className="trial-card" role="status">
          <span className="trial-pill">SENDING</span>
          <p className="trial-sub trial-spaced">
            Claim sent. Waiting for CKB testnet to confirm. Do not claim again, this one is
            already on its way.
          </p>
        </div>
      )}
      {alreadyNext && claimBlocked && (
        <div className="trial-card" role="status">
          <span className="trial-pill">ALREADY CLAIMED</span>
          <div className="trial-row trial-spaced">
            <span>This wallet claimed today</span>
            <b>next claim {alreadyText}</b>
          </div>
          <p className="trial-note">
            The RVD is in your wallet either way. Scan the shop QR code and connect this same
            wallet on the pay page to use it.
          </p>
        </div>
      )}
      {invalid && (
        <div className="trial-err" role="alert">
          <span className="trial-pill">ADDRESS NOT VALID</span>
          <p>{invalid}</p>
        </div>
      )}
      {error && (
        <div className="trial-err" role="alert">
          {error}
        </div>
      )}
      {!claimedHere && (
        <button
          type="button"
          className="trial-btn trial-wide"
          disabled={claiming || claimBlocked || claimUnknownFor === (connectedAddress ?? pasted).trim().toLowerCase()}
          onClick={() => void doClaim()}
        >
          {claiming ? 'Sending your claim…' : 'Claim 100 RVD and 170 CKB to my wallet'}
        </button>
      )}

      {claim && (
        <>
          <div className="trial-card trial-center trial-top">
            <div className="trial-tick" aria-hidden="true">
              ✓
            </div>
            <h2 className="trial-h1-tight">Claim sent to your wallet</h2>
            <p className="trial-sub">
              Scan the shop QR code, then connect this same wallet on the pay page. Your claimed
              balance is used there to make it ready and pay the shop amount.
            </p>
          </div>
          <div className="trial-card">
            <div className="trial-row">
              <span>Claimed to</span>
              <b title={claim.address}>{shortAddress(claim.address)}</b>
            </div>
            <div className="trial-row">
              <span>Your wallet RVD</span>
              <b>{formatMoney(claim.amountRvdBaseUnits, RVD_ASSET)}</b>
            </div>
            {BigInt(claim.amountCkbBaseUnits || '0') > 0n && (
              <div className="trial-row">
                <span>Testnet CKB sent with it</span>
                <b>{formatMoney(claim.amountCkbBaseUnits, CKB_ASSET)}</b>
              </div>
            )}
            <div className="trial-row">
              <span>Next claim</span>
              <b>{nextClaimText}</b>
            </div>
            {claim.txHash && (
              <div className="trial-row">
                <span>Claim transaction</span>
                {txUrl ? (
                  <a className="trial-hash" href={txUrl} target="_blank" rel="noreferrer">
                    {claim.txHash}
                  </a>
                ) : (
                  <b className="trial-hash">{claim.txHash}</b>
                )}
              </div>
            )}
          </div>
          {nextClaimText === 'now' && (
            <button
              type="button"
              className="trial-ghost"
              onClick={() => {
                setAlreadyNext(null)
                setClaim(null)
                storeClaim(null)
              }}
            >
              Claim again
            </button>
          )}
        </>
      )}
    </main>
  )
}
