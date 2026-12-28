import type { Coupon } from './coupons'

// ─── 通知設定 ────────────────────────────────────────────────

export interface NotifySettings {
  /** アプリを開いたときに期限通知を出すか */
  enabled: boolean
  /** 何日前から「期限が近い」とみなすか */
  days: number
}

const SETTINGS_KEY = 'gifty:notify'
const NOTIFIED_ON_KEY = 'gifty:notifiedOn'
const DEFAULT_SETTINGS: NotifySettings = { enabled: false, days: 7 }

export const NOTIFY_DAY_OPTIONS = [3, 7, 14, 30]

const listeners = new Set<() => void>()
let cachedRaw: string | null | undefined
let cachedSettings: NotifySettings = DEFAULT_SETTINGS

/** useSyncExternalStore 用。中身が変わらない限り同じオブジェクトを返す */
export function getNotifySettings(): NotifySettings {
  let raw: string | null = null
  try { raw = localStorage.getItem(SETTINGS_KEY) } catch { /* 読めなければ既定値 */ }
  if (raw !== cachedRaw) {
    cachedRaw = raw
    try { cachedSettings = { ...DEFAULT_SETTINGS, ...(raw ? JSON.parse(raw) : {}) } }
    catch { cachedSettings = DEFAULT_SETTINGS }
  }
  return cachedSettings
}

export function getServerNotifySettings(): NotifySettings {
  return DEFAULT_SETTINGS
}

export function setNotifySettings(patch: Partial<NotifySettings>): void {
  localStorage.setItem(SETTINGS_KEY, JSON.stringify({ ...getNotifySettings(), ...patch }))
  listeners.forEach((l) => l())
}

export function subscribeNotifySettings(onChange: () => void): () => void {
  listeners.add(onChange)
  const onStorage = (e: StorageEvent) => { if (e.key === SETTINGS_KEY) onChange() }
  window.addEventListener('storage', onStorage)
  return () => {
    listeners.delete(onChange)
    window.removeEventListener('storage', onStorage)
  }
}

// ─── 実行環境 ────────────────────────────────────────────────

export function isNotificationSupported(): boolean {
  return typeof window !== 'undefined' && 'Notification' in window
}

export function isIOS(): boolean {
  return /iPad|iPhone|iPod/.test(navigator.userAgent)
    || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
}

/** ホーム画面から起動しているか */
export function isStandalone(): boolean {
  return window.matchMedia('(display-mode: standalone)').matches
    || (navigator as Navigator & { standalone?: boolean }).standalone === true
}

export function registerServiceWorker(): void {
  if (!('serviceWorker' in navigator)) return
  navigator.serviceWorker.register('/sw.js', { scope: '/', updateViaCache: 'none' }).catch((e) => {
    console.warn('Service Worker の登録に失敗しました', e)
  })
}

// ─── 通知の表示 ──────────────────────────────────────────────

async function show(title: string, body: string): Promise<void> {
  const options: NotificationOptions = { body, icon: '/icons/icon-192.png', badge: '/icons/icon-192.png', tag: 'gifty-expiry' }
  // iPhone のホーム画面アプリは Service Worker 経由でしか通知を出せない
  const registration = 'serviceWorker' in navigator ? await navigator.serviceWorker.getRegistration() : undefined
  if (registration) {
    await registration.showNotification(title, options)
  } else {
    new Notification(title, options)
  }
}

export async function requestNotificationPermission(): Promise<NotificationPermission> {
  if (!isNotificationSupported()) return 'denied'
  return Notification.requestPermission()
}

export async function sendTestNotification(): Promise<void> {
  await show('ギフト券・クーポン', '通知のテストです。期限が近いクーポンがあると、このように通知します。')
}

function todayYmd(): string {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

/**
 * 期限が近い未使用クーポンがあれば通知する（1日1回まで）。
 * daysLeft は呼び出し側の計算を使う（0=本日まで）。
 */
export async function notifyExpiringIfNeeded(
  coupons: Coupon[],
  getDaysLeft: (c: Coupon) => number | null,
): Promise<void> {
  const settings = getNotifySettings()
  if (!settings.enabled || !isNotificationSupported() || Notification.permission !== 'granted') return

  const today = todayYmd()
  if (localStorage.getItem(NOTIFIED_ON_KEY) === today) return

  const expiring = coupons
    .filter((c) => !c.used)
    .map((c) => ({ c, days: getDaysLeft(c) }))
    .filter((x): x is { c: Coupon; days: number } => x.days !== null && x.days >= 0 && x.days <= settings.days)
    .sort((a, b) => a.days - b.days)
  if (expiring.length === 0) return

  const lines = expiring.slice(0, 3).map(({ c, days }) => `・${c.name}（${days === 0 ? '本日まで' : `あと${days}日`}）`)
  if (expiring.length > 3) lines.push(`ほか ${expiring.length - 3} 件`)

  try {
    await show(`期限が近いクーポンが ${expiring.length} 件あります`, lines.join('\n'))
    localStorage.setItem(NOTIFIED_ON_KEY, today)
  } catch (e) {
    console.warn('通知の表示に失敗しました', e)
  }
}
