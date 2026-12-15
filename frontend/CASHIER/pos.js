

const API_BASE_URL = getApiBaseUrl();
let allInventoryItems = [];
let allProducts = [];
let allMenuCategories = [];
let cashierProductSnapshotLoaded = false;
let bestSellingCounts = {};
let activeCategory = "Best Selling Item";
let cart = [];
let cashierStockRefreshTimer = null;
let selectedMode = "Dine In";
let selectedPayment = "cash";
let currentOrderId = generateOrderId();

const CART_PREVIEW_MAX = 6;
let cartDrawerExpanded = false;

// ── Receipt printer settings ─────────────────────────────────────────────
// mode: "dialog" = browser print dialog (default), "bridge" = silent print
// via a local Bluetooth-thermal helper app (the app exposes an HTTP endpoint
// on the phone, e.g. http://127.0.0.1:8080).
// width: "80" or "58" (mm) — 58 adds the narrow .thermal-58 layout.
const PRINT_SETTINGS_KEY = "posPrintSettings";
const DEFAULT_PRINT_SETTINGS = { mode: "dialog", width: "58", url: "http://127.0.0.1:8080", kot: true };

// Checkout discount and tax policy are loaded from authenticated reference APIs.
let checkoutDiscountActive = false;
let checkoutDiscountReferences = [];
let checkoutTaxPolicy = { vatRate: 12, pricesVatInclusive: true, maxEligibleItemsPerId: 1 };
let selectedCheckoutDiscount = null;
let checkoutPricingReady = false;
let checkoutPricingLoadPromise = null;
let lastCheckoutDiscountAlert = "";

function getDefaultCheckoutDiscountReferences() {
    return ["Senior Citizen", "PWD"].map(discountName => ({
        _id: discountName,
        discountName,
        discountType: "percentage",
        discountValue: 20,
        isVatExempt: true,
        requiresIdAndName: true,
        applicableScope: "all_items",
        categoryNames: [],
        maxItemsPerId: 1,
        status: "Active"
    }));
}

function isDrinkItem(item) {
    const category = String(item && (item.category || item.productCategory || "")).trim().toLowerCase();
    return category.includes("drink") || category.includes("beverage") || category.includes("juice") || category.includes("coffee") || category.includes("tea") || category.includes("cold") || category.includes("milk") || category.includes("frappe");
}

function normalizeInventoryScore(stock, minStock, maxStock) {
    const safeMin = Math.max(0, Number(minStock) || 0);
    const safeMax = Math.max(safeMin, Number(maxStock) || safeMin);
    const safeStock = Math.max(0, Number(stock) || 0);
    if (safeMax <= safeMin) return 0;
    return Math.min(1, Math.max(0, (safeStock - safeMin) / (safeMax - safeMin)));
}

function sortItemsByCategory(items = []) {
    const grouped = new Map();
    const categoryOrder = [];

    items.forEach(item => {
        const category = String(item && (item.category || item.productCategory || "")).trim();
        const key = category.toLowerCase() || "uncategorized";
        if (!grouped.has(key)) {
            grouped.set(key, []);
            categoryOrder.push(key);
        }
        grouped.get(key).push(item);
    });

    return categoryOrder.flatMap(category => grouped.get(category));
}

function cartSubtotal() {
    return cart.reduce((sum, item) => sum + (Number(item.price || 0) * item.quantity), 0);
}

function parseDiscountLines(inputId) {
    const raw = document.getElementById(inputId)?.value || "";
    return raw.split(/[\n,;]+/).map(value => value.trim()).filter(Boolean);
}

function isCheckoutDiscountEligible(item, discount = selectedCheckoutDiscount) {
    if (!discount || discount.applicableScope === "all_items") return true;
    const allowed = (discount.categoryNames || []).map(name => String(name).trim().toLowerCase());
    return allowed.includes(String(item.category || item.productCategory || "").trim().toLowerCase());
}

function getCheckoutDiscountAllocation(items, discount) {
    const allocations = new Map();
    if (!discount) return { allocations, eligibleUnits: 0, excluded: [] };
    const eligible = items.map((item, index) => ({ item, index }))
        .filter(({ item }) => isCheckoutDiscountEligible(item, discount));
    const eligibleUnits = eligible.reduce((sum, { item }) => sum + Math.max(0, Number(item.quantity) || 0), 0);
    const idCount = discount.requiresIdAndName ? parseDiscountLines("discountIdsInput").length : 1;
    const maxPerId = Number(discount.maxItemsPerId) || Number(checkoutTaxPolicy.maxEligibleItemsPerId) || 1;
    let remaining = Math.min(100000, maxPerId * idCount);
    for (const { item, index } of eligible.sort((a, b) =>
        Number(b.item.price || 0) - Number(a.item.price || 0) || a.index - b.index)) {
        const quantity = Math.max(0, Number(item.quantity) || 0);
        const allocated = Math.min(quantity, remaining);
        allocations.set(index, allocated);
        remaining -= allocated;
        if (remaining <= 0) break;
    }

    const excluded = items.flatMap((item, index) => {
        const quantity = Math.max(0, Number(item.quantity) || 0);
        if (!isCheckoutDiscountEligible(item, discount)) {
            return [{ name: item.name, quantity, reason: `${item.category || "Uncategorized"} is not an eligible category` }];
        }
        const notDiscounted = quantity - (allocations.get(index) || 0);
        if (notDiscounted <= 0) return [];
        return [{ name: item.name, quantity: notDiscounted, reason: "the per-ID eligible item limit was reached" }];
    });
    return { allocations, eligibleUnits, excluded };
}

function showCheckoutDiscountExclusions(discount = selectedCheckoutDiscount) {
    if (!discount || !cart.length || (discount.requiresIdAndName && !parseDiscountLines("discountIdsInput").length)) return;
    const { excluded } = getCheckoutDiscountAllocation(cart, discount);
    if (!excluded.length) {
        lastCheckoutDiscountAlert = "";
        return;
    }
    const message = excluded.map(item =>
        `${item.name}${item.quantity > 1 ? ` × ${item.quantity}` : ""} — ${item.reason}`
    ).join("; ");
    const signature = `${discount._id}:${message}`;
    if (signature === lastCheckoutDiscountAlert) return;
    lastCheckoutDiscountAlert = signature;
    void showPosAlert({
        title: "Some Items Were Not Discounted",
        icon: "fa-circle-exclamation",
        iconClass: "warning",
        bodyHtml: `<p class="pos-modal-note">${escapeHtml(message)}</p>`
    });
}

function calculateCheckoutBreakdown(items = cart, discount = selectedCheckoutDiscount) {
    const vatRate = Number(checkoutTaxPolicy.vatRate) || 0;
    const vatMultiplier = 1 + vatRate / 100;
    const vatInclusive = checkoutTaxPolicy.pricesVatInclusive !== false;
    const subtotal = items.reduce((sum, item) => sum + Number(item.price || 0) * Number(item.quantity || 0), 0);
    let discountAmount = 0;
    let lessVat = 0;
    let vatExemptSales = 0;
    let vatableSales = 0;
    let vatAmount = 0;
    let total = 0;

    const { allocations: discountedUnits } = getCheckoutDiscountAllocation(items, discount);
    const eligibleGross = items.reduce((sum, item, index) =>
        sum + Number(item.price || 0) * (discountedUnits.get(index) || 0), 0);

    if (discount?.isVatExempt) {
        let eligibleBase = 0;
        items.forEach((item, index) => {
            const unitPrice = Number(item.price || 0);
            const quantity = Number(item.quantity || 0);
            const discountedCount = discountedUnits.get(index) || 0;
            const exemptGross = unitPrice * discountedCount;
            const regularGross = unitPrice * (quantity - discountedCount);
            const exemptBase = vatInclusive ? exemptGross / vatMultiplier : exemptGross;
            eligibleBase += exemptBase;
            vatExemptSales += exemptBase;
            lessVat += exemptGross - exemptBase;
            if (vatInclusive) {
                const regularBase = regularGross / vatMultiplier;
                vatableSales += regularBase;
                vatAmount += regularGross - regularBase;
                total += regularGross;
            } else {
                vatableSales += regularGross;
                vatAmount += regularGross * vatRate / 100;
                total += regularGross * vatMultiplier;
            }
        });
        discountAmount = discount.discountType === "percentage"
            ? eligibleBase * Number(discount.discountValue || 0) / 100
            : Math.min(eligibleBase, Number(discount.discountValue || 0));
        total += eligibleBase - discountAmount;
    } else {
        if (discount) {
            discountAmount = discount.discountType === "percentage"
                ? eligibleGross * Number(discount.discountValue || 0) / 100
                : Math.min(eligibleGross, Number(discount.discountValue || 0));
        }
        items.forEach((item, index) => {
            const lineGross = Number(item.price || 0) * Number(item.quantity || 0);
            const discountableGross = Number(item.price || 0) * (discountedUnits.get(index) || 0);
            const lineDiscount = discount && eligibleGross > 0 && discountableGross > 0
                ? discountAmount * discountableGross / eligibleGross
                : 0;
            const discountedGross = Math.max(0, lineGross - lineDiscount);
            if (vatInclusive) {
                const base = discountedGross / vatMultiplier;
                vatableSales += base;
                vatAmount += discountedGross - base;
                total += discountedGross;
            } else {
                vatableSales += discountedGross;
                vatAmount += discountedGross * vatRate / 100;
                total += discountedGross * vatMultiplier;
            }
        });
    }

    const round2 = value => Math.round((value + Number.EPSILON) * 100) / 100;
    return {
        subtotal: round2(subtotal),
        discountAmount: round2(discountAmount),
        lessVat: round2(lessVat),
        vatExemptSales: round2(vatExemptSales),
        vatableSales: round2(vatableSales),
        vatAmount: round2(vatAmount),
        vatRate,
        total: round2(total)
    };
}

function cartDiscountAmount() {
    return calculateCheckoutBreakdown().discountAmount;
}

function cartOrderTotal() {
    return calculateCheckoutBreakdown().total;
}

function checkoutBreakdownMarkup(breakdown, order = {}) {
    const hasTaxBreakdown = ["vatableSales", "vatAmount", "vatExemptSales", "lessVat", "vatRate"]
        .some(key => breakdown[key] !== undefined || order[key] !== undefined);
    const discountName = String(order.discountType || "");
    const discountIds = Array.isArray(order.discountIds)
        ? order.discountIds
        : String(order.discountId || "").split(",").map(value => value.trim()).filter(Boolean);
    const customerNames = Array.isArray(order.discountCustomerNames)
        ? order.discountCustomerNames
        : String(order.discountName || "").split(",").map(value => value.trim()).filter(Boolean);
    const needsIdentity = Boolean(order.discountIds?.length || order.discountId);
    return `
        ${hasTaxBreakdown ? `
            <div class="row"><span>VATable Sales</span><strong>₱${Number(breakdown.vatableSales ?? order.vatableSales ?? 0).toFixed(2)}</strong></div>
            <div class="row"><span>${Number(breakdown.vatRate ?? order.vatRate ?? checkoutTaxPolicy.vatRate)}% VAT Amount</span><strong>₱${Number(breakdown.vatAmount ?? order.vatAmount ?? 0).toFixed(2)}</strong></div>
            <div class="row"><span>VAT-Exempt Sales</span><strong>₱${Number(breakdown.vatExemptSales ?? order.vatExemptSales ?? 0).toFixed(2)}</strong></div>
            ${Number(breakdown.lessVat ?? order.lessVat ?? 0) > 0 ? `<div class="row"><span>Less: VAT</span><strong>−₱${Number(breakdown.lessVat ?? order.lessVat).toFixed(2)}</strong></div>` : ""}
        ` : ""}
        ${discountName ? `
            <div class="row"><span>Less: ${escapeHtml(discountName)}</span><strong>−₱${Number(breakdown.discountAmount ?? order.discountAmount ?? 0).toFixed(2)}</strong></div>
            ${needsIdentity ? `<div class="row"><span>ID Number(s)</span><strong>${escapeHtml(discountIds.join(", ") || order.discountId || "")}</strong></div>
                <div class="row"><span>Customer Name(s)</span><strong>${escapeHtml(customerNames.join(", ") || order.discountName || "")}</strong></div>` : ""}
        ` : ""}
    `;
}

function getPrintSettings() {
    try {
        return Object.assign({}, DEFAULT_PRINT_SETTINGS, JSON.parse(localStorage.getItem(PRINT_SETTINGS_KEY) || "{}"));
    } catch (err) {
        return Object.assign({}, DEFAULT_PRINT_SETTINGS);
    }
}

function savePrintSettings(settings) {
    localStorage.setItem(PRINT_SETTINGS_KEY, JSON.stringify(settings));
}

document.addEventListener("DOMContentLoaded", () => {
    guardCashierPage();
    setupOfflineSupport();
    setupCashierControls();
    setupOrderPanel();
    setupWasteLogForm();
    setupCashierProfile();
    setupPrinterSettings();
    loadCashierMenu();
    loadCashierHistory();
    updateDateLabel();
    updateSwipeSummary();
    renderOrderId();
    setupQuickTenderChips();
    setupCalculatorModal();
    setupManagerOverrideModal();
    setupCheckoutDiscount();
    loadCheckoutPricing();
    setupCartDrawer();
    setupCashierDarkMode();
    setupServerStatus();
    setupKeyboardShortcuts();
    updateCalculatorVisibility();
    updateChangeCalculator();
});

function getApiBaseUrl() {
    // file:// (opened directly from disk, no server) → the local dev backend.
    if (window.location.protocol === "file:") {
        return "http://localhost:3000";
    }
    const host = window.location.hostname;
    const port = window.location.port;
    // The live site serves its own API — never fall back, so a sleeping
    // free-tier instance is never misdetected as "no backend".
    if (host.endsWith(".onrender.com")) {
        return window.location.origin;
    }
    // Local static dev servers (VS Code Live Server :5500, python http.server,
    // …) have no /api — only the real backend (default port 3000) does.
    if ((host === "localhost" || host === "127.0.0.1" || host === "::1") && (port || "80") !== "3000") {
        return "http://localhost:3000";
    }
    // Same origin — the backend itself serves this page.
    return window.location.origin;
}

function apiFetch(path, options = {}) {
    const headers = { ...(options.headers || {}) };
    const token = getCashierAuthToken();
    if (token) {
        headers["Authorization"] = `Bearer ${token}`;
    }

    const fetchOptions = /^\/api\/(orders|products|inventory|waste|reference|settings\/tax-discounts)(?:\/|\?|$)/.test(path)
        ? { cache: "no-store", ...options, headers }
        : { ...options, headers };
    return fetch(`${API_BASE_URL}${path}`, fetchOptions).then(response => {
        if (response.status === 401) {
            clearCashierAuth();
            window.location.href = "../login.html";
        }
        return response;
    });
}

function getStoredCashierValue(key) {
    const sessionValue = sessionStorage.getItem(key);
    if (sessionValue) return sessionValue;
    const localValue = localStorage.getItem(key);
    if (localValue) sessionStorage.setItem(key, localValue);
    return localValue;
}

function getCashierAuthToken() {
    return getStoredCashierValue("posToken") || getStoredCashierValue("posAdminToken") || "";
}

function clearCashierAuth() {
    ["posToken", "posAdminToken", "posUser", "posAdminUser"].forEach(key => {
        const sessionValue = sessionStorage.getItem(key);
        sessionStorage.removeItem(key);
        if (sessionValue && localStorage.getItem(key) === sessionValue) {
            localStorage.removeItem(key);
        }
    });
}

// Page guard: opening the POS without a valid session → back to login.
// When offline, a previously logged-in cashier is still let in so orders
// can be taken and queued for later sync.
async function guardCashierPage() {
    try {
        const response = await apiFetch("/api/auth/me");
        if (!response.ok) {
            window.location.href = "../login.html";
            return;
        }
        const data = await response.json();
        if (!["Admin", "Manager", "Cashier"].includes(data.role)) {
            window.location.href = "../ADMIN/admin.html";
        }
    } catch (err) {
        const token = getStoredCashierValue("posToken");
        if (!token) {
            window.location.href = "../login.html";
        }
    }
}

/* ==========================================================================
   PWA offline support — order queue + auto-sync
   Orders that fail to reach the server are stored in localStorage and
   pushed once the connection returns. Each queued order carries a
   clientOrderId so the backend never saves it twice.
   ========================================================================== */

const OFFLINE_QUEUE_KEY = "posOfflineOrders";
const OFFLINE_WASTE_KEY = "posOfflineWaste";
const PRODUCTS_CACHE_KEY = "posProductsCache";
const MENU_CATEGORIES_CACHE_KEY = "posMenuCategoriesCache";
let offlineSyncPromise = null;
let offlineSyncError = "";
let offlineSyncErrorIsPermanent = false;
let offlineSyncRetryTimer = null;

function getOfflineQueue() {
    try {
        const raw = localStorage.getItem(OFFLINE_QUEUE_KEY);
        const parsed = raw ? JSON.parse(raw) : [];
        return Array.isArray(parsed) ? parsed : [];
    } catch {
        return [];
    }
}

function saveOfflineQueue(queue) {
    try {
        localStorage.setItem(OFFLINE_QUEUE_KEY, JSON.stringify(queue));
    } catch {
        // Storage full — keep the last 10 orders, drop the oldest.
        localStorage.setItem(OFFLINE_QUEUE_KEY, JSON.stringify(queue.slice(-10)));
    }
}

function addCachedProductIds(payload) {
    if (!Array.isArray(payload.items)) return payload;
    let products = allProducts;
    if (!products.length) {
        try {
            const cached = JSON.parse(localStorage.getItem(PRODUCTS_CACHE_KEY) || "[]");
            if (Array.isArray(cached)) products = cached;
        } catch {
            products = [];
        }
    }
    if (!products.length) return payload;

    let changed = false;
    const items = payload.items.map(item => {
        if (String(item.productId || "").trim()) return item;
        let matches = products.filter(product =>
            String(product.name || "").trim().toLowerCase() === String(item.name || "").trim().toLowerCase()
        );
        if (matches.length > 1 && item.category) {
            const categoryMatches = matches.filter(product =>
                String(product.category || "").trim().toLowerCase() === String(item.category).trim().toLowerCase()
            );
            if (categoryMatches.length) matches = categoryMatches;
        }
        if (matches.length > 1 && Number.isFinite(Number(item.price))) {
            const priceMatches = matches.filter(product =>
                Math.abs(Number(product.price) - Number(item.price)) < 0.005
            );
            if (priceMatches.length) matches = priceMatches;
        }
        if (matches.length !== 1 || !matches[0]._id) return item;
        changed = true;
        return { ...item, productId: String(matches[0]._id) };
    });
    return changed ? { ...payload, items } : payload;
}

