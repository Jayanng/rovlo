import { useEffect, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { client } from '../api/client'
import { BrandLockup, BrandMark } from '../components/Brand'
import '../trial.css'

// Landing page. Every number here is a labelled example of how the
// split works: a 100 RVD advance, a 5 RVD sale, 3 RVD settled to
// the supplier and 2 RVD kept, at an agreed 60% supplier share.
// RVD is a testnet trial unit with no cash value, said plainly.

function goAuth(mode: 'signin' | 'create', role?: 'supplier' | 'shop') {
  if (mode === 'create' && role) {
    try { window.sessionStorage.setItem('rovlo-register-role', role) } catch { /* register still asks the side */ }
  }
  window.location.hash = mode === 'create' ? '#/register' : '#/signin'
}

function scrollToId(id: string) {
  document.getElementById(id)?.scrollIntoView({ behavior: 'smooth', block: 'start' })
}

const ICONS: Record<string, string> = {
  receipt: 'M6 3h12v18l-2-1.6L14 21l-2-1.6L10 21l-2-1.6L6 21zM9 8h6M9 12h6',
  bell: 'M6 16v-5a6 6 0 0 1 12 0v5l1.5 3h-15zM10 21a2.2 2.2 0 0 0 4 0',
  refresh: 'M20 12a8 8 0 1 1-2.3-5.6M20 3v5h-5',
  check: 'M4.5 12.5l5 5L19.5 7',
  arrow: 'M4 12h15M13 5l7 7-7 7',
  shield: 'M12 3l7 3v5c0 5-3.2 8.4-7 10-3.8-1.6-7-5-7-10V6zM9 12l2 2 4-4',
}

function Icon({ name, size = 22, width = 1.9 }: { name: string; size?: number; width?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={width} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={ICONS[name]} />
    </svg>
  )
}

// Deterministic example QR for the till illustration, labelled example.
function ExampleQr() {
  const cells: Array<[number, number]> = []
  let h = 2166136261
  for (const c of 'ROVLO-TILL-0042') {
    h ^= c.charCodeAt(0)
    h = Math.imul(h, 16777619)
  }
  const rnd = () => {
    h = Math.imul(h ^ (h >>> 15), 2246822519)
    h ^= h >>> 13
    return ((h >>> 0) % 1000) / 1000
  }
  const n = 25
  const cell = 64 / n
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      const inFinder = (x < 8 && y < 8) || (x > n - 9 && y < 8) || (x < 8 && y > n - 9)
      if (!inFinder && rnd() > 0.52) cells.push([x, y])
    }
  }
  const finder = (fx: number, fy: number) => (
    <g key={`${fx}-${fy}`}>
      <rect x={fx * cell} y={fy * cell} width={7 * cell} height={7 * cell} rx={cell} />
      <rect x={(fx + 1) * cell} y={(fy + 1) * cell} width={5 * cell} height={5 * cell} fill="#fff" />
      <rect x={(fx + 2) * cell} y={(fy + 2) * cell} width={3 * cell} height={3 * cell} rx={cell * 0.6} />
    </g>
  )
  return (
    <svg width="64" height="64" viewBox="0 0 64 64" fill="#101014" role="img" aria-label="Example QR code for a till">
      {cells.map(([x, y]) => (
        <rect key={`${x}-${y}`} x={x * cell} y={y * cell} width={cell} height={cell} />
      ))}
      {finder(0, 0)}
      {finder(n - 7, 0)}
      {finder(0, n - 7)}
    </svg>
  )
}

// Purple dotted particle art dissolving from the tilted split card.
function DotCanvas() {
  const ref = useRef<HTMLCanvasElement | null>(null)
  useEffect(() => {
    const draw = () => {
      const cv = ref.current
      if (!cv || !cv.parentElement) return
      const dpr = Math.min(window.devicePixelRatio || 1, 2)
      const r = cv.parentElement.getBoundingClientRect()
      cv.width = r.width * dpr
      cv.height = r.height * dpr
      const ctx = cv.getContext('2d')
      if (!ctx) return
      ctx.scale(dpr, dpr)
      let seed = 42
      const rnd = () => {
        seed = (seed * 1103515245 + 12345) % 2147483648
        return seed / 2147483648
      }
      const cx = r.width * 0.52
      const cy = r.height * 0.46
      for (let i = 0; i < 620; i++) {
        const t = rnd()
        const ang = -0.7 + rnd() * 1.9
        const dist = 40 + Math.pow(t, 1.6) * r.width * 0.62
        const x = cx + Math.cos(ang) * dist + (rnd() - 0.5) * 46
        const y = cy + Math.sin(ang) * dist * 0.82 + (rnd() - 0.5) * 46 - t * 30
        if (x < 0 || x > r.width || y < 0 || y > r.height) continue
        const rad = 1 + (1 - t) * 3.4 * rnd() + 0.6
        ctx.beginPath()
        ctx.arc(x, y, rad, 0, 7)
        ctx.fillStyle = rnd() > 0.82 ? 'rgba(16,16,20,.85)' : rnd() > 0.5 ? 'rgba(124,58,237,.9)' : 'rgba(167,139,250,.85)'
        ctx.fill()
      }
      for (let i = 0; i < 130; i++) {
        const x = rnd() * r.width * 0.5
        const y = r.height * 0.55 + rnd() * r.height * 0.45
        ctx.beginPath()
        ctx.arc(x, y, 0.8 + rnd() * 1.8, 0, 7)
        ctx.fillStyle = 'rgba(124,58,237,.5)'
        ctx.fill()
      }
    }
    draw()
    let timer = 0
    const onResize = () => {
      window.clearTimeout(timer)
      timer = window.setTimeout(draw, 180)
    }
    window.addEventListener('resize', onResize)
    return () => {
      window.clearTimeout(timer)
      window.removeEventListener('resize', onResize)
    }
  }, [])
  return <canvas ref={ref} className="dot-canvas" aria-hidden="true" />
}

