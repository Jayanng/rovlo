import { useState } from 'react'
import './balancePay.css'

export function BalanceToggle({
  title,
  rvd,
  ckb,
  rvdNote,
  ckbNote,
  debtNote,
}: {
  title: string
  rvd: string
  ckb: string
  rvdNote: string
  ckbNote: string
  debtNote?: string
}) {
  const [asset, setAsset] = useState<'RVD' | 'CKB'>('RVD')
  const selected = asset === 'RVD' ? rvd : ckb
  const [figure, ...unitParts] = selected.split(' ')
  const unit = unitParts.join(' ')
  return (
    <article className="cs-balance" aria-label={title}>
      <div className="cs-balance-head">
        <h3>{title}</h3>
        <div className="cs-seg" role="tablist" aria-label={`${title} asset`}>
          {(['RVD', 'CKB'] as const).map((code) => (
            <button
              key={code}
              type="button"
              role="tab"
              aria-selected={asset === code}
              className={asset === code ? 'on' : ''}
              onClick={() => setAsset(code)}
            >
              {code}
            </button>
          ))}
        </div>
      </div>
      <div className="cs-balance-figure">
        {figure} {unit && <small>{unit}</small>}
      </div>
      <p>{asset === 'RVD' ? rvdNote : ckbNote}</p>
      {debtNote && <p className="cs-debt">{debtNote}</p>}
    </article>
  )
}

export function PayAssetChoice({
  amountWords,
  supplierWords,
  keptWords,
}: {
  amountWords?: string
  supplierWords?: string
  keptWords?: string
}) {
  return (
    <section className="cs-pay" aria-label="Customer pay asset">
      <h3>How the customer pays</h3>
      <p>Sale priced in RVD. Debt stays counted in RVD.</p>
      <div className="cs-pay-grid">
        <div className="cs-pay-option selected">
          <span>Pay in RVD</span>
          <b>{amountWords ?? 'Priced at the sale'}</b>
          <small>Split {supplierWords ?? 'agreed share'} to supplier · {keptWords ?? 'the rest'} kept</small>
        </div>
        <button type="button" className="cs-pay-option" disabled aria-disabled="true">
          <span>Pay in CKB</span>
          <b>Needs agreed rate</b>
          <small>Agree a CKB rate with your supplier first. No rate is guessed.</small>
        </button>
      </div>
    </section>
  )
}
