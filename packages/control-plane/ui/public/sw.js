// The worker that shows a notice while the Hub is closed, and keeps the two fonts. New file: a browser runs a notice only through a worker file. Nothing else is cached.
const CACHE = "loki-hub-2"; // up by one when a font or an icon changes
const FONTS = ["./fonts/inter-latin-wght-normal.woff2", "./fonts/jetbrains-mono-latin-wght-normal.woff2"];

self.addEventListener("install", (event) => {
  // a Hub that cannot send a font still gets its worker: the page falls back to the system's type
  event.waitUntil(caches.open(CACHE).then((c) => c.addAll(FONTS)).catch(() => undefined));
});
self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    for (const name of await caches.keys()) if (name.startsWith("loki-hub-") && name !== CACHE) await caches.delete(name);
  })());
});
self.addEventListener("fetch", (event) => {
  if (!FONTS.some((f) => new URL(f, self.registration.scope).href === event.request.url)) return;
  event.respondWith(caches.match(event.request.url).then((hit) => hit || fetch(event.request)));
});

async function read(path) {
  try {
    const res = await fetch(path, { credentials: "same-origin" });
    return res.ok ? await res.json() : null;
  } catch (e) {
    return null;
  }
}

self.addEventListener("push", (event) => {
  event.waitUntil((async () => {
    const icon = "./icons/icon-192.png";
    const push = await read("./v1/push");
    const news = push && push.news;
    if (news) {
      await self.registration.showNotification(news.title, { body: news.body, tag: "loki-ended", renotify: true, icon, data: { open: news.open } });
      if (!news.also) return;
    }
    const needs = await read("./v1/needs");
    const first = needs && needs.queue && needs.queue[0] && needs.queue[0].title;
    const body = !first ? "" : needs.count > 1 ? `${first} (${needs.count} waiting)` : first;
    // a notice that reached the device late may find nothing waiting any more
    await self.registration.showNotification(needs && needs.count === 0 ? "Nothing waits for you now" : "Loki needs you", { body, tag: "loki-needs", renotify: true, icon });
  })());
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const to = (event.notification.data && event.notification.data.open) || "#needs";
  event.waitUntil((async () => {
    const url = new URL("./" + to, self.registration.scope).href;
    const open = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    const hub = open.find((w) => w.url.startsWith(self.registration.scope));
    if (!hub) return self.clients.openWindow(url);
    await hub.focus();
    hub.postMessage({ open: to });
  })());
});