// The split stage: a coin travels customer to till, then splits,
// purple to the supplier (60%) and lime to the retailer (40%).
// The slider drags the example sale from 1 to 50 RVD, readouts
// follow the split, and an ambient sale runs while the stage is
// on screen. Reduced motion gets the same numbers without travel.
function SplitStage() {
  const [amount, setAmount] = useState(5)
  const [shown, setShown] = useState({ paid: 5, settled: 3, keep: 2 })
  const [pop, setPop] = useState<string | null>(null)
  const [live, setLive] = useState(false)
  const stageRef = useRef<HTMLDivElement | null>(null)
  const coinsRef = useRef<SVGGElement | null>(null)
  const bedInRef = useRef<SVGPathElement | null>(null)
  const bedSupRef = useRef<SVGPathElement | null>(null)
  const bedKeepRef = useRef<SVGPathElement | null>(null)
  const runningRef = useRef(false)
  const shownRef = useRef(shown)
  shownRef.current = shown

  const settled = Math.round(amount * 0.6 * 100) / 100
  const keep = Math.round((amount - settled) * 100) / 100

  useEffect(() => {
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    if (reduced) {
      setShown({ paid: amount, settled, keep })
      return
    }
    let raf = 0
    const target = { paid: amount, settled, keep }
    const step = () => {
      const current = shownRef.current
      const next = { ...current }
      let moving = false
      for (const key of ['paid', 'settled', 'keep'] as const) {
        const d = target[key] - current[key]
        if (Math.abs(d) > 0.004) {
          next[key] = current[key] + d * 0.14
          moving = true
        } else {
          next[key] = target[key]
        }
      }
      setShown(next)
      if (moving) raf = window.requestAnimationFrame(step)
    }
    raf = window.requestAnimationFrame(step)
    return () => window.cancelAnimationFrame(raf)
  }, [amount, settled, keep])

  function runSale() {
    if (runningRef.current) return
    runningRef.current = true
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    const popFor = (key: string, delay: number) => {
      window.setTimeout(() => {
        setPop(key)
        window.setTimeout(() => setPop(null), 650)
      }, delay)
    }
    if (reduced) {
      popFor('paid', 0)
      popFor('settled', 140)
      popFor('keep', 280)
      window.setTimeout(() => {
        runningRef.current = false
      }, 700)
      return
    }
    const coins = coinsRef.current
    const bedIn = bedInRef.current
    const bedSup = bedSupRef.current
    const bedKeep = bedKeepRef.current
    if (!coins || !bedIn || !bedSup || !bedKeep) {
      runningRef.current = false
      return
    }
    const ns = 'http://www.w3.org/2000/svg'
    const makeCoin = (fill: string, textFill: string, r: number) => {
      const g = document.createElementNS(ns, 'g')
      g.setAttribute('class', 'split-coin')
      const c = document.createElementNS(ns, 'circle')
      c.setAttribute('r', String(r))
      c.setAttribute('fill', fill)
      c.setAttribute('stroke', '#101014')
      c.setAttribute('stroke-width', '2.5')
      const t = document.createElementNS(ns, 'text')
      t.setAttribute('text-anchor', 'middle')
      t.setAttribute('dy', '4.5')
      t.setAttribute('font-size', '12')
      t.setAttribute('font-weight', '800')
      t.setAttribute('fill', textFill)
      t.setAttribute('font-family', 'Archivo,system-ui,sans-serif')
      t.textContent = 'R'
      g.appendChild(c)
      g.appendChild(t)
      coins.appendChild(g)
      return g
    }
    const travel = (el: SVGGElement, path: SVGPathElement, dur: number, delay: number, done?: () => void) => {
      const len = path.getTotalLength()
      let start: number | null = null
      const frame = (ts: number) => {
        if (start === null) start = ts + delay
        const t = (ts - start) / dur
        if (t < 0) {
          window.requestAnimationFrame(frame)
          return
        }
        if (t >= 1) {
          const p = path.getPointAtLength(len)
          el.setAttribute('transform', `translate(${p.x} ${p.y})`)
          window.setTimeout(() => el.remove(), 350)
          done?.()
          return
        }
        const e = 1 - Math.pow(1 - t, 3)
        const pt = path.getPointAtLength(len * e)
        const squash = 1 + Math.sin(t * Math.PI) * 0.12
        el.setAttribute('transform', `translate(${pt.x} ${pt.y}) scale(${squash} ${2 - squash})`)
        window.requestAnimationFrame(frame)
      }
      window.requestAnimationFrame(frame)
    }
    const main = makeCoin('#ffffff', '#101014', 13)
    travel(main, bedIn, 950, 0, () => {
      popFor('paid', 0)
      const a = makeCoin('#7c3aed', '#ffffff', 12)
      const b = makeCoin('#c6f24e', '#101014', 11)
      travel(a, bedSup, 1050, 60, () => popFor('settled', 0))
      travel(b, bedKeep, 1050, 190, () => {
        popFor('keep', 0)
        runningRef.current = false
      })
    })
  }

  const runSaleRef = useRef(runSale)
  runSaleRef.current = runSale

  useEffect(() => {
    const stage = stageRef.current
    if (!stage) return
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    let visible = false
    let hasRun = false
    let timer = 0
    const arm = (delay: number) => {
      window.clearTimeout(timer)
      if (reduced || !visible || document.hidden) return
      timer = window.setTimeout(() => {
        if (!visible || document.hidden) return
        hasRun = true
        runSaleRef.current()
        arm(5200)
      }, delay)
    }
    const sync = () => {
      setLive(visible && !document.hidden)
      if (visible && !document.hidden) arm(hasRun ? 5200 : 900)
      else window.clearTimeout(timer)
    }
    const io = 'IntersectionObserver' in window
      ? new IntersectionObserver(
          (entries) => {
            entries.forEach((entry) => {
              visible = entry.isIntersecting
            })
            sync()
          },
          { threshold: 0.15 },
        )
      : null
    if (io) io.observe(stage)
    else {
      visible = true
      sync()
    }
    document.addEventListener('visibilitychange', sync)
    return () => {
      window.clearTimeout(timer)
      io?.disconnect()
      document.removeEventListener('visibilitychange', sync)
    }
  }, [])

  const f2 = (n: number) => n.toFixed(2)
  return (
    <div ref={stageRef} className={`split-stage${live ? ' split-live' : ''}`} aria-label="Animated example of a sale splitting at the till">
      <div className="split-head">
        <h2 className="split-title">
          <BrandMark dark size={26} /> The split · Counter 1
        </h2>
        <span className="split-chip">FLOW</span>
      </div>
      <svg className="split-svg" viewBox="0 0 560 300" role="img" aria-label="A customer payment arrives at the till and splits to the supplier and to the retailer">
        <path ref={bedInRef} className="split-stream split-bed-in" strokeWidth="17" d="M92 150 C 170 150, 205 150, 262 150" />
        <path ref={bedSupRef} className="split-stream split-bed-sup" strokeWidth="17.6" d="M282 150 C 360 150, 385 74, 452 74" />
        <path ref={bedKeepRef} className="split-stream split-bed-keep" strokeWidth="14.4" d="M282 150 C 360 150, 385 226, 452 226" />
        <path className="split-stream split-flow" stroke="#ffffff" strokeWidth="5" d="M92 150 C 170 150, 205 150, 262 150" />
        <path className="split-stream split-flow" stroke="#a78bfa" strokeWidth="5" d="M282 150 C 360 150, 385 74, 452 74" />
        <path className="split-stream split-flow" stroke="#c6f24e" strokeWidth="5" d="M282 150 C 360 150, 385 226, 452 226" />
        <g ref={coinsRef} />
        <circle cx="72" cy="150" r="27" fill="#ffffff" />
        <circle cx="272" cy="150" r="31" fill="#101014" stroke="#c6f24e" strokeWidth="3" />
        <circle cx="478" cy="74" r="27" fill="#7c3aed" />
        <circle cx="478" cy="226" r="27" fill="#c6f24e" />
        <g stroke="#101014" strokeWidth="2.4" fill="none" strokeLinecap="round" strokeLinejoin="round">
          <circle cx="72" cy="141" r="7" />
          <path d="M59 164c3-8 23-8 26 0" />
        </g>
        <path d="M258 150h8M266 150c5 0 6-8 13-8M266 150c5 0 6 8 13 8" stroke="#ffffff" strokeWidth="2.4" fill="none" strokeLinecap="round" />
        <path d="M468 80l7-12 7 12M464 86h22" stroke="#ffffff" strokeWidth="2.4" fill="none" strokeLinecap="round" strokeLinejoin="round" />
        <path d="M466 226l8 8 16-16" stroke="#101014" strokeWidth="2.6" fill="none" strokeLinecap="round" strokeLinejoin="round" />
        <text className="split-node-label" x="72" y="204" textAnchor="middle">Customer</text>
        <text className="split-node-sub" x="72" y="224" textAnchor="middle">PAYS THE CODE</text>
        <text className="split-node-label" x="272" y="207" textAnchor="middle">Your till</text>
        <text className="split-node-sub" x="272" y="227" textAnchor="middle">COUNTER 1</text>
        <text className="split-node-label" x="478" y="128" textAnchor="middle">Supplier</text>
        <text className="split-node-sub" x="478" y="148" textAnchor="middle">60% SETTLED</text>
        <text className="split-node-label" x="478" y="280" textAnchor="middle">You keep</text>
        <text className="split-node-sub" x="478" y="297" textAnchor="middle">40% YOURS</text>
      </svg>
      <div className="split-readouts">
        <div className={`split-readout${pop === 'paid' ? ' pop' : ''}`}>
          <div className="k"><span className="dot" style={{ background: '#ffffff' }} />Paid</div>
          <div className="v"><span>{f2(shown.paid)}</span><small>RVD</small></div>
        </div>
        <div className={`split-readout${pop === 'settled' ? ' pop' : ''}`}>
          <div className="k"><span className="dot" style={{ background: '#a78bfa' }} />Settled</div>
          <div className="v"><span>{f2(shown.settled)}</span><small>RVD</small></div>
        </div>
        <div className={`split-readout${pop === 'keep' ? ' pop' : ''}`}>
          <div className="k"><span className="dot" style={{ background: '#c6f24e' }} />You keep</div>
          <div className="v"><span>{f2(shown.keep)}</span><small>RVD</small></div>
        </div>
      </div>
      <div className="split-slider">
        <label htmlFor="splitRange">Drag the sale</label>
        <input
          type="range"
          id="splitRange"
          min="1"
          max="50"
          step="0.5"
          value={amount}
          aria-label="Sale amount in RVD"
          onChange={(event) => setAmount(parseFloat(event.target.value))}
        />
        <output htmlFor="splitRange">{f2(amount)} RVD</output>
      </div>
      <div className="split-actions">
        <button type="button" className="btn lime small" onClick={runSale}>
          Run a sale <Icon name="arrow" size={16} />
        </button>
        <p className="split-note">Drag the amount. Against a 100 RVD advance, the split follows the agreed 60% supplier share, every time.</p>
      </div>
    </div>
  )
}

