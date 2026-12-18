import { useEffect, useRef, useState } from 'react'
import './shell1to1.css'
import type { FormEvent } from 'react'
import RetailerHome from './screens/RetailerHome'
import Relationships from './screens/Relationships'
import Advances from './screens/Advances'
import NewSale from './screens/NewSale'
import Receiving from './screens/Receiving'
import Obligations from './screens/Obligations'
import LargeSettlement from './screens/LargeSettlement'
import HoldInvoice from './screens/HoldInvoice'
import Receipts from './screens/Receipts'
import SupplierView from './screens/SupplierView'
import { SupplierCredit, SupplierHome, SupplierShares, SupplierShops } from './screens/SupplierScreens'
import { JoinPage, SupplierInvitePage } from './screens/Invites'
import Checkout from './screens/Checkout'
import Integrations from './screens/Integrations'
import Landing from './screens/Landing'
import Trial from './screens/Trial'
import CustomerPay from './screens/CustomerPay'
import { ProofPage } from './screens/Proof'
import { AuditTrail, BackupRestore, Disputes, DisputeThread, Help, ObligationDetailScreen, Settings } from './screens/InnerScreens'
import { AccountForm } from './components/AccountForm'
import { WalletPill } from './components/Wallet'
import QRCode from 'qrcode'
import { BrandLockup } from './components/Brand'
import { useRole, roleCanManageTills } from './api/roles'
import { SessionProvider, useSession } from './api/session'
import { client, loadPublicConfig } from './api/client'
import type { MerchantProfile } from './api/client'
import { useLive } from './api/useLive'
import { LiveView } from './components/LiveView'
import { reopenGettingStarted } from './components/GettingStarted'
import { ConfirmSheet, SheetBackButton, useSheetBehaviour } from './components/ConfirmSheet'
import { EmptyState, ToastHost, showToast } from './components/StateViews'
import { pointers } from './api/store'
import { PayAssetChoice } from './components/BalancePay'
import { hasStoragePassword } from './api/lsp'

// Shop menu, in order: New sale first, then the plain page names.
// Extra pages sit in the account menu, each named plainly once.
const SHOP_PAGES = [
  { path: '/retailer', label: 'Home', icon: 'home', title: 'Home' },
  { path: '/retailer/relationships', label: 'Partners', icon: 'users', title: 'Partners' },
  { path: '/account', label: 'Tills', icon: 'qr', title: 'Tills' },
  { path: '/retailer/receipts', label: 'Sales', icon: 'receipt', title: 'Sales' },
  { path: '/retailer/receiving', label: 'Receiving', icon: 'inbox', title: 'Receiving' },
  { path: '/retailer/obligations', label: 'What you owe', icon: 'receipt', title: 'What you owe' },
  { path: '/retailer/audit', label: 'Audit', icon: 'shield', title: 'Audit' },
  { path: '/settings', label: 'Settings', icon: 'gear', title: 'Settings' },
] as const

// Supplier interface: no tills, no sales recording. Shops, shares
// received, and credit standing replace the shop pages.
const SUPPLIER_PAGES = [
  { path: '/retailer', label: 'Home', icon: 'home', title: 'Home' },
  { path: '/supplier/shops', label: 'Shops', icon: 'users', title: 'Shops you supply' },
  { path: '/supplier/shares', label: 'Shares', icon: 'inbox', title: 'Shares received' },
  { path: '/supplier/credit', label: 'Credit', icon: 'shield', title: 'Credit and trust' },
  { path: '/retailer/audit', label: 'Audit', icon: 'shield', title: 'Audit' },
  { path: '/settings', label: 'Settings', icon: 'gear', title: 'Settings' },
] as const

const EXTRA_ROUTES = [
  { path: '/retailer/large-settlement', label: 'Pay a big amount', icon: 'split' },
  { path: '/retailer/hold-invoice', label: 'Held payment', icon: 'lock' },
  { path: '/retailer/advances', label: 'Advances', icon: 'box' },
  { path: '/retailer/disputes', label: 'Disputes', icon: 'split' },
  { path: '/checkout', label: 'Sale screen', icon: 'qr' },
  { path: '/retailer/integrations', label: 'Connections', icon: 'gear' },
  { path: '/retailer/backup', label: 'Backup', icon: 'copy' },
  { path: '/help', label: 'Help', icon: 'bell' },
] as const

const SUPPLIER_EXTRA_ROUTES = [
  { path: '/retailer/advances', label: 'Advances', icon: 'box' },
  { path: '/retailer/hold-invoice', label: 'Held payment', icon: 'lock' },
  { path: '/retailer/obligations', label: 'Owed to you', icon: 'receipt' },
  { path: '/retailer/disputes', label: 'Disputes', icon: 'split' },
  { path: '/supplier', label: 'Shop detail', icon: 'eye' },
  { path: '/retailer/integrations', label: 'Connections', icon: 'gear' },
  { path: '/retailer/backup', label: 'Backup', icon: 'copy' },
  { path: '/help', label: 'Help', icon: 'bell' },
] as const

const PAGE_TITLES: Record<string, string> = {
  ...Object.fromEntries(SHOP_PAGES.map((page) => [page.path, page.title])),
  ...Object.fromEntries(SUPPLIER_PAGES.map((page) => [page.path, page.title])),
  ...Object.fromEntries(EXTRA_ROUTES.map((route) => [route.path, route.label])),
  ...Object.fromEntries(SUPPLIER_EXTRA_ROUTES.map((route) => [route.path, route.label])),
  '/retailer/sale': 'New sale',
  '/retailer/disputes/detail': 'Disputes',
  '/retailer/obligations/detail': 'What you owe',
  '/supplier/invite': 'Invite a shop',
}

