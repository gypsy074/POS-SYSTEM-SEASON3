(() => {
    let stream = null;
    let streamStarted = false;

    function currentToken() {
        if (typeof getAuthToken === "function") return getAuthToken();
        if (typeof getCashierAuthToken === "function") return getCashierAuthToken();
        return "";
    }

    function normalizeAlert(alert) {
        const itemId = String(alert?.itemId || alert?.inventoryId || "");
        const isMenuItem = alert?.itemKind === "Menu";
        const timestamp = alert?.timestamp || new Date().toISOString();
        return {
            ...alert,
            type: "REPLENISH_ALERT",
            id: String(alert?.id || alert?._id || `${itemId}:${timestamp}`),
            itemId,
            inventoryId: isMenuItem ? "" : itemId,
            productId: isMenuItem ? itemId : String(alert?.productId || ""),
            title: alert?.title || `Replenishment needed — ${alert?.itemName || "Inventory item"}`,
            body: alert?.body || `${Number(alert?.remainingStock || 0)} remaining · reorder point ${Number(alert?.threshold || 0)}`,
            timestamp
        };
    }

    function sendDesktopNotification(notification) {
        if (!("Notification" in window) || Notification.permission !== "granted" || !("serviceWorker" in navigator)) return;
        const itemId = String(notification.itemId || "");
        const url = notification.itemKind === "Menu"
            ? `/ADMIN/admin.html?focusMenu=${encodeURIComponent(itemId)}`
            : `/ADMIN/admin.html?focusInventory=${encodeURIComponent(itemId)}&receiveStock=1`;
        navigator.serviceWorker.ready.then(registration => {
            const worker = navigator.serviceWorker.controller || registration.active;
            worker?.postMessage({
                type: "TRIGGER_NOTIFICATION",
                title: notification.title,
                body: notification.body,
                url,
                itemId
            });
        }).catch(error => console.error("Could not display replenishment alert:", error));
    }

    function dispatchAlert(payload, historical = false) {
        const notification = normalizeAlert(payload);
        if (!notification.itemId) return;
        window.dispatchEvent(new CustomEvent("pos:replenishment", {
            detail: { ...notification, historical }
        }));
        if (!historical) sendDesktopNotification(notification);
    }

    async function loadRecentAlerts() {
        if (typeof apiFetch !== "function") return;
        try {
            const response = await apiFetch("/api/notifications?limit=20");
            if (!response.ok) {
                const payload = await response.json().catch(() => null);
                throw new Error(payload?.error || "Could not load saved replenishment alerts.");
            }
            const alerts = await response.json();
            (Array.isArray(alerts) ? alerts : [])
                .slice()
                .sort((a, b) => new Date(a.timestamp || 0) - new Date(b.timestamp || 0))
                .forEach(alert => dispatchAlert(alert, true));
        } catch (error) {
            console.error("Saved replenishment alerts are unavailable:", error);
        }
    }

    function connectStream() {
        if (streamStarted || typeof EventSource !== "function") return;
        const token = currentToken();
        if (!token) return;
        streamStarted = true;
        const url = new URL(`${API_BASE_URL}/api/notifications/stream`);
        url.searchParams.set("token", token);
        stream = new EventSource(url.href);
        stream.addEventListener("REPLENISH_ALERT", event => {
            try {
                dispatchAlert(JSON.parse(event.data));
            } catch (error) {
                console.error("Invalid replenishment stream payload:", error);
            }
        });
        stream.addEventListener("MENU_STOCK_UPDATE", event => {
            try {
                const update = JSON.parse(event.data);
                if (!Array.isArray(update.productIds)) {
                    throw new Error("Menu stock update did not include product IDs.");
                }
                window.dispatchEvent(new CustomEvent("pos:menu-stock-update", {
                    detail: { productIds: update.productIds.map(String) }
                }));
            } catch (error) {
                console.error("Invalid menu stock update payload:", error);
            }
        });
        stream.onerror = () => {
            stream?.close();
            stream = null;
            streamStarted = false;
            if (!document.hidden) {
                setTimeout(connectStream, 5000);
            }
        };
    }

    async function requestDesktopAlertPermission() {
        if (!("Notification" in window)) throw new Error("Desktop notifications are not supported in this browser.");
        const permission = await Notification.requestPermission();
        if (permission !== "granted") throw new Error("Notification permission was not granted.");
        document.querySelectorAll(".notification-dropdown").forEach(syncDesktopAlertPermissionUi);
        window.dispatchEvent(new CustomEvent("pos:desktop-alert-permission"));
    }

    function syncDesktopAlertPermissionUi(panel) {
        if (!panel) return;
        panel.querySelector("[data-enable-desktop-alerts]")?.remove();
        if (!("Notification" in window) || Notification.permission !== "default") return;
        const button = document.createElement("button");
        button.type = "button";
        button.className = "enable-desktop-alerts";
        button.dataset.enableDesktopAlerts = "true";
        button.textContent = "Enable Desktop Alerts";
        panel.prepend(button);
    }

    async function enableReplenishmentPush(button) {
        if (!("serviceWorker" in navigator) || !("PushManager" in window) || !("Notification" in window)) {
            throw new Error("This browser does not support Web Push notifications.");
        }
        const keyResponse = await apiFetch("/api/push/public-key");
        const keyPayload = await keyResponse.json().catch(() => null);
        if (!keyResponse.ok) throw new Error(keyPayload?.error || "Could not load Web Push settings.");
        if (!keyPayload?.configured || !keyPayload.publicKey) {
            throw new Error("Configure VAPID keys on the backend before enabling Web Push.");
        }
        const permission = await Notification.requestPermission();
        if (permission !== "granted") throw new Error("Notification permission was not granted.");
        const registration = await navigator.serviceWorker.ready;
        const applicationServerKey = Uint8Array.from(
            atob(keyPayload.publicKey.replace(/-/g, "+").replace(/_/g, "/")),
            character => character.charCodeAt(0)
        );
        const subscription = await registration.pushManager.subscribe({
            userVisibleOnly: true,
            applicationServerKey
        });
        const response = await apiFetch("/api/push/subscriptions", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ subscription: subscription.toJSON() })
        });
        if (!response.ok) {
            const result = await response.json().catch(() => null);
            throw new Error(result?.error || "Could not save this device's push subscription.");
        }
        button.textContent = "Push alerts enabled on this device";
        button.disabled = true;
    }

    function setupPushButton() {
        const button = document.getElementById("enableReplenishmentPushBtn");
        if (!button) return;
        button.addEventListener("click", async () => {
            button.disabled = true;
            try {
                await enableReplenishmentPush(button);
                if (typeof showToast === "function") showToast("Replenishment push alerts enabled on this device.");
            } catch (error) {
                console.error("Web Push setup failed:", error);
                if (typeof showToast === "function") showToast(error.message, "error");
                button.disabled = false;
            }
        });
    }

    document.addEventListener("click", event => {
        const button = event.target.closest("[data-enable-desktop-alerts]");
        if (!button) return;
        button.disabled = true;
        requestDesktopAlertPermission()
            .then(() => {
                button.textContent = "Desktop alerts enabled";
                button.disabled = true;
            })
            .catch(error => {
                console.error("Desktop alert permission setup failed:", error);
                if (typeof showToast === "function") showToast(error.message, "error");
                button.disabled = false;
            });
    });

    window.syncDesktopAlertPermissionUi = syncDesktopAlertPermissionUi;

    function start() {
        setupPushButton();
        connectStream();
        loadRecentAlerts();
        document.addEventListener("visibilitychange", () => {
            if (!document.hidden && !stream) connectStream();
        });
        window.addEventListener("beforeunload", () => stream?.close(), { once: true });
    }

    if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", start, { once: true });
    } else {
        start();
    }
})();
