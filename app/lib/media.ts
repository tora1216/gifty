import { createLocalStore, newId } from './localStore'

/** クーポンのカテゴリ（LINEギフト・株主優待など） */
export interface Medium {
  id: string
  label: string
  emoji: string
}

// 配列の並び順 = 表示順
const store = createLocalStore<Medium>('gifty:media')

export function subscribeMedia(callback: (media: Medium[]) => void): () => void {
  return store.subscribe(callback)
}

export async function addMedium(label: string, emoji: string): Promise<void> {
  store.write([...store.read(), { id: newId(), label, emoji }])
}

export async function reorderMedia(orderedIds: string[]): Promise<void> {
  const byId = new Map(store.read().map((m) => [m.id, m]))
  store.write(orderedIds.flatMap((id) => byId.get(id) ?? []))
}

export async function updateMedium(id: string, label: string, emoji: string): Promise<void> {
  store.write(store.read().map((m) => (m.id === id ? { ...m, label, emoji } : m)))
}

export async function deleteMedium(id: string): Promise<void> {
  store.write(store.read().filter((m) => m.id !== id))
}
