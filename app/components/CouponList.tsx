'use client'

import { useState, useEffect, useRef, useCallback, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import { subscribeCoupons, addCoupon, updateCoupon, setCouponUsed, consumeCoupon, deleteCoupon, reassignMedium, REMAINING_UNITS, type Coupon, type CouponInput, type RemainingUnit } from '@/app/lib/coupons'
import { subscribeMedia, addMedium, updateMedium, deleteMedium, reorderMedia, type Medium } from '@/app/lib/media'
import {
  subscribeNotifySettings, getNotifySettings, getServerNotifySettings, setNotifySettings, NOTIFY_DAY_OPTIONS,
  isNotificationSupported, isIOS, isStandalone, registerServiceWorker,
  requestNotificationPermission, sendTestNotification, notifyExpiringIfNeeded,
} from '@/app/lib/notify'
// 「期限が近い」とみなす日数
const SOON_DAYS = 7

// ─── 日付ユーティリティ ──────────────────────────────────────

function parseDate(ymd: string): Date | null {
  const [y, m, d] = ymd.split('-').map(Number)
  if (!y || !m || !d) return null
  return new Date(y, m - 1, d)
}

function toYmd(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

/** 有効期限のボタン: 今月末〜3か月後の月末と、半年後の月末（期限は月末が多いため） */
function expiryPresets(): { label: string; ymd: string }[] {
  const now = new Date()
  return [0, 1, 2, 3, 6].map((i) => {
    const end = new Date(now.getFullYear(), now.getMonth() + i + 1, 0)
    const label = i === 0 ? '今月末' : i === 6 ? '半年後の月末' : `${end.getMonth() + 1}月末`
    return { label, ymd: toYmd(end) }
  })
}

/** "YYYY-MM-DD" までの日数。0=本日、負数=過去、null=未設定 */
function daysUntil(ymd: string): number | null {
  const date = parseDate(ymd)
  if (!date) return null
  const today = new Date()
  today.setHours(0, 0, 0, 0)
  return Math.round((date.getTime() - today.getTime()) / 86400000)
}

/** 有効期限までの日数。0=本日まで、負数=期限切れ、null=無期限 */
function getDaysLeft(coupon: Coupon): number | null {
  return daysUntil(coupon.expiresAt)
}

function formatDate(date: Date): string {
  return date.toLocaleDateString('ja-JP', { year: 'numeric', month: 'long', day: 'numeric', weekday: 'short' })
}

function urlHost(url: string): string {
  try { return new URL(url).host } catch { return url }
}

/** 残り枚数・残高の表示（例: 3枚、1,200円） */
function formatAmount(n: number, unit: RemainingUnit): string {
  return unit === '円' ? `${n.toLocaleString('ja-JP')}円` : `${n}${unit}`
}

/** 数字以外を取り除く（全角数字は半角に） */
function toDigits(text: string): string {
  return text.replace(/[０-９]/g, (d) => String.fromCharCode(d.charCodeAt(0) - 0xfee0)).replace(/[^0-9]/g, '')
}

// ─── ConfirmDialog ───────────────────────────────────────────
/**
 * 小さなダイアログの背景。カード内から開いても、カードの半透明（使用済み・期限切れ）を
 * 受け継がないよう body 直下に描画する
 */
function DialogOverlay({ onCancel, children }: { onCancel: () => void; children: React.ReactNode }) {
  return createPortal(
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/40 backdrop-blur-sm px-6"
      onClick={(e) => { if (e.target === e.currentTarget) onCancel() }}>
      {children}
    </div>,
    document.body,
  )
}

function ConfirmDialog({ message, sub, confirmLabel = '削除する', confirmClass = 'bg-red-500 hover:bg-red-600', onConfirm, onCancel }: {
  message: string
  sub?: string
  confirmLabel?: string
  confirmClass?: string
  onConfirm: () => void
  onCancel: () => void
}) {
  return (
    <DialogOverlay onCancel={onCancel}>
      <div className="bg-white dark:bg-gray-900 rounded-2xl shadow-xl w-full max-w-xs flex flex-col gap-4 p-6">
        <div className="flex flex-col gap-1.5">
          <p className="text-sm font-semibold text-gray-900 dark:text-white">{message}</p>
          {sub && <p className="text-xs text-gray-500 dark:text-gray-400">{sub}</p>}
        </div>
        <div className="flex gap-2">
          <button onClick={onCancel}
            className="flex-1 border border-gray-200 dark:border-gray-700 text-gray-600 dark:text-gray-300 rounded-xl py-2 text-sm font-medium hover:bg-gray-50 dark:hover:bg-gray-800 transition-colors">
            キャンセル
          </button>
          <button onClick={onConfirm}
            className={`flex-1 text-white rounded-xl py-2 text-sm font-medium transition-colors ${confirmClass}`}>
            {confirmLabel}
          </button>
        </div>
      </div>
    </DialogOverlay>
  )
}

/** 残高（円）から使った金額を入力するダイアログ */
function UseAmountDialog({ name, balance, onConfirm, onCancel }: {
  name: string
  balance: number
  onConfirm: (amount: number) => void
  onCancel: () => void
}) {
  const [text, setText] = useState('')
  const amount = Number(text || 0)
  const after = Math.max(0, balance - amount)

  return (
    <DialogOverlay onCancel={onCancel}>
      <form className="bg-white dark:bg-gray-900 rounded-2xl shadow-xl w-full max-w-xs flex flex-col gap-4 p-6"
        onSubmit={(e) => { e.preventDefault(); if (amount > 0) onConfirm(amount) }}>
        <p className="text-sm font-semibold text-gray-900 dark:text-white">「{name}」で使った金額</p>
        <div className="flex flex-col gap-1.5">
          <div className="flex items-center gap-2 border border-gray-200 rounded-xl px-3.5 py-2.5 focus-within:border-emerald-400 focus-within:ring-2 focus-within:ring-emerald-100 dark:bg-gray-800 dark:border-gray-700 dark:focus-within:ring-emerald-900/40">
            <input type="text" inputMode="numeric" value={text} autoFocus aria-label="使った金額"
              onChange={(e) => setText(toDigits(e.target.value))} placeholder="例: 500"
              className="flex-1 min-w-0 bg-transparent outline-none text-[16px] text-gray-900 dark:text-white placeholder:text-gray-400 dark:placeholder:text-gray-500" />
            <span className="text-sm text-gray-500 dark:text-gray-400">円</span>
          </div>
          <p className="text-xs text-gray-500 dark:text-gray-400">
            残高 {formatAmount(balance, '円')}{amount > 0 && <> → {formatAmount(after, '円')}{after === 0 && '（使用済みになります）'}</>}
          </p>
        </div>
        <div className="flex gap-2">
          <button type="button" onClick={onCancel}
            className="flex-1 border border-gray-200 dark:border-gray-700 text-gray-600 dark:text-gray-300 rounded-xl py-2 text-sm font-medium hover:bg-gray-50 dark:hover:bg-gray-800 transition-colors">
            キャンセル
          </button>
          <button type="submit" disabled={amount <= 0}
            className="flex-1 bg-emerald-500 text-white rounded-xl py-2 text-sm font-medium hover:bg-emerald-600 transition-colors disabled:opacity-40">
            使う
          </button>
        </div>
      </form>
    </DialogOverlay>
  )
}

function ExpiryBadge({ daysLeft, used }: { daysLeft: number | null; used: boolean }) {
  const base = 'inline-block rounded-full text-xs font-semibold px-2 py-0.5'
  if (used) return <span className={`${base} bg-gray-100 text-gray-500 dark:bg-gray-800 dark:text-gray-400`}>使用済み</span>
  if (daysLeft === null) return <span className={`${base} bg-gray-100 text-gray-500 dark:bg-gray-800 dark:text-gray-400`}>無期限</span>
  if (daysLeft < 0) return <span className={`${base} bg-gray-200 text-gray-600 dark:bg-gray-700 dark:text-gray-300`}>期限切れ</span>
  if (daysLeft === 0) return <span className={`${base} bg-red-100 text-red-700 dark:bg-red-900/40 dark:text-red-400`}>本日まで</span>
  return (
    <span className={`${base} ${
      daysLeft <= SOON_DAYS
        ? 'bg-orange-100 text-orange-700 dark:bg-orange-900/40 dark:text-orange-400'
        : daysLeft <= 30
          ? 'bg-amber-50 text-amber-700 dark:bg-amber-900/30 dark:text-amber-400'
          : 'bg-blue-100 text-blue-700 dark:bg-blue-900/40 dark:text-blue-400'
    }`}>
      あと {daysLeft} 日
    </span>
  )
}

// ─── CouponCard ─────────────────────────────────────────────
function CouponCard({ coupon, media, onEdit, onDuplicate, onDelete, onToggleUsed, onConsume }: {
  coupon: Coupon
  media: Medium[]
  onEdit: (c: Coupon) => void
  onDuplicate: (c: Coupon) => void
  onDelete: (id: string) => void
  onToggleUsed: (c: Coupon) => void
  onConsume: (c: Coupon, amount: number) => void
}) {
  const [confirmOpen, setConfirmOpen] = useState(false)
  const [usedConfirmOpen, setUsedConfirmOpen] = useState(false)
  const [consumeOpen, setConsumeOpen] = useState(false)
  const unit = coupon.unit ?? '枚'
  const remaining = coupon.remaining ?? null
  const [copied, setCopied] = useState(false)
  const medium = media.find((m) => m.label === coupon.medium)
  const daysLeft = getDaysLeft(coupon)
  const expires = parseDate(coupon.expiresAt)
  const inactive = coupon.used || (daysLeft !== null && daysLeft < 0)

  async function copyCode() {
    try {
      await navigator.clipboard.writeText(coupon.code)
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    } catch { /* クリップボード非対応環境では何もしない */ }
  }

  return (
    <div className={`bg-white rounded-2xl shadow-sm border border-gray-100 p-5 flex flex-col gap-3 hover:shadow-md transition-all dark:bg-gray-900 dark:border-gray-800 ${inactive ? 'opacity-55' : ''}`}>
      <div className="flex items-start justify-between gap-2">
        <div className="flex-1 min-w-0 flex flex-col gap-1">
          <div className="flex items-center gap-2 flex-wrap">
            <h2 className={`text-base font-semibold text-gray-900 truncate dark:text-white ${coupon.used ? 'line-through' : ''}`}>{coupon.name}</h2>
            {coupon.medium && (
              <span className="shrink-0 text-xs bg-emerald-50 text-emerald-500 rounded-full px-2 py-0.5 font-medium dark:bg-emerald-900/40 dark:text-emerald-400">
                {medium?.emoji} {coupon.medium}
              </span>
            )}
          </div>
          {coupon.value && <p className="text-sm font-medium text-gray-700 dark:text-gray-300">{coupon.value}</p>}
        </div>
        <div className="flex items-center gap-0.5 shrink-0">
          <button onClick={() => { if (coupon.used) onToggleUsed(coupon); else setUsedConfirmOpen(true) }}
            className={`transition-colors p-1 rounded-lg ${coupon.used ? 'text-emerald-500 hover:text-gray-400 hover:bg-gray-50 dark:hover:bg-gray-800' : 'text-gray-300 hover:text-emerald-500 hover:bg-emerald-50 dark:hover:bg-emerald-900/30'}`}
            aria-label={coupon.used ? '未使用に戻す' : '使用済みにする'} title={coupon.used ? '未使用に戻す' : '使用済みにする'}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M22 11.08V12a10 10 0 1 1-5.93-9.14" />
              <polyline points="22 4 12 14.01 9 11.01" />
            </svg>
          </button>
          <button onClick={() => onEdit(coupon)} className="text-gray-300 hover:text-emerald-400 transition-colors p-1 rounded-lg hover:bg-emerald-50 dark:hover:bg-emerald-900/30" aria-label="編集">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7" />
              <path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z" />
            </svg>
          </button>
          <button onClick={() => onDuplicate(coupon)} className="text-gray-300 hover:text-emerald-400 transition-colors p-1 rounded-lg hover:bg-emerald-50 dark:hover:bg-emerald-900/30" aria-label="複製" title="複製">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
              <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
            </svg>
          </button>
          <button onClick={() => setConfirmOpen(true)} className="text-gray-300 hover:text-red-400 transition-colors p-1 rounded-lg hover:bg-red-50 dark:hover:bg-red-900/30" aria-label="削除">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <polyline points="3 6 5 6 21 6" />
              <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" />
              <path d="M10 11v6M14 11v6" />
              <path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2" />
            </svg>
          </button>
        </div>
      </div>

      {confirmOpen && (
        <ConfirmDialog
          message={`「${coupon.name}」を削除しますか？`}
          onConfirm={() => { setConfirmOpen(false); onDelete(coupon.id) }}
          onCancel={() => setConfirmOpen(false)}
        />
      )}
      {usedConfirmOpen && (
        <ConfirmDialog
          message={`「${coupon.name}」を使用済みにしますか？`}
          confirmLabel="使用済みにする"
          confirmClass="bg-emerald-500 hover:bg-emerald-600"
          onConfirm={() => { setUsedConfirmOpen(false); onToggleUsed(coupon) }}
          onCancel={() => setUsedConfirmOpen(false)}
        />
      )}
      {consumeOpen && remaining !== null && (unit === '円' ? (
        <UseAmountDialog name={coupon.name} balance={remaining}
          onConfirm={(amount) => { setConsumeOpen(false); onConsume(coupon, amount) }}
          onCancel={() => setConsumeOpen(false)} />
      ) : (
        <ConfirmDialog
          message={`「${coupon.name}」を1${unit}使いますか？`}
          sub={remaining <= 1 ? `最後の1${unit}です。使用済みになります。` : `残り ${formatAmount(remaining, unit)} → ${formatAmount(remaining - 1, unit)}`}
          confirmLabel={`1${unit}使う`}
          confirmClass="bg-emerald-500 hover:bg-emerald-600"
          onConfirm={() => { setConsumeOpen(false); onConsume(coupon, 1) }}
          onCancel={() => setConsumeOpen(false)}
        />
      ))}

      {/* 有効期限 */}
      <div className="flex items-center gap-2 text-sm text-gray-500 flex-wrap dark:text-gray-400">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="shrink-0">
          <rect x="3" y="4" width="18" height="18" rx="2" ry="2" />
          <line x1="16" y1="2" x2="16" y2="6" /><line x1="8" y1="2" x2="8" y2="6" /><line x1="3" y1="10" x2="21" y2="10" />
        </svg>
        <span>{expires ? `${formatDate(expires)} まで` : '有効期限なし'}</span>
        <ExpiryBadge daysLeft={daysLeft} used={coupon.used} />
      </div>

      {/* 残り枚数・残高 */}
      {remaining !== null && (
        <div className="flex items-center gap-2 text-sm text-gray-500 dark:text-gray-400">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="shrink-0">
            <path d="M2 9a3 3 0 0 1 0 6v2a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-2a3 3 0 0 1 0-6V7a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2Z" />
            <path d="M13 5v2M13 17v2M13 11v2" />
          </svg>
          <span>残り <span className="font-semibold text-gray-800 dark:text-gray-200">{formatAmount(remaining, unit)}</span></span>
          {!coupon.used && remaining > 0 && (
            <button onClick={() => setConsumeOpen(true)}
              className="shrink-0 text-xs font-medium text-emerald-600 border border-emerald-200 hover:bg-emerald-50 rounded-md px-2 py-0.5 transition-colors dark:text-emerald-400 dark:border-emerald-900 dark:hover:bg-emerald-900/30">
              {unit === '円' ? '使う' : `1${unit}使う`}
            </button>
          )}
        </div>
      )}

      {/* コード */}
      {coupon.code && (
        <div className="flex items-center gap-2 text-sm">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="shrink-0 text-gray-400">
            <path d="M20.59 13.41l-7.17 7.17a2 2 0 0 1-2.83 0L2 12V2h10l8.59 8.59a2 2 0 0 1 0 2.82z" />
            <line x1="7" y1="7" x2="7.01" y2="7" />
          </svg>
          <code className="font-mono text-gray-700 bg-gray-50 border border-gray-100 rounded-md px-2 py-0.5 truncate dark:bg-gray-800 dark:border-gray-700 dark:text-gray-200">{coupon.code}</code>
          <button onClick={copyCode}
            className="shrink-0 text-xs text-gray-400 hover:text-emerald-500 transition-colors px-1.5 py-0.5 rounded-md hover:bg-emerald-50 dark:hover:bg-emerald-900/30">
            {copied ? 'コピーしました' : 'コピー'}
          </button>
        </div>
      )}

      {coupon.notes && (
        <div className="flex items-start gap-1.5 text-sm text-gray-400">
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="shrink-0 mt-0.5">
            <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
            <polyline points="14 2 14 8 20 8" />
            <line x1="16" y1="13" x2="8" y2="13" /><line x1="16" y1="17" x2="8" y2="17" /><line x1="10" y1="9" x2="8" y2="9" />
          </svg>
          <p className="leading-relaxed whitespace-pre-wrap">{coupon.notes}</p>
        </div>
      )}

      {coupon.url && (
        <a href={coupon.url} target="_blank" rel="noopener noreferrer"
          className="inline-flex items-center gap-1.5 text-sm text-emerald-500 hover:text-emerald-700 hover:underline transition-colors w-fit max-w-full">
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="shrink-0">
            <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" />
            <polyline points="15 3 21 3 21 9" /><line x1="10" y1="14" x2="21" y2="3" />
          </svg>
          <span className="truncate">クーポンを開く（{urlHost(coupon.url)}）</span>
        </a>
      )}
    </div>
  )
}

// ─── 設定: 期限の通知 ────────────────────────────────────────
// 設定モーダルはクライアントで開いたときだけ描画されるので、ここでは navigator を直接参照してよい
function NotifySection() {
  const settings = useSyncExternalStore(subscribeNotifySettings, getNotifySettings, getServerNotifySettings)
  const [permission, setPermission] = useState<NotificationPermission | 'unsupported'>(
    () => isNotificationSupported() ? Notification.permission : 'unsupported',
  )
  const [message, setMessage] = useState('')
  const needsInstall = isIOS() && !isStandalone()
  const active = settings.enabled && permission === 'granted'

  async function toggle() {
    setMessage('')
    if (active) { setNotifySettings({ enabled: false }); return }
    const result = permission === 'granted' ? 'granted' : await requestNotificationPermission()
    setPermission(result)
    if (result === 'granted') setNotifySettings({ enabled: true })
    else setMessage('通知が許可されませんでした。ブラウザ（iPhone は「設定」アプリ）の通知設定から許可してください。')
  }

  async function test() {
    setMessage('')
    try { await sendTestNotification() }
    catch { setMessage('通知を表示できませんでした。') }
  }

  return (
    <div className="flex flex-col gap-3">
      <h3 className="text-sm font-semibold text-gray-700 dark:text-gray-300">期限の通知</h3>
      <div className="flex flex-col divide-y divide-gray-100 dark:divide-gray-800 border border-gray-100 dark:border-gray-800 rounded-xl overflow-hidden">
        <div className="flex items-center gap-3 px-4 py-3">
          <div className="flex-1 min-w-0">
            <p className="text-sm text-gray-800 dark:text-gray-200">期限が近いクーポンを通知</p>
            <p className="text-xs text-gray-400 mt-0.5">アプリを開いたときに1日1回お知らせします</p>
          </div>
          <button type="button" role="switch" aria-checked={active} onClick={toggle}
            disabled={permission === 'unsupported' || needsInstall}
            className={`relative shrink-0 w-11 h-6 rounded-full transition-colors disabled:opacity-40 ${active ? 'bg-emerald-500' : 'bg-gray-200 dark:bg-gray-700'}`}>
            <span className={`absolute top-0.5 left-0.5 w-5 h-5 rounded-full bg-white shadow transition-transform ${active ? 'translate-x-5' : ''}`} />
          </button>
        </div>
        <div className="flex items-center gap-3 px-4 py-3">
          <span className="flex-1 text-sm text-gray-800 dark:text-gray-200">通知する期限</span>
          <select value={settings.days} onChange={(e) => setNotifySettings({ days: Number(e.target.value) })}
            className="text-sm text-gray-600 bg-white border border-gray-200 rounded-lg px-2 py-1 outline-none focus:border-emerald-400 cursor-pointer dark:bg-gray-800 dark:border-gray-700 dark:text-gray-300">
            {NOTIFY_DAY_OPTIONS.map((d) => <option key={d} value={d}>{d}日前から</option>)}
          </select>
        </div>
        {active && (
          <button type="button" onClick={test}
            className="px-4 py-3 text-sm text-left text-emerald-500 hover:bg-emerald-50 dark:hover:bg-emerald-900/20 transition-colors font-medium">
            テスト通知を送る
          </button>
        )}
      </div>
      {needsInstall && <p className="text-xs text-gray-400">iPhone では、ホーム画面に追加したアプリから開いたときだけ通知を使えます（iOS 16.4 以降）。</p>}
      {permission === 'unsupported' && !needsInstall && <p className="text-xs text-gray-400">このブラウザは通知に対応していません。</p>}
      {permission === 'denied' && <p className="text-xs text-gray-400">通知がブロックされています。ブラウザの設定から許可してください。</p>}
      {message && <p className="text-xs text-red-500">{message}</p>}
      <p className="text-xs text-gray-400">※ アプリを閉じている間は通知されません。「通知する期限」はホームの注意表示にも使われます。</p>
    </div>
  )
}

// ─── 設定: ホーム画面に追加 ──────────────────────────────────
function InstallSection() {
  const standalone = isStandalone()
  return (
    <div className="flex flex-col gap-2">
      <h3 className="text-sm font-semibold text-gray-700 dark:text-gray-300">ホーム画面に追加</h3>
      {standalone ? (
        <p className="text-sm text-emerald-600 dark:text-emerald-400">✓ ホーム画面から起動しています</p>
      ) : isIOS() ? (
        <ol className="text-sm text-gray-600 dark:text-gray-400 list-decimal pl-5 flex flex-col gap-1">
          <li>Safari 下部の共有ボタン（□に↑）をタップ</li>
          <li>「ホーム画面に追加」を選ぶ</li>
          <li>ホーム画面のアイコンから開く</li>
        </ol>
      ) : (
        <p className="text-sm text-gray-600 dark:text-gray-400">ブラウザのメニューから「アプリをインストール」または「ホーム画面に追加」を選んでください。</p>
      )}
      {!standalone && isIOS() && (
        <p className="text-xs text-gray-400">ホーム画面に追加すると、しばらく開かなくてもデータが消えにくくなります。</p>
      )}
    </div>
  )
}

// ─── SettingsModal ───────────────────────────────────────────
function SettingsModal({ media, onClose, onMediumDeleted }: { media: Medium[]; onClose: () => void; onMediumDeleted: (label: string) => void }) {
  const [newEmoji, setNewEmoji] = useState('')
  const [newLabel, setNewLabel] = useState('')
  const [adding, setAdding] = useState(false)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editEmoji, setEditEmoji] = useState('')
  const [editLabel, setEditLabel] = useState('')
  const [deletingMedium, setDeletingMedium] = useState<Medium | null>(null)
  const labelRef = useRef<HTMLInputElement>(null)
  const editLabelRef = useRef<HTMLInputElement>(null)

  function startAdding() {
    setAdding(true); setNewEmoji(''); setNewLabel('')
    setEditingId(null)
    setTimeout(() => labelRef.current?.focus(), 0)
  }

  async function confirmAdd() {
    const label = newLabel.trim()
    if (!label) return
    await addMedium(label, newEmoji.trim() || '🏷️')
    setNewEmoji(''); setNewLabel(''); setAdding(false)
  }

  function startEditing(m: Medium) {
    setEditingId(m.id); setEditEmoji(m.emoji); setEditLabel(m.label)
    setAdding(false)
    setTimeout(() => editLabelRef.current?.focus(), 0)
  }

  async function confirmEdit() {
    if (!editingId || !editLabel.trim()) return
    const oldLabel = media.find((m) => m.id === editingId)?.label ?? ''
    const newLabel = editLabel.trim()
    await updateMedium(editingId, newLabel, editEmoji.trim() || '🏷️')
    if (oldLabel && oldLabel !== newLabel) await reassignMedium(oldLabel, newLabel)
    setEditingId(null)
  }

  async function execDeleteMedium(target: Medium) {
    await reassignMedium(target.label, '')
    await deleteMedium(target.id)
    onMediumDeleted(target.label)
    setDeletingMedium(null)
  }

  function moveMedium(index: number, direction: -1 | 1) {
    const next = index + direction
    if (next < 0 || next >= media.length) return
    const reordered = [...media]
    ;[reordered[index], reordered[next]] = [reordered[next], reordered[index]]
    reorderMedia(reordered.map((m) => m.id))
  }

  return (
    <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/40 backdrop-blur-sm p-0 sm:p-4"
      onClick={(e) => { if (e.target === e.currentTarget) onClose() }}>
      <div className="bg-white w-full sm:max-w-md rounded-t-2xl sm:rounded-2xl shadow-xl max-h-[90dvh] overflow-y-auto dark:bg-gray-900">
        <div className="flex items-center justify-between px-6 pt-5 pb-4 border-b border-gray-100 sticky top-0 bg-white rounded-t-2xl dark:bg-gray-900 dark:border-gray-800">
          <h2 className="text-base font-semibold text-gray-900 dark:text-white">設定</h2>
          <button onClick={onClose} className="text-gray-400 hover:text-gray-600 transition-colors p-1 rounded-lg hover:bg-gray-100 dark:hover:bg-gray-800 dark:hover:text-gray-200">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" />
            </svg>
          </button>
        </div>
        <div className="px-6 py-5 flex flex-col gap-5">
          <NotifySection />
          <InstallSection />
          <div className="flex flex-col gap-3">
            <h3 className="text-sm font-semibold text-gray-700 dark:text-gray-300">カテゴリの管理</h3>
            {media.length === 0 && (
              <p className="text-xs text-gray-400">LINEギフト・株主優待など、クーポンのカテゴリを登録してください</p>
            )}
            <div className="flex flex-col divide-y divide-gray-100 dark:divide-gray-800 border border-gray-100 dark:border-gray-800 rounded-xl overflow-hidden">
              {media.map((m, index) => (
                <div key={m.id}>
                  {editingId === m.id ? (
                    <div className="flex items-center gap-2 px-3 py-2.5 bg-emerald-50 dark:bg-emerald-900/20">
                      <input type="text" value={editEmoji} onChange={(e) => setEditEmoji(e.target.value)}
                        maxLength={4}
                        className="w-10 text-center border border-gray-200 rounded-lg px-1 py-1 text-[16px] text-gray-900 outline-none focus:border-emerald-400 bg-white dark:bg-gray-800 dark:border-gray-700 dark:text-white" />
                      <input ref={editLabelRef} type="text" value={editLabel} onChange={(e) => setEditLabel(e.target.value)}
                        onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); confirmEdit() } }}
                        className="flex-1 min-w-0 border border-gray-200 rounded-lg px-2.5 py-1.5 text-[16px] text-gray-900 outline-none focus:border-emerald-400 bg-white dark:bg-gray-800 dark:border-gray-700 dark:text-white" />
                      <button onClick={confirmEdit} disabled={!editLabel.trim()}
                        className="text-emerald-500 hover:text-emerald-700 disabled:opacity-30 transition-colors p-1" aria-label="確定">
                        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                          <polyline points="20 6 9 17 4 12" />
                        </svg>
                      </button>
                      <button onClick={() => setEditingId(null)} className="text-gray-400 hover:text-gray-600 transition-colors p-1" aria-label="キャンセル">
                        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                          <line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" />
                        </svg>
                      </button>
                    </div>
                  ) : (
                    <div className="flex items-center gap-2 px-3 py-3 bg-white dark:bg-gray-900">
                      <div className="flex flex-col shrink-0">
                        <button onClick={() => moveMedium(index, -1)} disabled={index === 0}
                          className="text-gray-300 hover:text-gray-500 disabled:opacity-20 transition-colors leading-none" aria-label="上へ">
                          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                            <polyline points="18 15 12 9 6 15" />
                          </svg>
                        </button>
                        <button onClick={() => moveMedium(index, 1)} disabled={index === media.length - 1}
                          className="text-gray-300 hover:text-gray-500 disabled:opacity-20 transition-colors leading-none" aria-label="下へ">
                          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                            <polyline points="6 9 12 15 18 9" />
                          </svg>
                        </button>
                      </div>
                      <span className="text-xl w-7 text-center leading-none shrink-0">{m.emoji}</span>
                      <span className="flex-1 text-sm text-gray-800 dark:text-gray-200">{m.label}</span>
                      <button onClick={() => startEditing(m)}
                        className="text-gray-300 hover:text-emerald-400 transition-colors p-1 rounded-lg hover:bg-emerald-50 dark:hover:bg-emerald-900/30 shrink-0" aria-label={`${m.label}を編集`}>
                        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                          <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7" />
                          <path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z" />
                        </svg>
                      </button>
                      <button onClick={() => setDeletingMedium(m)}
                        className="text-gray-300 hover:text-red-400 transition-colors p-1 rounded-lg hover:bg-red-50 dark:hover:bg-red-900/30 shrink-0" aria-label={`${m.label}を削除`}>
                        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                          <polyline points="3 6 5 6 21 6" />
                          <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" />
                          <path d="M10 11v6M14 11v6" />
                          <path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2" />
                        </svg>
                      </button>
                    </div>
                  )}
                </div>
              ))}
              {adding ? (
                <div className="flex items-center gap-2 px-3 py-2.5 bg-emerald-50 dark:bg-emerald-900/20">
                  <input type="text" value={newEmoji} onChange={(e) => setNewEmoji(e.target.value)}
                    placeholder="🏷️" maxLength={4}
                    className="w-10 text-center border border-gray-200 rounded-lg px-1 py-1 text-[16px] text-gray-900 outline-none focus:border-emerald-400 bg-white dark:bg-gray-800 dark:border-gray-700 dark:text-white" />
                  <input ref={labelRef} type="text" value={newLabel} onChange={(e) => setNewLabel(e.target.value)}
                    onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); confirmAdd() } }}
                    placeholder="カテゴリ名（例: 株主優待）"
                    className="flex-1 min-w-0 border border-gray-200 rounded-lg px-2.5 py-1.5 text-[16px] text-gray-900 outline-none focus:border-emerald-400 bg-white dark:bg-gray-800 dark:border-gray-700 dark:text-white" />
                  <button onClick={confirmAdd} disabled={!newLabel.trim()}
                    className="text-emerald-500 hover:text-emerald-700 disabled:opacity-30 transition-colors p-1" aria-label="確定">
                    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                      <polyline points="20 6 9 17 4 12" />
                    </svg>
                  </button>
                  <button onClick={() => setAdding(false)} className="text-gray-400 hover:text-gray-600 transition-colors p-1" aria-label="キャンセル">
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                      <line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" />
                    </svg>
                  </button>
                </div>
              ) : (
                <button onClick={startAdding}
                  className="flex items-center gap-2 px-4 py-3 text-sm text-emerald-500 hover:bg-emerald-50 dark:hover:bg-emerald-900/20 transition-colors font-medium">
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                    <line x1="12" y1="5" x2="12" y2="19" /><line x1="5" y1="12" x2="19" y2="12" />
                  </svg>
                  カテゴリを追加
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
      {deletingMedium && (
        <ConfirmDialog
          message={`「${deletingMedium.label}」を削除しますか？`}
          sub="このカテゴリのクーポンは「未選択」になります。"
          onConfirm={() => execDeleteMedium(deletingMedium)}
          onCancel={() => setDeletingMedium(null)}
        />
      )}
    </div>
  )
}