function getOfflineWasteQueue() {
    try {
        const raw = localStorage.getItem(OFFLINE_WASTE_KEY);
        const parsed = raw ? JSON.parse(raw) : [];
        return Array.isArray(parsed) ? parsed : [];
    } catch {
        return [];
    }
}

function saveOfflineWasteQueue(queue) {
    try {
        localStorage.setItem(OFFLINE_WASTE_KEY, JSON.stringify(queue.slice(-10)));
    } catch {
        // ignore — storage full means the oldest waste entries are dropped.
    }
}

function queueOfflineWaste(payload) {
    const queue = getOfflineWasteQueue();
    queue.push(payload);
    saveOfflineWasteQueue(queue);
}

function queueOfflineOrder(payload) {
    const queue = getOfflineQueue();
    const existingIndex = queue.findIndex(order => order.clientOrderId === payload.clientOrderId);
    if (existingIndex >= 0) {
        queue[existingIndex] = payload; // keep the latest copy of the same order
    } else {
        queue.push(payload);
    }
    saveOfflineQueue(queue);
}

function flushOfflineOrders(manualRetry = false) {
    if (!navigator.onLine) {
        updateOfflineBanner();
        return Promise.resolve();
    }
    if (offlineSyncPromise) return offlineSyncPromise;

    if (manualRetry) {
        offlineSyncError = "";
        offlineSyncErrorIsPermanent = false;
        clearTimeout(offlineSyncRetryTimer);
        offlineSyncRetryTimer = null;
    } else if (offlineSyncErrorIsPermanent) {
        return Promise.resolve();
    }

    offlineSyncPromise = syncOfflineQueues().finally(() => {
        offlineSyncPromise = null;
        if (getOfflineQueueCount()) updateOfflineBanner();
    });
    updateOfflineBanner();
    return offlineSyncPromise;
}

async function syncOfflineQueues() {
    const queue = getOfflineQueue();
    const wasteQueue = getOfflineWasteQueue();
    if (!queue.length && !wasteQueue.length) {
        offlineSyncError = "";
        offlineSyncErrorIsPermanent = false;
        updateOfflineBanner();
        return;
    }

    let synced = 0;
    let syncedWaste = 0;
    const remaining = [];
    let retryableFailure = false;
    let permanentFailure = false;

    for (const payload of queue) {
        const syncPayload = addCachedProductIds(payload);
        try {
            const response = await apiFetch("/api/orders", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(syncPayload)
            });
            if (response.ok) {
                synced += 1;
            } else {
                remaining.push(syncPayload);
                const errorPayload = await response.json().catch(() => ({}));
                if (!offlineSyncError) {
                    offlineSyncError = errorPayload.error || `Order sync failed (HTTP ${response.status}).`;
                }
                if (response.status >= 500 || response.status === 408 || response.status === 429) {
                    retryableFailure = true;
                } else {
                    permanentFailure = true;
                }
            }
        } catch (err) {
            remaining.push(syncPayload);
            retryableFailure = true;
            if (!offlineSyncError) offlineSyncError = err.message || "The server could not be reached.";
        }
    }

    const remainingWaste = [];
    for (const payload of wasteQueue) {
        try {
            const response = await apiFetch("/api/waste", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(payload)
            });
            if (response.ok) {
                syncedWaste += 1;
            } else {
                remainingWaste.push(payload);
                const errorPayload = await response.json().catch(() => ({}));
                if (!offlineSyncError) {
                    offlineSyncError = errorPayload.error || `Waste sync failed (HTTP ${response.status}).`;
                }
                if (response.status >= 500 || response.status === 408 || response.status === 429) {
                    retryableFailure = true;
                } else {
                    permanentFailure = true;
                }
            }
        } catch (err) {
            remainingWaste.push(payload);
            retryableFailure = true;
            if (!offlineSyncError) offlineSyncError = err.message || "The server could not be reached.";
        }
    }

    const queuedDuringSync = getOfflineQueue()
        .filter(payload => !queue.some(original => original.clientOrderId === payload.clientOrderId));
    const wasteQueuedDuringSync = getOfflineWasteQueue().slice(wasteQueue.length);
    saveOfflineQueue([...remaining, ...queuedDuringSync]);
    saveOfflineWasteQueue([...remainingWaste, ...wasteQueuedDuringSync]);

    if (!getOfflineQueueCount()) {
        offlineSyncError = "";
        offlineSyncErrorIsPermanent = false;
    } else if (permanentFailure) {
        offlineSyncErrorIsPermanent = true;
    }
    updateOfflineBanner();

    if (synced > 0 || syncedWaste > 0) {
        playSound("success");
        loadCashierHistory();
        const parts = [];
        if (synced > 0) parts.push(`${synced} order${synced === 1 ? "" : "s"}`);
        if (syncedWaste > 0) parts.push(`${syncedWaste} waste ${syncedWaste === 1 ? "entry" : "entries"}`);
        if (!getOfflineQueueCount()) {
            showSyncBanner(`${parts.join(" and ")} synced ✓`);
        }
    }

    if (retryableFailure && !permanentFailure && getOfflineQueueCount()) {
        clearTimeout(offlineSyncRetryTimer);
        offlineSyncRetryTimer = setTimeout(() => flushOfflineOrders(), 5000);
    }
}

function getOfflineQueueCount() {
    return getOfflineQueue().length + getOfflineWasteQueue().length;
}

function updateOfflineBanner() {
    const banner = document.getElementById("offlineBanner");
    if (!banner) {
        return;
    }
    const text = document.getElementById("offlineBannerText");
    const syncBtn = document.getElementById("offlineSyncBtn");
    const queued = getOfflineQueueCount();

    if (navigator.onLine && !queued) {
        banner.style.display = "none";
        document.body.classList.remove("banner-visible");
        return;
    }

    banner.classList.add("offline");
    banner.style.display = "flex";
    document.body.classList.add("banner-visible");
    document.body.style.setProperty("--banner-h", banner.offsetHeight + "px");
    if (text) {
        if (queued > 0) {
            if (offlineSyncPromise) {
                text.textContent = `Syncing ${queued} saved item${queued === 1 ? "" : "s"}…`;
            } else if (offlineSyncError) {
                text.textContent = `Sync needs attention: ${offlineSyncError} ${queued} item${queued === 1 ? "" : "s"} still saved.`;
            } else {
                const cause = navigator.onLine ? "Connection trouble" : "You're offline";
                text.textContent = `${cause} — ${queued} item${queued === 1 ? "" : "s"} saved and waiting to sync.`;
            }
        } else {
            text.textContent = "You're offline — orders will be saved and synced automatically.";
        }
    }
    if (syncBtn) {
        syncBtn.style.display = queued > 0 ? "" : "none";
        syncBtn.disabled = Boolean(offlineSyncPromise) || !navigator.onLine;
    }
}

// Green confirmation strip shown briefly after queued orders finish syncing.
let syncBannerTimer = null;
function showSyncBanner(message) {
    const banner = document.getElementById("offlineBanner");
    const text = document.getElementById("offlineBannerText");
    if (!banner) {
        return;
    }
    banner.classList.remove("offline");
    banner.style.display = "flex";
    document.body.classList.add("banner-visible");
    document.body.style.setProperty("--banner-h", banner.offsetHeight + "px");
    if (text) {
        text.textContent = `${message}`;
    }
    clearTimeout(syncBannerTimer);
    syncBannerTimer = setTimeout(() => {
        banner.style.display = "none";
        document.body.classList.remove("banner-visible");
    }, 4000);
}

function setupOfflineSupport() {
    window.addEventListener("online", () => {
        offlineSyncError = "";
        offlineSyncErrorIsPermanent = false;
        updateOfflineBanner();
        flushOfflineOrders();
    });
    window.addEventListener("offline", () => {
        playSound("error");
        updateOfflineBanner();
    });

    const syncBtn = document.getElementById("offlineSyncBtn");
    if (syncBtn) {
        syncBtn.addEventListener("click", async () => {
            await flushOfflineOrders(true);
            updateOfflineBanner();
        });
    }

    // Server-down recovery: even while the device stays online, retry the
    // queue every 10s so orders sync without waiting for a page reload.
    setInterval(() => {
        if (navigator.onLine && getOfflineQueueCount() > 0 && !offlineSyncErrorIsPermanent) {
            flushOfflineOrders();
        }
    }, 10000);

    updateOfflineBanner();
    // Recovered orders from a previous session sync as soon as we're online.
    flushOfflineOrders();
}

// Dark mode toggle — shares the posDarkMode key with the admin panel, so
// the preference follows the user between pages.
function setupCashierDarkMode() {
    const btn = document.getElementById("cashierDarkModeBtn");
    if (!btn) return;

    const icon = btn.querySelector("i");
    const apply = dark => {
        document.body.classList.toggle("dark", dark);
        if (icon) icon.className = dark ? "fa-solid fa-sun" : "fa-solid fa-moon";
        document.querySelectorAll(".cart-empty-lottie").forEach(el => {
            window.PosLottie?.mountCartEmpty(el);
        });
    };

    apply(localStorage.getItem("posDarkMode") === "1");

    btn.addEventListener("click", () => {
        const dark = !document.body.classList.contains("dark");
        localStorage.setItem("posDarkMode", dark ? "1" : "0");
        apply(dark);
    });
}

// Online/offline indicator — same pill as the admin header. Polls the
// backend health endpoint, and snaps to offline instantly when the browser
// loses connectivity (the offline banner listeners also refresh it).
let serverStatusPending = false;
function setServerStatus(state, label) {
    const statusEl = document.getElementById("cashierServerStatus");
    if (!statusEl) return;
    statusEl.classList.remove("online", "offline", "waking");
    if (state) statusEl.classList.add(state);
    if (window.PosLottie) window.PosLottie.setPillWaking(statusEl, state === "waking");
    const text = statusEl.querySelector(".status-text");
    if (text) text.textContent = label;
}

async function refreshServerStatus() {
    const statusEl = document.getElementById("cashierServerStatus");
    if (!statusEl || serverStatusPending) return;
    if (!navigator.onLine) {
        setServerStatus("offline", "Offline");
        return;
    }
    serverStatusPending = true;
    setServerStatus("waking", "Checking...");
    try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 10000);
        const response = await fetch(`${getApiBaseUrl()}/api/health`, { signal: controller.signal });
        clearTimeout(timer);
        const data = response.ok ? await response.json() : null;
        setServerStatus(data && data.ok ? "online" : "offline", data && data.ok ? "Online" : "Offline");
    } catch (err) {
        setServerStatus("offline", "Offline");
    } finally {
        serverStatusPending = false;
    }
}

function setupServerStatus() {
    refreshServerStatus();
    setInterval(refreshServerStatus, 30000);
    // Keep the pill in sync with the browser's connectivity events (which
    // the offline banner already listens to).
    window.addEventListener("online", refreshServerStatus);
    window.addEventListener("offline", refreshServerStatus);
}

function escapeHtml(value) {
    return String(value ?? "")
        .replaceAll("&", "&amp;")
        .replaceAll("<", "&lt;")
        .replaceAll(">", "&gt;")
        .replaceAll('"', "&quot;")
        .replaceAll("'", "&#39;");
}

/* ==========================================================================
   Sound feedback engine — browser-generated tones (no audio files needed)
   ========================================================================== */

let posAudioContext = null;
let soundEnabled = localStorage.getItem("posSoundOn") !== "off";

function getAudioContext() {
    if (!posAudioContext) {
        const Ctx = window.AudioContext || window.webkitAudioContext;
        if (Ctx) {
            posAudioContext = new Ctx();
        }
    }
    return posAudioContext;
}

function tone(freq, duration, volume = 0.18, type = "sine", delay = 0) {
    const ctx = getAudioContext();
    if (!ctx) {
        return;
    }
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = type;
    osc.frequency.value = freq;
    const start = ctx.currentTime + delay;
    gain.gain.setValueAtTime(volume, start);
    gain.gain.exponentialRampToValueAtTime(0.001, start + duration);
    osc.connect(gain).connect(ctx.destination);
    osc.start(start);
    osc.stop(start + duration + 0.02);
}

function playSound(name) {
    if (!soundEnabled) {
        return;
    }
    const ctx = getAudioContext();
    if (!ctx) {
        return;
    }
    if (ctx.state === "suspended") {
        ctx.resume().catch(() => { });
    }

    switch (name) {
        case "add": tone(880, 0.08, 0.18, "triangle"); break;
        case "qty": tone(620, 0.05, 0.12, "sine"); break;
        case "remove": tone(440, 0.07, 0.15, "triangle"); break;
        case "cancel": tone(330, 0.12, 0.15, "sine"); tone(220, 0.18, 0.15, "sine", 0.1); break;
        case "swipe": tone(500, 0.12, 0.15, "sine"); tone(900, 0.12, 0.15, "sine", 0.08); break;
        case "success": tone(660, 0.12, 0.2, "triangle"); tone(880, 0.22, 0.2, "triangle", 0.12); break;
        case "error": tone(180, 0.3, 0.22, "sawtooth"); break;
        case "ping": tone(1200, 0.08, 0.1, "sine"); break;
        default: break;
    }
}

function setSoundEnabled(on) {
    soundEnabled = on;
    localStorage.setItem("posSoundOn", on ? "on" : "off");
    const btn = document.getElementById("soundToggleBtn");
    if (btn) {
        btn.classList.toggle("muted", !on);
        btn.title = on ? "Mute sounds" : "Unmute sounds";
        const icon = btn.querySelector("i");
        if (icon) {
            icon.className = `fa-solid ${on ? "fa-volume-high" : "fa-volume-xmark"}`;
        }
    }
    if (on) {
        playSound("ping");
    }
}

/**
 * Generates a random order ID like #A3F9K2
 */
function generateOrderId() {
    const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
    let id = "#";
    for (let i = 0; i < 6; i++) {
        id += chars.charAt(Math.floor(Math.random() * chars.length));
    }
    return id;
}

function setCartDrawerOpen(open) {
    const drawer = document.getElementById("cartDrawer");
    const backdrop = document.getElementById("cartDrawerBackdrop");
    if (drawer) {
        drawer.classList.toggle("open", open);
        drawer.setAttribute("aria-hidden", String(!open));
    }
    if (backdrop) backdrop.classList.toggle("show", open);
    if (open) {
        const list = document.getElementById("cartDrawerList");
        if (list) list.scrollTop = list.scrollHeight;
    }
}

function setOrderPanelOpen(open) {
    const toggle = document.getElementById("orderPanelToggle");
    const panel = document.getElementById("receiptPanel");
    const backdrop = document.getElementById("orderPanelBackdrop");
    document.body.classList.toggle("order-panel-open", open);
    if (toggle) toggle.setAttribute("aria-expanded", String(open));
    if (panel) panel.setAttribute("aria-hidden", String(!open));
    if (backdrop) backdrop.setAttribute("aria-hidden", String(!open));
}

function setupOrderPanel() {
    const toggle = document.getElementById("orderPanelToggle");
    const backdrop = document.getElementById("orderPanelBackdrop");
    if (toggle) toggle.addEventListener("click", () => {
        setOrderPanelOpen(!document.body.classList.contains("order-panel-open"));
    });
    if (backdrop) backdrop.addEventListener("click", () => setOrderPanelOpen(false));
    document.addEventListener("keydown", event => {
        if (event.key === "Escape") setOrderPanelOpen(false);
    });
}

function setupCartDrawer() {
    const trigger = document.getElementById("cartViewAllBtn");
    const closeBtn = document.getElementById("cartDrawerCloseBtn");
    const backdrop = document.getElementById("cartDrawerBackdrop");
    if (trigger) trigger.addEventListener("click", () => setCartDrawerOpen(true));
    if (closeBtn) closeBtn.addEventListener("click", () => setCartDrawerOpen(false));
    if (backdrop) backdrop.addEventListener("click", () => setCartDrawerOpen(false));
}

function renderOrderId() {
    const el = document.getElementById("currentOrderId");
    if (el) el.textContent = currentOrderId;
    const drawerId = document.getElementById("cartDrawerOrderId");
    if (drawerId) drawerId.textContent = currentOrderId;
}

function updateDateLabel() {
    const dateDisplay = document.getElementById("currentDate");
    if (!dateDisplay) {
        return;
    }

    dateDisplay.textContent = new Date().toLocaleDateString(undefined, {
        weekday: "long",
        month: "short",
        day: "numeric"
    });
}