// Approved design icon paths, stroke style.
const ICON_PATHS: Record<string, React.ReactNode> = {
  home: <path d="M4 11l8-7 8 7v9a1 1 0 0 1-1 1h-5v-6h-4v6H5a1 1 0 0 1-1-1z" />,
  users: (
    <>
      <circle cx="9" cy="8" r="3.5" />
      <path d="M3 20c0-3.3 2.7-5.5 6-5.5s6 2.2 6 5.5" />
      <path d="M16 5.2a3.5 3.5 0 0 1 0 6.3M18.5 14.9c1.7.8 2.5 2.4 2.5 5.1" />
    </>
  ),
  qr: (
    <>
      <rect x="4" y="4" width="6" height="6" rx="1" />
      <rect x="14" y="4" width="6" height="6" rx="1" />
      <rect x="4" y="14" width="6" height="6" rx="1" />
      <path d="M14 14h3v3h-3zM20 14v.01M14 20v.01M17 20h3v-3" />
    </>
  ),
  receipt: (
    <>
      <path d="M6 3h12v18l-2-1.6L14 21l-2-1.6L10 21l-2-1.6L6 21z" />
      <path d="M9 8h6M9 12h6" />
    </>
  ),
  inbox: (
    <>
      <path d="M4 13l2.5-8h11L20 13v6a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1z" />
      <path d="M4 13h5l1.5 2.5h3L15 13h5" />
    </>
  ),
  shield: (
    <>
      <path d="M12 3l7 3v6c0 4.5-3 7.5-7 9-4-1.5-7-4.5-7-9V6z" />
      <path d="M9 12l2 2 4-4.5" />
    </>
  ),
  gear: (
    <>
      <circle cx="12" cy="12" r="3.2" />
      <path d="M12 2.8v3M12 18.2v3M2.8 12h3M18.2 12h3M5.5 5.5l2.1 2.1M16.4 16.4l2.1 2.1M18.5 5.5l-2.1 2.1M7.6 16.4l-2.1 2.1" />
    </>
  ),
  split: (
    <>
      <circle cx="6" cy="6" r="3" />
      <circle cx="6" cy="18" r="3" />
      <circle cx="18" cy="12" r="3" />
      <path d="M8.5 7.5L15 11M8.5 16.5L15 13" />
    </>
  ),
  bolt: <path d="M13 2L4.5 13.5H11L9.5 22 19 10h-6.5z" />,
  box: (
    <>
      <path d="M12 3l8 4.5v9L12 21l-8-4.5v-9z" />
      <path d="M4 7.5l8 4.5 8-4.5M12 12v9" />
    </>
  ),
  back: <path d="M20 12H5M11 5l-7 7 7 7" />,
  wallet: (
    <>
      <path d="M3 7a2 2 0 0 1 2-2h13a1 1 0 0 1 1 1v2" />
      <path d="M3 7v11a2 2 0 0 0 2 2h15a1 1 0 0 0 1-1v-8a1 1 0 0 0-1-1H6a3 3 0 0 1-3-3z" />
      <circle cx="16.5" cy="15" r="1.3" fill="currentColor" />
    </>
  ),
  eye: (
    <>
      <path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z" />
      <circle cx="12" cy="12" r="3" />
    </>
  ),
  copy: (
    <>
      <rect x="9" y="9" width="11" height="11" rx="2" />
      <path d="M5 15V6a2 2 0 0 1 2-2h9" />
    </>
  ),
  plus: <path d="M12 5v14M5 12h14" />,
  dots: (
    <>
      <circle cx="12" cy="5" r="1.6" fill="currentColor" />
      <circle cx="12" cy="12" r="1.6" fill="currentColor" />
      <circle cx="12" cy="19" r="1.6" fill="currentColor" />
    </>
  ),
  lock: (
    <>
      <rect x="5" y="11" width="14" height="9" rx="2" />
      <path d="M8 11V8a4 4 0 0 1 8 0v3" />
    </>
  ),
  bell: (
    <>
      <path d="M6 16v-5a6 6 0 0 1 12 0v5l1.5 3h-15z" />
      <path d="M10 21a2.2 2.2 0 0 0 4 0" />
    </>
  ),
}

function ShellIcon({ name, size = 21 }: { name: string; size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {ICON_PATHS[name]}
    </svg>
  )
}

const KNOWN_PATHS = [
  '/',
  '/signin',
  '/register',
  '/retailer',
  '/retailer/relationships',
  '/retailer/advances',
  '/retailer/sale',
  '/retailer/receiving',
  '/retailer/obligations',
  '/retailer/large-settlement',
  '/retailer/hold-invoice',
  '/retailer/receipts',
  '/retailer/integrations',
  '/supplier',
  '/supplier/shops',
  '/supplier/shares',
  '/supplier/credit',
  '/supplier/invite',
  '/checkout',
  '/account',
  '/retailer/disputes',
  '/retailer/disputes/detail',
  '/retailer/obligations/detail',
  '/retailer/audit',
  '/retailer/backup',
  '/settings',
  '/help',
]