// ─── CouponFormModal ─────────────────────────────────────────

/**
 * 有効期限の入力欄。日付と残り日数を表示し、その上に透明な date input を重ねて
 * タップでネイティブの日付ピッカーを開く。未入力は「無期限」。
 */
function ExpiryField({ value, onChange, boxClass }: {
  value: string
  onChange: (v: string) => void
  boxClass: string
}) {
  const date = parseDate(value)
  const days = daysUntil(value)

  return (
    <div className={`relative flex items-center gap-2 focus-within:border-emerald-400 focus-within:ring-2 focus-within:ring-emerald-100 dark:focus-within:ring-emerald-900/40 ${boxClass}`}>
      <span className={`flex-1 min-w-0 truncate ${date ? '' : 'text-gray-400 dark:text-gray-500'}`}>
        {date ? formatDate(date) : '無期限'}
      </span>
      {days !== null && (
        <span className={`shrink-0 text-xs font-medium ${days <= 0 ? 'text-red-500' : 'text-gray-400'}`}>
          {days < 0 ? '期限切れ' : days === 0 ? '本日まで' : `あと${days}日`}
        </span>
      )}
      <input type="date" value={value} onChange={(e) => onChange(e.target.value)} aria-label="有効期限"
        onClick={(e) => { try { e.currentTarget.showPicker() } catch { /* 非対応ブラウザはそのまま */ } }}
        className="absolute inset-0 w-full h-full opacity-0 cursor-pointer" />
      {date && (
        <button type="button" onClick={() => onChange('')} aria-label="有効期限をクリア（無期限にする）"
          className="relative shrink-0 -mr-1 p-1 rounded-full text-gray-300 hover:text-gray-500 hover:bg-gray-100 dark:hover:bg-gray-700 transition-colors">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
            <line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" />
          </svg>
        </button>
      )}
    </div>
  )
}

