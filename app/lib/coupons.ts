import { createLocalStore, newId } from './localStore'

/** 残り枚数・回数・残高の単位 */
export type RemainingUnit = '枚' | '回' | '円'
export const REMAINING_UNITS: RemainingUnit[] = ['枚', '回', '円']

export interface Coupon {
  id: string
  /** クーポン名（例: スターバックス ドリンクチケット） */
  name: string
  /** カテゴリラベル（LINEギフト・株主優待など）。空文字=未選択 */
  medium: string
  /** 金額・内容（例: 500円分、ドリンク1杯）。空文字=未設定 */
  value: string
  /** 有効期限 "YYYY-MM-DD"。空文字=無期限 */
  expiresAt: string
  /** クーポンを開くURL */
  url: string
  /** クーポンコード・PIN など */
  code: string
  notes: string
  /** 残り枚数・回数・残高。null・未設定=管理しない */
  remaining?: number | null
  /** remaining の単位（未設定=枚） */
  unit?: RemainingUnit
  /** 使用済みかどうか */
  used: boolean
  createdAt: string
}

export type CouponInput = Omit<Coupon, 'id' | 'createdAt'>

const store = createLocalStore<Coupon>('gifty:coupons')

export function subscribeCoupons(callback: (coupons: Coupon[]) => void): () => void {
  return store.subscribe(callback)
}

export async function addCoupon(input: CouponInput): Promise<void> {
  store.write([{ ...input, id: newId(), createdAt: new Date().toISOString() }, ...store.read()])
}

export async function updateCoupon(id: string, input: CouponInput): Promise<void> {
  store.write(store.read().map((c) => (c.id === id ? { ...c, ...input } : c)))
}

export async function setCouponUsed(id: string, used: boolean): Promise<void> {
  store.write(store.read().map((c) => (c.id === id ? { ...c, used } : c)))
}

/** 残りを amount だけ減らす。0 になったら使用済みにする */
export async function consumeCoupon(id: string, amount: number): Promise<void> {
  store.write(store.read().map((c) => {
    if (c.id !== id || c.remaining == null) return c
    const remaining = Math.max(0, c.remaining - amount)
    return { ...c, remaining, used: c.used || remaining === 0 }
  }))
}

export async function deleteCoupon(id: string): Promise<void> {
  store.write(store.read().filter((c) => c.id !== id))
}

export async function reassignMedium(fromLabel: string, toLabel: string): Promise<void> {
  store.write(store.read().map((c) => (c.medium === fromLabel ? { ...c, medium: toLabel } : c)))
}
