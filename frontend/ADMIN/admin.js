/* ==========================================================================
   admin.js — Main entry point & shared application state
   
   Module load order (defined in admin.html):
     1. js/api.js              — apiFetch, escapeHtml
     2. js/imageCompressor.js  — compressImage
     3. js/sidebar.js          — setupSidebarNavigation
     4. js/header.js           — setupHeaderActions, setupGlobalSearch, refreshCurrentPanel
     5. js/dashboard.js        — loadLiveDashboardData, renderTransactionTable, renderSalesCharts
     6. js/references.js       — reference category cache and Reference Tables
     7. js/menu.js             — all menu CRUD + image upload
     7. js/users.js            — all user CRUD
     8. js/inventory.js        — all inventory CRUD
     9. admin.js               ← this file (runs last, everything is already defined)
   ========================================================================== */

// ── Shared Application State ───────────────────────────────────────────────

let selectedProductId   = null;
let selectedUserId      = null;
let selectedInventoryId = null;
let selectedImageData   = "";

let allProducts  = [];
let allUsers     = [];
let allInventory = [];
let latestOrders = [];
let latestWaste  = [];

let salesLineChart = null;
let itemsRadarChart = null;
let usageBarChart  = null;
let activePanelId  = "dashboard-view";
let currentAdminRole = "Admin";
let currentAdminId = "";
let currentAdminUsername = "";
let adminDailySetupInventoryAvailable = true;

// ── Profile Dropdown (animated open/close) ─────────────────────────────────

let profileCloseTimer = null;

function openProfileDropdown() {
    const dropdown = document.getElementById("profileDropdown");
    if (!dropdown) return;
    closeNotificationDropdown();
    if (profileCloseTimer) {
        clearTimeout(profileCloseTimer);
        profileCloseTimer = null;
    }
    dropdown.classList.remove("closing");
    dropdown.classList.add("show");
}

function closeProfileDropdown() {
    const dropdown = document.getElementById("profileDropdown");
    if (!dropdown || !dropdown.classList.contains("show")) return;
    if (profileCloseTimer) {
        clearTimeout(profileCloseTimer);
        profileCloseTimer = null;
    }
    dropdown.classList.add("closing");
    profileCloseTimer = setTimeout(() => {
        profileCloseTimer = null;
        dropdown.classList.remove("closing", "show");
    }, 230);
}

// ── Profile Badge ──────────────────────────────────────────────────────────

function setupProfileBadge() {
    let user = null;
    try {
        user = JSON.parse(sessionStorage.getItem("posAdminUser") || localStorage.getItem("posAdminUser") || "null");
    } catch (err) {
        console.warn("Unable to read the saved admin profile; using the default profile.", err);
    }
    const name = (user && user.username) || "Admin";
    const role = (user && user.role) || "Admin";

    const initials = name
        .split(/\s+/)
        .map(part => part.charAt(0).toUpperCase())
        .join("")
        .slice(0, 2) || "AD";

    document.getElementById("profileName").textContent = name;
    document.getElementById("profileRole").textContent = role;
    document.getElementById("profileAvatar").textContent = initials;
    document.getElementById("profileDropdownName").textContent = name;
    document.getElementById("profileDropdownRole").textContent = role;
    document.getElementById("profileDropdownAvatar").textContent = initials;

    const toggleBtn = document.getElementById("adminProfileBtn");
    const dropdown = document.getElementById("profileDropdown");
    if (!toggleBtn || !dropdown) return;

    toggleBtn.addEventListener("click", event => {
        event.stopPropagation();
        if (dropdown.classList.contains("show")) closeProfileDropdown();
        else openProfileDropdown();
    });

    const accountButton = document.getElementById("profileAccountBtn");
    if (accountButton) {
        accountButton.addEventListener("click", closeProfileDropdown);
    }

    document.addEventListener("click", event => {
        if (dropdown.classList.contains("show") && !dropdown.contains(event.target)) {
            closeProfileDropdown();
        }
    });

    const logoutButton = document.getElementById("profileLogoutBtn");
    if (logoutButton) logoutButton.addEventListener("click", () => {
        apiFetch("/api/logout", { method: "POST" }).catch(() => {});
        let name = "";
        try {
            const stored = JSON.parse(sessionStorage.getItem("posAdminUser") || localStorage.getItem("posAdminUser") || "{}");
            name = stored.username || "";
        } catch (err) { /* ignore */ }
        clearSession();
        showLogoutTransition(name, () => {
            window.location.href = "../login.html";
        });
    });
}