/** 入力欄の下に並べる候補ボタン */
function Chip({ active = false, onClick, children }: { active?: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button type="button" onClick={onClick}
      className={`shrink-0 max-w-full truncate text-xs rounded-full px-2.5 py-1 transition-colors ${active
        ? 'bg-emerald-500 text-white'
        : 'text-gray-600 bg-gray-100 hover:bg-emerald-50 hover:text-emerald-600 dark:bg-gray-800 dark:text-gray-300 dark:hover:bg-emerald-900/30 dark:hover:text-emerald-400'}`}>
      {children}
    </button>
  )
}

const VALUE_PRESETS = ['500円', '1,000円', '2,000円', '5,000円']

/** カテゴリのプルダウンで「新しく追加」を表す値（カテゴリ名と重ならないもの） */
const NEW_MEDIUM_OPTION = '\u0000new'

function CouponFormModal({ initialData, duplicate = false, media, coupons, onClose, onSave }: {
  initialData?: Coupon
  /** initialData をもとに新しいクーポンを作る */
  duplicate?: boolean
  media: Medium[]
  /** クーポン名の候補を出すための登録済みクーポン */
  coupons: Coupon[]
  onClose: () => void
  onSave: (data: CouponInput) => Promise<void>
}) {
  const [name, setName] = useState(initialData?.name ?? '')
  const [medium, setMedium] = useState(initialData?.medium ?? '')
  const [value, setValue] = useState(initialData?.value ?? '')
  const [expiresAt, setExpiresAt] = useState(initialData?.expiresAt ?? '')
  const [url, setUrl] = useState(initialData?.url ?? '')
  const [code, setCode] = useState(initialData?.code ?? '')
  const [notes, setNotes] = useState(initialData?.notes ?? '')
  const [remainingText, setRemainingText] = useState(initialData?.remaining != null ? String(initialData.remaining) : '')
  const [unit, setUnit] = useState<RemainingUnit>(initialData?.unit ?? '枚')
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)

  // プルダウンの「＋ 新しいカテゴリを追加…」から、その場でカテゴリを作る
  const [addingMedium, setAddingMedium] = useState(false)
  const [newMediumLabel, setNewMediumLabel] = useState('')

  function handleMediumSelect(next: string) {
    if (next === NEW_MEDIUM_OPTION) {
      setNewMediumLabel(''); setAddingMedium(true)
    } else {
      setMedium(next)
    }
  }

  async function confirmAddMedium() {
    const label = newMediumLabel.trim()
    if (!label) return
    if (!media.some((m) => m.label === label)) await addMedium(label, '🏷️')
    setMedium(label)
    setAddingMedium(false)
  }

  // 詳細情報は、入力済みのときだけ最初から開いておく
  const [detailsOpen, setDetailsOpen] = useState(Boolean(initialData?.url || initialData?.code || initialData?.remaining != null))

  const isEdit = initialData !== undefined && !duplicate

  // 選んだカテゴリで過去に登録したクーポン名を、新しい順に3件まで候補として出す
  const typedName = name.trim()
  const nameSuggestions: Coupon[] = []
  if (!isEdit && medium) {
    const byNewest = coupons.filter((c) => c.medium === medium).sort((a, b) => (b.createdAt > a.createdAt ? 1 : -1))
    for (const c of byNewest) {
      if (nameSuggestions.length >= 3) break
      if (c.name !== typedName && c.name.includes(typedName) && !nameSuggestions.some((x) => x.name === c.name)) nameSuggestions.push(c)
    }
  }

  // 候補を選んだら、金額が未入力なら前回の金額も入れる
  function applyNameSuggestion(c: Coupon) {
    setName(c.name); setError('')
    if (!value.trim() && c.value) setValue(c.value)
  }

  const expiryOptions = expiryPresets()

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    if (!name.trim()) { setError('クーポン名を入力してください'); return }
    setSaving(true)
    try {
      await onSave({
        name: name.trim(),
        medium,
        value: value.trim(),
        expiresAt,
        url: url.trim(),
        code: code.trim(),
        notes: notes.trim(),
        remaining: remainingText ? Number(remainingText) : null,
        unit,
        used: isEdit ? initialData.used : false,
      })
    } finally {
      setSaving(false)
    }
  }

  const inputClass = 'border border-gray-200 rounded-xl px-3.5 py-2.5 text-[16px] text-gray-900 outline-none focus:border-emerald-400 focus:ring-2 focus:ring-emerald-100 transition-all dark:bg-gray-800 dark:border-gray-700 dark:text-white dark:placeholder:text-gray-500 dark:focus:ring-emerald-900/40'

  return (
    <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/40 backdrop-blur-sm p-0 sm:p-4"
      onClick={(e) => { if (e.target === e.currentTarget) onClose() }}>
      <div className="bg-white w-full sm:max-w-md rounded-t-2xl sm:rounded-2xl shadow-xl max-h-[90dvh] overflow-y-auto dark:bg-gray-900">
        <div className="flex items-center justify-between px-6 pt-5 pb-4 border-b border-gray-100 sticky top-0 z-10 bg-white rounded-t-2xl dark:bg-gray-900 dark:border-gray-800">
          <h2 className="text-base font-semibold text-gray-900 dark:text-white">{isEdit ? 'クーポンを編集' : duplicate ? 'クーポンを複製' : 'クーポンを追加'}</h2>
          <button onClick={onClose} className="text-gray-400 hover:text-gray-600 transition-colors p-1 rounded-lg hover:bg-gray-100 dark:hover:bg-gray-800 dark:hover:text-gray-200">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" />
            </svg>
          </button>
        </div>

        <form onSubmit={handleSubmit} className="px-6 py-5 flex flex-col gap-4">
          {/* カテゴリ */}
          <div className="flex flex-col gap-1.5">
            <label className="text-sm font-medium text-gray-700 dark:text-gray-300">カテゴリ</label>
            {addingMedium ? (
              // 入力欄の中に ✕ と「追加」を収めて、他の欄と同じ見た目の1つの枠にする
              <div className={`flex items-center gap-1.5 focus-within:border-emerald-400 focus-within:ring-2 focus-within:ring-emerald-100 dark:focus-within:ring-emerald-900/40 ${inputClass}`}>
                <input type="text" value={newMediumLabel} autoFocus aria-label="新しいカテゴリ名"
                  onChange={(e) => setNewMediumLabel(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') { e.preventDefault(); confirmAddMedium() }
                    if (e.key === 'Escape') { e.preventDefault(); setAddingMedium(false) }
                  }}
                  placeholder="カテゴリ名（例: 株主優待）"
                  className="flex-1 min-w-0 bg-transparent outline-none placeholder:text-gray-400 dark:placeholder:text-gray-500" />
                <button type="button" onClick={() => setAddingMedium(false)} aria-label="カテゴリの追加をやめる"
                  className="shrink-0 p-1 rounded-full text-gray-300 hover:text-gray-500 hover:bg-gray-100 dark:hover:bg-gray-700 transition-colors">
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                    <line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" />
                  </svg>
                </button>
                <button type="button" onClick={confirmAddMedium} disabled={!newMediumLabel.trim()} aria-label="カテゴリを追加"
                  className="shrink-0 -mr-1 p-1 rounded-full bg-emerald-500 text-white hover:bg-emerald-600 transition-colors disabled:bg-transparent disabled:text-gray-300 dark:disabled:text-gray-600">
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                    <polyline points="20 6 9 17 4 12" />
                  </svg>
                </button>
              </div>
            ) : (
              <select value={medium} onChange={(e) => handleMediumSelect(e.target.value)}
                className={`w-full bg-white ${inputClass} ${medium ? '' : 'text-gray-400 dark:text-gray-500'}`}>
                <option value="">未選択</option>
                {media.map((m) => (
                  <option key={m.id} value={m.label}>{m.emoji} {m.label}</option>
                ))}
                {/* 削除・改名済みのカテゴリが設定されている場合も値を保持する */}
                {medium && !media.some((m) => m.label === medium) && (
                  <option value={medium}>{medium}</option>
                )}
                <option value={NEW_MEDIUM_OPTION}>＋ 新しいカテゴリを追加…</option>
              </select>
            )}
          </div>

          {/* クーポン名 */}
          <div className="flex flex-col gap-1.5">
            <label className="text-sm font-medium text-gray-700 dark:text-gray-300">クーポン名 <span className="text-red-500">*</span></label>
            <input type="text" value={name} onChange={(e) => { setName(e.target.value); setError('') }}
              placeholder="例: スターバックス ドリンクチケット" className={inputClass} />
            {error && <p className="text-xs text-red-500">{error}</p>}
            {nameSuggestions.length > 0 && (
              <div className="flex flex-wrap gap-1.5">
                {nameSuggestions.map((c) => (
                  <Chip key={c.id} onClick={() => applyNameSuggestion(c)}>{c.name}</Chip>
                ))}
              </div>
            )}
          </div>

          {/* 金額・内容 */}
          <div className="flex flex-col gap-1.5">
            <label className="text-sm font-medium text-gray-700 dark:text-gray-300">金額・内容</label>
            <input type="text" value={value} onChange={(e) => setValue(e.target.value)}
              placeholder="例: 500円分" className={`w-full ${inputClass}`} />
            <div className="flex flex-wrap gap-1.5">
              {VALUE_PRESETS.map((p) => (
                <Chip key={p} active={value === p} onClick={() => setValue(p)}>{p}</Chip>
              ))}
            </div>
          </div>

          {/* 有効期限 */}
          <div className="flex flex-col gap-1.5">
            <label className="text-sm font-medium text-gray-700 dark:text-gray-300">有効期限</label>
            <ExpiryField value={expiresAt} onChange={setExpiresAt} boxClass={inputClass} />
            <div className="flex flex-wrap gap-1.5">
              {expiryOptions.map((m) => (
                <Chip key={m.ymd} active={expiresAt === m.ymd} onClick={() => setExpiresAt(m.ymd)}>{m.label}</Chip>
              ))}
            </div>
          </div>

          {/* メモ */}
          <div className="flex flex-col gap-1.5">
            <label className="text-sm font-medium text-gray-700 dark:text-gray-300">メモ</label>
            <input type="text" value={notes} onChange={(e) => setNotes(e.target.value)}
              placeholder="使える店舗・もらった相手など" className={inputClass} />
          </div>

          {/* 詳細情報: 残り枚数・残高、URL・コード（折りたたみ） */}
          {detailsOpen ? (
            <>
              <div className="flex flex-col gap-1.5">
                <label className="text-sm font-medium text-gray-700 dark:text-gray-300">残り枚数・残高</label>
                <div className="flex gap-2">
                  <input type="text" inputMode="numeric" value={remainingText} onChange={(e) => setRemainingText(toDigits(e.target.value))}
                    placeholder="例: 5" className={`flex-1 min-w-0 ${inputClass}`} />
                  <select value={unit} onChange={(e) => setUnit(e.target.value as RemainingUnit)} aria-label="単位"
                    className={`w-20 bg-white ${inputClass}`}>
                    {REMAINING_UNITS.map((u) => <option key={u} value={u}>{u}</option>)}
                  </select>
                </div>
              </div>
              <div className="flex flex-col gap-1.5">
                <label className="text-sm font-medium text-gray-700 dark:text-gray-300">クーポンURL</label>
                <input type="url" value={url} onChange={(e) => setUrl(e.target.value)}
                  placeholder="https://..." className={inputClass} />
              </div>
              <div className="flex flex-col gap-1.5">
                <label className="text-sm font-medium text-gray-700 dark:text-gray-300">コード・PIN</label>
                <input type="text" value={code} onChange={(e) => setCode(e.target.value)}
                  placeholder="ギフトコードや引換番号" className={`font-mono ${inputClass}`} />
              </div>
            </>
          ) : (
            <button type="button" onClick={() => setDetailsOpen(true)}
              className="flex items-center gap-1.5 w-fit self-end -mt-1 text-sm font-medium text-emerald-500 hover:text-emerald-600 transition-colors">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                <line x1="12" y1="5" x2="12" y2="19" /><line x1="5" y1="12" x2="19" y2="12" />
              </svg>
              詳細情報を追加
            </button>
          )}

          <div className="flex gap-3 pt-1">
            <button type="button" onClick={onClose} disabled={saving}
              className="flex-1 border border-gray-200 text-gray-600 rounded-xl py-2.5 text-sm font-medium hover:bg-gray-50 transition-colors disabled:opacity-50 dark:border-gray-700 dark:text-gray-300 dark:hover:bg-gray-800">
              キャンセル
            </button>
            <button type="submit" disabled={saving}
              className="flex-1 bg-emerald-500 text-white rounded-xl py-2.5 text-sm font-medium hover:bg-emerald-600 transition-colors disabled:opacity-60">
              {saving ? '保存中...' : isEdit ? '保存する' : '追加する'}
            </button>
          </div>
        </form>
      </div>
    </div>
  )
}

