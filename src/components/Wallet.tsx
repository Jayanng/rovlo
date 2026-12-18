import { useEffect, useState } from 'react'
import { ccc } from '@ckb-ccc/connector-react'
import { client } from '../api/client'
import type { AccountRole } from '../api/client'
import { useSession } from '../api/session'
import { RVD_ASSET } from '../api/assets'
import { QrCode } from './QrCode'
import { SheetBackButton } from './ConfirmSheet'
import { addUdtChangeOutput, completeFeeAbsorbingSmallExcess } from '../api/udtChange'

export function shortAddress(address: string): string {
  return address.length > 18 ? `${address.slice(0, 10)}…${address.slice(-6)}` : address
}

export function useWalletAddress(): string | null {
  const signer = ccc.useSigner()
  const [address, setAddress] = useState<string | null>(null)
  useEffect(() => {
    let live = true
    if (!signer) { setAddress(null); return }
    signer.getRecommendedAddress().then((a) => { if (live) setAddress(a) }).catch(() => { if (live) setAddress(null) })
    return () => { live = false }
  }, [signer])
  return address
}

export function WalletPill() {
  const { open, disconnect, wallet } = ccc.useCcc()
  const address = useWalletAddress()
  if (!address) return <button type="button" className="wallet-pill" onClick={() => open()}>Connect wallet</button>
  return (
    <span className="wallet-pill connected" title={address}>
      <span className="wallet-dot" aria-hidden="true" />
      {wallet?.name ? `${wallet.name} · ` : ''}{shortAddress(address)}
      <button type="button" className="wallet-disconnect" onClick={() => disconnect()} aria-label="Disconnect wallet">×</button>
    </span>
  )
}

// Wallet sign-in folded into the auth screen: connect, sign the
// one-time challenge, the service verifies and returns a session.
// A wallet first seen creates its account on the side chosen on
// the register form, supplier or shop owner; a wallet linked
// from inside an account signs into that account, and its stored
// side never changes from here. Nothing moves funds.
export function WalletSignIn({ mode, accountRole = 'shop' }: { mode: 'signin' | 'create'; accountRole?: AccountRole }) {
  const { open, wallet } = ccc.useCcc()
  const signer = ccc.useSigner()
  const address = useWalletAddress()
  const { signInWithWallet } = useSession()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [shopName, setShopName] = useState('')
  const [detail, setDetail] = useState('')

  async function go() {
    if (!signer || !address) { open(); return }
    setBusy(true); setError(null)
    try {
      const challenge = await client.walletChallenge('signin')
      const sig = await signer.signMessage(challenge.message)
      await signInWithWallet({
        challengeId: challenge.challengeId,
        address,
        walletName: wallet?.name,
        name: shopName.trim() || undefined,
        ...(mode === 'create'
          ? {
              accountRole,
              ...(accountRole === 'supplier' && detail.trim() ? { supplies: detail.trim() } : {}),
              ...(accountRole === 'shop' && detail.trim() ? { shopLocation: detail.trim() } : {}),
            }
          : {}),
        signature: { signature: sig.signature, identity: sig.identity, signType: sig.signType },
      })
    } catch {
      setError('Wallet sign-in did not work. Check your wallet and try again. Signing moves no funds.')
    } finally { setBusy(false) }
  }

  return (
    <div className="wallet-auth">
      <div className="or-row" aria-hidden="true"><span>or</span></div>
      {mode === 'create' && address && (
        <>
          <div className="field">
            <label htmlFor="wallet-shop-name">{accountRole === 'supplier' ? 'Business name' : 'Shop name'}</label>
            <input
              id="wallet-shop-name"
              value={shopName}
              onChange={(e) => setShopName(e.target.value)}
              placeholder={accountRole === 'supplier' ? 'Your supply business' : 'Your shop name'}
            />
          </div>
          <div className="field">
            <label htmlFor="wallet-detail">{accountRole === 'supplier' ? 'What do you supply?' : 'Shop location'}</label>
            <input
              id="wallet-detail"
              value={detail}
              onChange={(e) => setDetail(e.target.value)}
              placeholder={accountRole === 'supplier' ? 'What you supply' : 'Area and city'}
            />
          </div>
        </>
      )}
      <button type="button" className="secondary wallet-auth-btn" disabled={busy} onClick={() => void go()}>
        {busy ? 'Waiting for your wallet…' : address
          ? `${mode === 'create' ? 'Create account' : 'Sign in'} with ${shortAddress(address)}`
          : mode === 'create' ? 'Create account with a wallet' : 'Sign in with a wallet'}
      </button>
      <p className="hint">JoyID is recommended. Other CKB wallets also work. Signing proves the wallet is yours and moves no funds.</p>
      {error && <p role="alert" className="err-msg">{error}</p>}
    </div>
  )
}