const NAV: Array<[string, string]> = [
  ['how', 'How it splits'],
  ['sides', 'Two sides'],
  ['trust', 'Trust'],
  ['proof', 'Proof'],
  ['stack', 'Built on Fiber'],
  ['faq', 'Questions'],
]

// Footer notify form. The address is stored on the service waitlist,
// so the confirmation below only shows after the service has it.
function NotifyForm() {
  const [email, setEmail] = useState('')
  const [state, setState] = useState<'idle' | 'sending' | 'done' | 'error'>('idle')
  const [note, setNote] = useState<string | null>(null)

  async function submit(event: FormEvent) {
    event.preventDefault()
    const address = email.trim()
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(address)) {
      setState('error')
      setNote('That email does not look complete. Check it and try again.')
      return
    }
    setState('sending')
    setNote(null)
    try {
      const result = await client.joinWaitlist(address)
      setState('done')
      setNote(
        result.alreadyJoined
          ? `${result.email} is already on the list.`
          : `You are on the list. We will email ${result.email} when there is news.`,
      )
    } catch {
      setState('error')
      setNote('Your email could not be saved. Check your connection and try again.')
    }
  }

  if (state === 'done') {
    return (
      <p className="notify-done" role="status">
        {note}
      </p>
    )
  }
  return (
    <form className="notify-form" onSubmit={submit} noValidate>
      <label htmlFor="notify-email">Get Rovlo news by email</label>
      <div className="notify-row">
        <input
          id="notify-email"
          name="notify-email"
          type="email"
          autoComplete="email"
          placeholder="Your email address"
          value={email}
          onChange={(event) => setEmail(event.target.value)}
        />
        <button type="submit" className="btn lime" disabled={state === 'sending'}>
          {state === 'sending' ? 'Saving…' : 'Notify me'}
        </button>
      </div>
      {note && (
        <p className="notify-note" role="alert">
          {note}
        </p>
      )}
    </form>
  )
}