// ─── 並べ替え ────────────────────────────────────────────────

type SortOrder = 'expiry' | 'registered' | 'name'

/** 期限順: 有効なもの（期限が近い順）→ 無期限 → 期限切れ（新しい順） */
function expiryRank(c: Coupon): [number, number] {
  const days = getDaysLeft(c)
  if (days === null) return [1, 0]
  if (days < 0) return [2, -days]
  return [0, days]
}

function sortCoupons(coupons: Coupon[], order: SortOrder): Coupon[] {
  return [...coupons].sort((a, b) => {
    if (order === 'name') return a.name.localeCompare(b.name, 'ja')
    if (order === 'registered') return (b.createdAt > a.createdAt ? 1 : -1)
    const [ga, da] = expiryRank(a)
    const [gb, db] = expiryRank(b)
    return ga !== gb ? ga - gb : da - db
  })
}

// ─── 期限別のまとめ ──────────────────────────────────────────

const EXPIRY_GROUPS: { key: string; label: string; match: (c: Coupon, days: number | null) => boolean; accent?: boolean }[] = [
  { key: 'week',    label: '1週間以内', match: (c, d) => !c.used && d !== null && d >= 0 && d <= 7, accent: true },
  { key: 'month',   label: '1ヶ月以内', match: (c, d) => !c.used && d !== null && d > 7 && d <= 30 },
  { key: 'later',   label: 'それ以降',  match: (c, d) => !c.used && d !== null && d > 30 },
  { key: 'none',    label: '無期限',    match: (c, d) => !c.used && d === null },
  { key: 'expired', label: '期限切れ',  match: (c, d) => !c.used && d !== null && d < 0 },
  { key: 'used',    label: '使用済み',  match: (c) => c.used },
]

