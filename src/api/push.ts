import { apiBase, getToken, newIdempotencyKey } from './client'

// Web push, client side. The backend owns the sending keys and the
// stored subscriptions; this module asks it for the public key,
// registers this browser's subscription against the signed-in shop,
// and keeps the shop's alert choices on the backend so they apply
// to every subscribed device, not just this one.

export interface PushConfig {
  enabled: boolean
  publicKey: string | null
}

export interface PushPreferences {
  saleSettled: boolean
  advance: boolean
  liquidityLow: boolean
  invites: boolean
  weeklySummary: boolean
  subscribedDevices: number
}

export type PushPreferenceKey = 'saleSettled' | 'advance' | 'liquidityLow' | 'invites' | 'weeklySummary'

export interface PushTestResult {
  sent: number
  failed: number
}

async function pushRequest<T>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  const token = getToken()
  if (token) headers.Authorization = `Bearer ${token}`
  if (init.method && init.method !== 'GET') headers['Idempotency-Key'] = newIdempotencyKey()
  let response: Response
  try {
    response = await fetch(`${apiBase()}${path}`, {
      method: init.method ?? 'GET',
      headers,
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    })
  } catch {
    throw new Error('The service could not be reached. Check your connection and try again.')
  }
  let data: unknown = null
  try {
    data = await response.json()
  } catch {
    data = null
  }
  if (!response.ok) {
    const message = (data as { error?: { message?: unknown } } | null)?.error?.message
    throw new Error(typeof message === 'string' ? message : 'The service could not complete that request.')
  }
  return data as T
}

export function getPushConfig(): Promise<PushConfig> {
  return pushRequest<PushConfig>('/push/config')
}

export function getPushPreferences(): Promise<PushPreferences> {
  return pushRequest<PushPreferences>('/push/preferences')
}

export function putPushPreferences(prefs: PushPreferences): Promise<PushPreferences> {
  const { saleSettled, advance, liquidityLow, invites, weeklySummary } = prefs
  return pushRequest<PushPreferences>('/push/preferences', {
    method: 'PUT',
    body: { saleSettled, advance, liquidityLow, invites, weeklySummary },
  })
}

export function postPushSubscription(subscription: PushSubscription): Promise<unknown> {
  return pushRequest('/push/subscriptions', { method: 'POST', body: subscription.toJSON() })
}

export function deletePushSubscription(endpoint: string): Promise<unknown> {
  return pushRequest('/push/subscriptions', { method: 'DELETE', body: { endpoint } })
}

export function postPushTest(): Promise<PushTestResult> {
  return pushRequest<PushTestResult>('/push/test', { method: 'POST', body: {} })
}

// What this browser can do. iPhone and iPad Safari only allow push
// for web apps added to the Home Screen, so that case gets its own
// answer and its own steps instead of a plain "unsupported".
export type PushSupport = 'supported' | 'unsupported' | 'ios-needs-home-screen'

export function isIosDevice(): boolean {
  const ua = window.navigator.userAgent
  return /iPhone|iPad|iPod/.test(ua) || (ua.includes('Macintosh') && window.navigator.maxTouchPoints > 1)
}

export function isStandaloneApp(): boolean {
  const nav = window.navigator as Navigator & { standalone?: boolean }
  return window.matchMedia('(display-mode: standalone)').matches || nav.standalone === true
}

export function pushSupport(): PushSupport {
  if (isIosDevice() && !isStandaloneApp()) return 'ios-needs-home-screen'
  if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) {
    return 'unsupported'
  }
  return 'supported'
}

export function notificationPermission(): NotificationPermission | 'unsupported' {
  if (!('Notification' in window)) return 'unsupported'
  return Notification.permission
}

// Registered once at startup so a push can arrive before the shop
// ever opens Settings, and again on demand before subscribing.
export async function registerServiceWorker(): Promise<ServiceWorkerRegistration | null> {
  if (!('serviceWorker' in navigator)) return null
  try {
    const registration = await navigator.serviceWorker.register('/sw.js', {
      scope: '/',
      updateViaCache: 'none',
    })
    await registration.update().catch(() => undefined)
    return registration
  } catch {
    return null
  }
}

function urlBase64ToUint8Array(base64: string): Uint8Array {
  const padding = '='.repeat((4 - (base64.length % 4)) % 4)
  const raw = window.atob((base64 + padding).replace(/-/g, '+').replace(/_/g, '/'))
  const bytes = new Uint8Array(raw.length)
  for (let i = 0; i < raw.length; i += 1) bytes[i] = raw.charCodeAt(i)
  return bytes
}

export async function currentSubscription(): Promise<PushSubscription | null> {
  if (pushSupport() !== 'supported') return null
  const registration = await registerServiceWorker()
  if (!registration) return null
  try {
    return await registration.pushManager.getSubscription()
  } catch {
    return null
  }
}

// Ask the browser, subscribe with the backend's public key, and
// store the subscription against the signed-in shop. The caller
// shows the explanation sheet first; this is the step where the
// browser's own permission prompt appears.
export async function enablePushOnThisDevice(): Promise<PushSubscription> {
  const config = await getPushConfig()
  if (!config.enabled || !config.publicKey) {
    throw new Error('Push is not switched on yet, so this device was not subscribed.')
  }
  const registration = await registerServiceWorker()
  if (!registration) throw new Error('This browser could not register the notification worker.')
  await navigator.serviceWorker.ready
  const permission = await Notification.requestPermission()
  if (permission !== 'granted') {
    throw new Error(permission === 'denied' ? 'permission-denied' : 'permission-dismissed')
  }
  const existing = await registration.pushManager.getSubscription()
  const subscription =
    existing ??
    (await registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(config.publicKey) as BufferSource,
    }))
  await postPushSubscription(subscription)
  return subscription
}

export async function disablePushOnThisDevice(): Promise<void> {
  const subscription = await currentSubscription()
  if (!subscription) return
  await deletePushSubscription(subscription.endpoint)
  await subscription.unsubscribe()
}