function currentPath(): string {
  const hash = window.location.hash.replace(/^#/, '')
  const path = hash.split('?')[0]
  return path === '' ? '/' : path
}

// A till QR drawn from the till's real public ID, at the approved design
// sizes. The ID is the code customers and staff copy.
function TillQr({ tillId, label, size }: { tillId: string; label: string; size: number }) {
  const [src, setSrc] = useState<string | null>(null)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    let live = true
    setSrc(null)
    setFailed(false)
    QRCode.toDataURL(tillId, {
      width: Math.max(size * 2, 480),
      margin: 1,
      color: { dark: '#101014', light: '#FFFFFF' },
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
  }, [tillId, size])
  if (failed) return <p role="alert">The QR code could not be drawn. Copy code still works.</p>
  if (!src) return <p role="status" style={{ width: size, height: size, margin: 0 }} aria-label="Drawing the till QR code" />
  return <img src={src} width={size} height={size} alt={`QR code for ${label}`} style={{ display: 'block' }} />
}

interface TillFacts {
  linkedTo: string | null
  split: string | null
  salesByTill: Record<string, number> | null
}

// Tills in the approved design page shape. A real till carries its
// label and public code; the QR encodes the code. Linked to and
// Split show only with one live partner, where the name and share
// are the shop's own terms. Sales recorded counts real sales by
// till. A row with no value is not shown. Nothing is invented.
function AccountScreen() {
  const { merchant, signedIn, signOut } = useSession()
  const [role] = useRole()
  const [label, setLabel] = useState('')
  const [busy, setBusy] = useState(false)
  const [createOpen, setCreateOpen] = useState(false)
  const [createError, setCreateError] = useState<string | null>(null)
  const [qrTill, setQrTill] = useState<{ id: string; label: string; fresh: boolean } | null>(null)
  const [menuTill, setMenuTill] = useState<{ id: string; label: string; top: number; left: number } | null>(null)
  const [facts, setFacts] = useState<TillFacts | null>(null)
  const createSheetRef = useSheetBehaviour(() => setCreateOpen(false), createOpen)
  const qrSheetRef = useSheetBehaviour(() => setQrTill(null), qrTill !== null)
  const tillsLive = useLive<MerchantProfile>(
    () => (merchant ? client.getMerchant(merchant.id) : Promise.reject(new Error('Sign in to see your account.'))),
    [merchant?.id],
  )

  useEffect(() => {
    if (!signedIn) return
    let live = true
    void (async () => {
      try {
        const relationships = (await client.listRelationships('retailer')).filter(
          (relationship) => relationship.status !== 'Closed',
        )
        const salesLists = await Promise.all(relationships.map((relationship) => client.listSales(relationship.id)))
        if (!live) return
        const salesByTill: Record<string, number> = {}
        for (const sales of salesLists) {
          for (const sale of sales) salesByTill[sale.tillId] = (salesByTill[sale.tillId] ?? 0) + 1
        }
        if (relationships.length === 1) {
          const only = relationships[0]
          const share = only.terms.supplierShareBps / 100
          setFacts({
            linkedTo: only.supplierName ?? 'Your supplier',
            split: `${Number.isInteger(share) ? share : share.toFixed(2)}% to your supplier`,
            salesByTill,
          })
        } else {
          setFacts({ linkedTo: null, split: null, salesByTill })
        }
      } catch {
        if (live) setFacts({ linkedTo: null, split: null, salesByTill: null })
      }
    })()
    return () => {
      live = false
    }
  }, [signedIn, tillsLive.data])

  useEffect(() => {
    if (!menuTill) return
    function onClick(event: MouseEvent) {
      if (!(event.target as HTMLElement).closest('.menu')) setMenuTill(null)
    }
    function onKey(event: KeyboardEvent) {
      if (event.key === 'Escape') setMenuTill(null)
    }
    document.addEventListener('click', onClick)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('click', onClick)
      document.removeEventListener('keydown', onKey)
    }
  }, [menuTill])

  if (!signedIn || !merchant) return <AccountForm heading="Your account" />

  async function createTill(event: FormEvent) {
    event.preventDefault()
    if (!merchant) return
    if (!label.trim()) {
      setCreateError('Give the till a name your staff will recognise.')
      return
    }
    setBusy(true)
    setCreateError(null)
    try {
      const created = await client.createTill(merchant.id, label.trim())
      setLabel('')
      setCreateOpen(false)
      tillsLive.reload()
      setQrTill({ id: created.id, label: created.label, fresh: true })
    } catch (caught: unknown) {
      setCreateError('That till could not be created. Check the name and try again.')
    } finally {
      setBusy(false)
    }
  }

  function copyCode(code: string) {
    if (navigator.clipboard?.writeText) {
      navigator.clipboard
        .writeText(code)
        .then(() => showToast('Till code copied.'))
        .catch(() => showToast('Copy did not work. Try again.', true))
    } else {
      showToast('Copy did not work. Try again.', true)
    }
  }

  function recordSale(tillId: string) {
    pointers.setTillId(tillId)
    window.location.hash = '#/retailer/sale'
  }

  const canCreate = roleCanManageTills(role)

  return (
    <section aria-label="Tills">
      <LiveView
        live={tillsLive}
        what="your tills"
        emptyTitle="No tills yet"
        emptyBody="A till is how a sale enters Rovlo. Create one for the counter or the stall and it gets its own QR code."
      >
        {(profile) => (
          <>
            {profile.tills.length === 0 ? (
              <EmptyState
                title="No tills yet"
                body="A till is how a sale enters Rovlo. Create one for the counter or the stall and it gets its own QR code."
                action={
                  canCreate ? (
                    <button type="button" className="btn lime" onClick={() => setCreateOpen(true)}>
                      Create your first till
                    </button>
                  ) : undefined
                }
              />
            ) : (
              <>
                <div className="tills-intro">
                  <p>Each till has its own QR code for the counter.</p>
                  {canCreate && (
                    <button type="button" className="btn lime" onClick={() => setCreateOpen(true)}>
                      <ShellIcon name="plus" size={18} /> New till
                    </button>
                  )}
                </div>
                <div className="tills-grid">
                  {profile.tills.map((till) => (
                    <div className="card till-card" key={till.id}>
                      <div className="till-card-top">
                        <div className="till-qr-box">
                          <TillQr tillId={till.id} label={till.label} size={104} />
                        </div>
                        <div className="till-card-main">
                          <div className="till-card-head">
                            <h3>{till.label}</h3>
                            <button
                              type="button"
                              className="xbtn"
                              aria-label="Till actions"
                              aria-haspopup="menu"
                              onClick={(event) => {
                                const rect = event.currentTarget.getBoundingClientRect()
                                setMenuTill({
                                  id: till.id,
                                  label: till.label,
                                  top: rect.bottom + 8,
                                  left: Math.max(10, Math.min(window.innerWidth - 230, rect.right - 220)),
                                })
                              }}
                            >
                              <ShellIcon name="dots" size={18} />
                            </button>
                          </div>
                          {(facts?.linkedTo || facts?.split || facts?.salesByTill) && (
                            <div style={{ marginTop: 10 }}>
                              {facts.linkedTo && (
                                <div className="kvrow">
                                  <span>Linked to</span>
                                  <b>{facts.linkedTo}</b>
                                </div>
                              )}
                              {facts.split && (
                                <div className="kvrow">
                                  <span>Split</span>
                                  <b>{facts.split}</b>
                                </div>
                              )}
                              {facts.salesByTill && (
                                <div className="kvrow">
                                  <span>Sales recorded</span>
                                  <b>{String(facts.salesByTill[till.id] ?? 0)}</b>
                                </div>
                              )}
                            </div>
                          )}
                        </div>
                      </div>
                      <div className="till-actions">
                        <button
                          type="button"
                          className="btn small"
                          onClick={() => setQrTill({ id: till.id, label: till.label, fresh: false })}
                        >
                          Show QR big
                        </button>
                        <button type="button" className="btn soft small" onClick={() => copyCode(till.id)}>
                          <ShellIcon name="copy" size={16} /> Copy code
                        </button>
                        <button type="button" className="btn soft small" onClick={() => recordSale(till.id)}>
                          Record a sale
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              </>
            )}
            <PayAssetChoice />
            {!canCreate && (
              <p className="hint">
                Creating a till is for the owner.{' '}
                {role === 'supplier' ? 'You are viewing only.' : 'Switch to the owner to create a till.'}
              </p>
            )}
            <div className="till-actions">
              <button
                type="button"
                className="btn soft small"
                onClick={() => {
                  reopenGettingStarted()
                  window.location.hash = '#/retailer'
                }}
              >
                Show getting started again
              </button>
              <button type="button" className="btn soft small" onClick={signOut}>
                Sign out
              </button>
            </div>
          </>
        )}
      </LiveView>

      {menuTill && (
        <div className="menu" role="menu" style={{ top: menuTill.top, left: menuTill.left }}>
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setQrTill({ id: menuTill.id, label: menuTill.label, fresh: false })
              setMenuTill(null)
            }}
          >
            <ShellIcon name="qr" size={18} />
            Show QR big
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              copyCode(menuTill.id)
              setMenuTill(null)
            }}
          >
            <ShellIcon name="copy" size={18} />
            Copy till code
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              recordSale(menuTill.id)
              setMenuTill(null)
            }}
          >
            <ShellIcon name="bolt" size={18} />
            Record a sale here
          </button>
        </div>
      )}

      {createOpen && (
        <div
          className="overlay on"
          role="dialog"
          aria-modal="true"
          aria-label="New till"
          onClick={(event) => {
            if (event.target === event.currentTarget) setCreateOpen(false)
          }}
        >
          <div className="sheet" ref={createSheetRef}>
            <div className="grab" aria-hidden="true" />
            <div className="sheet-head">
              <SheetBackButton onBack={() => setCreateOpen(false)} label="Back to Tills" disabled={busy} />
              <div style={{ flex: 1, minWidth: 0 }}>
                <h2>New till</h2>
                <p className="sub">Name it for where it sits. It gets its own QR code.</p>
              </div>
              <button type="button" className="xbtn" aria-label="Close" onClick={() => setCreateOpen(false)}>
                ✕
              </button>
            </div>
            <div className={`err-msg${createError ? ' show' : ''}`} role="alert">
              {createError}
            </div>
            <form onSubmit={createTill} noValidate>
              <div className="field">
                <label htmlFor="till-label">Till name</label>
                <input
                  id="till-label"
                  name="till-label"
                  type="text"
                  autoComplete="off"
                  placeholder="Name this till"
                  value={label}
                  onChange={(event) => setLabel(event.target.value)}
                />
              </div>
              <div className="actions">
                <button type="button" className="btn soft" onClick={() => setCreateOpen(false)}>
                  Cancel
                </button>
                <button type="submit" className="btn lime" disabled={busy}>
                  {busy ? 'Creating…' : 'Create till & QR'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {qrTill && (
        <div
          className="overlay on"
          role="dialog"
          aria-modal="true"
          aria-label={qrTill.fresh ? 'Your till is ready' : qrTill.label}
          onClick={(event) => {
            if (event.target === event.currentTarget) setQrTill(null)
          }}
        >
          <div className="sheet" ref={qrSheetRef}>
            <div className="grab" aria-hidden="true" />
            <div className="sheet-head">
              <SheetBackButton onBack={() => setQrTill(null)} label="Back to Tills" />
              <div style={{ flex: 1, minWidth: 0 }}>
                <h2>{qrTill.fresh ? 'Your till is ready' : qrTill.label}</h2>
                <p className="sub">
                  {qrTill.fresh
                    ? 'Print this QR for the counter, or show it from the phone.'
                    : 'Customers pay against this code.'}
                </p>
              </div>
              <button type="button" className="xbtn" aria-label="Close" onClick={() => setQrTill(null)}>
                ✕
              </button>
            </div>
            <div className="till-qr-big">
              <TillQr tillId={qrTill.id} label={qrTill.label} size={220} />
              <div style={{ fontWeight: 900, fontSize: 18, marginTop: 16 }}>{qrTill.label}</div>
              <div className="cs-pay-more" style={{ justifyContent: 'center' }}>
                <span>Pay in RVD</span>
                <span>Pay in CKB needs agreed rate</span>
              </div>
            </div>
            <div className="actions">
              <button type="button" className="btn soft" onClick={() => copyCode(qrTill.id)}>
                <ShellIcon name="copy" size={16} /> Copy till code
              </button>
              <button
                type="button"
                className="btn lime"
                onClick={() => {
                  recordSale(qrTill.id)
                  setQrTill(null)
                }}
              >
                Record a sale here
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  )
}

function useOnline(): boolean {
  const [online, setOnline] = useState(() => (typeof navigator === 'undefined' ? true : navigator.onLine))
  useEffect(() => {
    function goOnline() {
      setOnline(true)
    }
    function goOffline() {
      setOnline(false)
    }
    window.addEventListener('online', goOnline)
    window.addEventListener('offline', goOffline)
    return () => {
      window.removeEventListener('online', goOnline)
      window.removeEventListener('offline', goOffline)
    }
  }, [])
  return online
}

function BottomNav({ path, attentionCount, pages }: { path: string; attentionCount: number | null; pages: readonly { path: string; label: string; icon: string }[] }) {
  const [moreOpen, setMoreOpen] = useState(false)
  const moreSheetRef = useSheetBehaviour(() => setMoreOpen(false), moreOpen)
  const isShop = pages.some((page) => page.path === '/account')
  if (isShop) {
    const primary = [
      { path: '/retailer', label: 'Home', icon: 'home' },
      { path: '/retailer/sale', label: 'New sale', icon: 'bolt' },
      { path: '/retailer/receiving', label: 'Receiving', icon: 'inbox' },
      { path: '/retailer/receipts', label: 'Sales', icon: 'receipt' },
    ]
    const morePages = pages.filter((page) => !primary.some((item) => item.path === page.path))
    const moreActive = morePages.some((page) => page.path === path)
    const dueBadge = attentionCount !== null && attentionCount > 0
    return (
      <>
        <nav className="bottomnav" aria-label="Main">
          {primary.map((page) => (
            <a
              key={page.path}
              href={`#${page.path}`}
              className={path === page.path ? 'active' : ''}
              aria-current={path === page.path ? 'page' : undefined}
            >
              <ShellIcon name={page.icon} />
              <span>{page.label}</span>
            </a>
          ))}
          <button
            type="button"
            className={`bn-more${moreActive ? ' active' : ''}`}
            aria-haspopup="dialog"
            aria-expanded={moreOpen}
            aria-label={dueBadge ? `More, ${attentionCount} due` : 'More'}
            onClick={() => setMoreOpen(true)}
          >
            <ShellIcon name="dots" />
            <span>More</span>
            {dueBadge && (
              <span className="nav-badge" aria-hidden="true">
                {attentionCount > 9 ? '9+' : String(attentionCount)}
              </span>
            )}
          </button>
        </nav>
        {moreOpen && (
          <div
            className="overlay on"
            role="dialog"
            aria-modal="true"
            aria-label="More"
            onClick={(event) => {
              if (event.target === event.currentTarget) setMoreOpen(false)
            }}
          >
            <div className="sheet" ref={moreSheetRef}>
              <div className="grab" aria-hidden="true" />
              <div className="sheet-head">
                <SheetBackButton onBack={() => setMoreOpen(false)} label="Back" />
                <div style={{ flex: 1, minWidth: 0 }}>
                  <h2>More</h2>
                </div>
                <button type="button" className="xbtn" aria-label="Close" onClick={() => setMoreOpen(false)}>
                  ✕
                </button>
              </div>
              <div className="resp-more-rows">
                {morePages.map((page) => {
                  const badge = page.path === '/retailer/obligations' && dueBadge
                  return (
                    <a
                      key={page.path}
                      href={`#${page.path}`}
                      className={`resp-more-row${path === page.path ? ' active' : ''}`}
                      aria-current={path === page.path ? 'page' : undefined}
                      aria-label={badge ? `${page.label}, ${attentionCount} due` : undefined}
                      onClick={() => setMoreOpen(false)}
                    >
                      <ShellIcon name={page.icon} size={20} />
                      <span>{page.label}</span>
                      {badge && (
                        <span className="resp-more-badge" aria-hidden="true">
                          {attentionCount > 9 ? '9+' : String(attentionCount)}
                        </span>
                      )}
                    </a>
                  )
                })}
              </div>
            </div>
          </div>
        )}
      </>
    )
  }
  return (
    <nav className="bottomnav" aria-label="Main">
      {pages.filter((page) => page.path !== '/retailer/audit').map((page) => {
        const active = path === page.path
        const badge = page.path === '/retailer/obligations' && attentionCount !== null && attentionCount > 0
        const label = page.label
        return (
          <a
            key={page.path}
            href={`#${page.path}`}
            className={active ? 'active' : ''}
            aria-current={active ? 'page' : undefined}
            aria-label={`${label}${badge ? `, ${attentionCount} due` : ''}`}
          >
            <ShellIcon name={page.icon} />
            <span>{label}</span>
            {badge && (
              <span className="nav-badge" aria-hidden="true">
                {attentionCount > 9 ? '9+' : String(attentionCount)}
              </span>
            )}
          </a>
        )
      })}
    </nav>
  )
}

// Account menu: the extra pages, each named once, and Sign out
// last in red. It opens under the avatar, closes on an outside tap
// or Escape, and sign out confirms in a sheet before it happens.
function AvatarMenu({ isSupplier }: { isSupplier: boolean }) {
  const { merchant, signOut } = useSession()
  const [open, setOpen] = useState(false)
  const [confirmingSignOut, setConfirmingSignOut] = useState(false)
  const [position, setPosition] = useState<{ top: number; left: number } | null>(null)
  const buttonRef = useRef<HTMLButtonElement | null>(null)
  const menuRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    if (!open) return
    const anchor = buttonRef.current?.getBoundingClientRect()
    const menu = menuRef.current
    if (anchor && menu) {
      setPosition({
        top: Math.min(window.innerHeight - menu.offsetHeight - 14, anchor.bottom + 8),
        left: Math.max(10, Math.min(window.innerWidth - menu.offsetWidth - 10, anchor.right - menu.offsetWidth)),
      })
    }
    function onClick(event: MouseEvent) {
      const target = event.target as Node
      if (!menuRef.current?.contains(target) && !buttonRef.current?.contains(target)) setOpen(false)
    }
    function onKey(event: KeyboardEvent) {
      if (event.key === 'Escape') setOpen(false)
    }
    document.addEventListener('click', onClick)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('click', onClick)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])

  function go(path: string) {
    setOpen(false)
    window.location.hash = `#${path}`
  }

  const shop = merchant ? merchant.name : 'Your shop'
  return (
    <>
      <button
        type="button"
        ref={buttonRef}
        className="avatar"
        aria-label="Account menu"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((current) => !current)}
      >
        {shop.trim().charAt(0).toUpperCase() || 'R'}
      </button>
      {open && (
        <div className="menu" ref={menuRef} role="menu" style={position ? { top: position.top, left: position.left } : { visibility: 'hidden' }}>
          <div className="menu-label">{shop}</div>
          {(isSupplier ? SUPPLIER_EXTRA_ROUTES : EXTRA_ROUTES).map((route) => (
            <button key={route.path} type="button" role="menuitem" onClick={() => go(route.path)}>
              <ShellIcon name={route.icon} size={18} />
              {route.label}
            </button>
          ))}
          <div className="menu-sep" aria-hidden="true" />
          <button
            type="button"
            role="menuitem"
            className="red"
            onClick={() => {
              setOpen(false)
              setConfirmingSignOut(true)
            }}
          >
            <ShellIcon name="back" size={18} />
            Sign out
          </button>
        </div>
      )}
      {confirmingSignOut && (
        <ConfirmSheet
          title="Sign out?"
          body="The app stays locked until you sign in again with your code, password, or wallet."
          confirmLabel="Sign out"
          onCancel={() => setConfirmingSignOut(false)}
          onConfirm={() => {
            setConfirmingSignOut(false)
            signOut()
            window.location.hash = '#/'
            showToast('Signed out.')
          }}
        />
      )}
    </>
  )
}