function setupCashierControls() {
    const categoryContainer = document.getElementById("categoryTabsContainer");
    const searchInput = document.getElementById("searchInput");
    const notificationTrigger = document.querySelector(".notification-trigger");
    const cancelOrderBtn = document.getElementById("cancelOrderBtn");
    const modeButtons = document.querySelectorAll(".mode-btn");
    const backButtons = document.querySelectorAll(".circular-back-btn");

    // ── Sound toggle ──
    const soundToggleBtn = document.getElementById("soundToggleBtn");
    if (soundToggleBtn) {
        setSoundEnabled(localStorage.getItem("posSoundOn") !== "off");
        soundToggleBtn.addEventListener("click", () => {
            setSoundEnabled(!soundEnabled);
        });
    }

    // ── Order history panel ──
    const historyTrigger = document.getElementById("historyTrigger");
    const historyCloseBtn = document.getElementById("historyCloseBtn");
    const historyBackdrop = document.getElementById("historyBackdrop");
    const historySearchInput = document.getElementById("historySearchInput");

    if (historyTrigger) {
        historyTrigger.addEventListener("click", () => {
            setHistoryPanelOpen(!document.getElementById("historyPanel")?.classList.contains("open"));
        });
    }
    if (historyCloseBtn) {
        historyCloseBtn.addEventListener("click", () => setHistoryPanelOpen(false));
    }
    if (historyBackdrop) {
        historyBackdrop.addEventListener("click", () => setHistoryPanelOpen(false));
    }
    if (historySearchInput) {
        historySearchInput.addEventListener("input", event => {
            historySearchTerm = event.target.value;
            renderCashierHistory();
        });
    }
    setInterval(loadCashierHistory, 30000);

    if (categoryContainer) {
        categoryContainer.addEventListener("click", event => {
            const tab = event.target.closest(".tab-item[data-category]");
            if (!tab) {
                return;
            }

            displayCategoryItems(tab.dataset.category);
        });
    }

    if (searchInput) {
        searchInput.addEventListener("input", () => {
            displayCategoryItems(activeCategory, searchInput.value);
        });
    }


    if (notificationTrigger) {
        notificationTrigger.addEventListener("click", event => {
            event.stopPropagation();
            const dropdown = document.getElementById("notificationDropdown");
            if (dropdown) {
                const wasOpen = dropdown.classList.contains("show");
                if (wasOpen) {
                    closeCashierNotificationDropdown();
                } else {
                    closeCashierProfileDropdown();
                    dropdown.classList.add("show");
                    notificationTrigger.setAttribute("aria-expanded", "true");
                }
            }
        });
    }

    // Close the notification dropdown when clicking anywhere outside it.
    document.addEventListener("click", event => {
        const dropdown = document.getElementById("notificationDropdown");
        if (!dropdown || !dropdown.classList.contains("show")) {
            return;
        }
        if (dropdown.contains(event.target) || event.target.closest(".notification-wrap")) {
            return;
        }
        closeCashierNotificationDropdown();
    });

    if (cancelOrderBtn) {
        cancelOrderBtn.addEventListener("click", cancelOrder);
    }

    const paymentRadios = document.querySelectorAll('input[name="payment"]');
    const gcashInput = document.getElementById("gcashReferenceInput");
    if (gcashInput) {
        gcashInput.addEventListener("input", () => {
            gcashInput.value = gcashInput.value.replace(/\D/g, "");
        });
    }

    paymentRadios.forEach(radio => {
        radio.addEventListener('change', () => {
            selectedPayment = radio.value;
            updateSwipeSummary();
            updateCalculatorVisibility();
            updateGcashReferenceVisibility();
            updateChangeCalculator();
        });
    });

    setupSwipeSubmit();

    modeButtons.forEach(button => {
        button.addEventListener("click", () => {
            selectedMode = button.dataset.mode;
            modeButtons.forEach(item => item.classList.remove("active"));
            button.classList.add("active");
        });
    });

    if (backButtons[0]) {
        backButtons[0].addEventListener("click", () => {
            document.getElementById("categoryTabsContainer")?.scrollIntoView({ behavior: "smooth", block: "start" });
        });
    }

    if (backButtons[1]) {
        backButtons[1].addEventListener("click", cancelOrder);
    }
}

async function loadCashierMenu() {
    await refreshCashierProducts();
    // Keep the menu + stock alerts live while the page is open.
    setInterval(refreshCashierProducts, 20000);
}

window.addEventListener("pos:menu-stock-update", event => {
    if (!Array.isArray(event.detail?.productIds) || !event.detail.productIds.length) return;
    clearTimeout(cashierStockRefreshTimer);
    cashierStockRefreshTimer = setTimeout(() => {
        cashierStockRefreshTimer = null;
        refreshCashierProducts();
    }, 100);
});

async function refreshCashierProducts() {
    try {
        if (!allProducts.length && window.PosLottie) {
            const grid = document.getElementById("menuGrid");
            if (grid) window.PosLottie.showMenuLoader(grid);
        }
        // Fetch menu and supply data together so stock limits match linked inventory.
        const [prodRes, invRes, categoryRes] = await Promise.all([
            apiFetch("/api/products"),
            apiFetch("/api/inventory"),
            apiFetch("/api/products/categories")
        ]);

        if (!prodRes.ok || !invRes.ok || !categoryRes.ok) {
            throw new Error("Failed to fetch cashier menu and stock data");
        }

        const products = await prodRes.json();
        const inventory = await invRes.json();
        const categories = await categoryRes.json();
        if (!Array.isArray(products) || !Array.isArray(inventory) || !Array.isArray(categories)) {
            throw new Error("Cashier menu, category, or inventory response was not a list");
        }
        allProducts = products;
        allInventoryItems = inventory;
        allMenuCategories = categories;
        cashierProductSnapshotLoaded = true;

        await refreshBestSellingCounts();
        try {
            localStorage.setItem(PRODUCTS_CACHE_KEY, JSON.stringify(allProducts));
            localStorage.setItem(MENU_CATEGORIES_CACHE_KEY, JSON.stringify(allMenuCategories));
        } catch {
            // Cache is best-effort — ignore storage failures.
        }
        const searchInput = document.getElementById("searchInput");
        renderCategoryTabs();
        displayCategoryItems(activeCategory, searchInput ? searchInput.value : "");
        syncCashierNotifications();
        buildWasteProductSearch();
    } catch (err) {
        console.error("❌ Failed to refresh cashier menu:", err);
        // Offline fallback — serve the last known menu from storage so a
        // fresh offline open can still take orders.
        if (!allProducts.length) {
            try {
                const cached = JSON.parse(localStorage.getItem(PRODUCTS_CACHE_KEY) || "[]");
                if (Array.isArray(cached) && cached.length) {
                    allProducts = cached;
                    try {
                        const cachedCategories = JSON.parse(localStorage.getItem(MENU_CATEGORIES_CACHE_KEY) || "[]");
                        allMenuCategories = Array.isArray(cachedCategories) ? cachedCategories : [];
                    } catch {
                        allMenuCategories = [];
                    }
                    cashierProductSnapshotLoaded = true;
                    renderCategoryTabs();
                    displayCategoryItems(activeCategory, "");
                    buildWasteProductSearch();
                }
            } catch {
                // ignore — no usable cache.
            }
        }
    }
}

async function refreshBestSellingCounts() {
    try {
        const response = await apiFetch("/api/orders?limit=5000");
        if (!response.ok) return;

        const orders = await response.json();
        const counts = {};
        (Array.isArray(orders) ? orders : []).forEach(order => {
            if (order.status !== "Completed") return;
            (order.items || []).forEach(item => {
                const key = bestSellingItemKey(item);
                if (key) counts[key] = (counts[key] || 0) + Number(item.quantity || 0);
            });
        });
        bestSellingCounts = counts;
    } catch (err) {
        console.warn("Could not refresh best-selling item counts:", err);
    }
}

function bestSellingItemKey(item) {
    const productId = String(item.productId || item._id || "").trim();
    if (productId) return `id:${productId}`;

    const name = String(item.name || "").trim().toLowerCase();
    if (!name) return "";
    const category = String(item.category || "").trim().toLowerCase();
    return `legacy:${category}:${name}`;
}

function getBestSellingCount(product) {
    const idKey = bestSellingItemKey({ productId: product._id });
    const legacyKey = bestSellingItemKey({ name: product.name, category: product.category });
    return (bestSellingCounts[idKey] || 0) + (bestSellingCounts[legacyKey] || 0);
}

function getTopSellingProducts(products) {
    const winners = new Map();
    products.forEach(product => {
        const category = String(product.category || "").trim();
        if (!category) return;
        const categoryKey = category.toLowerCase();
        const current = winners.get(categoryKey);
        const soldCount = getBestSellingCount(product);
        const currentSoldCount = current ? getBestSellingCount(current) : -1;
        if (!current
            || soldCount > currentSoldCount
            || (soldCount === currentSoldCount && productIsSoldOut(current) && !productIsSoldOut(product))) {
            winners.set(categoryKey, product);
        }
    });
    return [...winners.values()].sort((a, b) =>
        getBestSellingCount(b) - getBestSellingCount(a)
        || String(a.category).localeCompare(String(b.category))
    );
}

/* ==========================================================================
   Cashier notifications — low stock / out of stock / newly added items
   ========================================================================== */

let cashierNotificationState = {
    seenIds: new Set(),
    pendingNewIds: new Set(),
    replenishmentNotifications: [],
    initialized: false,
    lastLowStockCount: 0,
    readKeys: new Set(),
    readStateLoaded: false,
    readStatePromise: null
};

function cashierReplenishmentEntityKey(notification) {
    const itemId = notification.itemId || notification.inventoryId || notification.productId || notification.id;
    return `replenishment-item:${notification.itemKind || (notification.inventoryId ? "Inventory" : "Menu")}:${itemId}`;
}

function getCurrentCashierReplenishmentStatus(notification) {
    const itemId = String(notification.itemId || notification.inventoryId || notification.productId || "");
    const itemKind = notification.itemKind || (notification.productId && !notification.inventoryId ? "Menu" : "Inventory");

    if (itemKind === "Menu") {
        const product = allProducts.find(item => String(item._id) === itemId);
        if (!product) return null;
        const stock = getComputedProductStock(product);
        const threshold = Math.max(0, Number(product.lowStockThreshold ?? notification.threshold ?? 10) || 0);
        const outOfStock = String(product.status || "").toLowerCase() === "out of stock" || stock <= 0;
        if (!outOfStock && !productIsLowStock(product)) return null;
        return { stock, threshold, unit: "servings", outOfStock };
    }

    const item = allInventoryItems.find(entry => String(entry._id) === itemId);
    if (!item) return null;
    const stock = Math.max(0, Number(item.stock) || 0);
    const threshold = Math.max(0, Number(
        item.lowStockThreshold ?? item.reorderThreshold ?? item.minStock ?? notification.threshold
    ) || 0);
    const outOfStock = String(item.status || "").toLowerCase() === "out of stock" || stock <= 0;
    if (!outOfStock && stock > threshold) return null;
    return { stock, threshold, unit: String(item.unit || "units"), outOfStock };
}

function loadCashierNotificationReadState() {
    const state = cashierNotificationState;
    if (state.readStateLoaded || state.readStatePromise) return;
    state.readStatePromise = apiFetch("/api/notifications/read-state")
        .then(async response => {
            if (!response.ok) throw new Error(`Failed to load notification read state (HTTP ${response.status}).`);
            const keys = await response.json();
            if (!Array.isArray(keys)) throw new Error("Notification read state was not a list.");
            keys.forEach(key => state.readKeys.add(key));
        })
        .catch(err => {
            console.error("Cashier notification read state load error:", err);
            showToast("Couldn't load notification read status. Notifications are shown as unread.", "warning");
        })
        .finally(() => {
            state.readStateLoaded = true;
            state.readStatePromise = null;
            syncCashierNotifications();
        });
}

async function markCashierNotificationsRead(keys) {
    const state = cashierNotificationState;
    const uniqueKeys = [...new Set(keys.filter(Boolean))];
    if (!uniqueKeys.length) return;
    try {
        for (let index = 0; index < uniqueKeys.length; index += 100) {
            const batch = uniqueKeys.slice(index, index + 100);
            const response = await apiFetch("/api/notifications/read-state", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ keys: batch })
            });
            if (!response.ok) {
                const payload = await response.json().catch(() => null);
                throw new Error(payload?.error || `Failed to save notification read status (HTTP ${response.status}).`);
            }
            batch.forEach(key => state.readKeys.add(key));
        }
        syncCashierNotifications();
    } catch (err) {
        console.error("Cashier notification read state save error:", err);
        syncCashierNotifications();
        showToast("Couldn't save notification read status. Please try again.", "error");
    }
}

function restoreSeenProductIds() {
    try {
        const raw = sessionStorage.getItem("posSeenProductIds");
        const list = raw ? JSON.parse(raw) : [];
        return new Set(Array.isArray(list) ? list : []);
    } catch {
        return new Set();
    }
}

function saveSeenProductIds() {
    try {
        sessionStorage.setItem("posSeenProductIds", JSON.stringify([...cashierNotificationState.seenIds]));
    } catch {
        // ignore
    }
}

function syncCashierNotifications() {
    const state = cashierNotificationState;
    if (!state.readStateLoaded) loadCashierNotificationReadState();
    if (!cashierProductSnapshotLoaded) {
        renderCashierNotificationPanel([], []);
        return;
    }
    const seenIds = state.initialized ? state.seenIds : restoreSeenProductIds();
    const currentIds = new Set(allProducts.map(product => product._id));

    const lowStockItems = allProducts.filter(product =>
        isCashierNotificationSoldOut(product) || productIsLowStock(product)
    ).sort((a, b) => {
        const soldOutDifference = Number(isCashierNotificationSoldOut(b)) - Number(isCashierNotificationSoldOut(a));
        if (soldOutDifference) return soldOutDifference;
        const stockDifference = productStock(a) - productStock(b);
        return stockDifference || String(a.name || "").localeCompare(String(b.name || ""));
    });
    const newItems = [];

    if (state.initialized) {
        allProducts.forEach(product => {
            if (!seenIds.has(product._id) &&
                !isCashierNotificationSoldOut(product, productStock(product))) {
                state.pendingNewIds.add(String(product._id));
            }
        });
    }

    state.pendingNewIds = new Set([...state.pendingNewIds].filter(id => currentIds.has(id)));
    newItems.push(...allProducts.filter(product => state.pendingNewIds.has(String(product._id))));
    state.seenIds = new Set(currentIds);
    state.initialized = true;
    saveSeenProductIds();

    renderCashierNotificationPanel(lowStockItems, newItems);
}

function renderCashierNotificationPanel(lowStockItems, newItems) {
    const panel = document.getElementById("notificationDropdown");
    if (!panel) {
        return;
    }

    const entries = [];

    lowStockItems.forEach(product => {
        const stock = productStock(product);
        const soldOut = isCashierNotificationSoldOut(product, stock);
        entries.push({
            key: `menu-stock:${product._id}:${soldOut ? "out" : "low"}`,
            entityKey: `replenishment-item:Menu:${product._id}`,
            productId: product._id,
            criticalActive: soldOut,
            persistentUnread: true,
            cls: soldOut ? "notification-item-danger" : "notification-item-warning",
            icon: soldOut ? "fa-box-open" : "fa-triangle-exclamation",
            title: `${soldOut ? "Out of stock" : "Low stock"} — ${product.name}`,
            sub: `${soldOut ? "Out of stock" : `${stock} available`} · threshold ${Number(product.lowStockThreshold ?? 10)} · Tap to view item`
        });
    });

    newItems.forEach(product => {
        entries.push({
            key: `new-product:${product._id}`,
            productId: product._id,
            cls: "notification-item-success",
            icon: "fa-circle-plus",
            title: `New item — ${product.name}`,
            sub: `${product.category || "Uncategorized"} · ₱${Number(product.price || 0).toFixed(2)} · Tap to view item`
        });
    });

    cashierNotificationState.replenishmentNotifications.forEach(notification => {
        const currentStatus = getCurrentCashierReplenishmentStatus(notification);
        if (!currentStatus) return;
        const itemName = String(notification.itemName || "").trim();
        const title = itemName
            ? `${currentStatus.outOfStock ? "Out of stock" : "Stock running low"} — ${itemName}`
            : String(notification.title || "Stock running low").replace(/^Replenishment needed/i, "Stock running low");
        const unit = currentStatus.unit ? ` ${currentStatus.unit}` : "";
        const sub = `${currentStatus.stock}${unit} left · alert at ${currentStatus.threshold}${unit}`;
        entries.push({
            key: `replenishment:${notification.id}`,
            entityKey: cashierReplenishmentEntityKey(notification),
            eventId: notification.id,
            productId: notification.productId,
            cls: "notification-item-warning",
            icon: "fa-boxes-stacked",
            criticalActive: currentStatus.outOfStock,
            persistentUnread: true,
            title,
            sub
        });
    });

    const seenKeys = new Set();
    const uniqueEntries = entries.filter(entry => {
        const identity = entry.entityKey || entry.key;
        if (!entry.key || seenKeys.has(identity)) return false;
        seenKeys.add(identity);
        return true;
    });
    const isEntryRead = entry => !entry.persistentUnread && cashierNotificationState.readKeys.has(entry.key);
    const unreadCount = uniqueEntries.filter(entry => !isEntryRead(entry)).length;
    panel.innerHTML = `
        <div class="notification-panel-header">
            <strong>Notifications <span>${unreadCount} unread</span></strong>
        </div>
        ${uniqueEntries.length
        ? uniqueEntries.map(entry => {
            const isRead = isEntryRead(entry);
            return `
            <div class="notification-alert-row${isRead ? " is-read" : " is-unread"}${entry.criticalActive ? " is-active" : ""}">
                <button type="button" class="notification-item ${entry.cls}" data-notification-key="${escapeHtml(entry.key)}" ${entry.productId ? `data-product-id="${escapeHtml(entry.productId)}"` : ""}
                    ${entry.persistentUnread ? 'data-persistent-unread="true"' : ""}
                    ${entry.eventId ? `data-replenishment-event-id="${escapeHtml(entry.eventId)}"` : ""}
                    aria-label="${escapeHtml(entry.title)}${isRead ? ", read" : ", unread"}">
                    <i class="fa-solid ${entry.icon}"></i>
                    <div><strong>${escapeHtml(entry.title)}</strong><span>${escapeHtml(entry.sub)}</span></div>
                </button>
            </div>
        `;
        }).join("")
        : `<div class="notification-item">
                <i class="fa-solid fa-circle-check"></i>
                <div>
                    <strong>All clear</strong>
                    <span>No low-stock alerts right now</span>
                </div>
            </div>`}`;
    window.syncDesktopAlertPermissionUi?.(panel);
    updateCashierNotificationBadge(unreadCount);

    if (!panel.dataset.notificationActionsBound) {
        panel.dataset.notificationActionsBound = "true";
        panel.addEventListener("click", async event => {
            const notification = event.target.closest(".notification-item[data-product-id], .notification-item[data-replenishment-event-id]");
            if (!notification) return;
            if (notification.dataset.persistentUnread !== "true") {
                await markCashierNotificationsRead([notification.dataset.notificationKey]);
            }
            if (notification.dataset.replenishmentEventId && notification.dataset.persistentUnread !== "true") {
                cashierNotificationState.replenishmentNotifications =
                    cashierNotificationState.replenishmentNotifications.filter(item =>
                        String(item.id) !== notification.dataset.replenishmentEventId
                    );
            }
            const product = allProducts.find(item => String(item._id) === notification.dataset.productId);
            if (!product) return;

            dismissSeenNotifications(notification.dataset.productId);
            closeCashierNotificationDropdown();
            activeCategory = "All";
            const searchInput = document.getElementById("searchInput");
            if (searchInput) searchInput.value = product.name;
            displayCategoryItems("All", product.name, false);

            const grid = document.getElementById("menuGrid");
            if (grid) {
                const targetButton = Array.from(grid.querySelectorAll("[data-product-id]"))
                    .find(button => button.dataset.productId === notification.dataset.productId);
                targetButton?.closest(".food-card")?.scrollIntoView({ block: "center", behavior: "smooth" });
            }
        });
    }
}

