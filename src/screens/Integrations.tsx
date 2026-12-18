import { useState } from 'react'
import type { FormEvent } from 'react'
import { client, ServiceError } from '../api/client'
import type { ApiKey, ApiKeyCreated, ApiScope, WebhookEvent, WebhookSubscription, WebhookSubscriptionCreated } from '../api/client'
import { ApiScope as ApiScopeValues, WebhookEvent as WebhookEventValues } from '../types'
import { validateApiScopes, validateWebhookEvents, validateWebhookUrl } from '../../contract/src/validate.ts'
import { RequireSession } from '../components/AccountForm'
import { roleCanManageTills, useRole } from '../api/roles'
import { useLive } from '../api/useLive'
import { LiveView } from '../components/LiveView'
import { shortDateTime } from '../api/dates'

const SCOPE_LABELS: Record<ApiScope, string> = {
  'sales.create': 'Create sales',
  'advances.create': 'Record stock advances',
  'records.read': 'Read records, sales, and receipts',
  'settlement.read': 'Read payments and what is owed',
}

const EVENT_LABELS: Record<WebhookEvent, string> = {
  'sale.paid': 'A sale is paid',
  'sale.refunded': 'A sale is refunded',
  'advance.confirmed': 'A stock advance is confirmed',
  'obligation.pending': 'A repayment is waiting to settle',
  'obligation.settled': 'A repayment settles',
  'obligation.disputed': 'A repayment is flagged',
}

export default function Integrations() {
  return (
    <RequireSession heading="Connections">
      <IntegrationsBody />
    </RequireSession>
  )
}