function Shell() {
  const [path, setPath] = useState<string>(currentPath)
  // Real visited path inside the app, for the back arrow beside
  // every inner page title. Home and landing are roots with no
  // back arrow. A deep link or first screen falls back to Home.
  const [navStack, setNavStack] = useState<string[]>(() => {
    const first = currentPath()
    return first === '/' || first === '/signin' || first === '/register' || first === '/trial' || first.startsWith('/pay/') ? [] : [first]
  })
  const { merchant, signedIn } = useSession()
  const online = useOnline()
  const [attentionCount, setAttentionCount] = useState<number | null>(null)
  const [receivingUnlocked, setReceivingUnlocked] = useState(() => hasStoragePassword())
  const [authMode, setAuthMode] = useState<'signin' | 'create'>(() =>
    currentPath() === '/register' ? 'create' : 'signin',
  )

  useEffect(() => {
    const onHash = () => {
      const nextPath = currentPath()
      setPath(nextPath)
      if (nextPath === '/register') setAuthMode('create')
      if (nextPath === '/signin') setAuthMode('signin')
    }
    window.addEventListener('hashchange', onHash)
    return () => window.removeEventListener('hashchange', onHash)
  }, [])

  // Every route opens at the top, never halfway down the page
  // the last screen was scrolled to.
  useEffect(() => {
    window.scrollTo(0, 0)
  }, [path])

  // On Receiving, Connect wallet appears only after unlock. The
  // unlock state lives in memory on that screen, so it is checked
  // while the screen is open.
  useEffect(() => {
    setReceivingUnlocked(hasStoragePassword())
    if (path !== '/retailer/receiving') return
    const timer = window.setInterval(() => setReceivingUnlocked(hasStoragePassword()), 1000)
    return () => window.clearInterval(timer)
  }, [path])

  useEffect(() => {
    if (path === '/' || path === '/signin' || path === '/register' || path === '/trial' || path.startsWith('/pay/')) return
    setNavStack((stack) => {
      if (stack[stack.length - 1] === path) return stack
      const seen = stack.lastIndexOf(path)
      if (seen >= 0) return stack.slice(0, seen + 1)
      return [...stack, path]
    })
  }, [path])

  const backTarget = navStack.length > 1 ? navStack[navStack.length - 2] : '/retailer'
  function goBack() {
    setNavStack((stack) => (stack.length > 1 ? stack.slice(0, -1) : stack))
    window.location.hash = `#${backTarget}`
  }

  // The public service configuration is read at startup, so chain
  // links anywhere in the app build from the served explorer base.
  useEffect(() => {
    void loadPublicConfig().catch(() => {
      // Chain links stay hidden until the service answers.
    })
  }, [])

  // Due badge on What you owe: how many amounts are Due or
  // waiting past their due time. Read live; hidden when the
  // service cannot be reached.
  useEffect(() => {
    if (!signedIn) {
      setAttentionCount(null)
      return
    }
    const relationshipId = pointers.getRelationshipId()
    if (!relationshipId) {
      setAttentionCount(null)
      return
    }
    let liveCheck = true
    void client
      .listObligations(relationshipId)
      .then((items) => {
        if (!liveCheck) return
        const now = new Date()
        setAttentionCount(
          items.filter(
            (item) => item.state === 'Due' || (item.state === 'Pending' && new Date(item.dueAt) < now),
          ).length,
        )
      })
      .catch(() => {
        if (liveCheck) setAttentionCount(null)
      })
    return () => {
      liveCheck = false
    }
  }, [path, signedIn])

  // Sign-in wall: nobody enters the main app without registering or
  // logging in. Landing, sign-in, the customer trial, the customer
  // pay link, and proof pages are the only public screens;
  // every app route sends a signed-out visitor to sign-in and
  // remembers where they were headed.
  const isPublic =
    path === '/' ||
    path === '/signin' ||
    path === '/register' ||
    path === '/trial' ||
    path.startsWith('/pay/') ||
    path.startsWith('/proof/') ||
    path.startsWith('/join/')
  useEffect(() => {
    if (!signedIn && !isPublic) {
      try {
        window.sessionStorage.setItem('rovlo.returnTo', `#${path}`)
      } catch {
        // Storage blocked: sign-in still works, return path is lost.
      }
      window.location.hash = '#/signin'
    }
    if (signedIn && (path === '/signin' || path === '/register')) {
      window.location.hash = '#/retailer'
    }
  }, [signedIn, isPublic, path])

  // Unique interfaces: a supplier never lands on till, sale, or
  // receiving screens, and a shop never lands on supplier screens.
  // Older accounts with no stored side keep the shop interface.
  useEffect(() => {
    if (!signedIn || !merchant) return
    if (path.startsWith('/pay/')) return
    if (merchant.accountRole === 'supplier') {
      const redirect: Record<string, string> = {
        '/retailer/relationships': '/supplier/shops',
        '/account': '/supplier/shops',
        '/retailer/sale': '/supplier/shops',
        '/checkout': '/supplier/shops',
        '/retailer/receiving': '/supplier/shares',
        '/retailer/receipts': '/supplier/shares',
        '/retailer/large-settlement': '/supplier/shares',
      }
      if (redirect[path]) window.location.hash = `#${redirect[path]}`
    } else if (path === '/supplier' || path.startsWith('/supplier/')) {
      window.location.hash = '#/retailer'
    }
  }, [signedIn, merchant, path])

  if (path.startsWith('/proof/')) {
    return (
      <div className="public-shell">
        <ProofPage paymentHash={path.slice('/proof/'.length)} />
        <ToastHost />
      </div>
    )
  }

  if (path.startsWith('/pay/')) {
    return (
      <div className="public-shell">
        {/* One pay link, one page life: a new token remounts so no attempt, hash, or step carries across sales. */}
        <CustomerPay key={path} token={decodeURIComponent(path.slice('/pay/'.length))} />
        <ToastHost />
      </div>
    )
  }

  if (path === '/trial') {
    return (
      <div className="public-shell">
        {!online && (
          <p className="offline-banner" role="status">
            You are offline. Records will update when the connection returns.
          </p>
        )}
        <Trial />
        <ToastHost />
      </div>
    )
  }

  if (path === '/') {
    return (
      <div className="public-shell">
        {!online && (
          <p className="offline-banner" role="status">
            You are offline. Records will update when the connection returns.
          </p>
        )}
        <Landing />
        <ToastHost />
      </div>
    )
  }

  if (!signedIn && path.startsWith('/join/')) {
    return (
      <div className="public-shell">
        {!online && (
          <p className="offline-banner" role="status">
            You are offline. Records will update when the connection returns.
          </p>
        )}
        <main style={{ padding: '28px 18px 56px' }}>
          <div style={{ maxWidth: 640, margin: '0 auto 18px' }}>
            <BrandLockup />
          </div>
          <JoinPage code={decodeURIComponent(path.slice('/join/'.length))} />
        </main>
        <ToastHost />
      </div>
    )
  }

  if (!signedIn) {
    return (
      <div className="public-shell">
        {!online && (
          <p className="offline-banner" role="status">
            You are offline. Records will update when the connection returns.
          </p>
        )}
        <main className="auth-shell">
          <aside className="auth-side">
            <div><BrandLockup dark /></div>
            <div>
              <h2 style={{ fontSize: 42, fontWeight: 900, lineHeight: 1.05, margin: 0 }}>
                Stock now.
                <br />
                Pay as you sell.
              </h2>
              <p style={{ color: '#b9b9c4', lineHeight: 1.6, marginTop: 16, maxWidth: 400 }}>
                A 100 RVD advance, a 5 RVD sale, a 3 / 2 split, every step visible to both sides.
              </p>
              <div className="splitbar" style={{ maxWidth: 380, marginTop: 28 }}>
                <div className="s-sup" />
                <div className="s-ret" />
              </div>
              <div className="split-legend" style={{ maxWidth: 380, color: '#b9b9c4' }}>
                <span>Supplier <b style={{ color: '#a78bfa' }}>3 RVD</b></span>
                <span>Shop keeps <b style={{ color: '#c6f24e' }}>2 RVD</b></span>
              </div>
            </div>
            <p style={{ color: '#8e8e9a', fontSize: 13, lineHeight: 1.6 }}>
              RVD is a testnet trial unit with no cash value.
              <br />
              Built on Fiber Network, anchored to CKB.
            </p>
          </aside>
          <div className="auth-main">
            <a className="backlink" href="#/">
              <ShellIcon name="back" size={18} /> Back to rovlo
            </a>
            <div className="auth-card">
              <AccountForm
                heading="Welcome back"
                initialMode={authMode}
                onModeChange={(mode) => {
                  setAuthMode(mode)
                  window.location.hash = mode === 'create' ? '#/register' : '#/signin'
                }}
              />
            </div>
          </div>
        </main>
        <ToastHost />
      </div>
    )
  }

  const isSupplier = merchant?.accountRole === 'supplier'
  const pages = isSupplier ? SUPPLIER_PAGES : SHOP_PAGES
  const pageTitle = PAGE_TITLES[path] ?? (path.startsWith('/join/') ? 'Supplier invite' : 'That screen does not exist')
  const shop = merchant ? merchant.name : 'Your shop'
  return (
    <div className="app">
      <aside className="sidebar" aria-label={isSupplier ? "Supplier" : "Shop"}>
        <BrandLockup dark />
        {!isSupplier && (
          <a href="#/retailer/sale" className="side-new-sale" aria-current={path === '/retailer/sale' ? 'page' : undefined}>
            <ShellIcon name="bolt" size={18} />
            New sale
          </a>
        )}
        <nav className="side-nav" aria-label="Main">
          {pages.map((page) => {
            const badge =
              page.path === '/retailer/obligations' && attentionCount !== null && attentionCount > 0
            return (
              <a
                key={page.path}
                href={`#${page.path}`}
                className={path === page.path ? 'active' : ''}
                aria-current={path === page.path ? 'page' : undefined}
                aria-label={badge ? `${page.label}, ${attentionCount} due` : undefined}
              >
                <ShellIcon name={page.icon} />
                {page.label}
                {badge && (
                  <span className="side-badge" aria-hidden="true">
                    {attentionCount > 9 ? '9+' : String(attentionCount)}
                  </span>
                )}
              </a>
            )
          })}
        </nav>
        <div className="side-foot">
          <b>{shop}</b>
          <br />
          RVD is a testnet trial unit with no cash value.
        </div>
      </aside>
      <div className="app-main">
        {!online && (
          <p className="offline-banner" role="status">
            You are offline. Records will update when the connection returns.
          </p>
        )}
        <main data-path={path}>
          <div className="app-top">
            <div className="app-top-left">
              {path !== '/retailer' && (
                <button
                  type="button"
                  className="backbtn"
                  aria-label={`Back to ${PAGE_TITLES[backTarget] ?? 'Home'}`}
                  onClick={goBack}
                >
                  <ShellIcon name="back" size={18} /> Back
                </button>
              )}
              <div>
                <div className="hello">{shop}{merchant?.accountRole ? ` · ${isSupplier ? "SUPPLIER" : "SHOP OWNER"}` : ""}</div>
                <h1>{pageTitle}</h1>
              </div>
            </div>
            <div className="top-actions">
              {(path !== '/retailer/receiving' || receivingUnlocked) && <WalletPill />}
              <AvatarMenu isSupplier={isSupplier} />
            </div>
          </div>
          {path === '/retailer' && (isSupplier ? <SupplierHome /> : <RetailerHome />)}
          {path === '/supplier/shops' && <SupplierShops />}
          {path === '/supplier/shares' && <SupplierShares />}
          {path === '/supplier/credit' && <SupplierCredit />}
          {path === '/supplier/invite' && <SupplierInvitePage />}
          {path.startsWith('/join/') && <JoinPage code={decodeURIComponent(path.slice('/join/'.length))} />}
          {path === '/retailer/relationships' && <Relationships />}
          {path === '/retailer/advances' && <Advances />}
          {path === '/retailer/sale' && <NewSale />}
          {path === '/retailer/receiving' && <Receiving />}
          {path === '/retailer/obligations' && <Obligations />}
          {path === '/retailer/large-settlement' && <LargeSettlement />}
          {path === '/retailer/hold-invoice' && <HoldInvoice />}
          {path === '/retailer/receipts' && <Receipts />}
          {path === '/retailer/integrations' && <Integrations />}
          {path === '/supplier' && <SupplierView />}
          {path === '/checkout' && <Checkout />}
          {path === '/account' && <AccountScreen />}
          {path === '/retailer/disputes' && <Disputes />}
          {path === '/retailer/disputes/detail' && <DisputeThread />}
          {path === '/retailer/obligations/detail' && <ObligationDetailScreen />}
          {path === '/retailer/audit' && <AuditTrail />}
          {path === '/retailer/backup' && <BackupRestore />}
          {path === '/settings' && <Settings />}
          {path === '/help' && <Help />}
          {!KNOWN_PATHS.includes(path) && !path.startsWith('/join/') && (
            <div className="errorbox">
              <div className="art" aria-hidden="true">
                !
              </div>
              <h3>That screen does not exist</h3>
              <p>Nothing was changed. Your balances and receipts are as they were.</p>
              <a className="btn lime" href="#/retailer">
                {isSupplier ? 'Go back to your shops' : 'Go back to your shop'}
              </a>
            </div>
          )}
        </main>
        <BottomNav path={path} attentionCount={attentionCount} pages={pages} />
        <ToastHost />
      </div>
    </div>
  )
}

export default function App() {
  return (
    <SessionProvider>
      <Shell />
    </SessionProvider>
  )
}