function updateCashierNotificationBadge(count) {
    const badge = document.getElementById("notificationBadge");
    if (!badge) {
        return;
    }

    if (count > 0) {
        badge.textContent = count;
        badge.style.display = "flex";
        if (count > cashierNotificationState.lastLowStockCount) {
            playSound("ping");
            badge.classList.remove("badge-pop");
            void badge.offsetWidth; // restart the pop animation
            badge.classList.add("badge-pop");
            const bell = document.querySelector(".notification-trigger i");
            if (bell) {
                bell.classList.remove("bell-shake");
                void bell.offsetWidth;
                bell.classList.add("bell-shake");
            }
        }
    } else {
        badge.style.display = "none";
    }

    cashierNotificationState.lastLowStockCount = count;
}

window.addEventListener("pos:replenishment", event => {
    const notification = event.detail;
    if (!notification?.id) return;
    const entityKey = cashierReplenishmentEntityKey(notification);
    cashierNotificationState.replenishmentNotifications =
        cashierNotificationState.replenishmentNotifications.filter(item =>
            cashierReplenishmentEntityKey(item) !== entityKey
        );
    cashierNotificationState.replenishmentNotifications.unshift(notification);
    cashierNotificationState.replenishmentNotifications =
        cashierNotificationState.replenishmentNotifications.slice(0, 10);
    syncCashierNotifications();
});

function dismissSeenNotifications(productId) {
    if (productId) cashierNotificationState.pendingNewIds.delete(String(productId));
    syncCashierNotifications();
}

/* ==========================================================================
   Cashier order history — this cashier's own orders (view-only)
   ========================================================================== */

let cashierOrders = [];
let historySearchTerm = "";

async function loadCashierHistory() {
    try {
        const response = await apiFetch("/api/orders?days=7");
        if (!response.ok) {
            return;
        }
        const orders = await response.json();
        const myName = getCashierName().toLowerCase();
        cashierOrders = (Array.isArray(orders) ? orders : [])
            .filter(order => String(order.cashier || "").toLowerCase() === myName);
        renderCashierHistory();
    } catch (err) {
        console.error("❌ Failed to load order history:", err);
    }
}

function renderCashierHistory() {
    const list = document.getElementById("historyOrderList");
    const statsCount = document.getElementById("historyTodayCount");
    const statsRevenue = document.getElementById("historyTodayRevenue");
    if (!list) {
        return;
    }

    const today = new Date();
    const todayOrders = cashierOrders.filter(order => {
        const d = new Date(order.date);
        return d.getFullYear() === today.getFullYear()
            && d.getMonth() === today.getMonth()
            && d.getDate() === today.getDate();
    });
    const todayRevenue = todayOrders.reduce(
        (sum, order) => (order.status === "Completed" ? sum + Number(order.total || 0) : sum),
        0
    );

    if (statsCount) statsCount.textContent = todayOrders.length;
    if (statsRevenue) statsRevenue.textContent = `₱${todayRevenue.toFixed(2)}`;

    const term = historySearchTerm.trim().toLowerCase();
    const filtered = cashierOrders.filter(order =>
        !term
        || String(order.receiptId || "").toLowerCase().includes(term)
        || String(order.customer || "").toLowerCase().includes(term)
    );

    list.innerHTML = filtered.length
        ? filtered.slice(0, 50).map(order => {
            const isRefunded = order.status === "Refunded";
            return `
            <button type="button" class="history-order-item${isRefunded ? " refunded" : ""}" data-order-id="${escapeHtml(order._id)}">
                <div class="history-order-main">
                    <strong>${escapeHtml(order.receiptId)}</strong>
                    <span>${escapeHtml(order.customer)} · ${escapeHtml(order.mode || "Dine In")}</span>
                    ${isRefunded ? `<span class="history-refund-badge">REFUNDED</span>` : ""}
                </div>
                <div class="history-order-side">
                    <strong>₱${Number(order.total || 0).toFixed(2)}</strong>
                    <span>${new Date(order.date).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}</span>
                </div>
            </button>
        `;
        }).join("")
        : `<div class="history-empty">${term ? "No orders match your search." : "No orders yet. Orders you place will appear here."}</div>`;

    list.querySelectorAll("[data-order-id]").forEach(btn => {
        btn.addEventListener("click", () => showCashierOrderDetail(btn.dataset.orderId));
    });
}

function showCashierOrderDetail(orderId) {
    const order = cashierOrders.find(o => o._id === orderId);
    const detail = document.getElementById("historyDetail");
    if (!order || !detail) {
        return;
    }

    const isRefunded = order.status === "Refunded";
    const isVoided = order.status === "Voided";

    detail.innerHTML = `
        <div class="history-detail-head">
            <strong>${escapeHtml(order.receiptId)}</strong>
            <span>${new Date(order.date).toLocaleString()}</span>
        </div>
        <div class="pos-modal-summary">
            <div class="row"><span>Customer</span><strong>${escapeHtml(order.customer)}</strong></div>
            <div class="row"><span>Mode</span><strong>${escapeHtml(order.mode || "Dine In")}</strong></div>
            <div class="row"><span>Payment</span><strong>${escapeHtml(order.paymentMethod || "Cash")}</strong></div>
            <div class="row"><span>Status</span><strong>${isVoided ? `<span class="history-void-badge">VOIDED</span>` : isRefunded ? `<span class="history-refund-badge">REFUNDED</span>` : escapeHtml(order.status || "Completed")}</strong></div>
            ${isVoided && order.voidedBy ? `<div class="row"><span>Voided by</span><strong>${escapeHtml(order.voidedBy)}</strong></div>` : ""}
            ${isVoided && order.voidedAt ? `<div class="row"><span>Voided at</span><strong>${new Date(order.voidedAt).toLocaleString()}</strong></div>` : ""}
            ${isVoided && order.voidReason ? `<div class="row"><span>Reason</span><strong>${escapeHtml(order.voidReason)}</strong></div>` : ""}
            ${isRefunded && order.refundedBy ? `<div class="row"><span>Refunded by</span><strong>${escapeHtml(order.refundedBy)}</strong></div>` : ""}
            ${isRefunded && order.refundedAt ? `<div class="row"><span>Refunded at</span><strong>${new Date(order.refundedAt).toLocaleString()}</strong></div>` : ""}
            ${isRefunded && order.refundReason ? `<div class="row"><span>Reason</span><strong>${escapeHtml(order.refundReason)}</strong></div>` : ""}
            ${order.tableNo ? `<div class="row"><span>Table</span><strong>${escapeHtml(order.tableNo)}</strong></div>` : ""}
        </div>
        <div class="history-items">
            ${sortItemsByCategory(order.items || []).map(item => `
                <div class="pos-modal-item-row">
                    <span>${escapeHtml(item.name)} × ${item.quantity}</span>
                    <strong>₱${(Number(item.price || 0) * Number(item.quantity || 0)).toFixed(2)}</strong>
                </div>
            `).join("")}
        </div>
        <div class="pos-modal-total${isRefunded ? " total-reversed" : ""}"><span>Total</span><span>₱${Number(order.total || 0).toFixed(2)}</span></div>
        <div class="history-detail-actions">
            <button type="button" class="pos-modal-btn pos-modal-btn-secondary" id="historyPrintBtn">Print</button>
            ${isRefunded
                ? `<button type="button" class="pos-modal-btn pos-modal-btn-danger" disabled>Refunded</button>`
                : order.status === "Completed"
                    ? `<button type="button" class="pos-modal-btn pos-modal-btn-danger" id="historyRefundBtn">Refund Order</button>`
                    : ""}
            <button type="button" class="pos-modal-btn pos-modal-btn-secondary" id="historyDetailBackBtn">Back to list</button>
        </div>`;

    const printBtn = document.getElementById("historyPrintBtn");
    if (printBtn) printBtn.addEventListener("click", () => printReceipt(order));

    const refundBtn = document.getElementById("historyRefundBtn");
    if (refundBtn) refundBtn.addEventListener("click", () => requestOrderRefund(order._id));

    document.getElementById("historyDetailBackBtn").addEventListener("click", () => {
        detail.classList.remove("show");
    });

    detail.classList.add("show");
}

function requestOrderRefund(orderId) {
    const order = cashierOrders.find(item => item._id === orderId);
    if (!order || order.status !== "Completed") return;

    showPosConfirm({
        title: "Refund Order",
        icon: "fa-rotate-left",
        iconClass: "danger",
        primaryLabel: "Refund Order",
        bodyHtml: `<p class="pos-modal-note">Are you sure you want to refund this order?</p>
            <p class="pos-modal-note"><strong>#${escapeHtml(order.receiptId)}</strong> · ₱${Number(order.total || 0).toFixed(2)}</p>
            <label class="pos-modal-field">
                <span>Reason for refund</span>
                <textarea id="refundReasonInput" rows="3" maxlength="300" placeholder="Explain why this order is being refunded"></textarea>
            </label>`
    }).then(confirmed => {
        if (confirmed) {
            const reason = String(document.getElementById("refundReasonInput")?.value || "").trim();
            if (!reason) {
                showPosAlert({
                    title: "Reason required",
                    icon: "fa-circle-exclamation",
                    iconClass: "danger",
                    bodyHtml: `<p class="pos-modal-note">Enter a reason for the refund so it can be recorded in the audit history.</p>`
                });
                return;
            }
            requestManagerOverride("this refund").then(override => {
                if (override !== null) fetchRefundOrder(orderId, override, reason);
            });
        }
    });
}

async function fetchRefundOrder(orderId, managerOverride = {}, reason = "") {
    try {
        const response = await apiFetch(`/api/orders/${orderId}/refund`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ ...managerOverride, reason })
        });
        if (!response.ok) {
            const data = await response.json().catch(() => ({}));
            throw new Error(data.error || "Failed to refund the order.");
        }
        const updated = await response.json();
        const index = cashierOrders.findIndex(order => order._id === orderId);
        if (index >= 0) cashierOrders[index] = updated;
        renderCashierHistory();
        showCashierOrderDetail(orderId);
        playSound("success");
        showPosAlert({
            title: "Order Refunded",
            icon: "fa-rotate-left",
            iconClass: "success",
            bodyHtml: `<p class="pos-modal-note">The order was refunded and inventory stock was restored.</p>`
        });
    } catch (err) {
        playSound("error");
        showPosAlert({
            title: "Refund Failed",
            icon: "fa-circle-exclamation",
            iconClass: "danger",
            bodyHtml: `<p class="pos-modal-note">${escapeHtml(err.message)}</p>`
        });
    }
}

function requestOrderVoid(orderId) {
    const order = cashierOrders.find(o => o._id === orderId);
    if (!order || order.status === "Voided" || order.status === "Refunded") {
        return;
    }

    showPosConfirm({
        title: "Void Order",
        icon: "fa-ban",
        iconClass: "danger",
        primaryLabel: "Void Order",
        bodyHtml: `
            <p class="pos-modal-note">Voiding <strong>#${escapeHtml(order.receiptId)}</strong> (₱${Number(order.total || 0).toFixed(2)}). Menu stock will be restored. This cannot be undone.</p>
            <label class="pos-modal-field">
                <span>Reason (optional)</span>
                <textarea id="voidReasonInput" rows="3" placeholder="e.g. Customer changed their mind..."></textarea>
            </label>`
    }).then(confirmed => {
        if (!confirmed) return;
        const input = document.getElementById("voidReasonInput");
        requestManagerOverride("this void").then(managerOverride => {
            if (managerOverride !== null) {
                fetchVoidOrder(orderId, input ? input.value : "", managerOverride);
            }
        });
    });
}

async function fetchVoidOrder(orderId, reason, managerOverride = {}) {
    try {
        const response = await apiFetch(`/api/orders/${orderId}/void`, {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ reason, ...managerOverride })
        });
        if (!response.ok) {
            const data = await response.json().catch(() => ({}));
            throw new Error(data.error || "Failed to void the order.");
        }
        playSound("success");
        const detail = document.getElementById("historyDetail");
        if (detail) detail.classList.remove("show");
        showPosAlert({
            title: "Order Voided",
            icon: "fa-ban",
            iconClass: "danger",
            bodyHtml: `<p class="pos-modal-note">The order was voided and menu stock was restored.</p>`
        });
        loadCashierHistory();
    } catch (err) {
        playSound("error");
        showPosAlert({
            title: "Void Failed",
            icon: "fa-circle-exclamation",
            iconClass: "danger",
            bodyHtml: `<p class="pos-modal-note">${escapeHtml(err.message)}</p>`
        });
    }
}

function setHistoryPanelOpen(open) {
    const panel = document.getElementById("historyPanel");
    const backdrop = document.getElementById("historyBackdrop");
    if (panel) panel.classList.toggle("open", open);
    if (backdrop) backdrop.classList.toggle("show", open);
    if (open) {
        loadCashierHistory();
    }
}

function renderCategoryTabs() {
    const tabContainer = document.getElementById("categoryTabsContainer");
    if (!tabContainer) {
        return;
    }

    const categoriesByKey = new Map();
    for (const value of [
        ...allProducts.map(product => product.category),
        ...allMenuCategories
    ]) {
        const category = String(value || "").trim();
        const key = category.toLocaleLowerCase();
        if (category && !categoriesByKey.has(key)) categoriesByKey.set(key, category);
    }
    const categories = [...categoriesByKey.values()];
    const displayTabs = ["Best Selling Item", ...categories];

    tabContainer.innerHTML = displayTabs.length
        ? displayTabs.map(category => {
            const count = category === "Best Selling Item"
                ? getTopSellingProducts(allProducts).length
                : allProducts.filter(product => product.category === category).length;
            return `
                <div class="tab-item ${category === activeCategory ? "active" : ""}" data-category="${escapeHtml(category)}">
                    <h3>${escapeHtml(category)}</h3>
                    <p>${count} items</p>
                </div>
            `;
        }).join("")
        : `<div class="tab-item active"><h3>No categories yet</h3><p>Add menu items in the admin panel</p></div>`;
}

function reservedCartQty(productId) {
    return cart.reduce((sum, item) => sum + (String(item._id) === String(productId) ? item.quantity : 0), 0);
}

function getLinkedMenuSupplies(product) {
    return (allInventoryItems || []).filter(inv => {
        const ids = Array.isArray(inv.menuProductIds)
            ? inv.menuProductIds.map(String)
            : [];
        if (inv.menuProductId) ids.push(String(inv.menuProductId));
        return ids.includes(String(product._id));
    });
}

function getComputedProductStock(product) {
    if (!product) return 0;

    const linkedSupplies = getLinkedMenuSupplies(product);

    if (!linkedSupplies.length) return 0;

    // Bottleneck logic: the supply that runs out first dictates available servings
    let maxServings = Infinity;
    for (const supply of linkedSupplies) {
        const perSale = Math.max(0.001, Number(supply.unitsPerSale) || 1);
        const supplyStock = Math.max(0, Number(supply.stock) || 0);
        const possibleServings = Math.floor(supplyStock / perSale);

        if (possibleServings < maxServings) {
            maxServings = possibleServings;
        }
    }

    return maxServings === Infinity ? 0 : Math.max(0, maxServings);
}

function productStock(product) {
    if (!product) return 0;
    // Stock is now dynamically computed from linked raw supplies
    const baseStock = getComputedProductStock(product);
    return Math.max(0, baseStock - reservedCartQty(product._id));
}

function productIsSoldOut(product) {
    if (!product) return true;
    // Admin can flag an item as sold out in the Menu Manager even when it
    // still has stock — honor that, not just the numeric stock count.
    if (String(product.status || "").toLowerCase() === "out of stock") return true;
    return productStock(product) <= 0;
}

function productIsLowStock(product) {
    if (productIsSoldOut(product)) return false;
    return getLinkedMenuSupplies(product).some(supply => {
        const stock = Math.max(0, Number(supply.stock) || 0);
        const threshold = Math.max(0, Number(
            supply.lowStockThreshold ?? supply.reorderThreshold ?? supply.minStock
        ) || 0);
        return stock > 0 && stock <= threshold;
    });
}

function isCashierNotificationSoldOut(product, stock = productStock(product)) {
    return String(product.status || "").toLowerCase() === "out of stock" || stock <= 0;
}

function displayCategoryItems(category, searchTerm = "", animate = true, preserveScroll = false) {
    const grid = document.getElementById("menuGrid");
    if (!grid) {
        return;
    }
    const previousScrollTop = preserveScroll ? grid.scrollTop : 0;

    const normalizedSearch = searchTerm.trim().toLowerCase();
    const categoryProducts = normalizedSearch
        ? allProducts
        : allProducts.filter(product =>
            category === "Best Selling Item" || category === "All" || !category || product.category === category
        );
    let products = !normalizedSearch && category === "Best Selling Item"
        ? getTopSellingProducts(categoryProducts)
        : categoryProducts;
    products = products.filter(product => !normalizedSearch
        || product.name.toLowerCase().includes(normalizedSearch)
        || (product.category || "").toLowerCase().includes(normalizedSearch)
        || (product.status || "").toLowerCase().includes(normalizedSearch));

    if (category === "All") {
        const soldRank = item => getBestSellingCount(item);
        products.sort((a, b) => {
            const delta = soldRank(b) - soldRank(a);
            if (delta !== 0) return delta;
            return (productIsSoldOut(a) ? 1 : 0) - (productIsSoldOut(b) ? 1 : 0);
        });
    } else {
        products.sort((a, b) => (productIsSoldOut(a) ? 1 : 0) - (productIsSoldOut(b) ? 1 : 0));
    }

    if (normalizedSearch && products.length) {
        activeCategory = products.find(product => product.category)?.category || category;
    } else {
        activeCategory = category;
    }
    renderCategoryTabs();

    // Card-by-card transition: new cards unfold one by one immediately
    // (Android-style staggered list) — for category switches, search typing
    // and first load alike. No wait for old cards.
    if (!preserveScroll) {
        grid.scrollTop = 0;
    }

    function renderGrid() {
        grid.innerHTML = products.length
            ? products.map((product, index) => {
                const soldOut = productIsSoldOut(product);
                const lowStock = productIsLowStock(product);
                const expandDelay = ` style="animation-delay: ${Math.min(index * 0.035, 0.25).toFixed(3)}s"`;
                return `
                <article class="food-card ${soldOut ? "sold-out-card" : ""}${animate ? " menu-card-expand" : ""}"${animate ? expandDelay : ""}>
                    <img src="${escapeHtml(product.image || createPlaceholderImage(product.name))}" alt="${escapeHtml(product.name)}">
                    <div class="food-info">
                        <h4>${escapeHtml(product.name)}</h4>
                        <div class="price-box">
                            <span>₱${Number(product.price || 0).toFixed(2)}</span>
                            <button type="button" class="add-circle" data-product-id="${product._id}" ${soldOut ? "disabled" : ""}>
                                <i class="fa-solid fa-plus"></i>
                            </button>
                        </div>
                        ${soldOut
                        ? '<div class="sold-out-overlay"><span>OUT OF STOCK</span></div>'
                        : `<div class="stock-badge${lowStock ? " low-stock-badge" : ""}">Stock: ${productStock(product)}</div>`}
                    </div>
                </article>
            `;
            }).join("")
            : `<div class="food-card menu-empty-card${animate ? " menu-card-expand" : ""}"><div class="food-info"><h4>No items found</h4><p>Try a different category or search term.</p></div></div>`;

        grid.querySelectorAll("[data-product-id]").forEach(button => {
            button.addEventListener("click", event => {
                event.stopPropagation();
                addToCart(button.dataset.productId);
            });
        });
    }

    renderGrid();
    if (preserveScroll) {
        grid.scrollTop = previousScrollTop;
    }
}

