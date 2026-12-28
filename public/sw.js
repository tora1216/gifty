// 期限通知の表示とタップ時の動作を担う Service Worker
// （iPhone のホーム画面アプリでは、通知は Service Worker 経由でしか出せない）

self.addEventListener('install', () => self.skipWaiting())
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()))

self.addEventListener('notificationclick', (event) => {
  event.notification.close()
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((windows) => {
      const open = windows.find((w) => 'focus' in w)
      return open ? open.focus() : self.clients.openWindow('/')
    }),
  )
})
