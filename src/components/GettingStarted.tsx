// Guided helper for new users: one step at a time, each with a
// title, one sentence, and one action. Done steps leave the list;
// the count in the heading carries them. The receiving step shows
// how much the shop is ready to receive, in plain words, and only
// when a real figure is known. Dismissable; reopened from
// "Getting started" in the account screen.
export interface HelperStep {
  id: string
  title: string
  body: string
  done: boolean
  actionLabel?: string
  actionHref?: string
  capacityFigure?: string
}

const DISMISSED_KEY = 'rovlo.gettingStarted.dismissed'

export function isGettingStartedDismissed(): boolean {
  try {
    return window.localStorage.getItem(DISMISSED_KEY) === 'yes'
  } catch {
    return false
  }
}

export function dismissGettingStarted(): void {
  try {
    window.localStorage.setItem(DISMISSED_KEY, 'yes')
  } catch {
    // A browser that blocks storage still runs the app for this visit.
  }
}

export function reopenGettingStarted(): void {
  try {
    window.localStorage.removeItem(DISMISSED_KEY)
  } catch {
    // A browser that blocks storage still runs the app for this visit.
  }
}

export function GettingStarted({ steps, onDismiss }: { steps: HelperStep[]; onDismiss: () => void }) {
  const doneCount = steps.filter((step) => step.done).length
  const openSteps = steps.filter((step) => !step.done)
  // The first step still open is the next one: it reads as the
  // next action, not as one more item in a list of equals.
  const nextId = openSteps[0]?.id
  return (
    <section className="card helper-card" aria-label="Getting started">
      <p className="eyebrow">Getting started</p>
      <h2 className="card-headline">
        {doneCount} of {steps.length} steps done
      </h2>
      <p className="card-support">Set up once, then sell.</p>
      {openSteps.length === 0 && <p className="helper-body">All steps are done. You are ready to sell.</p>}
      {openSteps.map((step) => (
        <div
          key={step.id}
          className={`helper-step${step.id === nextId ? ' is-next' : ''}`}
        >
          <span className="helper-tick" aria-hidden="true" />
          <div style={{ flex: 1, minWidth: 0 }}>
            <p className="helper-title">
              {step.title}{' '}
              {step.id === nextId && (
                <span className="next-chip" aria-label="Next step">
                  Next
                </span>
              )}
            </p>
            <p className="helper-body">{step.body}</p>
            {step.capacityFigure !== undefined && /\d/.test(step.capacityFigure) && (
              <p className="helper-capacity">
                Ready to receive up to {step.capacityFigure.replace(/^You can receive up to /, '')}
              </p>
            )}
            {!step.done && step.actionLabel && step.actionHref && (
              <p className="helper-action">
                <a className="btn-secondary" href={step.actionHref}>
                  {step.actionLabel}
                </a>
              </p>
            )}
          </div>
        </div>
      ))}
      <p>
        <button type="button" className="quiet" onClick={onDismiss}>
          Dismiss
        </button>
      </p>
      <p className="hint">You can open this again from Getting started on your account screen.</p>
    </section>
  )
}