// Page guard: opening the admin panel without a valid session → back to login.
async function guardAdminPage() {
    try {
        const response = await apiFetch("/api/auth/me");
        if (!response.ok) {
            window.location.href = "../login.html";
            return false;
        }
        const data = await response.json();
        if (!["Admin", "Manager"].includes(data.role)) {
            window.location.href = "../CASHIER/pos.html";
            return false;
        }
        currentAdminRole = data.role;
        currentAdminId = String(data.id || "");
        currentAdminUsername = String(data.username || "").trim().toLowerCase();
        if (data.role === "Manager") {
            document.querySelectorAll(".nav-btn[data-target='users-view'], .nav-btn[data-target='audit-view'], .nav-btn[data-target='settings-view'], .nav-btn[data-target='reference-view']")
                .forEach(button => {
                    button.style.display = "none";
                    button.setAttribute("aria-hidden", "true");
                });
        }
        return true;
    } catch (err) {
        window.location.href = "../login.html";
        return false;
    }
}

function setupAdminSubTabs() {
    document.querySelectorAll("[data-subtab-root]").forEach(root => {
        const tabs = Array.from(root.querySelectorAll(".admin-subtab[data-subtab]"));
        if (!tabs.length) return;

        const activate = tab => {
            const activeView = tab.dataset.subtab;
            root.dataset.activeSubtab = activeView;
            tabs.forEach(item => {
                const isActive = item === tab;
                item.classList.toggle("active", isActive);
                item.setAttribute("aria-pressed", String(isActive));
            });
            root.querySelectorAll("[data-subtab-views]").forEach(content => {
                const views = content.dataset.subtabViews.split(/\s+/);
                content.hidden = !views.includes(activeView);
            });
            root.dispatchEvent(new CustomEvent("admin:subtab-change", { detail: { view: activeView } }));
            requestAnimationFrame(() => {
                [salesLineChart, usageBarChart, itemsRadarChart].forEach(chart => chart?.resize());
            });
        };

        tabs.forEach(tab => tab.addEventListener("click", () => activate(tab)));
        root.querySelectorAll("[data-subtab-jump]").forEach(button => {
            button.addEventListener("click", () => {
                const target = tabs.find(tab => tab.dataset.subtab === button.dataset.subtabJump);
                if (target) activate(target);
            });
        });
        activate(tabs.find(tab => tab.classList.contains("active")) || tabs[0]);
    });
}

function adminDailySetupStorageKey() {
    return `adminDailySetupSeen:${currentAdminUsername || "admin"}`;
}

function renderAdminDailyRestockList() {
    const list = document.getElementById("adminDailyRestockList");
    if (!list) return;
    if (!adminDailySetupInventoryAvailable) {
        list.innerHTML = '<p class="daily-setup-restock-empty">Inventory could not be loaded. Refresh the dashboard or open Inventory to try again.</p>';
        return;
    }

    const items = (allInventory || [])
        .filter(item => ["Out of Stock", "Low Stock"].includes(getInventoryHealthStatus(item)))
        .sort((a, b) => {
            const statusOrder = status => status === "Out of Stock" ? 0 : 1;
            return statusOrder(getInventoryHealthStatus(a)) - statusOrder(getInventoryHealthStatus(b))
                || String(a.productName || "").localeCompare(String(b.productName || ""));
        });
    if (!items.length) {
        list.innerHTML = '<p class="daily-setup-restock-empty">No inventory items are at or below their low-stock threshold today.</p>';
        return;
    }

    list.innerHTML = items.map(item => {
        const status = getInventoryHealthStatus(item);
        const stock = Number(item.stock) || 0;
        const threshold = Number(item.lowStockThreshold ?? item.reorderThreshold ?? item.minStock ?? 0);
        const formatQuantity = value => Number(value).toLocaleString("en-US", { maximumFractionDigits: 3 });
        return `
            <article class="daily-setup-restock-item">
                <div>
                    <strong>${escapeHtml(item.productName || "Unnamed item")}</strong>
                    <span>${escapeHtml(status)} · ${formatQuantity(stock)} / ${formatQuantity(threshold)} ${escapeHtml(item.unit || "pcs")} minimum</span>
                </div>
                <button type="button" class="action-btn action-btn-primary" data-daily-restock-id="${escapeHtml(String(item._id))}" aria-label="Restock ${escapeHtml(item.productName || "inventory item")}">
                    <i class="fas fa-boxes-stacked"></i> Restock
                </button>
            </article>`;
    }).join("");
}

