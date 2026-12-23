// The worker that shows a notice while the Hub is closed. New file: a browser runs a notice only through a worker file. Nothing is cached.
self.addEventListener("push", (event) => {
  event.waitUntil((async () => {
    let body = "";
    try {
      const res = await fetch("./v1/needs", { credentials: "same-origin" });
      if (res.ok) {
        const needs = await res.json();
        const first = needs.queue && needs.queue[0] && needs.queue[0].title;
        if (first) body = needs.count > 1 ? `${first} (${needs.count} waiting)` : first;
      }
    } catch (e) {
      body = "";
    }
    await self.registration.showNotification("Loki needs you", { body, tag: "loki-needs", renotify: true, icon: "./icons/icon-192.png" });
  })());
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil((async () => {
    const url = new URL("./#needs", self.registration.scope).href;
    const open = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    const hub = open.find((w) => w.url.startsWith(self.registration.scope));
    if (!hub) return self.clients.openWindow(url);
    await hub.focus();
    hub.postMessage({ open: "#needs" });
  })());
});
