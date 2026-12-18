import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { client, getToken, readMerchant, setRoleRefreshHandler, setSessionExpiredHandler, setToken, storeMerchant } from './client'
import type { MerchantView, RoleAssignment, SessionResponse } from './client'
import { closeLspState } from './lsp'
import { clearRole, setProfileRoles } from './roles'
import { pointers } from './store'

export interface Session {
  merchant: MerchantView | null
  signedIn: boolean
  signIn: (email: string, password: string) => Promise<MerchantView>
  // Sign in with an emailed code: the session stored afterwards is
  // the same session password sign-in stores.
  signInWithCode: (email: string, code: string) => Promise<MerchantView>
  signInWithWallet: (body: Parameters<typeof client.walletVerify>[0]) => Promise<MerchantView>
  createAccount: (name: string, email: string, password: string) => Promise<void>
  signOut: () => void
}

const SessionContext = createContext<Session | null>(null)

export function useSession(): Session {
  const session = useContext(SessionContext)
  if (!session) throw new Error('Sign-in state is not available on this screen.')
  return session
}

// Where to return after signing in again: the screen the merchant
// was on when the sign-in ended, kept for this visit only.
const RETURN_KEY = 'rovlo.returnTo'

function saveReturnPath(): void {
  try {
    const hash = window.location.hash
    if (hash && hash !== '#/account') window.sessionStorage.setItem(RETURN_KEY, hash)
  } catch {
    // A browser that blocks storage still runs the app for this visit.
  }
}

function takeReturnPath(): string | null {
  try {
    const saved = window.sessionStorage.getItem(RETURN_KEY)
    window.sessionStorage.removeItem(RETURN_KEY)
    return saved && saved.startsWith('#/') ? saved : null
  } catch {
    return null
  }
}