function closeAdminDailySetup() {
    const overlay = document.getElementById("adminDailySetupOverlay");
    if (!overlay) return;
    overlay.classList.remove("open");
    overlay.setAttribute("aria-hidden", "true");
    document.removeEventListener("keydown", handleAdminDailySetupKeyDown);
}

function handleAdminDailySetupKeyDown(event) {
    if (event.key !== "Escape" || document.getElementById("restockModalOverlay")?.classList.contains("open")) return;
    closeAdminDailySetup();
}

function setupAdminDailySetup() {
    const overlay = document.getElementById("adminDailySetupOverlay");
    const targetInput = document.getElementById("adminDailyTargetAmount");
    const saveTargetButton = document.getElementById("saveAdminDailyTargetBtn");
    const targetStatus = document.getElementById("adminDailyTargetStatus");
    if (!overlay || !targetInput || !saveTargetButton) return;

    document.getElementById("adminDailySetupClose")?.addEventListener("click", closeAdminDailySetup);
    document.getElementById("skipAdminDailySetupBtn")?.addEventListener("click", closeAdminDailySetup);
    document.getElementById("doneAdminDailySetupBtn")?.addEventListener("click", closeAdminDailySetup);
    overlay.addEventListener("click", event => {
        if (event.target === overlay) closeAdminDailySetup();
    });

    saveTargetButton.addEventListener("click", async () => {
        const targetDate = currentLocalDateStamp();
        const targetDateInput = document.getElementById("salesTargetDate");
        const targetAmountInput = document.getElementById("salesTargetAmount");
        if (!targetDateInput || !targetAmountInput || !targetStatus) return;
        targetDateInput.value = targetDate;
        targetAmountInput.value = targetInput.value;
        saveTargetButton.disabled = true;
        targetStatus.textContent = "Saving today's target…";
        try {
            const saved = await saveSelectedSalesTarget();
            targetStatus.textContent = saved
                ? `Target saved for ${formatSalesReportDate(targetDate)}.`
                : "Target was not saved. Check the amount and try again.";
        } finally {
            saveTargetButton.disabled = false;
        }
    });

    document.getElementById("adminDailyRestockList")?.addEventListener("click", event => {
        const button = event.target.closest("[data-daily-restock-id]");
        if (!button) return;
        const item = (allInventory || []).find(entry => String(entry._id) === button.dataset.dailyRestockId);
        if (item) openRestockModal({ id: item._id, type: "inventory", label: item.productName, item });
    });

}

async function openAdminDailySetup() {
    const overlay = document.getElementById("adminDailySetupOverlay");
    const targetInput = document.getElementById("adminDailyTargetAmount");
    const dateText = document.getElementById("adminDailySetupDate");
    const targetStatus = document.getElementById("adminDailyTargetStatus");
    if (!overlay || !targetInput || currentAdminRole !== "Admin") return;
    const today = currentLocalDateStamp();
    try {
        if (localStorage.getItem(adminDailySetupStorageKey()) === today) return;
    } catch (err) {
        console.warn("Could not read the daily setup dismissal for this browser.", err);
    }

    if (dateText) dateText.textContent = `Target date · ${formatSalesReportDate(today)}`;
    if (targetStatus) targetStatus.textContent = "";
    targetInput.value = "";
    renderAdminDailyRestockList();
    try {
        const response = await apiFetch(`/api/sales-targets?date=${encodeURIComponent(today)}`);
        if (!response.ok) {
            const payload = await response.json().catch(() => null);
            throw new Error(payload?.error || "Could not load today's saved target.");
        }
        const target = await response.json();
        targetInput.value = target.targetAmount == null ? "" : String(target.targetAmount);
    } catch (err) {
        console.error("Daily setup target load failed:", err);
        if (targetStatus) targetStatus.textContent = "Could not load the saved target; you can still enter and save one.";
        showToast(err.message, "error");
    }

    overlay.classList.add("open");
    overlay.setAttribute("aria-hidden", "false");
    document.addEventListener("keydown", handleAdminDailySetupKeyDown);
    try {
        localStorage.setItem(adminDailySetupStorageKey(), today);
    } catch (err) {
        console.warn("Could not save the daily setup display date for this browser.", err);
    }
    targetInput.focus();
}