/** 並べ替え済みの配列を期限ごとのグループに分ける（空のグループは除く） */
function groupByExpiry(sorted: Coupon[]) {
  return EXPIRY_GROUPS
    .map((g) => ({ ...g, items: sorted.filter((c) => g.match(c, getDaysLeft(c))) }))
    .filter((g) => g.items.length > 0)
}

const INSTALL_HINT_KEY = 'gifty:installHintDismissed'
const noopSubscribe = () => () => {}

// <html> の dark クラスの変化を購読する
function subscribeTheme(onChange: () => void): () => void {
  const observer = new MutationObserver(onChange)
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] })
  return () => observer.disconnect()
}

// ─── CouponList (page root) ──────────────────────────────────
export default function CouponList() {
  const [coupons, setCoupons] = useState<Coupon[]>([])
  const [media, setMedia] = useState<Medium[]>([])
  const [addOpen, setAddOpen] = useState(false)
  const [editTarget, setEditTarget] = useState<Coupon | null>(null)
  const [duplicateTarget, setDuplicateTarget] = useState<Coupon | null>(null)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [loading, setLoading] = useState(true)
  const [actionError, setActionError] = useState('')
  const isDark = useSyncExternalStore(subscribeTheme, () => document.documentElement.classList.contains('dark'), () => false)
  const [filterMedium, setFilterMedium] = useState<string | null>(null)
  const [sortOrder, setSortOrder] = useState<SortOrder>('expiry')
  const [showUsed, setShowUsed] = useState(false)
  const notifySettings = useSyncExternalStore(subscribeNotifySettings, getNotifySettings, getServerNotifySettings)
  // iPhone の Safari で開いていて、まだホーム画面に追加していない場合に案内を出す
  const canShowInstallHint = useSyncExternalStore(
    noopSubscribe,
    () => isIOS() && !isStandalone() && localStorage.getItem(INSTALL_HINT_KEY) !== '1',
    () => false,
  )
  const [installHintDismissed, setInstallHintDismissed] = useState(false)

  function dismissInstallHint() {
    setInstallHintDismissed(true)
    try { localStorage.setItem(INSTALL_HINT_KEY, '1') } catch { /* 保存できなくても閉じる */ }
  }

  useEffect(() => { registerServiceWorker() }, [])

  // 期限が近いクーポンを通知（起動時と、アプリに戻ってきたとき。1日1回まで）
  useEffect(() => {
    if (loading) return
    const run = () => { notifyExpiringIfNeeded(coupons, getDaysLeft) }
    run()
    const onVisible = () => { if (document.visibilityState === 'visible') run() }
    document.addEventListener('visibilitychange', onVisible)
    return () => document.removeEventListener('visibilitychange', onVisible)
  }, [loading, coupons, notifySettings])

  const toggleTheme = useCallback(() => {
    const next = !isDark
    document.documentElement.classList.toggle('dark', next)
    localStorage.setItem('theme', next ? 'dark' : 'light')
  }, [isDark])

  useEffect(() => {
    const unsubCoupons = subscribeCoupons((data) => { setCoupons(data); setLoading(false) })
    const unsubMedia = subscribeMedia(setMedia)
    return () => { unsubCoupons(); unsubMedia() }
  }, [])

  async function handleAdd(data: CouponInput) {
    await addCoupon(data); setAddOpen(false)
  }
  async function handleUpdate(data: CouponInput) {
    if (!editTarget) return
    await updateCoupon(editTarget.id, data); setEditTarget(null)
  }
  async function handleDelete(id: string) {
    setActionError('')
    try { await deleteCoupon(id) }
    catch { setActionError('削除に失敗しました。もう一度お試しください。') }
  }
  async function handleDuplicate(data: CouponInput) {
    await addCoupon(data); setDuplicateTarget(null)
  }
  async function handleConsume(c: Coupon, amount: number) {
    setActionError('')
    try { await consumeCoupon(c.id, amount) }
    catch { setActionError('更新に失敗しました。もう一度お試しください。') }
  }
  async function handleToggleUsed(c: Coupon) {
    setActionError('')
    try { await setCouponUsed(c.id, !c.used) }
    catch { setActionError('更新に失敗しました。もう一度お試しください。') }
  }

  const usedCount = coupons.filter((c) => c.used).length
  // 未使用で期限が近いもの（本日〜通知設定の日数以内）
  const expiringSoon = loading ? [] : coupons.filter((c) => {
    if (c.used) return false
    const d = getDaysLeft(c)
    return d !== null && d >= 0 && d <= notifySettings.days
  })

  return (
    <div className="min-h-screen bg-gray-50 dark:bg-gray-950">
      <header className="sticky top-0 z-40 bg-white border-b border-gray-100 shadow-sm dark:bg-gray-900 dark:border-gray-800">
        <div className="max-w-2xl mx-auto px-4 h-14 flex items-center justify-between">
          <h1 className="text-lg font-bold text-gray-900 tracking-tight dark:text-white">🎁 ギフト券・クーポン</h1>
          <div className="flex items-center gap-1">
            <button onClick={toggleTheme}
              className="text-gray-400 hover:text-gray-700 transition-colors p-1.5 rounded-lg hover:bg-gray-100 dark:text-gray-500 dark:hover:text-gray-300 dark:hover:bg-gray-800"
              aria-label={isDark ? 'ライトモードに切替' : 'ダークモードに切替'}>
              {isDark ? (
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <circle cx="12" cy="12" r="5" />
                  <line x1="12" y1="1" x2="12" y2="3" /><line x1="12" y1="21" x2="12" y2="23" />
                  <line x1="4.22" y1="4.22" x2="5.64" y2="5.64" /><line x1="18.36" y1="18.36" x2="19.78" y2="19.78" />
                  <line x1="1" y1="12" x2="3" y2="12" /><line x1="21" y1="12" x2="23" y2="12" />
                  <line x1="4.22" y1="19.78" x2="5.64" y2="18.36" /><line x1="18.36" y1="5.64" x2="19.78" y2="4.22" />
                </svg>
              ) : (
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z" />
                </svg>
              )}
            </button>
            <button onClick={() => setSettingsOpen(true)}
              className="text-gray-400 hover:text-gray-700 transition-colors p-1.5 rounded-lg hover:bg-gray-100 dark:text-gray-500 dark:hover:text-gray-300 dark:hover:bg-gray-800" aria-label="設定">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <circle cx="12" cy="12" r="3" />
                <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
              </svg>
            </button>
          </div>
        </div>
      </header>

      {!loading && media.length > 0 && (
        <div className="sticky top-14 z-30 bg-white dark:bg-gray-900">
          <div className="max-w-2xl mx-auto px-4 pt-2 pb-2 flex flex-col">
            <div className="flex gap-2 overflow-x-auto" style={{ scrollbarWidth: 'none' }}>
              <button onClick={() => setFilterMedium(null)}
                className={`shrink-0 px-3 py-1.5 rounded-full text-sm font-medium transition-all ${
                  filterMedium === null
                    ? 'bg-emerald-500 text-white'
                    : 'bg-white text-gray-600 border border-gray-200 hover:border-emerald-300 dark:bg-gray-800 dark:text-gray-300 dark:border-gray-700'
                }`}>
                すべて
              </button>
              {media.map((m) => (
                <button key={m.id} onClick={() => setFilterMedium(filterMedium === m.label ? null : m.label)}
                  className={`shrink-0 flex items-center gap-1 px-3 py-1.5 rounded-full text-sm font-medium transition-all ${
                    filterMedium === m.label
                      ? 'bg-emerald-500 text-white'
                      : 'bg-white text-gray-600 border border-gray-200 hover:border-emerald-300 dark:bg-gray-800 dark:text-gray-300 dark:border-gray-700'
                  }`}>
                  <span>{m.emoji}</span>
                  {filterMedium === m.label && <span>{m.label}</span>}
                </button>
              ))}
            </div>
          </div>
        </div>
      )}

      <main className="max-w-2xl mx-auto px-4 pt-3 pb-28">
        {expiringSoon.length > 0 && (
          <div className="mb-3 flex items-center gap-2 bg-orange-50 border border-orange-200 text-orange-700 text-sm rounded-xl px-4 py-3 dark:bg-orange-900/20 dark:border-orange-800 dark:text-orange-400">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="shrink-0">
              <path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" />
              <line x1="12" y1="9" x2="12" y2="13" /><line x1="12" y1="17" x2="12.01" y2="17" />
            </svg>
            <span>{notifySettings.days}日以内に期限が切れるクーポンが <strong>{expiringSoon.length} 件</strong> あります</span>
          </div>
        )}
        {canShowInstallHint && !installHintDismissed && (
          <div className="mb-3 flex items-start gap-2 bg-emerald-50 border border-emerald-100 text-emerald-700 text-sm rounded-xl px-4 py-3 dark:bg-emerald-900/20 dark:border-emerald-900 dark:text-emerald-300">
            <p className="flex-1 leading-relaxed">
              共有ボタン →「ホーム画面に追加」でアプリとして使えます。期限の通知も受け取れるようになります。
            </p>
            <button onClick={dismissInstallHint} className="shrink-0 text-emerald-400 hover:text-emerald-600 p-0.5" aria-label="閉じる">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                <line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" />
              </svg>
            </button>
          </div>
        )}
        {actionError && (
          <div className="mb-4 bg-red-50 border border-red-200 text-red-700 text-sm rounded-xl px-4 py-3 dark:bg-red-900/30 dark:border-red-800 dark:text-red-400">{actionError}</div>
        )}
        {loading ? (
          <div className="flex justify-center py-24">
            <div className="w-8 h-8 border-2 border-emerald-200 border-t-emerald-500 rounded-full animate-spin" />
          </div>
        ) : coupons.length === 0 ? (
          <div className="flex flex-col items-center justify-center py-24 gap-4 text-center">
            <div className="w-16 h-16 rounded-2xl bg-emerald-50 flex items-center justify-center dark:bg-emerald-900/30">
              <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="#10b981" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                <polyline points="20 12 20 22 4 22 4 12" />
                <rect x="2" y="7" width="20" height="5" />
                <line x1="12" y1="22" x2="12" y2="7" />
                <path d="M12 7H7.5a2.5 2.5 0 0 1 0-5C11 2 12 7 12 7z" />
                <path d="M12 7h4.5a2.5 2.5 0 0 0 0-5C13 2 12 7 12 7z" />
              </svg>
            </div>
            <div>
              <p className="font-semibold text-gray-700 dark:text-gray-300">クーポンがまだ登録されていません</p>
              <p className="text-sm text-gray-400 dark:text-gray-500 mt-1">右下の + ボタンから追加できます</p>
            </div>
          </div>
        ) : (() => {
          const byMedium = filterMedium ? coupons.filter((c) => c.medium === filterMedium) : coupons
          const visible = showUsed ? byMedium : byMedium.filter((c) => !c.used)
          const sorted = sortCoupons(visible, sortOrder)
          return (
            <>
              <div className="flex items-center justify-between gap-2 mb-3">
                <span className="text-sm text-gray-400 dark:text-gray-500">{sorted.length} 件</span>
                <div className="flex items-center gap-2">
                  {usedCount > 0 && (
                    <label className="flex items-center gap-1.5 text-sm text-gray-500 cursor-pointer select-none dark:text-gray-400">
                      <input type="checkbox" checked={showUsed} onChange={(e) => setShowUsed(e.target.checked)}
                        className="accent-emerald-500 w-4 h-4" />
                      使用済みも表示
                    </label>
                  )}
                  <select
                    value={sortOrder}
                    onChange={(e) => setSortOrder(e.target.value as SortOrder)}
                    className="text-sm text-gray-600 bg-white border border-gray-200 rounded-lg px-2 py-1 outline-none focus:border-emerald-400 cursor-pointer dark:bg-gray-800 dark:border-gray-700 dark:text-gray-300">
                    <option value="expiry">期限順</option>
                    <option value="registered">登録順</option>
                    <option value="name">名前順</option>
                  </select>
                </div>
              </div>
              {sorted.length === 0 ? (
                <p className="text-center text-sm text-gray-400 dark:text-gray-500 py-16">
                  {filterMedium ? 'このカテゴリのクーポンはありません' : '未使用のクーポンはありません'}
                </p>
              ) : sortOrder === 'expiry' ? (
                <div className="flex flex-col gap-6">
                  {groupByExpiry(sorted).map((group) => (
                    <section key={group.key} className="flex flex-col gap-3">
                      <h2 className={`flex items-center gap-2 text-sm font-semibold ${group.accent ? 'text-orange-600 dark:text-orange-400' : 'text-gray-500 dark:text-gray-400'}`}>
                        {group.label}
                        <span className="text-xs font-medium text-gray-400 dark:text-gray-500">{group.items.length} 件</span>
                      </h2>
                      {group.items.map((coupon) => (
                        <CouponCard key={coupon.id} coupon={coupon} media={media}
                          onEdit={setEditTarget} onDuplicate={setDuplicateTarget} onDelete={handleDelete}
                          onToggleUsed={handleToggleUsed} onConsume={handleConsume} />
                      ))}
                    </section>
                  ))}
                </div>
              ) : (
                <div className="flex flex-col gap-3">
                  {sorted.map((coupon) => (
                    <CouponCard key={coupon.id} coupon={coupon} media={media}
                      onEdit={setEditTarget} onDuplicate={setDuplicateTarget} onDelete={handleDelete}
                          onToggleUsed={handleToggleUsed} onConsume={handleConsume} />
                  ))}
                </div>
              )}
            </>
          )
        })()}
      </main>

      <button onClick={() => setAddOpen(true)}
        className="fixed bottom-6 right-6 w-14 h-14 bg-emerald-500 text-white rounded-full shadow-lg hover:bg-emerald-600 active:scale-95 transition-all flex items-center justify-center z-40"
        aria-label="クーポンを追加">
        <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
          <line x1="12" y1="5" x2="12" y2="19" /><line x1="5" y1="12" x2="19" y2="12" />
        </svg>
      </button>

      {settingsOpen && <SettingsModal media={media} onClose={() => setSettingsOpen(false)} onMediumDeleted={(label) => { if (filterMedium === label) setFilterMedium(null) }} />}
      {addOpen && <CouponFormModal media={media} coupons={coupons} onClose={() => setAddOpen(false)} onSave={handleAdd} />}
      {editTarget && <CouponFormModal initialData={editTarget} media={media} coupons={coupons} onClose={() => setEditTarget(null)} onSave={handleUpdate} />}
      {duplicateTarget && <CouponFormModal initialData={duplicateTarget} duplicate media={media} coupons={coupons} onClose={() => setDuplicateTarget(null)} onSave={handleDuplicate} />}
    </div>
  )
}