export function SessionProvider({ children }: { children: ReactNode }) {
  const [merchant, setMerchant] = useState<MerchantView | null>(() => (getToken() ? readMerchant() : null))

  // Every sign-in that lands and every sign-out moves this count
  // on. Work that started under an older count, a sign-in still
  // waiting on the service or a profile re-read, is dropped when
  // it answers, so a late answer can never bring back a merchant
  // who has signed out or replace the merchant who signed in
  // after that work started.
  const sessionCount = useRef(0)

  const signOut = useCallback(() => {
    sessionCount.current += 1
    setToken(null)
    storeMerchant(null)
    setMerchant(null)
    setProfileRoles([])
    clearRole()
    // Signing out clears the pointers to the records this visit
    // was working with, so the next sign-in never reopens another
    // merchant's relationship, till, sale, or obligation.
    pointers.setRelationshipId(null)
    pointers.setTillId(null)
    pointers.setSaleId(null)
    pointers.setObligationId(null)
    try {
      window.sessionStorage.removeItem('rovlo-register-role')
      window.sessionStorage.removeItem(RETURN_KEY)
    } catch {
      // Storage blocked: sign-out still clears the session above.
    }
    // Signing out closes the receiving state too: tenant clients,
    // manager, storage handle, cached readiness, and the storage
    // password — not only the session token.
    void closeLspState()
  }, [])

  // A 401 ends the session: clear everything sign-out clears, keep
  // the screen to return to, and go to sign-in. Signing in again
  // restores that screen.
  useEffect(() => {
    setSessionExpiredHandler(() => {
      saveReturnPath()
      signOut()
      window.location.hash = '#/account'
    })
    setRoleRefreshHandler(() => {
      const current = readMerchant()
      if (!current || !getToken()) return
      const startedAt = sessionCount.current
      // Re-read the merchant profile and store the roles it
      // returns, so a screen that offered an action the merchant
      // cannot take stops offering it. The answer only lands if
      // the same merchant is still signed in when it arrives; a
      // failure leaves the stored roles as they were.
      void client.getMerchant(current.id).then(
        (profile) => {
          if (sessionCount.current !== startedAt) return
          if (!getToken() || readMerchant()?.id !== current.id) return
          setProfileRoles(profile.roles)
        },
        () => {
          // The stored roles stay; the next sign-in re-reads them.
        },
      )
    })
    return () => {
      setSessionExpiredHandler(null)
      setRoleRefreshHandler(null)
    }
  }, [signOut])

  // The account side lives on the merchant record in the
  // service, never in this browser. Every sign-in and every
  // refresh re-reads that record, so a supplier email always
  // opens the supplier interface and a shop email always opens
  // the shop interface, however often the merchant signs out
  // and back in. A stored merchant from an older visit is only
  // a first paint until the fresh record lands. The re-read
  // only lands while the count it started under is still the
  // current count, so a late answer cannot bring back a
  // merchant who signed out while it was on its way.
  const refreshMerchant = useCallback(async (id: string, startedAt: number): Promise<MerchantView> => {
    const profile = await client.getMerchant(id)
    const fresh: MerchantView = {
      id: profile.id,
      name: profile.name,
      ownerName: profile.ownerName ?? null,
      accountRole: profile.accountRole ?? null,
      supplies: profile.supplies ?? null,
      shopLocation: profile.shopLocation ?? null,
      email: profile.email,
      createdAt: profile.createdAt,
    }
    if (sessionCount.current === startedAt) {
      storeMerchant(fresh)
      setMerchant(fresh)
      setProfileRoles(profile.roles ?? [])
    }
    return fresh
  }, [])

  useEffect(() => {
    const stored = getToken() ? readMerchant() : null
    if (stored) void refreshMerchant(stored.id, sessionCount.current).catch(() => undefined)
  }, [refreshMerchant])

  const applySession = useCallback(
    async (
      result: SessionResponse & { roles?: RoleAssignment[] },
      expectedEmail: string | undefined,
      startedAt: number,
    ): Promise<MerchantView> => {
      // Work that started under an older count was overtaken by
      // a sign-out or a newer sign-in while it waited on the
      // service. It is dropped, never stored.
      if (sessionCount.current !== startedAt) {
        throw new Error('That sign-in was overtaken by a newer one. Try again.')
      }
      // An email sign-in must land on that email's own account.
      // Anything else is refused before an interface opens, so
      // one account can never be shown as the other side.
      if (expectedEmail && result.merchant.email.trim().toLowerCase() !== expectedEmail.trim().toLowerCase()) {
        setToken(null)
        storeMerchant(null)
        setMerchant(null)
        throw new Error('That sign-in did not match this email. Try again.')
      }
      sessionCount.current += 1
      const landedAt = sessionCount.current
      setToken(result.token)
      storeMerchant(result.merchant)
      setMerchant(result.merchant)
      setProfileRoles(result.roles ?? [])
      let fresh = result.merchant
      try {
        fresh = await refreshMerchant(result.merchant.id, landedAt)
      } catch {
        // The sign-in answer already carries the stored side;
        // a failed profile re-read keeps it for this visit.
      }
      if (sessionCount.current !== landedAt) {
        throw new Error('That sign-in was overtaken by a newer one. Try again.')
      }
      if (expectedEmail && fresh.email.trim().toLowerCase() !== expectedEmail.trim().toLowerCase()) {
        signOut()
        throw new Error('That sign-in did not match this email. Try again.')
      }
      const backTo = takeReturnPath()
      if (backTo) window.location.hash = backTo
      return fresh
    },
    [refreshMerchant, signOut],
  )

  const signIn = useCallback(
    async (email: string, password: string) => {
      const startedAt = sessionCount.current
      return applySession(await client.signIn(email, password), email, startedAt)
    },
    [applySession],
  )

  const signInWithCode = useCallback(
    async (email: string, code: string) => {
      const startedAt = sessionCount.current
      return applySession(await client.verifyOtpCode(email, code), email, startedAt)
    },
    [applySession],
  )

  const signInWithWallet = useCallback(
    async (body: Parameters<typeof client.walletVerify>[0]) => {
      const startedAt = sessionCount.current
      return applySession(await client.walletVerify(body), undefined, startedAt)
    },
    [applySession],
  )

  const createAccount = useCallback(
    async (name: string, email: string, password: string) => {
      const startedAt = sessionCount.current
      await client.createMerchant(name, email, password)
      await applySession(await client.signIn(email, password), email, startedAt)
    },
    [applySession],
  )

  const value = useMemo<Session>(
    () => ({ merchant, signedIn: merchant !== null, signIn, signInWithCode, signInWithWallet, createAccount, signOut }),
    [merchant, signIn, signInWithCode, signInWithWallet, createAccount, signOut],
  )
  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>
}
