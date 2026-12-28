/**
 * localStorage に配列を保存し、変更を購読できる小さなストア。
 * 別タブでの変更も storage イベントで反映する。
 */
export function createLocalStore<T>(key: string) {
  const listeners = new Set<(items: T[]) => void>()

  function read(): T[] {
    try {
      const raw = localStorage.getItem(key)
      const parsed = raw ? JSON.parse(raw) : []
      return Array.isArray(parsed) ? parsed : []
    } catch {
      return []
    }
  }

  function write(items: T[]): void {
    localStorage.setItem(key, JSON.stringify(items))
    listeners.forEach((l) => l(items))
  }

  function subscribe(callback: (items: T[]) => void): () => void {
    listeners.add(callback)
    const onStorage = (e: StorageEvent) => { if (e.key === key) callback(read()) }
    window.addEventListener('storage', onStorage)
    // 初回値は非同期で通知する（effect 内での同期 setState を避ける）
    queueMicrotask(() => { if (listeners.has(callback)) callback(read()) })
    return () => {
      listeners.delete(callback)
      window.removeEventListener('storage', onStorage)
    }
  }

  return { read, write, subscribe }
}

export function newId(): string {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8)
}