function refreshCartStockDisplay() {
    const searchInput = document.getElementById("searchInput");
    displayCategoryItems(activeCategory, searchInput ? searchInput.value : "", false, true);
}

function createPlaceholderImage(label) {
    const safeLabel = escapeHtml(label || "Menu Item");
    return `data:image/svg+xml;charset=UTF-8,${encodeURIComponent(`
        <svg xmlns="http://www.w3.org/2000/svg" width="600" height="400" viewBox="0 0 600 400">
            <defs>
                <linearGradient id="g" x1="0" x2="1" y1="0" y2="1">
                    <stop offset="0%" stop-color="#f0d5c0"/>
                    <stop offset="100%" stop-color="#a67c52"/>
                </linearGradient>
            </defs>
            <rect width="600" height="400" rx="40" fill="url(#g)"/>
            <circle cx="480" cy="90" r="64" fill="rgba(255,255,255,0.2)"/>
            <text x="50%" y="50%" dominant-baseline="middle" text-anchor="middle" fill="#fff" font-family="Arial" font-size="34" font-weight="700">${safeLabel}</text>
        </svg>
    `)}`;
}

function addToCart(productId) {
    const product = allProducts.find(item => item._id === productId);
    if (!product) {
        return;
    }

    if (productIsSoldOut(product)) {
        showPosAlert({
            title: "Out of Stock",
            icon: "fa-circle-exclamation",
            iconClass: "danger",
            bodyHtml: `<p class="pos-modal-note">${escapeHtml(product.name)} is out of stock.</p>`
        });
        return;
    }

    const existingItem = cart.find(item => item._id === productId);

    if (existingItem) {
        existingItem.quantity += 1;
    } else {
        cart.push({ ...product, quantity: 1 });
    }

    playSound("add");
    renderCart();
    refreshCartStockDisplay();

    // Long carts hide newly added items below the fold — keep them visible.
    const cartContainer = document.getElementById("cartContainer");
    if (cartContainer) {
        cartContainer.scrollTop = cartContainer.scrollHeight;
    }
}

function renderCart() {
    const cartContainer = document.getElementById("cartContainer");
    const drawerList = document.getElementById("cartDrawerList");
    const totalPrice = document.getElementById("totalPrice");

    if (!cartContainer || !totalPrice) {
        return;
    }

    const showPreview = cart.length > CART_PREVIEW_MAX && !cartDrawerExpanded;
    const visibleItems = showPreview ? cart.slice(0, CART_PREVIEW_MAX) : cart;
    const hiddenCount = cart.length - visibleItems.length;

    const rowHtml = item => `
            <div class="cart-row">
                <img class="cart-item-img" src="${escapeHtml(item.image || createPlaceholderImage(item.name))}" alt="${escapeHtml(item.name)}">
                <div class="cart-row-details">
                    <h5>${escapeHtml(item.name)}</h5>
                    <p>₱${Number(item.price || 0).toFixed(2)}</p>
                </div>
                <div class="qty-control-pill">
                    <button type="button" class="qty-btn" data-cart-action="decrease" data-cart-index="${cart.indexOf(item)}">-</button>
                    <input type="number" class="qty-number" min="1" step="1" inputmode="numeric" value="${item.quantity}" data-cart-quantity="${cart.indexOf(item)}" aria-label="Quantity for ${escapeHtml(item.name)}" title="Enter quantity">
                    <button type="button" class="qty-btn" data-cart-action="increase" data-cart-index="${cart.indexOf(item)}">+</button>
                </div>
                <button type="button" class="remove-item-btn" data-cart-action="remove" data-cart-index="${cart.indexOf(item)}" aria-label="Remove ${escapeHtml(item.name)}" title="Remove item">
                    <i class="fa-solid fa-trash-can" aria-hidden="true"></i>
                </button>
            </div>
        `;

    const emptyRow = `<div class="cart-row cart-row-empty"><div class="cart-empty-lottie"></div><div class="cart-row-details"><h5>Your cart is empty</h5><p>Tap a menu item to add it here.</p></div></div>`;

    cartContainer.innerHTML = cart.length
        ? visibleItems.map(rowHtml).join("")
        + (showPreview
            ? `<button type="button" class="cart-drawer-preview-btn" id="cartPreviewExpandBtn">
                    <i class="fa-solid fa-chevron-down"></i>
                    <span>View all items (${hiddenCount} more)</span>
                </button>`
            : cartDrawerExpanded
                ? `<button type="button" class="cart-drawer-preview-btn" id="cartPreviewCollapseBtn">
                        <i class="fa-solid fa-chevron-up"></i>
                        <span>Show less</span>
                    </button>`
                : "")
        : emptyRow;

    if (drawerList) {
        drawerList.innerHTML = cart.length ? cart.map(rowHtml).join("") : emptyRow;
    }

    document.querySelectorAll(".cart-empty-lottie").forEach(el => {
        if (window.PosLottie) window.PosLottie.mountCartEmpty(el);
    });

    const expandBtn = document.getElementById("cartPreviewExpandBtn");
    if (expandBtn) {
        expandBtn.addEventListener("click", () => {
            cartDrawerExpanded = true;
            renderCart();
        });
    }
    const collapseBtn = document.getElementById("cartPreviewCollapseBtn");
    if (collapseBtn) {
        collapseBtn.addEventListener("click", () => {
            cartDrawerExpanded = false;
            renderCart();
        });
    }

    [cartContainer, drawerList].forEach(container => {
        if (!container) return;
        container.querySelectorAll("[data-cart-action]").forEach(button => {
            button.addEventListener("click", () => {
                const index = Number(button.dataset.cartIndex);
                const action = button.dataset.cartAction;

                if (action === "increase") changeQuantity(index, 1);
                if (action === "decrease") changeQuantity(index, -1);
                if (action === "remove") removeCartItem(index);
            });
        });
        container.querySelectorAll("[data-cart-quantity]").forEach(input => {
            input.addEventListener("change", () => setCartQuantity(Number(input.dataset.cartQuantity), input.value));
            input.addEventListener("keydown", event => {
                if (event.key === "Enter") {
                    event.preventDefault();
                    input.blur();
                }
            });
        });
    });

    const total = cartOrderTotal();
    totalPrice.textContent = `₱${total.toFixed(2)}`;

    const drawerFoot = document.getElementById("cartDrawerFoot");
    if (drawerFoot) {
        const subtotal = cartSubtotal();
        const discount = cartDiscountAmount();
        drawerFoot.innerHTML = cart.length ? `
            <div class="cart-drawer-subtotal"><span>Subtotal</span><strong>₱${subtotal.toFixed(2)}</strong></div>
            ${checkoutDiscountActive && discount > 0 ? `<div class="cart-drawer-discount"><span>${escapeHtml(selectedCheckoutDiscount?.discountName || "Discount")}</span><strong>−₱${discount.toFixed(2)}</strong></div>` : ""}
            <div class="cart-drawer-total"><span>Total</span><strong>₱${total.toFixed(2)}</strong></div>
        ` : "";
    }

    const discountChip = document.getElementById("checkoutDiscountChip");
    if (discountChip) {
        discountChip.classList.toggle("active", checkoutDiscountActive);
    }

    const discountSummary = document.getElementById("discountSummary");
    const discountLabel = document.getElementById("discountAmountLabel");
    if (discountSummary && discountLabel) {
        const amount = cartDiscountAmount();
        discountSummary.classList.toggle("hidden", !checkoutDiscountActive || amount <= 0);
        discountLabel.textContent = `−₱${amount.toFixed(2)}`;
    }

    updateSwipeSummary();
    updateChangeCalculator();
}

function setupSwipeSubmit() {
    const placeOrderBtn = document.getElementById("placeOrderBtn");
    if (!placeOrderBtn) return;

    placeOrderBtn.addEventListener("click", async () => {
        if (!checkoutPricingReady) {
            showPosAlert({
                title: "Checkout policy unavailable",
                icon: "fa-circle-exclamation",
                iconClass: "danger",
                bodyHtml: '<p class="pos-modal-error-text">Tax and discount settings have not loaded. Reconnect and retry before completing this order.</p>'
            });
            return;
        }
        if (!cart.length) {
            showPosAlert({
                title: "Empty Cart",
                icon: "fa-basket-shopping",
                iconClass: "info",
                bodyHtml: '<p class="pos-modal-note">Add at least one item before placing an order.</p>'
            });
            return;
        }
        await submitOrder();
    });
}

function updateSwipeSummary() {
    const placeOrderBtn = document.getElementById("placeOrderBtn");
    const total = cartOrderTotal();
    if (placeOrderBtn) {
        placeOrderBtn.disabled = !cart.length || !checkoutPricingReady;
        placeOrderBtn.textContent = cart.length
            ? `Place Order • ${selectedPayment.toUpperCase()} • ₱${total.toFixed(2)}`
            : "Place Order";
    }
}

/* ==========================================================================
   Cash change calculator — amount received, change, quick tender, keypad
   ========================================================================== */

const CHANGE_DENOMINATIONS = [1000, 500, 200, 100, 50, 20];
let tenderedAmount = 0;

function updateCalculatorVisibility() {
    const bar = document.getElementById("cashCalcBar");
    if (bar) {
        bar.classList.toggle("hidden", selectedPayment !== "cash");
    }
}

function updateGcashReferenceVisibility() {
    const refField = document.getElementById("gcashRefField");
    const refInput = document.getElementById("gcashReferenceInput");
    if (!refField || !refInput) {
        return;
    }

    const isGcash = selectedPayment === "gcash";
    refField.classList.toggle("hidden", !isGcash);
    if (!isGcash) {
        refInput.value = "";
    }

    refInput.value = refInput.value.replace(/\D/g, "");
}

function updateChangeCalculator() {
    const input = document.getElementById("amountTenderedInput");
    const changeEl = document.getElementById("changeAmount");
    const breakdownEl = document.getElementById("changeBreakdown");
    const receivedChip = document.getElementById("cashReceivedChip");
    const changeChip = document.getElementById("cashChangeChip");
    if (!changeEl) {
        return;
    }

    const total = cartOrderTotal();
    const tendered = input ? parseFloat(input.value) || 0 : 0;
    tenderedAmount = tendered;
    const change = tendered - total;

    changeEl.textContent = `₱${Math.max(0, change).toFixed(2)}`;
    changeEl.classList.toggle("insufficient", change < 0);

    if (receivedChip) receivedChip.textContent = `₱${tendered.toFixed(2)}`;
    if (changeChip) {
        changeChip.textContent = `₱${Math.max(0, change).toFixed(2)}`;
        changeChip.classList.toggle("insufficient", change < 0);
    }

    if (breakdownEl && change > 0) {
        const parts = calculateChangeBreakdown(change);
        breakdownEl.innerHTML = parts.length
            ? parts.map(part => `<span class="breakdown-chip">₱${part.denom} × ${part.count}</span>`).join("")
            : "";
    } else if (breakdownEl) {
        breakdownEl.innerHTML = "";
    }
}

function calculateChangeBreakdown(amount) {
    const parts = [];
    let remaining = Math.round(Number(amount || 0) * 100);
    for (const denom of CHANGE_DENOMINATIONS) {
        const cents = denom * 100;
        if (remaining >= cents) {
            const count = Math.floor(remaining / cents);
            remaining -= count * cents;
            parts.push({ denom, count });
        }
    }
    return parts;
}

function calcPress(key) {
    const input = document.getElementById("amountTenderedInput");
    if (!input) {
        return;
    }
    let value = input.value || "";
    if (key === "clear") {
        value = "";
    } else if (key === "backspace") {
        value = value.slice(0, -1);
    } else if (key === ".") {
        if (!value.includes(".")) value = value === "" ? "0." : value + ".";
    } else if (value.includes(".")) {
        const decimals = value.split(".")[1] || "";
        if (decimals.length < 2) value += key;
    } else {
        value += key;
    }
    input.value = value;
    playSound("qty");
    updateChangeCalculator();
}

function setupQuickTenderChips() {
    document.querySelectorAll(".tender-chip").forEach(chip => {
        chip.addEventListener("click", () => {
            const input = document.getElementById("amountTenderedInput");
            if (!input) {
                return;
            }
            if (chip.dataset.amount === "exact") {
                const total = cartOrderTotal();
                input.value = total > 0 ? total.toFixed(2) : "";
            } else {
                input.value = chip.dataset.amount;
            }
            playSound("qty");
            updateChangeCalculator();
        });
    });
}

function setupCalculatorModal() {
    const overlay = document.getElementById("calcModalOverlay");
    const openBtn = document.getElementById("calcOpenBtn");
    const closeBtn = document.getElementById("calcModalCloseBtn");
    const doneBtn = document.getElementById("calcDoneBtn");
    const keypad = document.getElementById("calcKeypad");
    if (!overlay || !openBtn) {
        return;
    }

    function openModal() {
        overlay.classList.add("show");
        const input = document.getElementById("amountTenderedInput");
        if (input) {
            input.focus();
            input.select();
        }
        updateChangeCalculator();
        playSound("qty");
    }

    function closeModal() {
        overlay.classList.remove("show");
    }

    openBtn.addEventListener("click", openModal);
    if (closeBtn) closeBtn.addEventListener("click", closeModal);
    if (doneBtn) {
        doneBtn.addEventListener("click", () => {
            playSound("qty");
            closeModal();
        });
    }
    overlay.addEventListener("click", event => {
        if (event.target === overlay) closeModal();
    });
    document.addEventListener("keydown", event => {
        if (event.key === "Escape" && overlay.classList.contains("show")) {
            closeModal();
        }
    });

    if (keypad) {
        keypad.querySelectorAll("[data-calc-key]").forEach(key => {
            key.addEventListener("click", () => calcPress(key.dataset.calcKey));
        });
    }
}

function renderCheckoutDiscountOptions() {
    const select = document.getElementById("checkoutDiscountSelect");
    if (!select) return;
    const selectedId = select.value;
    select.innerHTML = '<option value="">No discount</option>' + checkoutDiscountReferences.map(discount => `
        <option value="${escapeHtml(discount._id)}">${escapeHtml(discount.discountName)} · ${
            discount.discountType === "percentage" ? `${Number(discount.discountValue)}%` : `₱${Number(discount.discountValue).toFixed(2)}`
        }</option>
    `).join("");
    if (checkoutDiscountReferences.some(discount => String(discount._id) === selectedId)) select.value = selectedId;
}

function loadCheckoutPricing() {
    if (checkoutPricingReady) return Promise.resolve();
    if (checkoutPricingLoadPromise) return checkoutPricingLoadPromise;
    checkoutPricingLoadPromise = (async () => {
      try {
        const [discountResponse, policyResponse] = await Promise.all([
            apiFetch("/api/reference/discounts"),
            apiFetch("/api/settings/tax-discounts")
        ]);
        if (!discountResponse.ok || !policyResponse.ok) {
            const failed = !discountResponse.ok ? discountResponse : policyResponse;
            const payload = await failed.json().catch(() => null);
            throw new Error(payload?.error || "Failed to load checkout tax and discount policy.");
        }
        const discountPayload = await discountResponse.json();
        checkoutDiscountReferences = Array.isArray(discountPayload) && discountPayload.length
            ? discountPayload
            : getDefaultCheckoutDiscountReferences();
        checkoutTaxPolicy = await policyResponse.json();
        localStorage.setItem("posCheckoutDiscountReferences", JSON.stringify(checkoutDiscountReferences));
        localStorage.setItem("posCheckoutTaxPolicy", JSON.stringify(checkoutTaxPolicy));
        checkoutPricingReady = true;
        renderCheckoutDiscountOptions();
        renderCart();
      } catch (err) {
        console.error("Checkout policy load failed:", err);
        try {
            const cachedDiscounts = JSON.parse(localStorage.getItem("posCheckoutDiscountReferences") || "null");
            const cachedPolicy = JSON.parse(localStorage.getItem("posCheckoutTaxPolicy") || "null");
            if (Array.isArray(cachedDiscounts) && cachedPolicy && Number.isFinite(Number(cachedPolicy.vatRate))) {
                checkoutDiscountReferences = cachedDiscounts.length
                    ? cachedDiscounts
                    : getDefaultCheckoutDiscountReferences();
                checkoutTaxPolicy = cachedPolicy;
                checkoutPricingReady = true;
                renderCheckoutDiscountOptions();
                renderCart();
                showToast("Using the last saved tax and discount policy while offline. The server will revalidate new orders.", "warning");
                return;
            }
        } catch (cacheError) {
            console.error("Cached checkout policy is invalid:", cacheError);
        }
        checkoutPricingReady = false;
        showToast(`Checkout tax and discount settings are unavailable: ${err.message}`, "error");
      } finally {
        checkoutPricingLoadPromise = null;
      }
    })();
    return checkoutPricingLoadPromise;
}

