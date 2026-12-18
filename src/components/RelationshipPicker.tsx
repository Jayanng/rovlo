import { useEffect, useState } from 'react'
import { client } from '../api/client'
import type { RelationshipView } from '../api/client'
import { usePolling } from '../api/useLive'
import { useSession } from '../api/session'
import { pointers } from '../api/store'
import { shortDateTime } from '../api/dates'
import { RELATIONSHIP_STATUS_TEXT } from '../types'

// The partner this screen reads. The app keeps the last one used
// on this device; the record itself is always re-read.
export function useRelationshipPointer(): [string | null, (id: string | null) => void] {
  const [id, setId] = useState<string | null>(() => pointers.getRelationshipId())
  return [
    id,
    (next: string | null) => {
      pointers.setRelationshipId(next)
      setId(next)
    },
  ]
}

function sideOf(item: RelationshipView, merchantId: string | undefined): 'supplier' | 'retailer' | null {
  if (merchantId === undefined) return null
  if (merchantId === item.supplierId) return 'supplier'
  if (merchantId === item.retailerId) return 'retailer'
  return null
}

// The other side, by name where the record carries one.
function partnerName(item: RelationshipView, merchantId: string | undefined): string {
  const side = sideOf(item, merchantId)
  if (side === 'retailer') return item.supplierName ?? 'Your supplier'
  if (side === 'supplier') return item.retailerName ?? 'Your shop'
  return item.supplierName ?? item.retailerName ?? 'Your partner'
}

// The partner a screen opens on its own: an Active one first, then
// the newest. With one partner there is nothing to choose.
function preferred(items: RelationshipView[]): RelationshipView | null {
  if (items.length === 0) return null
  const sorted = [...items].sort((a, b) => {
    const activeRank = (item: RelationshipView) => (item.status === 'Active' ? 0 : 1)
    if (activeRank(a) !== activeRank(b)) return activeRank(a) - activeRank(b)
    return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
  })
  return sorted[0]
}