export default function Landing() {
  const [menuOpen, setMenuOpen] = useState(false)
  return (
    <div className="creative-landing">
      <header className="topnav">
        <div className="wrap">
          <button type="button" className="logo" aria-label="Rovlo home" onClick={() => window.scrollTo({ top: 0, behavior: 'smooth' })}>
            <BrandLockup />
          </button>
          <nav className="navlinks" aria-label="Sections">
            {NAV.map(([id, label]) => (
              <button key={id} type="button" className="navlink" onClick={() => scrollToId(id)}>
                {label}
              </button>
            ))}
          </nav>
          <div className="navcta">
            <button
              type="button"
              className="linkbtn nav-menu-btn"
              aria-haspopup="true"
              aria-expanded={menuOpen}
              onClick={() => setMenuOpen((open) => !open)}
            >
              Menu
            </button>
            <button type="button" className="linkbtn" onClick={() => goAuth('signin')}>
              Sign in
            </button>
            <button type="button" className="btn lime small" onClick={() => goAuth('create')}>
              Get started
            </button>
          </div>
        </div>
        {menuOpen && (
          <nav className="nav-menu-panel" aria-label="Sections">
            {NAV.map(([id, label]) => (
              <button
                key={id}
                type="button"
                className="nav-menu-link"
                onClick={() => {
                  setMenuOpen(false)
                  scrollToId(id)
                }}
              >
                {label}
              </button>
            ))}
          </nav>
        )}
      </header>

      <div className="hero">
        <div className="wrap">
          <div className="hero-copy">
            <h1>
              Stock today.
              <br />
              <span className="hl">Settle every sale.</span>
            </h1>
            <p className="hero-sub">
              Suppliers advance stock to shops on credit. A customer pays the till code and that payment is confirmed
              first. Then, when both sides agreed it would run, the supplier share settles against the advance as its
              own Fiber payment and the shop keeps its margin. Until that second payment confirms, the share stays
              pending or due, never settled. No notebook, no chasing, no end-of-day maths.
            </p>
            <div className="hero-ctas">
              <button type="button" className="btn lime" onClick={() => goAuth('create')}>
                Get started <Icon name="arrow" size={18} />
              </button>
            </div>
            <p className="hero-note">
              <span className="tag example">Example numbers</span> 100 RVD advance · 60% supplier share · Funds to
              always keep 2 RVD · a 5 RVD sale splits 3 / 2, and sales of 2 RVD or less stay with the shop in full.
              RVD is a testnet trial unit with no cash value.
            </p>
          </div>
          <div className="hero-art">
            <div className="lime-blob" aria-hidden="true" />
            <DotCanvas />
            <SplitStage />
          </div>
        </div>
      </div>

      <section className="block" id="problem" style={{ paddingTop: 26 }}>
        <div className="wrap">
          <div className="sec-head">
            <h2>
              Credit on paper.
              <br />
              Trust on memory.
            </h2>
            <p>
              Stock on credit already runs on goodwill and a notebook. When the book and the money disagree, somebody
              absorbs the loss, usually whoever has the least room to.
            </p>
          </div>
          <div className="feat-grid">
            <div className="feat">
              <div className="icon"><Icon name="receipt" size={26} /></div>
              <h3>The notebook decides</h3>
              <p>Stock taken, stock sold, money still owed. Three numbers in pencil, argued over at the counter.</p>
              <p className="quote">“I paid you last Tuesday.”</p>
            </div>
            <div className="feat">
              <div className="icon"><Icon name="bell" size={26} /></div>
              <h3>The alert that hangs</h3>
              <p>A transfer stays “on its way” for hours. The goods leave the shelf, the certainty never lands.</p>
              <p className="quote">“Check your bank again.”</p>
            </div>
            <div className="feat">
              <div className="icon"><Icon name="refresh" size={26} /></div>
              <h3>The midnight reconcile</h3>
              <p>Cash, transfers and debts tallied after close, when the day is already spent.</p>
              <p className="quote">“We will settle tomorrow.”</p>
            </div>
          </div>
        </div>
      </section>

      <section className="block" id="how" style={{ paddingTop: 10 }}>
        <div className="wrap">
          <div className="bigcard">
            <div className="sec-head" style={{ marginBottom: 30 }}>
              <h2>One sale, two payments, one record</h2>
              <p>
                The customer payment is confirmed first. The supplier share then settles as its own Fiber payment
                when you agreed it would run. Until that second payment confirms, the share stays pending or due,
                never settled.
              </p>
            </div>
            <div className="feat-grid">
              <div className="feat flat">
                <span className="step-num">STEP 1</span>
                <h3>One till code, one payment</h3>
                <p>You name the amount at your till. The customer pays that till's QR code, one payment for the whole sale.</p>
                <div className="mini mini-row">
                  <ExampleQr />
                  <span>
                    <b>Front counter till</b>
                    <br />
                    <span className="muted">Example QR · ROVLO-TILL-0042</span>
                  </span>
                </div>
              </div>
              <div className="feat flat">
                <span className="step-num">STEP 2</span>
                <h3>The supplier share settles</h3>
                <p>
                  Rovlo reads the share you both agreed and pays the supplier part as its own Fiber payment, when
                  you agreed it would run. The rest stays with the shop. If that payment cannot confirm yet, the share stays
                  pending or due on the shared record.
                </p>
                <div className="mini">
                  <div className="splitbar light">
                    <div className="s-sup" />
                    <div className="s-ret" />
                  </div>
                  <div className="split-legend">
                    <span>Supplier <b>3 RVD</b></span>
                    <span>You keep <b>2 RVD</b></span>
                  </div>
                </div>
              </div>
              <div className="feat flat">
                <span className="step-num">STEP 3</span>
                <h3>Both sides see it land</h3>
                <p>
                  A sale only reads Paid once the receiving side confirms it. The supplier share reads Settled only
                  once its own payment confirms; until then it reads Pending or Due, on one shared record neither
                  side takes on faith.
                </p>
                <div className="mini">
                  <div className="kv"><span>Sale</span><b>Paid</b></div>
                  <div className="kv"><span>Supplier share</span><b>Settled</b></div>
                  <div className="kv"><span>Your margin</span><b>Kept</b></div>
                </div>
              </div>
            </div>
            <div className="cadence">
              <p>
                <b>Settle when you agree.</b> The split can run on every sale, or gather up and settle at the
                point that suits the relationship.
              </p>
              <div className="cadence-chips">
                {['Every sale', 'End of day', 'Weekly sweep', 'Against an invoice'].map((label) => (
                  <span key={label} className="chip">
                    <span className="dot" />
                    {label}
                  </span>
                ))}
              </div>
            </div>
          </div>
        </div>
      </section>

      <section className="block" id="sides" style={{ paddingTop: 10 }}>
        <div className="wrap">
          <div className="sec-head">
            <h2>
              Two sides.
              <br />
              Two interfaces.
            </h2>
            <p>Register as a supplier or as a shop owner. Each side gets its own home and tools. Sign in stays the same for both.</p>
          </div>
          <div className="land-sides">
            <div className="side-card supplier">
              <span className="tag side-tag-supplier">SUPPLIER</span>
              <h3>Advance stock. Receive every share.</h3>
              <p>See shops you supply, shares received, what is still owed to you, and pause the next advance when trust needs it.</p>
              <div className="side-navchips">
                {['Home', 'Shops', 'Shares', 'Credit', 'Audit', 'Settings'].map((label) => (
                  <span key={label}>{label}</span>
                ))}
              </div>
              <button type="button" className="btn side-btn-supplier" onClick={() => goAuth('create', 'supplier')}>
                Register as supplier <Icon name="arrow" size={18} />
              </button>
            </div>
            <div className="side-card shop">
              <span className="tag side-tag-shop">SHOP OWNER</span>
              <h3>Take stock. Settle every sale.</h3>
              <p>Run your tills, watch each sale split, keep your margin, and build a credit history your supplier can see.</p>
              <div className="side-navchips">
                {['Home', 'Partners', 'Tills', 'Sales', 'Receiving', 'Audit', 'Settings'].map((label) => (
                  <span key={label}>{label}</span>
                ))}
              </div>
              <button type="button" className="btn lime" onClick={() => goAuth('create', 'shop')}>
                Register as shop owner <Icon name="arrow" size={18} />
              </button>
            </div>
          </div>
          <p className="land-note">Customers need no Rovlo account. They scan the till QR and pay from a Fiber wallet.</p>
        </div>
      </section>

      <section className="block" id="terms" style={{ paddingTop: 10 }}>
        <div className="wrap">
          <div className="sec-head">
            <h2>
              Terms you shake on.
              <br />
              Maths that keeps its word.
            </h2>
            <p>
              Everything below is set together before stock moves, and written on the shared record. Change a term
              together, and the next sale follows the new terms.
            </p>
          </div>
          <div className="feat-grid">
            <div className="feat">
              <div className="term-num">60<em>%</em></div>
              <h3>Supplier share</h3>
              <p>The cut of each sale that settles against the advance. Sixty percent is the example here, never a fixed rate.</p>
            </div>
            <div className="feat">
              <div className="term-num">100 <em>RVD</em></div>
              <h3>The advance</h3>
              <p>Stock now, sell through the week. The advance stays on the shared record until sales repay it.</p>
            </div>
            <div className="feat">
              <div className="term-num">Timing</div>
              <h3>When settlement runs</h3>
              <p>When the gathered supplier share settles. Picked once with your supplier, then it runs itself.</p>
            </div>
            <div className="feat">
              <div className="term-num">Cushion</div>
              <h3>A cushion in the till</h3>
              <p>An agreed cushion stays in the till first, so a slow morning never empties the drawer.</p>
            </div>
            <div className="feat">
              <div className="term-num">Grace</div>
              <h3>Room when sales run slow</h3>
              <p>Either side can propose extending the term. It only changes when both sides agree, in the open.</p>
            </div>
            <div className="feat">
              <div className="term-num">Disputes</div>
              <h3>Flag it, propose a fix</h3>
              <p>Something looks wrong, flag the sale and propose an adjustment. Nothing changes until both sides accept.</p>
            </div>
          </div>
        </div>
      </section>

      <section className="block" id="trust" style={{ paddingTop: 10 }}>
        <div className="wrap">
          <div className="sec-head">
            <h2>Trust, written down.</h2>
            <p>
              Both sides agree before stock moves: sales of advance stock go through Rovlo, cash outside still owes the
              supplier share, and the supplier can pause the next advance.
            </p>
          </div>
          <div className="feat-grid">
            <div className="feat">
              <div className="icon"><Icon name="bell" size={26} /></div>
              <h3>No sale recorded?</h3>
              <p>A quiet till raises a check-in, not an accusation. The shop answers it, and the record shows the answer.</p>
            </div>
            <div className="feat">
              <div className="icon"><Icon name="receipt" size={26} /></div>
              <h3>Cash share due</h3>
              <p>A cash sale recorded by hand still shows the supplier share due. Pay it and the advance stays on track.</p>
              <div className="mini">
                <div className="kv"><span>Cash sale</span><b>5 RVD</b></div>
                <div className="kv"><span>Supplier share due</span><b>3 RVD</b></div>
                <div className="kv"><span>Owed after paying</span><b>85 → 82 RVD</b></div>
              </div>
            </div>
            <div className="feat">
              <div className="icon"><Icon name="shield" size={26} /></div>
              <h3>Credit history</h3>
              <p>Recorded sales and settled shares build history. Clean history earns larger, faster restock.</p>
            </div>
          </div>
        </div>
      </section>

      <section className="block" id="settle" style={{ paddingTop: 10 }}>
        <div className="wrap">
          <div className="bigcard">
            <div className="sec-head" style={{ marginBottom: 30 }}>
              <h2>
                Balance in RVD or CKB.
                <br />
                More ways to settle.
              </h2>
              <p>Debt stays counted in RVD so it never changes size while waiting.</p>
            </div>
            <div className="feat-grid">
              <div className="feat flat">
                <span className="step-num">BALANCE</span>
                <h3>RVD | CKB toggle</h3>
                <p>Home and Receiving show either balance, each as its own asset, never converted quietly. Debt stays counted in RVD.</p>
              </div>
              <div className="feat flat">
                <span className="step-num">HELD</span>
                <h3>Money held until stock is confirmed</h3>
                <p>Advance money can wait for a short time, then release when the stock is confirmed, or return if time runs out.</p>
              </div>
              <div className="feat flat">
                <span className="step-num">PAY</span>
                <h3>Pay in RVD today</h3>
                <p>Pay in CKB opens once a supplier-agreed rate exists, so no rate is ever guessed.</p>
              </div>
              <div className="feat flat">
                <span className="step-num">ALERTS</span>
                <h3>Phone alerts</h3>
                <p>Settled sales, advances and invites can reach your phone. A tap opens the receipt.</p>
              </div>
            </div>
          </div>
        </div>
      </section>

      <section className="block orbit-sec" id="proof">
        <div className="wrap">
          <div className="orbit-grid">
            <div>
              <div className="sec-head" style={{ marginBottom: 6 }}>
                <h2>A receipt both sides can point at</h2>
                <p>
                  Every split lands on the shared record with its payment reference attached. One sale, fully told: 5.00
                  paid, 3.00 settled, 2.00 kept.
                </p>
              </div>
              <ul className="checklist">
                <li>
                  <span className="tick"><Icon name="check" size={14} width={2.6} /></span>
                  <span><b>Every number can be checked back to its sales</b>, so neither side has to take a total on faith.</span>
                </li>
                <li>
                  <span className="tick"><Icon name="check" size={14} width={2.6} /></span>
                  <span><b>Corrections amend, never rewrite.</b> A refund or adjustment is added to the record, the original stays visible.</span>
                </li>
                <li>
                  <span className="tick"><Icon name="check" size={14} width={2.6} /></span>
                  <span><b>Suppliers settle without chasing,</b> so advancing stock again stops feeling like a gamble.</span>
                </li>
              </ul>
              <button type="button" className="btn" style={{ marginTop: 28 }} onClick={() => goAuth('create')}>
                Choose your side <Icon name="arrow" size={18} />
              </button>
            </div>
            <div className="receipt proof-receipt" aria-label="Example sale receipt">
              <div className="proof-head">
                <span className="success-art small"><Icon name="check" size={26} width={2.6} /></span>
                <span>
                  <b>Transaction successful</b>
                  <br />
                  <span className="muted">Confirmed by the receiving side · Counter 1</span>
                </span>
                <span className="tag example">Example</span>
              </div>
              <div className="kv"><span>Sale · Paid</span><b>5.00 RVD</b></div>
              <div className="kv"><span>Supplier share · Settled</span><b>3.00 RVD</b></div>
              <div className="kv"><span>You keep · Margin</span><b>2.00 RVD</b></div>
              <div className="kv">
                <span>Payment reference</span>
                <b className="mono">0xb93a98a1… <span className="muted">(example)</span></b>
              </div>
            </div>
          </div>
        </div>
      </section>

      <section className="block" id="stack">
        <div className="wrap">
          <div className="sec-head">
            <h2>Built on Fiber</h2>
            <p>Rovlo settles each split over Fiber payment channels. Three pieces do the work:</p>
          </div>
          <div className="stack-grid">
            <div className="stack-card">
              <span className="tag active">Settlement</span>
              <h3>Fiber Network</h3>
              <p>Payment channels carry each sale and its split. Receipts show the payment reference and whether the receiving side confirmed it.</p>
            </div>
            <div className="stack-card">
              <span className="tag example">Security</span>
              <h3>CKB</h3>
              <p>CKB is the network coin behind Fiber. During the trial it covers the cost of receiving payments.</p>
            </div>
            <div className="stack-card">
              <span className="tag waiting">Trial unit</span>
              <h3>RVD</h3>
              <p>
                Said plainly: RVD is a testnet trial unit with no cash value and cannot be exchanged for money. Amounts
                on this page are examples of how the split works, not offers of credit.
              </p>
            </div>
          </div>
        </div>
      </section>

      <section className="block" id="faq" style={{ paddingTop: 6 }}>
        <div className="wrap">
          <div className="sec-head">
            <h2>Questions both sides ask first</h2>
          </div>
          <div className="faq">
            <details>
              <summary>What if I have a slow week?</summary>
              <p>
                Repayment rides on sales, not on a due date. No sale means no split that day, and the advance simply
                waits. If the slow stretch drags, either side can propose a grace extension.
              </p>
            </details>
            <details>
              <summary>Who decides the supplier share?</summary>
              <p>
                You and your supplier, together, when the relationship is created. The 60% here is an example. A smaller
                share clears the advance slower but leaves you more of each sale.
              </p>
            </details>
            <details>
              <summary>How do I fund my till?</summary>
              <p>
                Receiving inside Rovlo walks you through it, step by step. On testnet, CKB comes from the free
                faucet. Customers can claim trial RVD into their wallet from the footer below, once every 24 hours.
              </p>
            </details>
            <details>
              <summary>Can my supplier see all my sales?</summary>
              <p>
                Your supplier sees the sales that split toward their advance, with receipts. Sales outside that
                relationship are not part of it.
              </p>
            </details>
            <details>
              <summary>Do customers need a Rovlo account?</summary>
              <p>
                No. Customers scan the shop QR code, connect their wallet on the pay page, and pay the amount the shop set. Only suppliers and
                shop owners register.
              </p>
            </details>
            <details>
              <summary>What if a shop sells for cash outside Rovlo?</summary>
              <p>
                Rovlo cannot see cash it never touches. The agreed terms still owe the supplier share, a quiet till
                raises a check-in, and the supplier can pause the next advance.
              </p>
            </details>
          </div>
        </div>
      </section>

      <footer>
        <div className="wrap">
          <div className="foot-grid">
            <div>
              <button type="button" className="logo" aria-label="Rovlo home" onClick={() => window.scrollTo({ top: 0, behavior: 'smooth' })}>
                <BrandLockup dark />
              </button>
              <h2 style={{ marginTop: 22 }}>
                Stock the shelf.
                <br />
                Settle every sale.
              </h2>
              <p className="sub">Register as a supplier or a shop owner, and agree your terms together.</p>
              <div className="trial-trycard">
                <span className="trial-chip">TESTNET TRIAL</span>
                <h3>Try Rovlo as a customer</h3>
                <p>Claim 100 trial RVD and 170 testnet CKB into your own wallet. Then scan the shop QR code and connect the same wallet on the pay page to pay. No Rovlo account.</p>
                <div className="trial-tryrow">
                  <div className="trial-amt">100 <small>RVD</small></div>
                  <a className="trial-btn" href="#/trial">Claim trial RVD</a>
                </div>
                <p className="trial-try-note">RVD is a testnet trial unit with no cash value. One claim per wallet every 24 hours.</p>
              </div>
              <NotifyForm />
            </div>
            <div className="foot-links">
              <div>
                <h4>Product</h4>
                {NAV.slice(0, 5).map(([id, label]) => (
                  <button key={id} type="button" className="foot-link" onClick={() => scrollToId(id)}>
                    {label}
                  </button>
                ))}
              </div>
              <div>
                <h4>Your side</h4>
                <button type="button" className="foot-link" onClick={() => goAuth('create', 'supplier')}>Register as supplier</button>
                <button type="button" className="foot-link" onClick={() => goAuth('create', 'shop')}>Register as shop owner</button>
                <button type="button" className="foot-link" onClick={() => goAuth('signin')}>Sign in</button>
                <button type="button" className="foot-link" onClick={() => scrollToId('faq')}>Questions</button>
              </div>
            </div>
          </div>
          <div className="foot-base">
            <span>© 2026 Rovlo. Supplier credit, settled at the till.</span>
            <span>Figures shown are examples. RVD is a testnet trial unit with no cash value.</span>
          </div>
        </div>
      </footer>
    </div>
  )
}