function setupCheckoutDiscount() {
    const chip = document.getElementById("checkoutDiscountChip");
    const overlay = document.getElementById("checkoutDiscountModalOverlay");
    const select = document.getElementById("checkoutDiscountSelect");
    const fields = document.getElementById("checkoutDiscountFields");
    const modalIdsInput = document.getElementById("discountModalIdsInput");
    const modalNamesInput = document.getElementById("discountModalCustomerNamesInput");
    const idsInput = document.getElementById("discountIdsInput");
    const namesInput = document.getElementById("discountCustomerNamesInput");

    const closeModal = () => {
        overlay?.classList.add("hidden");
        overlay?.setAttribute("aria-hidden", "true");
        chip?.setAttribute("aria-expanded", "false");
        chip?.focus();
    };

    if (chip) {
        chip.addEventListener("click", () => {
            if (overlay) {
                overlay.classList.remove("hidden");
                overlay.setAttribute("aria-hidden", "false");
            }
            chip.setAttribute("aria-expanded", "true");
            if (select) select.value = selectedCheckoutDiscount?._id || "";
            if (modalIdsInput) modalIdsInput.value = idsInput?.value || "";
            if (modalNamesInput) modalNamesInput.value = namesInput?.value || "";
            const requiresIds = Boolean(selectedCheckoutDiscount?.requiresIdAndName);
            fields?.classList.toggle("hidden", !requiresIds);
            if (!checkoutPricingReady) void loadCheckoutPricing();
            select?.focus();
        });
    }

    if (select) {
        select.addEventListener("change", () => {
            const nextDiscount = checkoutDiscountReferences.find(discount => String(discount._id) === select.value) || null;
            const nextRequiresIds = Boolean(nextDiscount?.requiresIdAndName);
            fields?.classList.toggle("hidden", !nextRequiresIds);
            if (!nextRequiresIds) {
                if (modalIdsInput) modalIdsInput.value = "";
                if (modalNamesInput) modalNamesInput.value = "";
            }
        });
    }

    const applyButton = document.getElementById("checkoutDiscountApplyBtn");
    applyButton?.addEventListener("click", () => {
        const nextDiscount = checkoutDiscountReferences.find(discount => String(discount._id) === select?.value) || null;
        if (nextDiscount && cart.length
            && getCheckoutDiscountAllocation(cart, nextDiscount).eligibleUnits <= 0) {
            const message = `Discount Not Applicable: None of the items in this order are eligible for ${nextDiscount.discountName}.`;
            selectedCheckoutDiscount = null;
            checkoutDiscountActive = false;
            if (idsInput) idsInput.value = "";
            if (namesInput) namesInput.value = "";
            if (select) select.value = "";
            if (modalIdsInput) modalIdsInput.value = "";
            if (modalNamesInput) modalNamesInput.value = "";
            chip?.classList.remove("active");
            const label = document.getElementById("checkoutDiscountLabel");
            if (label) label.textContent = "Discount";
            const summaryLabel = document.getElementById("discountSummaryLabel");
            if (summaryLabel) summaryLabel.textContent = "Discount";
            resetChangeCalculator();
            renderCart();
            closeModal();
            void showPosAlert({
                title: "Discount Not Applicable",
                icon: "fa-circle-exclamation",
                iconClass: "warning",
                bodyHtml: `<p class="pos-modal-note">${escapeHtml(message)}</p>`
            });
            return;
        }

        selectedCheckoutDiscount = nextDiscount;
        checkoutDiscountActive = Boolean(selectedCheckoutDiscount);
        lastCheckoutDiscountAlert = "";
        const requiresIds = Boolean(selectedCheckoutDiscount?.requiresIdAndName);
        if (requiresIds) {
            if (idsInput) idsInput.value = modalIdsInput?.value || "";
            if (namesInput) namesInput.value = modalNamesInput?.value || "";
        } else {
            if (idsInput) idsInput.value = "";
            if (namesInput) namesInput.value = "";
        }
        const label = document.getElementById("checkoutDiscountLabel");
        if (label) label.textContent = selectedCheckoutDiscount?.discountName || "Discount";
        const summaryLabel = document.getElementById("discountSummaryLabel");
        if (summaryLabel) summaryLabel.textContent = selectedCheckoutDiscount?.discountName || "Discount";
        chip?.classList.toggle("active", Boolean(selectedCheckoutDiscount));
        resetChangeCalculator();
        renderCart();
        closeModal();
        showCheckoutDiscountExclusions();
    });

    document.getElementById("checkoutDiscountCloseBtn")?.addEventListener("click", closeModal);
    document.getElementById("checkoutDiscountCancelBtn")?.addEventListener("click", closeModal);
    overlay?.addEventListener("click", event => {
        if (event.target === overlay) closeModal();
    });
    document.addEventListener("keydown", event => {
        if (event.key === "Escape" && overlay && !overlay.classList.contains("hidden")) {
            closeModal();
        }
    });
}

function resetCheckoutDiscount() {
    checkoutDiscountActive = false;
    selectedCheckoutDiscount = null;
    const chip = document.getElementById("checkoutDiscountChip");
    const select = document.getElementById("checkoutDiscountSelect");
    const fields = document.getElementById("checkoutDiscountFields");
    const idsInput = document.getElementById("discountIdsInput");
    const namesInput = document.getElementById("discountCustomerNamesInput");
    const modalOverlay = document.getElementById("checkoutDiscountModalOverlay");
    const modalIdsInput = document.getElementById("discountModalIdsInput");
    const modalNamesInput = document.getElementById("discountModalCustomerNamesInput");
    if (chip) {
        chip.setAttribute("aria-expanded", "false");
        chip.classList.remove("active");
    }
    if (modalOverlay) {
        modalOverlay.classList.add("hidden");
        modalOverlay.setAttribute("aria-hidden", "true");
    }
    if (select) select.value = "";
    if (fields) fields.classList.add("hidden");
    if (idsInput) idsInput.value = "";
    if (namesInput) namesInput.value = "";
    if (modalIdsInput) modalIdsInput.value = "";
    if (modalNamesInput) modalNamesInput.value = "";
    const label = document.getElementById("checkoutDiscountLabel");
    if (label) label.textContent = "Discount";
    const summaryLabel = document.getElementById("discountSummaryLabel");
    if (summaryLabel) summaryLabel.textContent = "Discount";
}

function resetChangeCalculator() {
    const input = document.getElementById("amountTenderedInput");
    if (input) input.value = "";
    tenderedAmount = 0;
    updateChangeCalculator();
}

function changeQuantity(index, delta) {
    const item = cart[index];
    if (!item) {
        return;
    }

    const product = allProducts.find(p => p._id === item._id);
    const available = product ? productStock(product) : Infinity;

    if (delta > 0 && available <= 0) {
        showPosAlert({
            title: "Stock Limit Reached",
            icon: "fa-circle-exclamation",
            iconClass: "danger",
            bodyHtml: `<p class="pos-modal-note">Only ${available} left in stock for ${escapeHtml(item.name)}.</p>`
        });
        return;
    }

    item.quantity += delta;

    if (item.quantity <= 0) {
        cart.splice(index, 1);
    }

    playSound("qty");
    renderCart();
    refreshCartStockDisplay();
}

function setCartQuantity(index, rawQuantity) {
    const item = cart[index];
    if (!item) return;

    const quantity = Number(rawQuantity);
    if (!Number.isInteger(quantity) || quantity < 1) {
        renderCart();
        return;
    }

    const product = allProducts.find(p => String(p._id) === String(item._id));
    const maxQuantity = product ? item.quantity + productStock(product) : Infinity;
    if (quantity > maxQuantity) {
        showPosAlert({
            title: "Stock Limit Reached",
            icon: "fa-circle-exclamation",
            iconClass: "danger",
            bodyHtml: `<p class="pos-modal-note">Only ${maxQuantity} ${maxQuantity === 1 ? "unit is" : "units are"} available for ${escapeHtml(item.name)}.</p>`
        });
        renderCart();
        return;
    }

    if (quantity === item.quantity) return;
    item.quantity = quantity;
    playSound("qty");
    renderCart();
    refreshCartStockDisplay();
}

function removeCartItem(index) {
    cart.splice(index, 1);
    playSound("remove");
    renderCart();
    refreshCartStockDisplay();
}

async function submitOrder() {
    if (!cart.length) {
        showPosAlert({
            title: "Empty Cart",
            icon: "fa-basket-shopping",
            iconClass: "info",
            bodyHtml: '<p class="pos-modal-note">Add at least one item before placing an order.</p>'
        });
        return;
    }

    // Cash guard: the amount received must cover the total.
    if (selectedPayment === "cash") {
        const orderTotal = cartOrderTotal();
        if (tenderedAmount < orderTotal) {
            playSound("error");
            await showPosAlert({
                title: "Insufficient cash",
                icon: "fa-hand-holding-dollar",
                iconClass: "danger",
                bodyHtml: `<p class="pos-modal-error-text">Amount received (₱${tenderedAmount.toFixed(2)}) is less than the total (₱${orderTotal.toFixed(2)}).\nTap "Exact" or enter the customer's cash first.</p>`,
                buttonLabel: "OK"
            });
            return;
        }
    }

    if (selectedPayment === "gcash") {
        const refInput = document.getElementById("gcashReferenceInput");
        const refNo = refInput ? refInput.value.trim() : "";
        if (!refNo) {
            playSound("error");
            await showPosAlert({
                title: "GCash reference needed",
                icon: "fa-money-bill-transfer",
                iconClass: "danger",
                bodyHtml: '<p class="pos-modal-error-text">Enter the GCash reference number before placing the order.</p>',
                buttonLabel: "OK"
            });
            return;
        }
    }

    const discountIds = selectedCheckoutDiscount?.requiresIdAndName
        ? parseDiscountLines("discountIdsInput")
        : [];
    const discountCustomerNames = selectedCheckoutDiscount?.requiresIdAndName
        ? parseDiscountLines("discountCustomerNamesInput")
        : [];
    if (selectedCheckoutDiscount?.requiresIdAndName &&
        (!discountIds.length || discountIds.length !== discountCustomerNames.length
            || discountIds.some(value => value.length > 40)
            || discountCustomerNames.some(value => !value || value.length > 80)
            || new Set(discountIds.map(value => value.toLowerCase())).size !== discountIds.length)) {
        playSound("error");
        await showPosAlert({
            title: "Discount details missing",
            icon: "fa-id-card",
            iconClass: "danger",
            bodyHtml: '<p class="pos-modal-error-text">Enter one unique ID number and matching customer name per line. Each value must fit the allowed length.</p>',
            buttonLabel: "OK"
        });
        return;
    }

    const customerInput = document.getElementById("customerNameInput");
    const customer = customerInput ? customerInput.value.trim() : "Walk-in Customer";
    const tableNo = "";
    const gcashRefInput = document.getElementById("gcashReferenceInput");
    const gcashReferenceNo = selectedPayment === "gcash" && gcashRefInput ? gcashRefInput.value.trim() : "";

    // Idempotency key: unique per order, stable across sync retries so the
    // backend never saves the same order twice.
    const clientOrderId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    const checkoutBreakdown = calculateCheckoutBreakdown();

    const payload = {
        customer: customer || "Walk-in Customer",
        cashier: getCashierName(),
        tableNo,
        mode: selectedMode,
        paymentMethod: selectedPayment,
        referenceNo: gcashReferenceNo,
        receiptId: currentOrderId,
        clientOrderId,
        date: new Date().toISOString(),
        items: cart.map(item => ({
            productId: String(item._id),
            name: item.name,
            category: item.category || "",
            quantity: item.quantity,
            price: Number(item.price || 0)
        })),
        total: checkoutBreakdown.total,
        discountReferenceId: selectedCheckoutDiscount?._id || "",
        discountType: selectedCheckoutDiscount?.discountName || "",
        discountIds,
        discountCustomerNames,
        discountId: discountIds.join(", "),
        discountName: discountCustomerNames.join(", "),
        tendered: selectedPayment === "cash" ? tenderedAmount : 0,
        change: selectedPayment === "cash"
            ? Math.max(0, tenderedAmount - checkoutBreakdown.total)
            : 0
    };

    try {
        // Review step: catch mistakes BEFORE the order is placed.
        const confirmed = await showPosConfirm({
            title: "Review your order",
            icon: "fa-receipt",
            bodyHtml: `
                <div class="pos-modal-items">
                    ${sortItemsByCategory(payload.items).map(item => `
                        <div class="pos-modal-item-row">
                            <span>${escapeHtml(item.name)} × ${item.quantity}</span>
                            <strong>₱${(Number(item.price) * item.quantity).toFixed(2)}</strong>
                        </div>
                    `).join("")}
                </div>
                <div class="pos-modal-summary">
                    <div class="row"><span>Mode</span><strong>${escapeHtml(selectedMode)}</strong></div>
                    <div class="row"><span>Payment</span><strong>${selectedPayment.toUpperCase()}</strong></div>
                    ${selectedPayment === "gcash" && gcashReferenceNo ? `<div class="row"><span>Reference</span><strong>${escapeHtml(gcashReferenceNo)}</strong></div>` : ""}
                    <div class="row"><span>Cashier</span><strong>${escapeHtml(getCashierName())}</strong></div>
                    <div class="row"><span>Subtotal</span><strong>₱${checkoutBreakdown.subtotal.toFixed(2)}</strong></div>
                    ${checkoutBreakdownMarkup(checkoutBreakdown, {
                        discountType: selectedCheckoutDiscount?.discountName || "",
                        discountIds,
                        discountCustomerNames,
                        discountId: discountIds.join(", "),
                        discountName: discountCustomerNames.join(", ")
                    })}
                    <div class="pos-modal-total"><span>Total Amount Due</span><span>₱${Number(payload.total).toFixed(2)}</span></div>
                </div>`,
            primaryLabel: "Place Order",
            secondaryLabel: "Cancel"
        });
        if (!confirmed) return;

        const response = await apiFetch("/api/orders", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload)
        });

        if (!response.ok) {
            const errorPayload = await response.json().catch(() => null);
            throw new Error(errorPayload?.error || "Failed to place order");
        }

        const createdOrder = await response.json();
        (createdOrder.items || payload.items).forEach(item => {
            const key = bestSellingItemKey(item);
            if (key) bestSellingCounts[key] = (bestSellingCounts[key] || 0) + Number(item.quantity || 0);
        });
        playSound("success");
        let receiptPrintFailed = false;
        try {
            printReceipt(createdOrder);
        } catch (printError) {
            console.error("Receipt printing failed after the order was saved:", printError);
            receiptPrintFailed = true;
        }

        const changeGiven = selectedPayment === "cash"
            ? `<div class="row"><span>Change</span><strong>₱${Number(createdOrder.change ?? Math.max(0, tenderedAmount - Number(payload.total))).toFixed(2)}</strong></div>`
            : "";

        await showPosAlert({
            title: "Order Placed!",
            icon: "fa-circle-check",
            iconClass: "success",
            bodyHtml: `
                <div class="pos-modal-success-icon"><i class="fa-solid fa-circle-check"></i></div>
                <div class="pos-modal-receipt-card">
                    <div class="receipt-id">${escapeHtml(createdOrder.receiptId || currentOrderId)}</div>
                    <div class="row"><span>Customer</span><strong>${escapeHtml(payload.customer)}</strong></div>
                    <div class="row"><span>Payment</span><strong>${selectedPayment.toUpperCase()}</strong></div>
                    ${selectedPayment === "gcash" && createdOrder.referenceNo ? `<div class="row"><span>Reference</span><strong>${escapeHtml(createdOrder.referenceNo)}</strong></div>` : ""}
                    <div class="row"><span>Subtotal</span><strong>₱${Number(createdOrder.subtotal ?? payload.total).toFixed(2)}</strong></div>
                    ${checkoutBreakdownMarkup(createdOrder, createdOrder)}
                    <div class="row"><span>Total Amount Due</span><strong>₱${Number(createdOrder.total ?? payload.total).toFixed(2)}</strong></div>
                    ${changeGiven}
                </div>
                ${receiptPrintFailed ? '<p class="pos-modal-note">The order was placed, but the receipt could not be prepared. You can print it from order history.</p>' : ""}
                <button type="button" class="pos-modal-btn pos-modal-btn-secondary" id="printReceiptBtn">Print receipt</button>`,
            buttonLabel: "Done",
            afterDom: body => {
                const printBtn = body.querySelector("#printReceiptBtn");
                if (printBtn) printBtn.addEventListener("click", () => printReceipt(createdOrder));
            }
        });

        cancelOrder(true);
        loadCashierHistory();
        await refreshCashierProducts();
        flushOfflineOrders(); // a pending queue may clear now that we're online
    } catch (err) {
        // Network failure (offline / server unreachable) → keep the order
        // locally and sync it automatically once the connection returns.
        if (!navigator.onLine || err instanceof TypeError) {
            queueOfflineOrder(payload);
            updateOfflineBanner();
            playSound("success");
            await showPosAlert({
                title: "Order saved offline",
                icon: "fa-cloud-arrow-down",
                iconClass: "warning",
                bodyHtml: `
                    <div class="pos-modal-success-icon" style="color: var(--pos-warn, #f59e0b);"><i class="fa-solid fa-cloud-arrow-down"></i></div>
                    <p class="pos-modal-note">The connection is down, so this order (${escapeHtml(payload.receiptId)} — ₱${Number(payload.total).toFixed(2)}) was saved on this device.<br><br>It will be sent to the server automatically when the connection returns.</p>`,
                buttonLabel: "OK"
            });
            cancelOrder(true);
            loadCashierHistory();
            return;
        }

        console.error("❌ Failed to submit order:", err);
        if (String(err.message || "").startsWith("Not enough stock to complete this order:")) {
            await refreshCashierProducts();
        }
        playSound("error");
        await showPosAlert({
            title: "Order failed",
            icon: "fa-circle-xmark",
            iconClass: "danger",
            bodyHtml: `<p class="pos-modal-error-text">${escapeHtml(err.message)}</p>`,
            buttonLabel: "OK"
        });
    }
}

/* ==========================================================================
   Digital receipt — prints via the browser dialog (Save as PDF / share).
   No thermal printer required.
   ========================================================================== */

