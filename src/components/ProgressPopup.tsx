import { useState } from 'react'
import { useSheetBehaviour } from './ConfirmSheet'

// Staged progress sheet for every money action, in the approved design
// sheet shape. The title names the action; each stage is done,
// running, waiting, or failed, written for the merchant. The sheet
// stays until the action finishes. The one close control collapses
// it to a slim banner at the top; tapping the banner reopens it.
// Closing never cancels the action. On failure the failed stage names the reason
// in plain words, with the next action. The running stage is
// announced to screen readers as it changes.
export type ProgressStageState = 'done' | 'running' | 'waiting' | 'failed'

export interface ProgressStage {
  label: string
  state: ProgressStageState
  detail?: string
}

export function ProgressPopup({
  title,
  stages,
  failedAction,
}: {
  title: string
  stages: ProgressStage[]
  failedAction?: { label: string; onClick: () => void }
}) {
  const [hidden, setHidden] = useState(false)
  const sheetRef = useSheetBehaviour(() => setHidden(true), !hidden)
  const running = stages.find((stage) => stage.state === 'running')
  const failed = stages.find((stage) => stage.state === 'failed')

  if (hidden) {
    return (
      <button type="button" className="popup-banner" onClick={() => setHidden(false)}>
        {title}: {failed ? 'needs your attention' : running ? running.label : 'waiting'}. Tap to open.
      </button>
    )
  }

  return (
    <div className="overlay on" role="dialog" aria-modal="true" aria-label={title}>
      <div className="sheet" ref={sheetRef} aria-live="polite">
        <div className="grab" aria-hidden="true" />
        <div className="sheet-head">
          <div style={{ flex: 1, minWidth: 0 }}>
            <h2>{title}</h2>
          </div>
          <button type="button" className="xbtn" aria-label="Close" onClick={() => setHidden(true)}>
            ✕
          </button>
        </div>
        <ol className="steps">
          {stages.map((stage) => (
            <li
              key={stage.label}
              className={stage.state === 'done' ? 'done' : stage.state === 'running' ? 'now' : stage.state === 'failed' ? 'failed' : ''}
              aria-current={stage.state === 'running' ? 'step' : undefined}
            >
              <span>
                {stage.label}
                {stage.detail ? (
                  <span className={`step-detail${stage.state === 'failed' ? ' failed-text' : ''}`}>{stage.detail}</span>
                ) : null}
              </span>
            </li>
          ))}
        </ol>
        {failedAction && (
          <div className="actions">
            <button type="button" className="btn lime full" onClick={failedAction.onClick}>
              {failedAction.label}
            </button>
          </div>
        )}
      </div>
    </div>
  )
}