// ── Application Bootstrap ──────────────────────────────────────────────────

document.addEventListener("DOMContentLoaded", async () => {
    if (!await guardAdminPage()) return;
    try {
        await Promise.all([
            loadReferenceCategories("Menu"),
            loadReferenceCategories("Inventory"),
            loadReferenceUnits()
        ]);
    } catch (err) {
        console.error("Reference categories are unavailable:", err);
        showToast(err.message, "error");
    }

    // Components
    setupAdminSubTabs();
    setupAdminDailySetup();
    setupSidebarNavigation();
    setupHeaderActions();
    setupGlobalSearch();
    setupReferenceTables();
    setupSalesTargetReport();
    setupReturns();

    // Menu module
    setupMenuTableSelection();
    setupMenuActionButtons();
    setupImageUploadEngine();
    setupCategoryManager();
    setupMenuTableFilters();

    // Users module
    setupUserTableSelection();
    setupUserActionButtons();

    // Inventory module
    setupInventoryTableSelection();
    setupInventoryActionButtons();
    setupInventoryFilters();

    // Restock flow — menu rows, inventory rows, AI suggestions
    setupRestockButtons();

    // Waste panel — date filters
    setupWasteFilters();

    // Sales analytics module
    setupSalesFilterTabs();

    // Dashboard — recent transactions search
    setupTransactionSearch();

    // Updates card — tap a section header to expand it full-screen
    setupUpdateSectionExpand();

    // Header center — current view title + live clock
    setupHeaderCenter();

    // Mobile: hide the fixed header while scrolling down, show on scroll up
    setupScrollHeader();

    // Audit log module
    setupAuditFilters();

    // Dark mode
    setupDarkModeToggle();

    // Server status indicator
    setupServerStatus();

    // Owner email alerts settings panel
    setupSettingsForm();

    // Excel export for Sales Analytics
    const exportBtn = document.getElementById("exportCsvBtn");
    if (exportBtn) exportBtn.addEventListener("click", exportSalesExcel);

    // Refresh the active view and notification source data every 25 seconds.
    // Ticks are skipped while the tab is hidden or a previous load is still
    // in flight, so backgrounded tabs and slow connections never pile up work.
    let autoRefreshPending = false;
    setInterval(() => {
        if (document.hidden || autoRefreshPending) return;
        autoRefreshPending = true;
        Promise.allSettled([refreshCurrentPanel(), refreshNotificationSources()]).finally(() => {
            autoRefreshPending = false;
            renderNotifications();
        });
    }, 25000);

    // Initial data load — wait for both before rendering charts so the
    // line/radar charts never render with half-loaded state.
    const dashboardLoad = loadLiveDashboardData();
    const menuLoad = loadLiveMenuData();
    const notificationLoad = refreshNotificationSources();
    const inventoryLoad = currentAdminRole === "Admin" ? loadLiveInventoryData() : Promise.resolve(true);
    Promise.allSettled([dashboardLoad, menuLoad, notificationLoad, inventoryLoad]).then(results => {
        renderSalesCharts(latestOrders, allProducts);
        populateInventoryLinkSelect();
        adminDailySetupInventoryAvailable = results[3].status === "fulfilled" && results[3].value !== false;
        const query = new URLSearchParams(window.location.search);
        const inventoryId = query.get("focusInventory");
        const receiveStock = query.get("receiveStock") === "1";
        const productId = query.get("focusMenu");
        if (inventoryId) {
            prepareInventoryNotification(inventoryId);
            document.querySelector('.nav-btn[data-target="inventory-view"]')?.click();
            if (receiveStock) {
                const item = (allInventory || []).find(entry => String(entry._id) === String(inventoryId));
                if (item) openRestockModal({ id: item._id, type: "inventory", label: item.productName, item });
            }
        } else if (productId) {
            prepareMenuProductNotification(productId);
            document.querySelector('.nav-btn[data-target="menu-view"]')?.click();
        }
        if (inventoryId || productId) {
            window.history.replaceState(null, "", window.location.pathname);
        } else if (currentAdminRole === "Admin") {
            openAdminDailySetup();
        }
    });

    // Profile + waste modules
    setupProfileBadge();
    loadWasteData();
});