function IntegrationsBody() {
  const [role] = useRole()
  const [keyLabel, setKeyLabel] = useState('')
  const [keyScopes, setKeyScopes] = useState<ApiScope[]>([])
  const [createdKey, setCreatedKey] = useState<ApiKeyCreated | null>(null)
  const [webhookUrl, setWebhookUrl] = useState('')
  const [webhookEvents, setWebhookEvents] = useState<WebhookEvent[]>([])
  const [createdWebhook, setCreatedWebhook] = useState<WebhookSubscriptionCreated | null>(null)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  // The service lists the caller's own keys and subscriptions, so
  // this screen reads from there instead of keeping its own copy.
  // A listed key never carries its secret; a listed subscription
  // never carries its signing secret.
  const keysLive = useLive<ApiKey[]>(() => client.listApiKeys(), [])
  const webhooksLive = useLive<WebhookSubscription[]>(() => client.listWebhooks(), [])

  if (!roleCanManageTills(role)) {
    return (
      <section aria-labelledby="integrations-title">
        <div className="vhead"><div><div className="lbl">Settings</div><h1 id="integrations-title">Connections</h1><p>API keys and webhooks for your other systems.</p></div></div>
        <p>API keys and webhooks are for the owner. Switch to the owner above to manage them.</p>
      </section>
    )
  }

  function toggle<T>(list: T[], value: T): T[] {
    return list.includes(value) ? list.filter((item) => item !== value) : [...list, value]
  }

  async function createKey(event: FormEvent) {
    event.preventDefault()
    const problems = validateApiScopes(keyScopes)
    if (keyLabel.trim().length === 0) {
      setError('Give the key a name, so you know what it is for.')
      return
    }
    if (problems.length > 0) {
      setError('Choose at least one permission for the key.')
      return
    }
    setBusy(true)
    setError(null)
    setMessage(null)
    try {
      const created = await client.createApiKey(keyLabel.trim(), keyScopes)
      setCreatedKey(created)
      setKeyLabel('')
      setKeyScopes([])
      keysLive.reload()
      setMessage('Key created. Its secret is shown once below, keep it safe.')
    } catch (caught: unknown) {
      setError(caught instanceof ServiceError ? caught.message : 'The service could not be reached.')
    } finally {
      setBusy(false)
    }
  }

  async function revoke(id: string) {
    setBusy(true)
    setError(null)
    setMessage(null)
    try {
      await client.revokeApiKey(id)
      keysLive.reload()
      setMessage(`Key ${id} is revoked. Calls with it will no longer work.`)
    } catch (caught: unknown) {
      setError(caught instanceof ServiceError ? caught.message : 'The service could not be reached.')
    } finally {
      setBusy(false)
    }
  }

  async function createWebhook(event: FormEvent) {
    event.preventDefault()
    const urlProblems = validateWebhookUrl(webhookUrl.trim())
    if (urlProblems.length > 0) {
      setError('That address cannot receive webhooks. Use https and carry no sign-in details.')
      return
    }
    const eventProblems = validateWebhookEvents(webhookEvents)
    if (eventProblems.length > 0) {
      setError('Choose at least one event to send.')
      return
    }
    setBusy(true)
    setError(null)
    setMessage(null)
    try {
      const created = await client.createWebhook(webhookUrl.trim(), webhookEvents)
      setCreatedWebhook(created)
      setWebhookUrl('')
      setWebhookEvents([])
      webhooksLive.reload()
      setMessage('Subscription created. Its signing secret is shown once below, keep it safe.')
    } catch (caught: unknown) {
      setError(caught instanceof ServiceError ? caught.message : 'The service could not be reached.')
    } finally {
      setBusy(false)
    }
  }

  async function disable(id: string) {
    setBusy(true)
    setError(null)
    setMessage(null)
    try {
      await client.disableWebhook(id)
      webhooksLive.reload()
      setMessage('Subscription switched off. Deliveries stop, and pending deliveries close without sending.')
    } catch (caught: unknown) {
      setError(caught instanceof ServiceError ? caught.message : 'The service could not be reached.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <section aria-labelledby="integrations-title">
      <div className="vhead"><div><div className="lbl">Settings</div><h1 id="integrations-title">Connections</h1><p>API keys and webhooks for your other systems.</p></div></div>
      <p className="lede">
        Let a till or a bookkeeping tool read and write the same records as this app, with a key that
        carries only the permissions you grant. A key acts as your shop, so it reaches only your records.
        Endpoint and rate details are in the developer docs.
      </p>
      {message && <p role="status">{message}</p>}
      {error && <p role="alert">{error}</p>}

      <div className="resp-conn-grid">
      <div className="resp-conn-col">
      <h2>API keys</h2>
      <p>
        A key is sent as a bearer token, exactly like a sign-in. A key
        without the permission a call needs is refused, and the refusal is written to the record. Key secrets
        start with rvk_live_.
      </p>
      <form onSubmit={createKey}>
        <div className="field">
          <label htmlFor="key-label">Key name</label>
          <input
            id="key-label"
            name="key-label"
            type="text"
            autoComplete="off"
            value={keyLabel}
            onChange={(event) => setKeyLabel(event.target.value)}
            required
          />
          <p className="hint">For example, the name of the till this key belongs to.</p>
        </div>
        <fieldset>
          <legend>Permissions</legend>
          {(Object.values(ApiScopeValues) as ApiScope[]).map((scope) => (
            <label key={scope}>
              <input
                type="checkbox"
                checked={keyScopes.includes(scope)}
                onChange={() => setKeyScopes(toggle(keyScopes, scope))}
              />{' '}
              {SCOPE_LABELS[scope]}
            </label>
          ))}
        </fieldset>
        <button type="submit" disabled={busy}>
          {busy ? 'Creating key…' : 'Create key'}
        </button>
      </form>
      {createdKey && (
        <div className="card" role="status">
          <h3>Keep this secret safe</h3>
          <p>
            <code>{createdKey.secret}</code>
          </p>
          <p>
            This secret appears once and cannot be read back. If you lose it, revoke the key below and
            make a fresh one.
          </p>
        </div>
      )}
      <h3>Your keys</h3>
      <LiveView
        live={keysLive}
        what="your API keys"
        emptyTitle="No keys yet"
        emptyBody="Keys you create appear here, including revoked ones."
      >
        {(keys) =>
          keys.length === 0 ? (
            <p>No keys yet. Create one above.</p>
          ) : (
            <ul>
              {keys.map((key) => (
                <li key={key.id}>
                  <strong>{key.label}</strong>, {key.id}, {key.scopes.map((scope) => SCOPE_LABELS[scope]).join(', ')}
                  {key.revokedAt ? (
                    <>, revoked {shortDateTime(key.revokedAt)}</>
                  ) : (
                    <>
                      {' '}
                      <button type="button" className="secondary" disabled={busy} onClick={() => void revoke(key.id)}>
                        Revoke
                      </button>
                    </>
                  )}
                </li>
              ))}
            </ul>
          )
        }
      </LiveView>

      </div>
      <div className="resp-conn-col">
      <h2>Webhooks</h2>
      <p>
        Webhooks push record changes to an address you control, with a signature you check before
        trusting the message. A delivery that gets no answer is tried again after 30 seconds, doubling
        each time up to 30 minutes, for up to 5 attempts, with the same message.
      </p>
      <p className="hint">
        Receivers check each delivery with the contract check verifyWebhookSignature(secret, rawBody,
        signatureHeader), using the signing secret from the creation answer.
      </p>
      <form onSubmit={createWebhook}>
        <div className="field">
          <label htmlFor="webhook-url">Address</label>
          <input
            id="webhook-url"
            name="webhook-url"
            type="url"
            autoComplete="off"
            value={webhookUrl}
            onChange={(event) => setWebhookUrl(event.target.value)}
            required
          />
          <p className="hint">An https address you control. Do not carry sign-in details.</p>
        </div>
        <fieldset>
          <legend>Events to send</legend>
          {(Object.values(WebhookEventValues) as WebhookEvent[]).map((eventName) => (
            <label key={eventName}>
              <input
                type="checkbox"
                checked={webhookEvents.includes(eventName)}
                onChange={() => setWebhookEvents(toggle(webhookEvents, eventName))}
              />{' '}
              {EVENT_LABELS[eventName]}
            </label>
          ))}
        </fieldset>
        <button type="submit" disabled={busy}>
          {busy ? 'Subscribing…' : 'Subscribe'}
        </button>
      </form>
      {createdWebhook && (
        <div className="card" role="status">
          <h3>Keep this signing secret safe</h3>
          <p>
            <code>{createdWebhook.secret}</code>
          </p>
          <p>
            Receivers check each delivery against this secret. It appears once and cannot be read back.
          </p>
        </div>
      )}
      <h3>Your subscriptions</h3>
      <LiveView
        live={webhooksLive}
        what="your webhook subscriptions"
        emptyTitle="No subscriptions yet"
        emptyBody="Subscriptions you create appear here, including switched-off ones."
      >
        {(webhooks) =>
          webhooks.length === 0 ? (
            <p>No subscriptions yet. Create one above.</p>
          ) : (
            <ul>
              {webhooks.map((item) => (
                <li key={item.id}>
                  <strong>{item.url}</strong>, {item.id}, {item.events.map((eventName) => EVENT_LABELS[eventName]).join(', ')}
                  {item.disabledAt ? (
                    <>, switched off {shortDateTime(item.disabledAt)}</>
                  ) : (
                    <>
                      {' '}
                      <button type="button" className="secondary" disabled={busy} onClick={() => void disable(item.id)}>
                        Switch off
                      </button>
                    </>
                  )}
                </li>
              ))}
            </ul>
          )
        }
      </LiveView>
      </div>
      </div>
    </section>
  )
}