export function RelationshipPicker({
  value,
  onChange,
  viewpoint,
  emptyState,
}: {
  value: string | null
  onChange: (id: string | null) => void
  // A screen with its own zero-partner layout passes it here, and
  // that layout is the whole empty state. Nothing is added under it.
  emptyState?: React.ReactNode
  // Whose side this screen speaks from, so the empty state never
  // mixes the two: a supplier invites shops, a shop enters a
  // supplier invite code. Screens may name it; when they do not,
  // it comes from the account side, never a shop default, so a
  // supplier route can never fall back to shop wording.
  viewpoint?: 'retailer' | 'supplier'
}) {
  const [accepting, setAccepting] = useState(false)
  const [acceptError, setAcceptError] = useState<string | null>(null)
  const { merchant } = useSession()
  const viewpointSide = viewpoint ?? (merchant?.accountRole === 'supplier' ? 'supplier' : 'retailer')
  // Poll while visible, so a shop accepting an invite, or a
  // supplier record arriving, appears here without a refresh.
  const listLive = usePolling<RelationshipView[]>(
    () => (merchant ? client.listRelationships() : Promise.resolve([])),
    true,
    5000,
    [merchant?.id],
  )
  const items = listLive.status === 'ready' ? (listLive.data ?? []) : null
  const selected = items !== null && value !== null ? (items.find((item) => item.id === value) ?? null) : null

  // Open the preferred partner when none is open, and clear a
  // stored pointer that is not in this account's list.
  useEffect(() => {
    if (items === null) return
    if (value !== null && items.some((item) => item.id === value)) return
    const next = preferred(items)
    if (next !== null) onChange(next.id)
    else if (value !== null) onChange(null)
  }, [items, value, onChange])

  if (items !== null && items.length === 0) {
    if (emptyState !== undefined) return <>{emptyState}</>
    return (
      <div className="card">
        <div className="empty">
          <div className="ring" aria-hidden="true">◎</div>
          {viewpointSide === 'supplier' ? (
            <>
              <h3>No shops yet</h3>
              <p>
                Invite a shop first. Set your terms, generate one code and link, and once the shop accepts,
                their shop appears here with what they still owe.
              </p>
              <p style={{ marginTop: 20 }}>
                <a className="btn-primary" href="#/supplier/invite">
                  Invite a shop
                </a>
              </p>
            </>
          ) : (
            <>
              <h3>No supplier yet</h3>
              <p>
                Enter the invite code your supplier sent you, review their terms, and accept to start trading
                on credit.
              </p>
              <p style={{ marginTop: 20 }}>
                <a className="btn-primary" href="#/retailer/relationships">
                  Enter supplier invite code
                </a>
              </p>
            </>
          )}
        </div>
      </div>
    )
  }

  if (listLive.status === 'error' && value === null) {
    return (
      <div className="card">
        <h3>Your partners could not be loaded</h3>
        <p>Your records are safe. Check your connection and try again.</p>
        <p>
          <button type="button" onClick={() => listLive.reload()}>
            Try again
          </button>
        </p>
      </div>
    )
  }

  if (value === null) {
    return <p className="hint">Loading your partners…</p>
  }

  const side = selected ? sideOf(selected, merchant?.id) : null
  const canAccept = selected !== null && selected.status === 'Invited' && side === 'retailer'
  const hasChoice = items !== null && items.length > 1

  // One partner and nothing waiting: the page already knows who
  // this is, so no card is shown.
  if (!hasChoice && !canAccept && listLive.status !== 'error') return null

  return (
    <div className="card resp-picker" style={{ padding: '16px 20px' }}>
      {selected && (
        <p style={{ margin: 0 }}>
          <strong>{partnerName(selected, merchant?.id)}</strong>
          {` · ${RELATIONSHIP_STATUS_TEXT[selected.status]}`}
          {selected.lastSaleAt ? ` · last sale ${shortDateTime(selected.lastSaleAt)}` : ''}
        </p>
      )}
      {canAccept && (
        <>
          <p className="hint" style={{ marginTop: 10 }}>
            Your supplier invited you to trade on these terms. Review the terms on Partners first, then accept
            to start using this partnership for sales and repayments.
          </p>
          <p>
            <button
              type="button"
              disabled={accepting}
              onClick={() => {
                setAccepting(true)
                setAcceptError(null)
                void client
                  .acceptRelationship(value)
                  .then(() => listLive.reload())
                  .catch(() => setAcceptError('That invite could not be accepted. Try again.'))
                  .finally(() => setAccepting(false))
              }}
            >
              {accepting ? 'Accepting…' : 'Accept invite'}
            </button>{' '}
            <a className="btn-secondary" href="#/retailer/relationships">
              Review terms
            </a>
          </p>
          {acceptError && <p role="alert">{acceptError}</p>}
        </>
      )}
      {hasChoice && (
        <div className="field" style={{ marginTop: 12 }}>
          <label htmlFor="partner-pick">Switch partner</label>
          <select
            id="partner-pick"
            value={value}
            onChange={(event) => {
              if (event.target.value) onChange(event.target.value)
            }}
          >
            {items.map((item) => (
              <option key={item.id} value={item.id}>
                {partnerName(item, merchant?.id)} · {RELATIONSHIP_STATUS_TEXT[item.status]}
                {item.lastSaleAt ? ` · last sale ${shortDateTime(item.lastSaleAt)}` : ' · no sales yet'}
              </option>
            ))}
          </select>
        </div>
      )}
      {listLive.status === 'error' && (
        <p className="hint" style={{ marginTop: 10 }}>
          Your partner list could not be refreshed.{' '}
          <button type="button" className="quiet" onClick={() => listLive.reload()}>
            Try again
          </button>
        </p>
      )}
    </div>
  )
}
