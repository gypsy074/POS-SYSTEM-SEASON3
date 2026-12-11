const CACHE_NAME = "season3-pwa-v24";
const APP_SHELL = [
    "/",
    "/login.html",
    "/login.css",
    "/login.js",
    "/manifest.webmanifest",
    "/assets/logo.png",
    "/assets/pwa-icon-180.png",
    "/assets/pwa-icon-192.png",
    "/assets/pwa-icon-512.png",
    "/js/pwa.js",
    "/js/pwa.css",
    "/js/replenishment.js?v=2",
    "/js/passwordToggle.js",
    "/js/passwordPolicy.js?v=4",
    "/js/peekCup.js",
    "/js/logoutTransition.js",
    "/css/cup-transition.css",
    "/CASHIER/pos.html",
    "/CASHIER/pos.css?v=10",
    "/CASHIER/pos.js?v=19",
    "/CASHIER/sw.js",
    "/ADMIN/admin.html",
    "/ADMIN/admin.css",
    "/ADMIN/js/account.js",
    "/js/lottie-anim.js?v=2",
    "/vendor/lottie.min.js",
    "https://cdnjs.cloudflare.com/ajax/libs/font-awesome/6.0.0/css/all.min.css"
];

function isApiRequest(url) {
    return url.pathname.startsWith("/api/");
}

self.addEventListener("install", event => {
    event.waitUntil(
        caches.open(CACHE_NAME)
            .then(cache => Promise.allSettled(APP_SHELL.map(asset => cache.add(asset))))
            .then(() => self.skipWaiting())
    );
});

self.addEventListener("activate", event => {
    event.waitUntil(
        caches.keys()
            .then(keys => Promise.all(
                keys.filter(key => key.startsWith("season3-pwa-") && key !== CACHE_NAME)
                    .map(key => caches.delete(key))
            ))
            .then(() => self.clients.claim())
    );
});

self.addEventListener("fetch", event => {
    const { request } = event;
    if (request.method !== "GET") return;

    const url = new URL(request.url);
    if (url.origin !== self.location.origin
        && !url.href.startsWith("https://cdnjs.cloudflare.com/ajax/libs/font-awesome/")) return;

    if (isApiRequest(url)) {
        event.respondWith(
            fetch(request).then(response => {
                if (response.ok && url.pathname === "/api/products") {
                    const copy = response.clone();
                    caches.open(CACHE_NAME).then(cache => cache.put(request, copy));
                }
                return response;
            }).catch(() => caches.match(request))
        );
        return;
    }

    event.respondWith(
        caches.match(request).then(cached => {
            const network = fetch(request).then(response => {
                if (response.ok) {
                    const copy = response.clone();
                    caches.open(CACHE_NAME).then(cache => cache.put(request, copy));
                }
                return response;
            }).catch(() => cached);
            return cached || network;
        })
    );
});

self.addEventListener("push", event => {
    let payload = {};
    try {
        payload = event.data ? event.data.json() : {};
    } catch (err) {
        payload = { body: event.data ? event.data.text() : "" };
    }
    if (!payload || typeof payload !== "object") payload = {};
    const inventoryId = String(payload.inventoryId || "");
    const productId = String(payload.productId || "");
    const targetUrl = payload.url || (inventoryId
        ? `/ADMIN/admin.html?focusInventory=${encodeURIComponent(inventoryId)}&receiveStock=1`
        : productId
            ? `/ADMIN/admin.html?focusMenu=${encodeURIComponent(productId)}`
            : "/ADMIN/admin.html");
    event.waitUntil(self.registration.showNotification(payload.title || "Replenishment needed", {
        body: payload.body || "Stock has reached its reorder threshold.",
        icon: "/assets/pwa-icon-192.png",
        badge: "/assets/pwa-icon-192.png",
        tag: payload.id || `replenishment-${inventoryId || productId}`,
        renotify: true,
        data: { url: targetUrl },
        actions: [{ action: "replenish", title: "Replenish" }]
    }));
});

self.addEventListener("message", event => {
    const payload = event.data || {};
    if (payload.type !== "TRIGGER_NOTIFICATION") return;
    const itemId = String(payload.itemId || "");
    event.waitUntil(self.registration.showNotification(payload.title || "Replenishment needed", {
        body: payload.body || "Inventory has reached its reorder point.",
        icon: "/assets/pwa-icon-192.png",
        badge: "/assets/pwa-icon-192.png",
        tag: `replenish-${itemId || "inventory"}`,
        renotify: true,
        data: {
            url: payload.url || `/ADMIN/admin.html?focusInventory=${encodeURIComponent(itemId)}&receiveStock=1`
        },
        actions: [{ action: "replenish", title: "Replenish" }]
    }));
});

self.addEventListener("notificationclick", event => {
    event.notification.close();
    const targetUrl = new URL(event.notification.data?.url || "/ADMIN/admin.html", self.location.origin).href;
    event.waitUntil(clients.matchAll({ type: "window", includeUncontrolled: true }).then(async windowClients => {
        for (const client of windowClients) {
            const clientUrl = new URL(client.url);
            if (clientUrl.origin !== self.location.origin || !clientUrl.pathname.toLowerCase().endsWith("/admin/admin.html")) continue;
            if ("navigate" in client) await client.navigate(targetUrl);
            return client.focus();
        }
        return clients.openWindow(targetUrl);
    }));
});
