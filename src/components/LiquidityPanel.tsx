import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ChannelInfo } from 'fiber-lsp-sdk'
import { client, newIdempotencyKey, ServiceError } from '../api/client'
import type { LiquidityResponse, LiquidityTopUpRecord } from '../api/client'
import { readFundingCellCapacity } from '../api/chain'
import { SheetBackButton, useSheetBehaviour } from './ConfirmSheet'
import './liquidity.css'

// Receiving readiness, live. The figures are the shop's own
// channel, read in this app: room to receive, the balance it
// can send, and the CKB held for receiving costs. A top-up
// request never clears the low state by itself: only a fresh
// channel read with enough room does that.

const RVD = { code: 'RVD', decimals: 8 }
const CKB = { code: 'CKB', decimals: 8 }
const DEFAULT_ALERT_LINE = 2000000000n
const TOP_UP_ASK = 5000000000n

type RetailerRead =
  | { kind: 'loading' }
  | { kind: 'locked' }
  | { kind: 'empty'; detail: string; knownEmpty: boolean }
  | { kind: 'opening'; detail: string }
  | {
      kind: 'ready'
      inbound: bigint
      outbound: bigint
      readyChannels: number
      ckbCapacity: bigint | null
      checkedAt: Date
    }

export interface LiquidityPanelProps {
  // Receiving passes its own channel list and lock state, so the
  // panel never reads the channel twice.
  channels?: ChannelInfo[]
  retailerState?: 'locked' | 'restoring' | 'known'
  onRecheck?: () => Promise<void> | void
  onFund?: () => void
}

function fixed(amount: bigint, asset: { code: string; decimals: number }): string {
  const scale = 10n ** BigInt(asset.decimals)
  const whole = amount / scale
  const rest = amount % scale
  const cents = (rest * 100n) / scale
  const grouped = whole.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',')
  return `${grouped}.${cents.toString().padStart(2, '0')}`
}

function money(amount: bigint, asset: { code: string; decimals: number }): string {
  return `${fixed(amount, asset)} ${asset.code}`
}

function checkedWords(date: Date): string {
  const today = new Date()
  const sameDay =
    date.getFullYear() === today.getFullYear() &&
    date.getMonth() === today.getMonth() &&
    date.getDate() === today.getDate()
  const time = date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
  return sameDay ? `checked today, ${time}` : `checked ${date.toLocaleDateString()}, ${time}`
}

function BoltIcon() {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M13 2 4.5 13.5H11L9.5 22 19 10h-6.5L13 2z" />
    </svg>
  )
}