function printReceipt(order) {
    if (!order) return;
    const settings = getPrintSettings();

    // Silent path: send the receipt + kitchen ticket to the local
    // Bluetooth-printer helper app in one continuous roll.
    if (settings.mode === "bridge") {
        sendToThermalBridge(order, settings);
        return;
    }

    let host = document.getElementById("printReceiptHost");
    if (!host) {
        host = document.createElement("div");
        host.id = "printReceiptHost";
        document.body.appendChild(host);
    }

    const items = sortItemsByCategory(order.items || []).map(item => `
        <div class="print-line"><span>${escapeHtml(item.name)} × ${item.quantity}</span><span>₱${(Number(item.price || 0) * Number(item.quantity || 0)).toFixed(2)}</span></div>
    `).join("");

    host.innerHTML = `
        <div class="print-receipt${settings.width === "58" ? " thermal-58" : ""}">
            <div class="print-head">
                <img src="../assets/logo.png" alt="logo">
                <strong class="print-shop">Season 3 Kitchen &amp; Cafe</strong>
                <span class="print-contact">740 Vitales St., Pasay City,</span>
                <span class="print-contact">Philippines, 1300</span>
                <span class="print-contact">Phone: 09563174336</span>
                <span class="print-contact">Facebook: Season 3 Kitchen &amp; Cafe</span>
                <span>${new Date(order.date || Date.now()).toLocaleString()}</span>
            </div>
            <div class="print-meta">
                <div><span>Receipt</span><strong>${escapeHtml(order.receiptId || "")}</strong></div>
                <div><span>Cashier</span><strong>${escapeHtml(order.cashier || "")}</strong></div>
                <div><span>Customer</span><strong>${escapeHtml(order.customer || "Walk-in Customer")}</strong></div>
                <div><span>Mode</span><strong>${escapeHtml(order.mode || "Dine In")}</strong></div>
                <div><span>Payment</span><strong>${escapeHtml(order.paymentMethod || "Cash")}</strong></div>
                ${order.paymentMethod === "G-Cash" && order.referenceNo ? `<div><span>Reference</span><strong>${escapeHtml(order.referenceNo)}</strong></div>` : ""}
            </div>
            <div class="print-items">${items}</div>
            <div class="print-total">
                <div><span>Subtotal</span><strong>₱${Number(order.subtotal ?? order.total ?? 0).toFixed(2)}</strong></div>
                ${checkoutBreakdownMarkup(order, order)}
                <div><span>Total Amount Due</span><strong>₱${Number(order.total || 0).toFixed(2)}</strong></div>
                ${String(order.paymentMethod || "").toLowerCase().includes("cash") ? `
                <div><span>Tendered</span><strong>₱${Number(order.tendered ?? 0).toFixed(2)}</strong></div>
                <div><span>Change</span><strong>₱${Number(order.change ?? 0).toFixed(2)}</strong></div>` : ""}
            </div>
            ${order.discountIds?.length || order.discountId ? `
            <div class="print-senior">
                <div>ID Number(s): ${escapeHtml((order.discountIds || []).join(", ") || order.discountId || "")}</div>
                <div>Customer Name(s): ${escapeHtml((order.discountCustomerNames || []).join(", ") || order.discountName || "")}</div>
                <div class="print-signature-line">Signature over printed name</div>
            </div>` : ""}
            <div class="print-foot">Thank you for your order!<br>Please come again.</div>
        </div>
        ${settings.kot === false ? "" : buildKotHtml(order, settings)}`;

    const pageStyle = document.createElement("style");
    pageStyle.id = "printReceiptPageStyle";
    pageStyle.textContent = `@page { size: ${settings.width === "58" ? "58mm" : "80mm"} auto; margin: 0.5mm; }`;
    document.head.appendChild(pageStyle);

    const removePageStyle = () => {
        pageStyle.remove();
        window.removeEventListener("afterprint", removePageStyle);
    };
    window.addEventListener("afterprint", removePageStyle);
    window.print();
}

// ── Kitchen / barista order ticket (KOT) ──────────────────────────────────
// A second copy of the order for whoever makes it. No prices — just the
// item names in large readable type. In dialog mode it prints right after
// the customer receipt, separated by a dashed CUT HERE line, so one roll
// holds both tickets.

function inferItemPreparationStation(item = {}) {
    const raw = String(item.preparationStation || item.station || item.productStation || item.category || item.productCategory || item.name || "").trim().toLowerCase();
    if (raw.includes("coffee") || raw.includes("frappe") || raw.includes("tea") || raw.includes("drink") || raw.includes("beverage") || raw.includes("juice") || raw.includes("milk")) return "Barista";
    return "Kitchen";
}

function groupOrderItemsByStation(order) {
    const allItems = Array.isArray(order && order.items) ? order.items : [];
    const kitchen = [];
    const barista = [];

    for (const item of allItems) {
        const station = String(item.preparationStation || item.station || item.productStation || "").trim();
        const resolved = station === "Barista" || station === "Kitchen" || station === "Counter"
            ? station
            : inferItemPreparationStation(item);
        if (resolved === "Barista") barista.push(item);
        else kitchen.push(item);
    }

    return {
        kitchen,
        barista
    };
}

function buildKotHtml(order, settings) {
    const { kitchen, barista } = groupOrderItemsByStation(order);
    const renderStationItems = items => items.map(item => `
        <div class="print-line kot-line"><span>${escapeHtml(item.name)}</span><strong>× ${Number(item.quantity || 0)}</strong></div>
    `).join("");
    const kitchenHtml = renderStationItems(kitchen);
    const baristaHtml = renderStationItems(barista);
    return `
        <div class="print-cut-line">------ CUT HERE ------</div>
        <div class="print-receipt print-kot${settings.width === "58" ? " thermal-58" : ""}">
            ${kitchen.length ? '<div class="kot-title">*** KITCHEN ORDER ***</div>' : ""}
            <div class="print-meta">
                <div><span>Receipt</span><strong>${escapeHtml(order.receiptId || "")}</strong></div>
                <div><span>${escapeHtml(order.mode || "Dine In")}</span><strong>${escapeHtml(order.tableNo || "")}</strong></div>
                <div><span>Customer</span><strong>${escapeHtml(order.customer || "Walk-in Customer")}</strong></div>
                <div><span>Time</span><strong>${new Date(order.date || Date.now()).toLocaleTimeString()}</strong></div>
            </div>
            ${kitchenHtml ? `<div class="print-items kot-items">${kitchenHtml}</div>` : ""}
            ${baristaHtml ? `
                <div class="kot-title" style="margin-top: 10px;">*** BARISTA ORDER ***</div>
                <div class="print-items kot-items">${baristaHtml}</div>
            ` : ""}
            <div class="print-foot kot-foot">Make it fresh!</div>
        </div>`;
}

function buildKotText(order) {
    const line = "--------------------------------";
    const { kitchen, barista } = groupOrderItemsByStation(order);
    const meta = [
        "Receipt: " + (order.receiptId || ""),
        (order.mode || "Dine In") + (order.tableNo ? "  Table: " + order.tableNo : ""),
        "Customer: " + (order.customer || "Walk-in Customer"),
        "Time: " + new Date(order.date || Date.now()).toLocaleTimeString()
    ];
    const formatItem = it => {
        const name = String(it.name || "");
        const qty = Number(it.quantity || 0);
        const left = name.length > 22 ? name.slice(0, 21) + "." : name;
        const right = "x" + qty;
        const pad = Math.max(2, 30 - left.length - right.length);
        return left + " ".repeat(pad) + right;
    };
    const formatItems = items => items.map(formatItem);

    const sections = [];
    if (kitchen.length) sections.push(["*** KITCHEN ORDER ***"].concat(meta, line, formatItems(kitchen)));
    if (barista.length) sections.push(["*** BARISTA ORDER ***"].concat(meta, line, formatItems(barista)));
    const foot = ["", line, "   MAKE IT FRESH!", "", "", "", ""];
    return sections.flat().concat(foot).join("\n");
}

// ── Thermal bridge (silent printing via a Bluetooth-printer helper app) ──
// A small free app on the Android phone exposes an HTTP endpoint
// (e.g. http://127.0.0.1:8080) and forwards the text to the paired
// Bluetooth thermal printer. Plain text is used because 58 mm thermal
// printers commonly garble unicode symbols, so prices use the "P" prefix.

function receiptBreakdownLines(order) {
    const lines = ["SUBTOTAL               P" + Number(order.subtotal ?? order.total ?? 0).toFixed(2)];
    const hasTaxBreakdown = ["vatableSales", "vatAmount", "vatExemptSales", "lessVat", "vatRate"]
        .some(key => order[key] !== undefined);
    if (hasTaxBreakdown) {
        lines.push("VATABLE SALES          P" + Number(order.vatableSales || 0).toFixed(2));
        lines.push(Number(order.vatRate || 0) + "% VAT AMOUNT          P" + Number(order.vatAmount || 0).toFixed(2));
        lines.push("VAT-EXEMPT SALES       P" + Number(order.vatExemptSales || 0).toFixed(2));
        if (Number(order.lessVat || 0) > 0) lines.push("LESS VAT              -P" + Number(order.lessVat).toFixed(2));
    }
    if (order.discountType) {
        lines.push(String(order.discountType).toUpperCase() + "             -P" + Number(order.discountAmount || 0).toFixed(2));
        const ids = Array.isArray(order.discountIds) ? order.discountIds : String(order.discountId || "").split(",").filter(Boolean);
        const names = Array.isArray(order.discountCustomerNames) ? order.discountCustomerNames : String(order.discountName || "").split(",").filter(Boolean);
        if (ids.length) lines.push("ID NUMBER(S): " + ids.join(", "));
        if (names.length) lines.push("CUSTOMER NAME(S): " + names.join(", "));
        if (ids.length) lines.push("Signature over printed name");
    }
    return lines;
}

function buildReceiptText(order) {
    const line = "--------------------------------";
    const head = [
        "   Season 3 Kitchen & Cafe",
        "740 Vitales St., Pasay City,",
        "Philippines, 1300",
        "Phone: 09563174336",
        "FB: Season 3 Kitchen & Cafe",
        "   " + new Date(order.date || Date.now()).toLocaleString()
    ];
    const meta = [
        "Receipt: " + (order.receiptId || ""),
        "Cashier: " + (order.cashier || ""),
        "Customer: " + (order.customer || "Walk-in Customer"),
        "Mode: " + (order.mode || "Dine In") + "  Payment: " + (order.paymentMethod || "Cash")
    ];
    if (order.paymentMethod === "G-Cash" && order.referenceNo) {
        meta.push("Reference: " + order.referenceNo);
    }
    const items = sortItemsByCategory(order.items || []).map(it => {
        const name = String(it.name || "");
        const qty = Number(it.quantity || 0);
        const amt = (Number(it.price || 0) * qty).toFixed(2);
        const left = name.length > 22 ? name.slice(0, 21) + "." : name;
        const right = qty + "x  P" + amt;
        const pad = Math.max(2, 30 - left.length - right.length);
        return left + " ".repeat(pad) + right;
    });
    const total = ["", line, ...receiptBreakdownLines(order)];
    total.push("TOTAL AMOUNT DUE       P" + Number(order.total || 0).toFixed(2));
    if (String(order.paymentMethod || "").toLowerCase().includes("cash")) {
        total.push("Tendered               P" + Number(order.tendered ?? 0).toFixed(2));
        total.push("Change                 P" + Number(order.change ?? 0).toFixed(2));
    }
    total.push(line, "  Thank you! Please come again.", "");
    return head.concat(line, meta, line, items, total).join("\n");
}

async function sendToThermalBridge(order, settings) {
    const url = String(settings.url || "").trim();
    if (!/^https?:\/\/.+/i.test(url)) {
        playSound("error");
        showPosAlert({
            title: "Printer not set up",
            icon: "fa-print",
            iconClass: "danger",
            bodyHtml: '<p class="pos-modal-note">Open the profile menu, then Receipt printer, and enter the printer app address.</p>'
        });
        return;
    }
    try {
        let body = buildReceiptText(order);
        body += "\x1D\x56\x40"; // ESC/POS cut command (no leading \n - must be at very end)
        if (settings.kot !== false) {
            body += "\n\x1D\x56\x40"; // Additional cut command after KOT
        }
        const response = await fetch(url, {
            method: "POST",
            headers: { "Content-Type": "text/plain" },
            body
        });
        if (!response.ok) throw new Error("HTTP " + response.status);
        playSound("success");
    } catch (err) {
        playSound("error");
        showPosAlert({
            title: "Printer offline",
            icon: "fa-print",
            iconClass: "danger",
            bodyHtml: '<p class="pos-modal-note">Could not reach the printer app at ' + escapeHtml(url) + '. Open the app, pair the printer, and try again.</p>'
        });
    }
}

// ── Printer settings UI (profile dropdown) ────────────────────────────────

function setupPrinterSettings() {
    const widthSel = document.getElementById("printWidthSel");
    const modeSel = document.getElementById("printModeSel");
    const urlInput = document.getElementById("printBridgeUrl");
    const urlRow = document.getElementById("printBridgeRow");
    const saveBtn = document.getElementById("printSettingsSave");
    const testBtn = document.getElementById("printSettingsTest");
    const statusEl = document.getElementById("printSettingsStatus");
    if (!widthSel || !modeSel || !saveBtn) return;

    const settings = getPrintSettings();
    widthSel.value = settings.width === "58" ? "58" : "80";
    modeSel.value = settings.mode === "bridge" ? "bridge" : "dialog";
    if (urlInput) urlInput.value = settings.url || "";
    if (urlRow) urlRow.hidden = modeSel.value !== "bridge";
    const kotToggle = document.getElementById("printKotToggle");
    if (kotToggle) kotToggle.checked = settings.kot !== false;

    modeSel.addEventListener("change", () => {
        if (urlRow) urlRow.hidden = modeSel.value !== "bridge";
    });

    const flash = (text, ok) => {
        if (!statusEl) return;
        statusEl.textContent = text;
        statusEl.classList.toggle("ok", !!ok);
        statusEl.classList.toggle("err", !ok);
        setTimeout(() => { statusEl.textContent = ""; }, 4000);
    };

    const collect = () => ({
        mode: modeSel.value,
        width: widthSel.value,
        url: modeSel.value === "bridge" ? String(urlInput ? urlInput.value : "").trim() : DEFAULT_PRINT_SETTINGS.url,
        kot: kotToggle ? kotToggle.checked : true
    });

    saveBtn.addEventListener("click", () => {
        savePrintSettings(collect());
        flash(modeSel.value === "bridge" ? "Saved - receipts will print silently" : "Saved - receipts use the browser dialog", true);
    });

    if (testBtn) {
        testBtn.addEventListener("click", () => {
            savePrintSettings(collect());
            const sample = {
                receiptId: "TEST-PRINT",
                cashier: "Cashier",
                customer: "Test",
                mode: "Dine In",
                paymentMethod: "Cash",
                total: 123.45,
                tendered: 200,
                change: 76.55,
                items: [{ name: "Chicken Rice", quantity: 1, price: 60 }],
                date: Date.now()
            };
            if (collect().mode === "bridge") {
                sendToThermalBridge(sample, collect());
            } else {
                printReceipt(sample);
            }
        });
    }
}

/* ==========================================================================
   Keyboard shortcuts - Enter = exact cash (cash mode), Esc = close overlays
   ========================================================================== */

function setupKeyboardShortcuts() {
    document.addEventListener("keydown", event => {
        if (event.key === "Escape") {
            const calcOverlay = document.getElementById("calcModalOverlay");
            if (calcOverlay && calcOverlay.classList.contains("show")) {
                calcOverlay.classList.remove("show");
                event.preventDefault();
                return;
            }
            const posOverlay = document.getElementById("posModalOverlay");
            if (posOverlay && posOverlay.classList.contains("show")) {
                posOverlay.classList.remove("show");
                event.preventDefault();
                return;
            }
            const historyPanel = document.getElementById("historyPanel");
            if (historyPanel && historyPanel.classList.contains("open")) {
                setHistoryPanelOpen(false);
                event.preventDefault();
                return;
            }
            const cartDrawer = document.getElementById("cartDrawer");
            if (cartDrawer && cartDrawer.classList.contains("open")) {
                setCartDrawerOpen(false);
                event.preventDefault();
                return;
            }
            const dropdown = document.getElementById("cashierDropdown");
            if (dropdown && dropdown.classList.contains("show")) {
                dropdown.classList.remove("show");
                event.preventDefault();
            }
            return;
        }

        if (event.key === "Enter" && !event.repeat && !event.ctrlKey && !event.metaKey && !event.altKey
            && selectedPayment === "cash") {
            const activeTag = document.activeElement && document.activeElement.tagName;
            if (activeTag === "INPUT" || activeTag === "TEXTAREA" || activeTag === "SELECT") {
                return;
            }
            if (document.querySelector(".pos-modal-overlay.show") || document.querySelector(".calc-modal-overlay.show")) {
                return;
            }
            event.preventDefault();
            const input = document.getElementById("amountTenderedInput");
            if (input) {
                const total = cart.reduce((sum, item) => sum + (Number(item.price || 0) * item.quantity), 0);
                input.value = total > 0 ? total.toFixed(2) : "";
                playSound("qty");
                updateChangeCalculator();
            }
        }
    });
}

// ── Themed modal helpers (confirmation + alert) ────────────────────────────

function showPosConfirm({ title, icon = "fa-receipt", iconClass = "", bodyHtml, primaryLabel = "Confirm", secondaryLabel = "Cancel" }) {
    return new Promise(resolve => {
        const overlay = document.getElementById("posModalOverlay");
        const iconEl = document.getElementById("posModalIcon");
        const titleEl = document.getElementById("posModalTitle");
        const body = document.getElementById("posModalBody");
        const actions = document.getElementById("posModalActions");
        if (!overlay || !body || !actions) { resolve(true); return; }

        iconEl.className = `pos-modal-icon ${iconClass}`;
        iconEl.innerHTML = `<i class="fa-solid ${icon}"></i>`;
        titleEl.textContent = title;
        body.innerHTML = bodyHtml;
        actions.innerHTML = `
            <button type="button" class="pos-modal-btn pos-modal-btn-secondary" data-modal-action="cancel">${escapeHtml(secondaryLabel)}</button>
            <button type="button" class="pos-modal-btn pos-modal-btn-primary" data-modal-action="confirm">${escapeHtml(primaryLabel)}</button>`;

        actions.querySelector('[data-modal-action="cancel"]').addEventListener("click", () => {
            overlay.classList.remove("show");
            resolve(false);
        });
        actions.querySelector('[data-modal-action="confirm"]').addEventListener("click", () => {
            overlay.classList.remove("show");
            resolve(true);
        });

        overlay.classList.add("show");
    });
}

function showPosAlert({ title, icon = "fa-circle-check", iconClass = "success", bodyHtml, buttonLabel = "OK", afterDom } = {}) {
    return new Promise(resolve => {
        const overlay = document.getElementById("posModalOverlay");
        const iconEl = document.getElementById("posModalIcon");
        const titleEl = document.getElementById("posModalTitle");
        const body = document.getElementById("posModalBody");
        const actions = document.getElementById("posModalActions");
        if (!overlay || !body || !actions) { resolve(); return; }

        iconEl.className = `pos-modal-icon ${iconClass}`;
        iconEl.innerHTML = `<i class="fa-solid ${icon}"></i>`;
        titleEl.textContent = title;
        body.innerHTML = bodyHtml;
        actions.innerHTML = `
            <button type="button" class="pos-modal-btn pos-modal-btn-primary" data-modal-action="ok">${escapeHtml(buttonLabel)}</button>`;

        actions.querySelector('[data-modal-action="ok"]').addEventListener("click", () => {
            overlay.classList.remove("show");
            resolve();
        });

        overlay.classList.add("show");
        if (iconClass === "success" && window.PosLottie) {
            const bigIcon = body.querySelector(".pos-modal-success-icon");
            if (bigIcon) window.PosLottie.enhanceSuccessIcon(bigIcon);
        }
        if (typeof afterDom === "function") afterDom(body);
    });
}