export function LinkWalletButton() {
  const { open, wallet } = ccc.useCcc()
  const signer = ccc.useSigner()
  const address = useWalletAddress()
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  async function go() {
    if (!signer || !address) { open(); return }
    setBusy(true); setError(null); setNote(null)
    try {
      const challenge = await client.walletChallenge('link')
      const sig = await signer.signMessage(challenge.message)
      await client.linkWallet({
        challengeId: challenge.challengeId, address, walletName: wallet?.name,
        signature: { signature: sig.signature, identity: sig.identity, signType: sig.signType },
      })
      setNote(`Wallet ${shortAddress(address)} linked. You can sign in with it next time.`)
    } catch {
      setError('Linking did not work. Check your wallet and try again.')
    } finally { setBusy(false) }
  }
  return (
    <div>
      <button type="button" className="secondary" disabled={busy} onClick={() => void go()}>
        {busy ? 'Waiting for your wallet…' : address ? `Link ${shortAddress(address)} to this account` : 'Connect wallet'}
      </button>
      {note && <p role="status">{note}</p>}
      {error && <p role="alert" className="err-msg">{error}</p>}
    </div>
  )
}

function u128Le(amount: bigint): `0x${string}` {
  const bytes = new Uint8Array(16); let rest = amount
  for (let i = 0; i < 16; i += 1) { bytes[i] = Number(rest & 0xffn); rest >>= 8n }
  return `0x${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}` as `0x${string}`
}