export function LiquidityPanel({ channels, retailerState, onRecheck, onFund }: LiquidityPanelProps) {
  const [network, setNetwork] = useState<LiquidityResponse | null>(null)
  const [capacity, setCapacity] = useState<bigint | null>(null)
  const [capacityRead, setCapacityRead] = useState(false)
  const [checking, setChecking] = useState(false)
  const [sheetOpen, setSheetOpen] = useState(false)
  const [requested, setRequested] = useState<LiquidityTopUpRecord | null>(null)
  const runRef = useRef(0)

  // Only the shop's own low-room line is read from the service.
  // No other figure from that answer is shown on this page.
  const loadNetwork = useCallback(async () => {
    try {
      const answer = await client.getLiquidity()
      setNetwork(answer)
      return answer
    } catch {
      return null
    }
  }, [])

  useEffect(() => {
    void loadNetwork()
  }, [loadNetwork])

  // Receiving passes its channel list in; the capacity read runs
  // beside it whenever the ready set changes.
  const readyFromProps = useMemo(
    () => (channels ?? []).filter((channel) => channel.ready && !channel.closed),
    [channels],
  )
  const readyKey = readyFromProps
    .map((channel) => `${channel.channelId ?? ''}:${channel.localBalance}:${channel.remoteBalance}`)
    .join('|')
  useEffect(() => {
    if (readyFromProps.length === 0) return
    let live = true
    void readRetailerCapacity(readyFromProps).then((value) => {
      if (!live) return
      setCapacity(value)
      setCapacityRead(true)
    })
    return () => {
      live = false
    }
    // readyKey carries the ready set identity and balances.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [readyKey])

  const retailer: RetailerRead = useMemo(() => {
    if (retailerState === 'locked') return { kind: 'locked' }
    if (retailerState === 'restoring') return { kind: 'loading' }
    if (readyFromProps.length > 0) {
      return {
        kind: 'ready',
        inbound: readyFromProps.reduce((sum, channel) => sum + channel.remoteBalance, 0n),
        outbound: readyFromProps.reduce((sum, channel) => sum + channel.localBalance, 0n),
        readyChannels: readyFromProps.length,
        ckbCapacity: capacityRead ? capacity : null,
        checkedAt: new Date(),
      }
    }
    if ((channels ?? []).length > 0) {
      return {
        kind: 'opening',
        detail:
          'Your channel is opening and is not ready to receive yet. Check again in a short while.',
      }
    }
    return {
      kind: 'empty',
      knownEmpty: true,
      detail:
        'Fund the receiving wallet with CKB for receiving costs and RVD for balance, then open the channel. Sales still complete until then.',
    }
  }, [retailerState, readyFromProps, channels, capacity, capacityRead])

  const alertLine = network ? BigInt(network.retailerAlertLineBaseUnits) : DEFAULT_ALERT_LINE
  const state: 'healthy' | 'low' | 'empty' | 'loading' =
    retailer.kind === 'ready'
      ? retailer.inbound >= alertLine
        ? 'healthy'
        : 'low'
      : retailer.kind === 'loading'
        ? 'loading'
        : 'empty'

  async function checkAgain() {
    if (checking) return
    setChecking(true)
    const run = ++runRef.current
    try {
      await Promise.all([loadNetwork(), Promise.resolve(onRecheck?.())])
      if (readyFromProps.length > 0) {
        const value = await readRetailerCapacity(readyFromProps)
        if (runRef.current === run) {
          setCapacity(value)
          setCapacityRead(true)
        }
      }
    } finally {
      if (runRef.current === run) setChecking(false)
    }
  }

  const inbound = retailer.kind === 'ready' ? retailer.inbound : null
  const outbound = retailer.kind === 'ready' ? retailer.outbound : null
  const channelTotal = inbound !== null && outbound !== null ? inbound + outbound : null
  const barPercent =
    inbound !== null && channelTotal !== null && channelTotal > 0n
      ? Math.min(100, Number((inbound * 10000n) / channelTotal) / 100)
      : 0
  const linePercent =
    channelTotal !== null && channelTotal > 0n
      ? Math.min(100, Number((alertLine * 10000n) / channelTotal) / 100)
      : 0
  const minimumToClear = inbound !== null && inbound < alertLine ? alertLine - inbound : 0n
  const askAmount = minimumToClear > TOP_UP_ASK ? minimumToClear : TOP_UP_ASK

  const chip =
    state === 'healthy'
      ? { label: 'Ready', cls: 'ok' }
      : state === 'low'
        ? { label: 'Receiving is low', cls: 'warn' }
          : state === 'loading'
            ? { label: 'Checking', cls: 'mut' }
            : retailer.kind === 'locked'
              ? { label: 'Locked', cls: 'mut' }
              : { label: 'No channel yet', cls: 'mut' }

  return (
    <article className="liq" aria-label="Ready to receive sales">
      <div className="liq-head">
        <h2>
          <BoltIcon /> Ready to receive sales
        </h2>
        <div className="liq-chips">
          <span className={`liq-chip ${chip.cls}`}>{chip.label}</span>
        </div>
      </div>
      <p className="liq-sub">Your channel can receive the next sale.</p>
      <p className="liq-checked">
        {retailer.kind === 'ready'
          ? `Your channel · ${checkedWords(retailer.checkedAt)}.`
          : retailer.kind === 'locked'
            ? 'Your keys are locked.'
            : 'Your figures read once your channel answers.'}
      </p>

      {state === 'healthy' && inbound !== null && (
        <div className="liq-banner ok" role="status">
          <span className="dot" aria-hidden="true">✓</span>
          <div>
            <b>Room to receive. {money(inbound, RVD)}</b> can still land here. Nothing needs topping up.
          </div>
        </div>
      )}
      {state === 'low' && inbound !== null && (
        <div className="liq-banner warn" role="alert">
          <span className="dot" aria-hidden="true">!</span>
          <div>
            <b>Receiving is low, top up soon.</b> Room to receive is {money(inbound, RVD)}. Sales still
            complete. A supplier share bigger than the room left waits to settle instead of failing.
            {requested && (
              <>
                {' '}
                Top-up requested {checkedWords(new Date(requested.createdAt))}. Rovlo adds it, and this stays
                until a fresh check shows enough room.
              </>
            )}
          </div>
        </div>
      )}
      {state === 'empty' && (
        <div className="liq-banner warn" role="status">
          <span className="dot" aria-hidden="true">i</span>
          <div>
            <b>{retailer.kind === 'locked' ? 'Your keys are locked.' : 'No channel open yet.'}</b>{' '}
            {retailer.kind === 'locked'
              ? 'Unlock below to read your channel.'
              : retailer.kind === 'empty' || retailer.kind === 'opening'
                ? retailer.detail
                : ''}
          </div>
        </div>
      )}
      {state === 'loading' && (
        <div className="liq-banner mut" role="status">
          <span className="dot" aria-hidden="true">…</span>
          <div>Reading your channel…</div>
        </div>
      )}

      {(inbound !== null || (state === 'empty' && retailer.kind === 'empty' && retailer.knownEmpty)) && (
        <div className="liq-grid">
          <div className="liq-tile">
            <div className="lab">Room to receive</div>
            <div className="val">
              {fixed(inbound ?? 0n, RVD)} <small>RVD</small>
            </div>
            <p>Room for the next sale to land.</p>
          </div>
          <div className="liq-tile">
            <div className="lab">You can send</div>
            <div className="val">
              {fixed(outbound ?? 0n, RVD)} <small>RVD</small>
            </div>
            <p>Balance you can send. Debt stays counted in RVD.</p>
          </div>
          {retailer.kind === 'ready' && retailer.ckbCapacity !== null && (
            <div className="liq-tile">
              <div className="lab">CKB costs</div>
              <div className="val">
                {fixed(retailer.ckbCapacity, CKB)} <small>CKB</small>
              </div>
              <p>CKB for receiving costs, never converted from RVD.</p>
            </div>
          )}
          {retailer.kind === 'ready' && (
            <div className="liq-tile">
              <div className="lab">Channel</div>
              <div className="val word">Ready</div>
              <p>Your channel can receive the next sale.</p>
            </div>
          )}
        </div>
      )}

      {inbound !== null && channelTotal !== null && channelTotal > 0n && (
        <>
          <div className="liq-bar" aria-hidden="true">
            <div className={`fill${state === 'low' ? ' low' : ''}`} style={{ width: `${barPercent}%` }} />
            <div className="line" style={{ left: `${linePercent}%` }} />
          </div>
          <div className="liq-bar-labels">
            <span>Room to receive {money(inbound, RVD)}</span>
            <span>Channel {money(channelTotal, RVD)}</span>
          </div>
        </>
      )}

      <div className="liq-actions">
        {state === 'low' && (
          <button type="button" className="liq-btn lime" onClick={() => setSheetOpen(true)}>
            <BoltIcon /> Request top-up
          </button>
        )}
        {state === 'empty' && onFund && retailer.kind !== 'locked' && (
          <button type="button" className="liq-btn lime" onClick={onFund}>
            Fund channel
          </button>
        )}
        {state === 'low' && onFund && (
          <button type="button" className="liq-btn" onClick={onFund}>
            Fund channel
          </button>
        )}
        <button type="button" className="liq-btn" disabled={checking} onClick={() => void checkAgain()}>
          {checking ? 'Checking…' : 'Check again'}
        </button>
      </div>

      {sheetOpen && inbound !== null && (
        <TopUpSheet
          inbound={inbound}
          alertLine={alertLine}
          askAmount={askAmount}
          onClose={() => setSheetOpen(false)}
          onRecorded={(record) => setRequested(record)}
        />
      )}
    </article>
  )
}

async function readRetailerCapacity(ready: ChannelInfo[]): Promise<bigint | null> {
  let total = 0n
  for (const channel of ready) {
    const outpoint = channel.raw?.channel_outpoint
    if (typeof outpoint !== 'string') return null
    const capacity = await readFundingCellCapacity(outpoint)
    if (capacity === null) return null
    total += capacity
  }
  return total
}

function TopUpSheet({
  inbound,
  alertLine,
  askAmount,
  onClose,
  onRecorded,
}: {
  inbound: bigint
  alertLine: bigint
  askAmount: bigint
  onClose: () => void
  onRecorded: (record: LiquidityTopUpRecord) => void
}) {
  const [busy, setBusy] = useState(false)
  const sheetRef = useSheetBehaviour(() => {
    if (!busy) onClose()
  })
  const [error, setError] = useState<string | null>(null)
  const [record, setRecord] = useState<LiquidityTopUpRecord | null>(null)
  const idempotencyKey = useRef(newIdempotencyKey())

  async function send() {
    if (busy || record) return
    setBusy(true)
    setError(null)
    try {
      const answer = await client.requestLiquidityTopUp(
        {
          inboundBaseUnits: inbound.toString(),
          alertLineBaseUnits: alertLine.toString(),
          requestedTopUpBaseUnits: askAmount.toString(),
        },
        idempotencyKey.current,
      )
      setRecord(answer)
      onRecorded(answer)
    } catch (caught: unknown) {
      setError(
        caught instanceof ServiceError
          ? caught.message
          : 'The request could not be sent right now. Nothing was recorded. Try again.',
      )
    } finally {
      setBusy(false)
    }
  }

  return (
    <div
      className="overlay on"
      role="dialog"
      aria-modal="true"
      aria-label="Request top-up"
      onClick={(event) => {
        if (!busy && event.target === event.currentTarget) onClose()
      }}
    >
      <div className="sheet" ref={sheetRef}>
        <div className="grab" aria-hidden="true" />
        <div className="sheet-head">
          <SheetBackButton onBack={onClose} disabled={busy} />
          <div style={{ flex: 1, minWidth: 0 }}>
            <h2>Request top-up</h2>
          </div>
          <button type="button" className="xbtn" aria-label="Close" disabled={busy} onClick={onClose}>
            ✕
          </button>
        </div>
        <p className="liq-sub">
          Room to receive comes from the other side of the channel, so Rovlo adds it. You do not send your
          own RVD for this.
        </p>
        <div className="liq-sheet-rows">
          <div className="liq-sheet-row">
            <span>Room to receive now</span>
            <b>{money(inbound, RVD)}</b>
          </div>
          <div className="liq-sheet-row">
            <span>Top-up asked for</span>
            <b>{money(askAmount, RVD)}</b>
          </div>
          <div className="liq-sheet-row">
            <span>Room after, if the full top-up lands</span>
            <b>{money(inbound + askAmount, RVD)}</b>
          </div>
        </div>
        {record ? (
          <div className="liq-banner ok" role="status">
            <span className="dot" aria-hidden="true">✓</span>
            <div>
              <b>Request recorded.</b> Rovlo adds it. Receiving stays low until a fresh check shows enough
              room. Sending the request does not clear it.
            </div>
          </div>
        ) : (
          <p className="liq-sub">
            While you wait, sales still complete. A supplier share bigger than the room left waits to settle
            instead of failing, and settles once the top-up lands.
          </p>
        )}
        {error && (
          <p role="alert" style={{ color: 'var(--red, #b3261e)', fontWeight: 700 }}>
            {error}
          </p>
        )}
        <div className="liq-actions">
          <button type="button" className="liq-btn" disabled={busy} onClick={onClose}>
            {record ? 'Close' : 'Not now'}
          </button>
          {!record && (
            <button type="button" className="liq-btn lime" disabled={busy} onClick={() => void send()}>
              {busy ? 'Sending…' : 'Send the request'}
            </button>
          )}
        </div>
      </div>
    </div>
  )
}
