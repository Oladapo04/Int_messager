// The only service worker for Int-Messager. It shows push notifications and
// opens the right chat when one is clicked. It deliberately caches nothing.

const DEFAULT_ICON = "/icons/icon-192.png";
const OPEN_CHAT_REPLY_TIMEOUT_MS = 1000;

self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener("push", (event) => {
  let payload = {};
  try {
    payload = (event.data && event.data.json()) || {};
  } catch {
    payload = { body: event.data ? event.data.text() : "" };
  }

  const title = payload.title || "Int-Messager";
  const options = {
    body: payload.body || "New activity",
    icon: payload.senderAvatarUrl || DEFAULT_ICON,
    badge: DEFAULT_ICON,
    tag: payload.tag || `int-messager-${Date.now()}`,
    renotify: true,
    data: {
      url: payload.url || "/",
      roomSlug: payload.roomSlug || "",
      type: payload.type || "message",
    },
  };

  event.waitUntil(self.registration.showNotification(title, options));
});

// Ask an open app window to switch chat without reloading, so a call or a
// half-written message survives. Resolves false if the window cannot do it.
function askWindowToOpenChat(client, roomSlug) {
  return new Promise((resolve) => {
    const channel = new MessageChannel();
    const timer = setTimeout(() => resolve(false), OPEN_CHAT_REPLY_TIMEOUT_MS);
    channel.port1.onmessage = (event) => {
      clearTimeout(timer);
      resolve(Boolean(event.data?.opened));
    };
    client.postMessage({ type: "OPEN_CHAT", roomSlug }, [channel.port2]);
  });
}

async function openFromNotification({ url = "/", roomSlug = "" } = {}) {
  const target = new URL(url, self.location.origin);
  const targetUrl = target.origin === self.location.origin ? target.href : self.location.origin;

  const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  const client = windows.find((item) => item.focused) || windows[0];

  if (client) {
    try {
      const focused = (await client.focus()) || client;
      if (!roomSlug || (await askWindowToOpenChat(focused, roomSlug))) return;
      if (await focused.navigate(targetUrl)) return;
    } catch (error) {
      // The window closed, or this worker does not control it yet.
      console.warn("Could not reuse the open window:", error);
    }
  }

  await self.clients.openWindow(targetUrl);
}

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil(openFromNotification(event.notification.data || {}));
});