function cancelOrder(silent = false) {
    if (cart.length && !silent) {
        playSound("cancel");
    }
    cart = [];
    const customerInput = document.getElementById("customerNameInput");
    if (customerInput) customerInput.value = "";
    resetCheckoutDiscount();
    setCartDrawerOpen(false);
    cartDrawerExpanded = false;
    currentOrderId = generateOrderId(); // fresh ID for next order
    renderOrderId();
    renderCart();
    refreshCartStockDisplay();
    resetChangeCalculator();
}

function getCashierName() {
    const saved = JSON.parse(getStoredCashierValue("posUser") || getStoredCashierValue("posAdminUser") || "null");
    if (saved && saved.username) return saved.username;
    const admin = JSON.parse(getStoredCashierValue("posAdminUser") || "null");
    return (admin && admin.username) || "Pranselen";
}

function getPosRole() {
    try {
        const saved = JSON.parse(getStoredCashierValue("posUser") || getStoredCashierValue("posAdminUser") || "null");
        return saved && saved.role ? saved.role : "Cashier";
    } catch {
        return "Cashier";
    }
}

function setupManagerOverrideModal() {
    const modal = document.getElementById("managerOverrideModal");
    const usernameInput = document.getElementById("managerOverrideUsername");
    const passwordInput = document.getElementById("managerOverridePassword");
    const cancelBtn = document.getElementById("managerOverrideCancelBtn");
    const submitBtn = document.getElementById("managerOverrideSubmitBtn");
    if (!modal || !usernameInput || !passwordInput || !cancelBtn || !submitBtn) return;

    const close = () => {
        if (modal._resolve) {
            const resolve = modal._resolve;
            modal._resolve = null;
            resolve(null);
        }
        modal.classList.remove("show");
        usernameInput.value = "";
        passwordInput.value = "";
    };
    cancelBtn.addEventListener("click", close);
    const submit = () => {
        const username = usernameInput.value.trim();
        const password = passwordInput.value;
        if (!username || !password) return;
        const resolve = modal._resolve;
        modal._resolve = null;
        resolve({
            managerOverrideUsername: username,
            managerOverridePassword: password
        });
        close();
    };
    submitBtn.addEventListener("click", submit);
    [usernameInput, passwordInput].forEach(input =>
        input.addEventListener("keydown", event => {
            if (event.key === "Enter") submit();
        })
    );
}

function requestManagerOverride(action) {
    if (["Admin", "Manager"].includes(getPosRole())) return Promise.resolve({});
    const modal = document.getElementById("managerOverrideModal");
    const message = document.getElementById("managerOverrideMessage");
    const usernameInput = document.getElementById("managerOverrideUsername");
    if (!modal || !usernameInput) return Promise.resolve(null);
    if (message) message.textContent = `A Manager or Admin must authorize ${action}.`;
    modal.classList.add("show");
    requestAnimationFrame(() => usernameInput.focus());
    return new Promise(resolve => {
        modal._resolve = resolve;
    });
}

// ── Waste Food Logging ────────────────────────────────────────────────────

async function logWasteItems(items, reason) {
    let logged = 0;
    let queued = 0;
    for (const item of items || []) {
        const payload = {
            productName: item.name,
            cashier: getCashierName(),
            quantity: item.quantity,
            price: Number(item.price || 0),
            reason
        };
        try {
            const response = await apiFetch("/api/waste", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(payload)
            });
            if (response.ok) {
                logged++;
            } else {
                queueOfflineWaste(payload);
                queued++;
            }
        } catch (err) {
            console.error("❌ Waste log failed:", err);
            queueOfflineWaste(payload);
            queued++;
        }
    }
    if (queued > 0) {
        updateOfflineBanner();
    }
    if (logged > 0) {
        showPosAlert({
            title: "Waste Logged",
            icon: "fa-circle-check",
            iconClass: "success",
            bodyHtml: `<p class="pos-modal-note">${logged} item(s) logged as food waste.</p>`
        });
    }
}

// ── Waste product search combobox ─────────────────────────────────────────

let wasteSelectedProductId = null;
let wasteSelectedSourceType = "";
let wasteActiveIndex = 0;
let wasteSelectedUnitPrice = 0;

function syncWasteTotalCost() {
    const qtyInput = document.getElementById("wasteQty");
    const totalInput = document.getElementById("wastePrice");
    const unitCostInput = document.getElementById("wasteUnitCost");
    if (!qtyInput || !totalInput || !wasteSelectedProductId) return;
    const quantity = Number(qtyInput.value || 0);
    if (unitCostInput) unitCostInput.value = wasteSelectedUnitPrice.toFixed(2);
    if (quantity > 0) {
        totalInput.value = (quantity * wasteSelectedUnitPrice).toFixed(2);
    } else totalInput.value = "0.00";
}

function buildWasteProductSearch() {
    renderWasteProductDropdown(document.getElementById("wasteProductName")?.value || "");
}

function getWasteSourceOptions() {
    const menuOptions = (allProducts || []).map(product => {
        const linkedSupplies = (allInventoryItems || []).filter(item => {
            const linkedIds = Array.isArray(item.menuProductIds) ? item.menuProductIds.map(String) : [];
            if (item.menuProductId) linkedIds.push(String(item.menuProductId));
            return linkedIds.includes(String(product._id));
        });
        const unitCost = linkedSupplies.length
            ? linkedSupplies.reduce((sum, item) =>
                sum + (Number(item.price) || 0) * (Number(item.unitsPerSale) || 0), 0)
            : Number(product.price) || 0;
        return {
            id: String(product._id),
            sourceType: "menu",
            name: product.name,
            category: product.category,
            unitCost
        };
    });
    const supplyOptions = (allInventoryItems || []).map(item => ({
        id: String(item._id),
        sourceType: "inventory",
        name: item.productName,
        category: item.category,
        unitCost: Number(item.price) || 0
    }));
    return [...menuOptions, ...supplyOptions];
}

function openWasteDropdown() {
    const dropdown = document.getElementById("wasteProductDropdown");
    if (!dropdown) {
        return;
    }
    wasteActiveIndex = 0;
    renderWasteProductDropdown(document.getElementById("wasteProductName")?.value || "");
    dropdown.style.display = "block";
}

function renderWasteProductDropdown(searchTerm) {
    const dropdown = document.getElementById("wasteProductDropdown");
    if (!dropdown) {
        return;
    }

    const term = (searchTerm || "").trim().toLowerCase();
    const matches = getWasteSourceOptions().filter(product =>
        !term
        || String(product.name || "").toLowerCase().includes(term)
        || String(product.category || "").toLowerCase().includes(term)
    );

    dropdown.innerHTML = matches.length
        ? matches.map((product, index) => `
            <button type="button" class="waste-product-option ${index === 0 ? "selected" : ""}"
                data-product-id="${escapeHtml(product.id)}" data-source-type="${product.sourceType}">
                <span class="wpo-name">${escapeHtml(product.name)}</span>
                <span class="wpo-meta">${product.sourceType === "inventory" ? "Inventory supply" : "Menu item"} · ${escapeHtml(product.category || "Uncategorized")} · ₱${Number(product.unitCost || 0).toFixed(2)}/unit</span>
            </button>
        `).join("")
        : `<div class="waste-product-option waste-product-empty">No items found</div>`;

    dropdown.querySelectorAll("[data-product-id]").forEach(option => {
        option.addEventListener("click", () => selectWasteProduct(option.dataset.productId, option.dataset.sourceType));
    });
}

function moveWasteHighlight(delta) {
    const dropdown = document.getElementById("wasteProductDropdown");
    if (!dropdown) {
        return;
    }
    const options = [...dropdown.querySelectorAll("[data-product-id]")];
    if (!options.length) {
        return;
    }
    wasteActiveIndex = Math.max(0, Math.min(options.length - 1, wasteActiveIndex + delta));
    options.forEach((option, index) => option.classList.toggle("selected", index === wasteActiveIndex));
    options[wasteActiveIndex].scrollIntoView({ block: "nearest" });
}

function selectWasteProduct(productId, sourceType = "menu") {
    const product = sourceType === "inventory"
        ? allInventoryItems.find(item => String(item._id) === String(productId))
        : allProducts.find(item => String(item._id) === String(productId));
    const nameInput = document.getElementById("wasteProductName");
    const priceInput = document.getElementById("wastePrice");
    const dropdown = document.getElementById("wasteProductDropdown");
    if (!product) return;

    if (nameInput) nameInput.value = sourceType === "inventory" ? product.productName : product.name;
    if (sourceType === "inventory") {
        wasteSelectedUnitPrice = Number(product.price || 0);
    } else {
        wasteSelectedUnitPrice = getWasteSourceOptions().find(option =>
            option.id === String(productId) && option.sourceType === sourceType
        )?.unitCost ?? Number(product.price || 0);
    }
    if (priceInput) priceInput.value = wasteSelectedUnitPrice.toFixed(2);
    wasteSelectedProductId = productId;
    wasteSelectedSourceType = sourceType;
    syncWasteTotalCost();
    if (dropdown) dropdown.style.display = "none";
    playSound("qty");
}

function resetWasteForm() {
    const form = document.getElementById("wasteLogForm");
    const name = document.getElementById("wasteProductName");
    const qtyInput = document.getElementById("wasteQty");
    const priceInput = document.getElementById("wastePrice");
    const unitCostInput = document.getElementById("wasteUnitCost");
    const reasonSelect = document.getElementById("wasteReason");
    const dropdown = document.getElementById("wasteProductDropdown");

    if (name) name.value = "";
    if (qtyInput) qtyInput.value = "1";
    if (priceInput) priceInput.value = "";
    if (unitCostInput) unitCostInput.value = "";
    if (reasonSelect) reasonSelect.value = "Wrong Order";
    if (dropdown) dropdown.style.display = "none";
    wasteSelectedProductId = null;
    wasteSelectedSourceType = "";
    wasteActiveIndex = 0;
    wasteSelectedUnitPrice = 0;
    if (form) form.style.display = "none";
}

function setupWasteLogForm() {
    const form = document.getElementById("wasteLogForm");
    const toggleBtn = document.getElementById("logWasteBtn");
    const saveBtn = document.getElementById("wasteSaveBtn");
    const cancelBtn = document.getElementById("wasteCancelBtn");

    if (toggleBtn) {
        toggleBtn.addEventListener("click", () => {
            if (form) form.style.display = form.style.display === "none" ? "block" : "none";
            if (form && form.style.display !== "none") {
                const name = document.getElementById("wasteProductName");
                if (name) name.focus();
            }
        });
    }

    if (cancelBtn) {
        cancelBtn.addEventListener("click", () => {
            resetWasteForm();
        });
    }

    // ── Product search combobox (rebuilt every time the menu refreshes) ──
    buildWasteProductSearch();

    const nameInput = document.getElementById("wasteProductName");
    if (nameInput) {
        nameInput.addEventListener("focus", openWasteDropdown);
        nameInput.addEventListener("input", () => {
            wasteSelectedProductId = null;
            wasteSelectedSourceType = "";
            wasteSelectedUnitPrice = 0;
            const unitCost = document.getElementById("wasteUnitCost");
            const totalCost = document.getElementById("wastePrice");
            if (unitCost) unitCost.value = "";
            if (totalCost) totalCost.value = "";
            openWasteDropdown();
        });
        nameInput.addEventListener("keydown", event => {
            if (event.key === "ArrowDown") {
                event.preventDefault();
                moveWasteHighlight(1);
            } else if (event.key === "ArrowUp") {
                event.preventDefault();
                moveWasteHighlight(-1);
            } else if (event.key === "Enter") {
                const dropdown = document.getElementById("wasteProductDropdown");
                const selected = dropdown
                    ? dropdown.querySelector(".waste-product-option.selected[data-product-id]")
                    : null;
                if (selected) {
                    event.preventDefault();
                    selectWasteProduct(selected.dataset.productId, selected.dataset.sourceType);
                }
            } else if (event.key === "Escape") {
                const dropdown = document.getElementById("wasteProductDropdown");
                if (dropdown) dropdown.style.display = "none";
            }
        });
    }

    const qtyInput = document.getElementById("wasteQty");
    if (qtyInput) {
        qtyInput.addEventListener("input", () => {
            const whole = String(qtyInput.value || "").split(/[.,]/, 1)[0].replace(/\D/g, "");
            if (whole) qtyInput.value = String(Math.min(999, Number(whole)));
            syncWasteTotalCost();
        });
    }

    // Close the dropdown when clicking anywhere outside it.
    document.addEventListener("click", event => {
        const dropdown = document.getElementById("wasteProductDropdown");
        if (dropdown && dropdown.style.display !== "none" && !event.target.closest(".waste-product-search")) {
            dropdown.style.display = "none";
        }
    });

    if (saveBtn) {
        saveBtn.addEventListener("click", async () => {
            const name = document.getElementById("wasteProductName");
            const qtyInput = document.getElementById("wasteQty");
            const reasonSelect = document.getElementById("wasteReason");

            const productName = (name ? name.value : "").trim();
            const quantity = Number(qtyInput ? qtyInput.value : 0);
            if (!productName) {
                showPosAlert({
                    title: "Missing Product Name",
                    icon: "fa-circle-info",
                    iconClass: "info",
                    bodyHtml: '<p class="pos-modal-note">Enter the product name.</p>'
                });
                return;
            }
            if (!Number.isInteger(quantity) || quantity < 1 || quantity > 999) {
                showPosAlert({
                    title: "Invalid Quantity",
                    icon: "fa-circle-info",
                    iconClass: "info",
                    bodyHtml: '<p class="pos-modal-note">Enter a whole-number quantity from 1 to 999.</p>'
                });
                return;
            }

            const payload = {
                productName,
                cashier: getCashierName(),
                quantity,
                reason: reasonSelect ? reasonSelect.value : "Other"
            };
            if (wasteSelectedSourceType === "inventory") payload.inventoryItemId = wasteSelectedProductId;
            else if (wasteSelectedSourceType === "menu") payload.menuProductId = wasteSelectedProductId;
            try {
                const managerOverride = await requestManagerOverride("logging food waste");
                if (managerOverride === null) return;
                Object.assign(payload, managerOverride);
                const response = await apiFetch("/api/waste", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify(payload)
                });
                if (!response.ok) throw new Error("Failed to log waste");
                showPosAlert({
                    title: "Waste Logged",
                    icon: "fa-circle-check",
                    iconClass: "success",
                    bodyHtml: '<p class="pos-modal-note">Waste logged successfully.</p>'
                });
                resetWasteForm();
            } catch (err) {
                console.error("❌ Waste save failed:", err);
                // Server unreachable — save for automatic sync later.
                if (getPosRole() === "Cashier" && navigator.onLine) {
                    showPosAlert({
                        title: "Waste Log Failed",
                        icon: "fa-circle-exclamation",
                        iconClass: "danger",
                        bodyHtml: `<p class="pos-modal-note">${escapeHtml(err.message || "Manager authorization was rejected.")}</p>`
                    });
                    return;
                }
                delete payload.managerOverrideUsername;
                delete payload.managerOverridePassword;
                queueOfflineWaste(payload);
                updateOfflineBanner();
                showPosAlert({
                    title: "Saved for Sync",
                    icon: "fa-circle-info",
                    iconClass: "info",
                    bodyHtml: '<p class="pos-modal-note">Could not reach the server — the waste entry was saved on this device and will sync automatically.</p>'
                });
                resetWasteForm();
            }
        });
    }
}

function closeCashierNotificationDropdown() {
    const dropdown = document.getElementById("notificationDropdown");
    if (dropdown) dropdown.classList.remove("show");
    const trigger = document.getElementById("notificationTrigger");
    if (trigger) trigger.setAttribute("aria-expanded", "false");
}

function closeCashierProfileDropdown() {
    const wrap = document.getElementById("cashierProfileWrap");
    const dropdown = document.getElementById("cashierDropdown");
    if (wrap) wrap.classList.remove("open");
    if (dropdown) dropdown.classList.remove("show");
}

// ── Cashier Profile ───────────────────────────────────────────────────────

function setupCashierProfile() {
    const badge = document.getElementById("cashierProfile");
    const wrap = document.getElementById("cashierProfileWrap");
    const dropdown = document.getElementById("cashierDropdown");
    const logoutBtn = document.getElementById("cashierLogoutBtn");
    if (!badge || !wrap) return;

    const saved = JSON.parse(getStoredCashierValue("posUser") || getStoredCashierValue("posAdminUser") || "null");
    const username = getCashierName();
    const role = (saved && saved.role) || "Cashier";
    const initials = username.slice(0, 2).toUpperCase();

    const nameEl = document.getElementById("cashierName");
    const roleEl = document.getElementById("cashierRole");
    if (nameEl) nameEl.textContent = username;
    if (roleEl) roleEl.textContent = role;
    badge.querySelectorAll(".user-avatar").forEach(el => el.textContent = initials);
    const dropAvatar = document.getElementById("cashierDropdownAvatar");
    if (dropAvatar) dropAvatar.textContent = initials;
    if (dropdown) {
        const dropName = dropdown.querySelector("strong");
        const dropRole = dropdown.querySelector("span");
        if (dropName) dropName.textContent = username;
        if (dropRole) dropRole.textContent = role;
    }

    badge.addEventListener("click", event => {
        event.stopPropagation();
        const shouldOpen = !dropdown || !dropdown.classList.contains("show");
        if (shouldOpen) closeCashierNotificationDropdown();
        wrap.classList.toggle("open", shouldOpen);
        if (dropdown) dropdown.classList.toggle("show", shouldOpen);
    });

    document.addEventListener("click", event => {
        if (dropdown && dropdown.classList.contains("show") && !wrap.contains(event.target)) {
            closeCashierProfileDropdown();
        }
    });

    const accountButton = document.getElementById("cashierAccountBtn");
    if (accountButton) accountButton.addEventListener("click", closeCashierProfileDropdown);

    if (logoutBtn) {
        logoutBtn.addEventListener("click", () => {
            closeCashierProfileDropdown();
            apiFetch("/api/logout", { method: "POST" }).catch(() => { });
            let name = "";
            try {
                const stored = JSON.parse(getStoredCashierValue("posUser") || "{}");
                name = stored.username || "";
            } catch (err) { /* ignore */ }
            clearCashierAuth();
            showLogoutTransition(name, () => {
                window.location.href = "../login.html";
            });
        });
    }
}