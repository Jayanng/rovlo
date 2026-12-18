import { useEffect, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { useSession } from '../api/session'
import { ServiceError, client } from '../api/client'
import type { AccountRole } from '../api/client'
import { showToast } from './StateViews'
import { ConfirmSheet } from './ConfirmSheet'
import { WalletSignIn } from './Wallet'

// Register and sign-in in the approved design auth card: one form per
// route, a cross-link to the other route, then the other sign-in
// method, then the wallet folded in below the "or" row. Nothing
// here is an example. Registering first asks the side, supplier
// or shop owner, and stores it on the account with the business
// or shop name and what a supplier supplies or where a shop
// sits. It creates the account with its password and the
// owner's name, then sends a real email code,
// and confirming the code signs the merchant in. Sign-in offers
// the emailed code first, with password beside it so accounts
// never depend on email delivery. Forgot password sends
// the same sign-in code, because the service has no password
// reset: confirming the code signs the merchant in, and the card
// says so plainly instead of promising a reset. A code request
// never says whether an account exists for the email.
const EMAIL_OK = /^[^@\s]+@[^@\s]+\.[^@\s]+$/
// The service waits 60 seconds between codes for one address, so
// the resend button counts the same wait instead of the shorter
// example wait in the approved design.
const RESEND_WAIT_SECONDS = 60

export function AccountForm({
  heading,
  onModeChange,
  showIntro = true,
  initialMode = 'signin',
}: {
  heading: string
  onModeChange?: (mode: 'signin' | 'create') => void
  showIntro?: boolean
  initialMode?: 'signin' | 'create'
}) {
  const { signIn, signInWithCode } = useSession()
  const [mode, setMode] = useState<'signin' | 'create'>(initialMode)
  const [method, setMethod] = useState<'code' | 'password'>('code')
  const [accountRole, setAccountRole] = useState<AccountRole>(() => {
    try {
      return window.sessionStorage.getItem('rovlo-register-role') === 'supplier' ? 'supplier' : 'shop'
    } catch {
      return 'shop'
    }
  })
  const [ownerName, setOwnerName] = useState('')
  const [shopName, setShopName] = useState('')
  const [detail, setDetail] = useState('')
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // Code step: which flow asked for the code, the address it went
  // to, the digits typed, and how long until another may be asked.
  const [codePurpose, setCodePurpose] = useState<'register' | 'signin' | null>(null)
  const [codeEmail, setCodeEmail] = useState('')
  const [code, setCode] = useState('')
  const [codeShake, setCodeShake] = useState(false)
  const [resendInSeconds, setResendInSeconds] = useState(0)
  const [forgotOpen, setForgotOpen] = useState(false)
  const codeRowRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    setMode(initialMode)
  }, [initialMode])

  useEffect(() => {
    if (resendInSeconds <= 0) return
    const timer = window.setInterval(() => {
      setResendInSeconds((current) => Math.max(0, current - 1))
    }, 1000)
    return () => window.clearInterval(timer)
  }, [resendInSeconds])

  useEffect(() => {
    if (codePurpose) codeRowRef.current?.querySelector('input')?.focus()
  }, [codePurpose])

  function switchMode(next: 'signin' | 'create') {
    setMode(next)
    onModeChange?.(next)
    setError(null)
    setCodePurpose(null)
    setCode('')
  }

  function codeErrorCopy(caught: unknown): string {
    if (caught instanceof ServiceError) {
      if (caught.detailsReason === 'too_many_attempts') {
        return 'Too many tries with this code. Ask for a new code.'
      }
      if (caught.detailsReason === 'expired_code' || caught.detailsReason === 'invalid_code') {
        return 'That code is not right. Check the email and try again. Codes expire after 10 minutes.'
      }
      if (caught.detailsReason === 'mail_unavailable') {
        return 'Email sign-in is not available right now. Use your password, or try again later.'
      }
      return caught.message
    }
    return 'The service could not be reached. Check your connection and try again.'
  }

  async function sendCode(address: string, purpose: 'register' | 'signin') {
    await client.requestOtpCode(address)
    setCodeEmail(address)
    setCodePurpose(purpose)
    setCode('')
    setResendInSeconds(RESEND_WAIT_SECONDS)
  }

  async function submit(event: FormEvent) {
    event.preventDefault()
    const address = email.trim()
    if (!EMAIL_OK.test(address)) {
      setError('That email does not look complete. Check it and try again.')
      return
    }
    setError(null)
    setBusy(true)
    try {
      if (mode === 'create') {
        if (!ownerName.trim()) {
          setError('Tell us your name. It stays on your account record.')
          return
        }
        if (!shopName.trim()) {
          setError(
            accountRole === 'supplier'
              ? 'Give your business a name. Shops see it on every advance.'
              : 'Give your shop a name. It appears on your tills and receipts.',
          )
          return
        }
        if (password.length < 8) {
          setError('Your password needs at least 8 characters.')
          return
        }
        await client.createMerchant(shopName.trim(), address, password, ownerName.trim(), accountRole, detail.trim() || undefined)
        try {
          await sendCode(address, 'register')
        } catch (caught: unknown) {
          // The shop exists with its password, so password sign-in
          // is the honest way in when the code cannot be sent.
          setMode('signin')
          onModeChange?.('signin')
          setMethod('password')
          setError(
            `Your account is registered, but the code could not be sent. ${codeErrorCopy(caught)} Sign in with your password.`,
          )
        }
      } else if (method === 'code') {
        await sendCode(address, 'signin')
      } else {
        if (password.length < 8) {
          setError('That password is too short to be yours. Try again, or sign in with an email code.')
          return
        }
        const merchant = await signIn(address, password)
        showToast(
          merchant.accountRole === 'supplier'
            ? 'Signed in as supplier.'
            : merchant.accountRole === 'shop'
              ? 'Signed in as shop owner.'
              : `Signed in as ${address}.`,
        )
      }
    } catch (caught: unknown) {
      setError(
        mode === 'create' || method === 'password'
          ? caught instanceof ServiceError
            ? caught.message
            : 'The service could not be reached. Check your connection and try again.'
          : codeErrorCopy(caught),
      )
    } finally {
      setBusy(false)
    }
  }

  async function submitCode(event: FormEvent) {
    event.preventDefault()
    if (code.length < 6) {
      setError('Enter all 6 digits of the code.')
      return
    }
    setError(null)
    setBusy(true)
    try {
      const merchant = await signInWithCode(codeEmail, code)
      showToast(
        codePurpose === 'register'
          ? `Welcome. ${shopName.trim() || 'Your account'} is registered as a ${merchant.accountRole === 'supplier' ? 'supplier' : 'shop owner'}.`
          : merchant.accountRole === 'supplier'
            ? 'Signed in as supplier.'
            : merchant.accountRole === 'shop'
              ? 'Signed in as shop owner.'
              : `Signed in as ${codeEmail}.`,
      )
    } catch (caught: unknown) {
      setError(codeErrorCopy(caught))
      setCodeShake(true)
      window.setTimeout(() => setCodeShake(false), 700)
      setCode('')
      codeRowRef.current?.querySelector('input')?.focus()
    } finally {
      setBusy(false)
    }
  }

  async function resendCode() {
    setError(null)
    setBusy(true)
    try {
      await client.requestOtpCode(codeEmail)
      setResendInSeconds(RESEND_WAIT_SECONDS)
      showToast(`A fresh code is on its way to ${codeEmail}.`)
    } catch (caught: unknown) {
      setError(codeErrorCopy(caught))
    } finally {
      setBusy(false)
    }
  }

  function askForgot() {
    if (!EMAIL_OK.test(email.trim())) {
      showToast('Enter your email first, then ask for the code.', true)
      return
    }
    setForgotOpen(true)
  }

  async function confirmForgot() {
    setForgotOpen(false)
    setError(null)
    setBusy(true)
    try {
      await sendCode(email.trim(), 'signin')
    } catch (caught: unknown) {
      setError(codeErrorCopy(caught))
    } finally {
      setBusy(false)
    }
  }

  if (codePurpose) {
    return (
      <section aria-labelledby="account-title">
        <button
          type="button"
          className="backlink code-back"
          onClick={() => {
            setCodePurpose(null)
            setCode('')
            setError(null)
          }}
        >
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M20 12H5M11 5l-7 7 7 7" />
          </svg>
          Back
        </button>
        <h1 id="account-title" style={{ marginTop: 6 }}>
          Check your email
        </h1>
        <p className="sub">
          We sent a 6-digit code to <b>{codeEmail}</b>. Enter it to{' '}
          {codePurpose === 'register' ? 'finish registering' : 'sign in'}.
        </p>
        <div className={`err-msg${error ? ' show' : ''}`} role="alert" style={{ marginTop: 18 }}>
          {error}
        </div>
        <form onSubmit={submitCode} noValidate>
          <div className={`code-row${error ? ' err' : ''}${codeShake ? ' shake' : ''}`} ref={codeRowRef} aria-label="Code from the email">
            {[0, 1, 2, 3, 4, 5].map((index) => (
              <input
                key={index}
                id={index === 0 ? 'account-code' : undefined}
                aria-label={`Code digit ${index + 1}`}
                type="text"
                inputMode="numeric"
                autoComplete={index === 0 ? 'one-time-code' : 'off'}
                maxLength={1}
                value={code[index] ?? ''}
                onChange={(event) => {
                  const digit = event.target.value.replace(/[^0-9]/g, '').slice(-1)
                  const next = (code.slice(0, index) + digit + code.slice(index + 1)).slice(0, 6)
                  setCode(next)
                  setError(null)
                  if (digit && index < 5) {
                    event.target.parentElement?.querySelectorAll('input')[index + 1]?.focus()
                  }
                }}
                onKeyDown={(event) => {
                  if (event.key === 'Backspace' && !code[index] && index > 0) {
                    event.currentTarget.parentElement?.querySelectorAll('input')[index - 1]?.focus()
                  }
                }}
                onPaste={(event) => {
                  event.preventDefault()
                  const pasted = event.clipboardData.getData('text').replace(/[^0-9]/g, '').slice(0, 6)
                  setCode(pasted)
                  setError(null)
                  if (pasted.length) {
                    const row = event.currentTarget.parentElement
                    row?.querySelectorAll('input')[Math.min(pasted.length, 5)]?.focus()
                  }
                }}
              />
            ))}
          </div>
          <button type="submit" className="btn lime" disabled={busy} style={{ width: '100%', marginTop: 16 }}>
            {busy ? 'Confirming…' : 'Confirm code'}
          </button>
        </form>
        <div className="auth-alt">
          No code yet?{' '}
          <button type="button" disabled={busy || resendInSeconds > 0} onClick={() => void resendCode()}>
            {resendInSeconds > 0 ? `Resend in ${resendInSeconds}s` : 'Resend code'}
          </button>
        </div>
      </section>
    )
  }

  const registering = mode === 'create'
  return (
    <section aria-labelledby={showIntro ? 'account-title' : undefined}>
      {showIntro && (
        <>
          <h1 id="account-title">{registering ? 'Register' : heading}</h1>
          <p className="sub">
            {registering
              ? 'Choose Supplier or Shop owner, then confirm the code we send. Your first relationship comes next.'
              : 'Welcome back. Sign in to your account with a code sent to your email, your password, or your CKB wallet.'}
          </p>
        </>
      )}
      <div className={`err-msg${error ? ' show' : ''}`} role="alert">
        {error}
      </div>
      <form onSubmit={submit} noValidate>
        {registering && (
          <div className="field">
            <label>I am registering as</label>
            <div className="role-choice" role="group" aria-label="I am registering as">
              <button
                type="button"
                aria-pressed={accountRole === 'supplier'}
                className={accountRole === 'supplier' ? 'on' : ''}
                onClick={() => setAccountRole('supplier')}
              >
                <b>Supplier</b>
                <span>I advance stock to shops and receive my share of every sale.</span>
              </button>
              <button
                type="button"
                aria-pressed={accountRole === 'shop'}
                className={accountRole === 'shop' ? 'on' : ''}
                onClick={() => setAccountRole('shop')}
              >
                <b>Shop owner</b>
                <span>I receive stock on credit and repay from every sale.</span>
              </button>
            </div>
            <p className="hint">Your role is saved on your account. Sign in stays the same for both.</p>
          </div>
        )}
        {registering && (
          <div className="field">
            <label htmlFor="account-owner">Your name</label>
            <input
              id="account-owner"
              name="account-owner"
              type="text"
              autoComplete="name"
              placeholder="Your full name"
              value={ownerName}
              onChange={(event) => setOwnerName(event.target.value)}
            />
          </div>
        )}
        {registering && (
          <div className="field">
            <label htmlFor="account-shop">{accountRole === 'supplier' ? 'Business name' : 'Shop name'}</label>
            <input
              id="account-shop"
              name="account-shop"
              type="text"
              autoComplete="organization"
              placeholder={accountRole === 'supplier' ? 'Your supply business' : 'Your shop name'}
              value={shopName}
              onChange={(event) => setShopName(event.target.value)}
            />
          </div>
        )}
        {registering && (
          <div className="field">
            <label htmlFor="account-detail">{accountRole === 'supplier' ? 'What do you supply?' : 'Shop location'}</label>
            <input
              id="account-detail"
              name="account-detail"
              type="text"
              autoComplete={accountRole === 'supplier' ? 'off' : 'address-level2'}
              placeholder={accountRole === 'supplier' ? 'What you supply' : 'Area and city'}
              value={detail}
              onChange={(event) => setDetail(event.target.value)}
            />
          </div>
        )}
        <div className="field">
          <label htmlFor="account-email">Email</label>
          <input
            id="account-email"
            name="account-email"
            type="email"
            autoComplete="email"
            placeholder="Your email address"
            value={email}
            onChange={(event) => setEmail(event.target.value)}
          />
        </div>
        {(registering || method === 'password') && (
          <div className="field">
            <label htmlFor="account-password">{registering ? 'Create password' : 'Password'}</label>
            <input
              id="account-password"
              name="account-password"
              type="password"
              autoComplete={registering ? 'new-password' : 'current-password'}
              placeholder={registering ? 'At least 8 characters' : 'Your password'}
              value={password}
              onChange={(event) => setPassword(event.target.value)}
            />
            {registering ? (
              <p className="hint">You can also sign in with an email code instead, your choice each time.</p>
            ) : (
              <p className="hint">
                <button type="button" className="linkbtn" onClick={askForgot}>
                  Forgot password?
                </button>
              </p>
            )}
          </div>
        )}
        <button type="submit" className="btn lime" disabled={busy} style={{ width: '100%' }}>
          {busy
            ? registering
              ? 'Registering…'
              : method === 'code'
                ? 'Sending…'
                : 'Signing in…'
            : registering
              ? 'Register and send my code'
              : method === 'code'
                ? 'Email me a sign-in code'
                : 'Sign in'}
        </button>
      </form>
      <div className="auth-alt">
        {registering ? (
          <>
            Already have an account?{' '}
            <button type="button" onClick={() => switchMode('signin')}>
              Sign in
            </button>
          </>
        ) : (
          <>
            New to Rovlo?{' '}
            <button type="button" onClick={() => switchMode('create')}>
              Register
            </button>
          </>
        )}
      </div>
      {!registering && (
        <div className="auth-alt">
          {method === 'code' ? (
            <>
              Prefer a password?{' '}
              <button
                type="button"
                onClick={() => {
                  setMethod('password')
                  setError(null)
                }}
              >
                Sign in with password
              </button>
            </>
          ) : (
            <>
              Prefer a code?{' '}
              <button
                type="button"
                onClick={() => {
                  setMethod('code')
                  setError(null)
                }}
              >
                Email me a code instead
              </button>
            </>
          )}
        </div>
      )}
      {/* Registration carries no app navigation and no wallet
          option until the account exists. The typed business or
          shop name is the name every later screen uses. Wallet
          sign-in stays on sign in, as the second option. */}
      {!registering && <WalletSignIn mode={mode} accountRole={accountRole} />}
      {forgotOpen && (
        <ConfirmSheet
          title="Sign in by email code"
          body="We will email a 6-digit code to the address on the form. Confirming it signs you in. There is no password reset yet, so you can keep signing in with a code."
          confirmLabel="Email me a code"
          onCancel={() => setForgotOpen(false)}
          onConfirm={() => void confirmForgot()}
        />
      )}
    </section>
  )
}

// Shows its children only to a signed-in merchant; everyone else
// gets the sign-in form.
export function RequireSession({ heading, children }: { heading: string; children: React.ReactNode }) {
  const { signedIn } = useSession()
  if (!signedIn) return <AccountForm heading={heading} />
  return <>{children}</>
}