// Fund receiving: from the connected wallet in one approval, or
// by sending to the receiving address. Amounts are real testnet
// amounts, chosen by the account owner, never prefilled.
export function FundSheet({ receivingAddress, onClose, onFunded }: {
  receivingAddress: string | null
  onClose: () => void
  onFunded?: () => void
}) {
  const { open } = ccc.useCcc()
  const signer = ccc.useSigner()
  const address = useWalletAddress()
  const [source, setSource] = useState<'wallet' | 'address'>('wallet')
  const [ckb, setCkb] = useState('')
  const [rvd, setRvd] = useState('')
  const hasAmount = Number(ckb || '0') > 0 || Number(rvd || '0') > 0
  const [stage, setStage] = useState<'form' | 'review' | 'pending' | 'done' | 'error'>('form')
  const [txHash, setTxHash] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  async function send() {
    if (!signer || !receivingAddress) return
    setStage('pending'); setError(null)
    try {
      const clientCcc = signer.client
      const { script: lock } = await ccc.Address.fromString(receivingAddress, clientCcc)
      const tx = ccc.Transaction.default()
      // Small excess capacity rides on the change cell where
      // there is one; see completeFeeAbsorbingSmallExcess.
      let absorbIndex = 0
      const ckbAmount = BigInt(Math.round(Number(ckb || '0') * 1e8))
      const rvdAmount = BigInt(Math.round(Number(rvd || '0') * 1e8))
      if (ckbAmount > 0n) tx.addOutput({ lock, capacity: ckbAmount })
      if (rvdAmount > 0n) {
        const type = ccc.Script.from({
          codeHash: RVD_ASSET.udtTypeScript!.codeHash,
          hashType: RVD_ASSET.udtTypeScript!.hashType,
          args: RVD_ASSET.udtTypeScript!.args,
        })
        tx.addOutput({ lock, type, capacity: 100000000000n }, u128Le(rvdAmount))
        await tx.completeInputsByUdt(signer, type)
        const change = await addUdtChangeOutput(tx, signer, type)
        if (change > 0n) absorbIndex = tx.outputs.length - 1
      }
      await tx.completeInputsByCapacity(signer)
      await completeFeeAbsorbingSmallExcess(tx, signer, absorbIndex)
      const hash = await signer.sendTransaction(tx)
      setTxHash(hash); setStage('done'); onFunded?.()
    } catch {
      setError('Funding did not go through. Check your wallet before trying again, so you do not send twice.')
      setStage('error')
    }
  }

  return (
    <div className="sheet-backdrop" role="presentation" onClick={onClose}>
      <div className="sheet" role="dialog" aria-modal="true" aria-label="Fund receiving" onClick={(e) => e.stopPropagation()}>
        <div className="grab" aria-hidden="true" />
        <div className="sheet-head">
          <SheetBackButton
            onBack={() => {
              if (stage === 'review' || stage === 'error') setStage('form')
              else if (source === 'address' && stage === 'form') setSource('wallet')
              else onClose()
            }}
            label={stage === 'review' || stage === 'error' ? 'Back to amounts' : source === 'address' && stage === 'form' ? 'Back to connected wallet' : 'Back to Receiving'}
            disabled={stage === 'pending'}
          />
          <div style={{ flex: 1, minWidth: 0 }}>
            <h2>Fund receiving</h2>
          </div>
          <button type="button" className="xbtn" onClick={onClose} aria-label="Close">✕</button>
        </div>
        {stage === 'done' ? (
          <>
            <p role="status">Funding sent. It shows in the receiving balances once the chain confirms it.</p>
            {txHash && <p className="hint">Transaction {shortAddress(txHash)}</p>}
            <button type="button" onClick={onClose}>Done</button>
          </>
        ) : stage === 'pending' ? (
          <p role="status">Waiting for your wallet approval, then the chain…</p>
        ) : (
          <>
            <div className="seg" role="tablist" aria-label="Funding source">
              <button type="button" role="tab" aria-selected={source === 'wallet'} className={source === 'wallet' ? 'on' : ''} onClick={() => setSource('wallet')}>Connected wallet</button>
              <button type="button" role="tab" aria-selected={source === 'address'} className={source === 'address' ? 'on' : ''} onClick={() => setSource('address')}>Send to address</button>
            </div>
            {source === 'address' ? (
              receivingAddress ? (
                <>
                  <QrCode value={receivingAddress} copyText={receivingAddress} />
                  <p className="addr-box">{receivingAddress}</p>
                  <p className="hint">Testnet CKB comes from the free faucet. RVD is a testnet trial unit with no cash value.</p>
                </>
              ) : <p>Unlock receiving first so your receiving address can be read.</p>
            ) : !address ? (
              <>
                <p>Connect a wallet to fund from it in one approval.</p>
                <button type="button" onClick={() => open()}>Connect wallet</button>
              </>
            ) : stage === 'review' ? (
              <>
                <dl className="kv">
                  <dt>From</dt><dd>{shortAddress(address)}</dd>
                  {receivingAddress && (<><dt>To receiving wallet</dt><dd>{shortAddress(receivingAddress)}</dd></>)}
                  <dt>CKB</dt><dd>{ckb || '0'} CKB (testnet)</dd>
                  <dt>RVD</dt><dd>{rvd || '0'} RVD (testnet trial unit, no cash value)</dd>
                </dl>
                <p className="hint">Your wallet shows the exact fee before you approve. Nothing sends without that approval.</p>
                <div className="sheet-actions">
                  <button type="button" className="secondary" onClick={() => setStage('form')}>Not yet</button>
                  <button type="button" disabled={!receivingAddress} onClick={() => void send()}>Approve in wallet</button>
                </div>
              </>
            ) : (
              <>
                <div className="field"><label htmlFor="fund-ckb">CKB amount</label>
                  <input id="fund-ckb" inputMode="decimal" value={ckb} onChange={(e) => setCkb(e.target.value)} /></div>
                <div className="chips">{['100', '200', '400'].map((v) => <button key={v} type="button" className="chip" onClick={() => setCkb(v)}>{v} CKB</button>)}</div>
                <div className="field"><label htmlFor="fund-rvd">RVD amount</label>
                  <input id="fund-rvd" inputMode="decimal" value={rvd} onChange={(e) => setRvd(e.target.value)} /></div>
                <div className="chips">{['100', '500', '1000'].map((v) => <button key={v} type="button" className="chip" onClick={() => setRvd(v)}>{v} RVD</button>)}</div>
                <p className="hint">CKB covers the cost of receiving payments. RVD is the testnet trial unit sales settle in. Leave either amount blank to send only the other.</p>
                {stage === 'error' && error && <p role="alert" className="err-msg">{error}</p>}
                <button type="button" disabled={!receivingAddress || !hasAmount} onClick={() => setStage('review')}>Review funding</button>
                {receivingAddress && !hasAmount && <p className="hint">Enter an amount first.</p>}
                {!receivingAddress && <p className="hint">Unlock receiving first so your receiving address can be read.</p>}
              </>
            )}
          </>
        )}
      </div>
    </div>
  )
}
