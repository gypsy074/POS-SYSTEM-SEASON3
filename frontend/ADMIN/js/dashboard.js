/* ==========================================================================
   dashboard.js — Dashboard view module
   Handles: order data fetch, transaction table render, sales charts.
   ========================================================================== */

let activeSalesRange = "all";
let activeRadarCategory = "";
let builtPillCategories = null;
let salesMenuCategories = [];
let salesMenuCategoriesLoaded = false;
let calendarViewDate = new Date();
let latestUsers = [];
let latestLogins = [];
let latestLogouts = [];
let transactionPage = 1;
const ADMIN_PAGE_SIZE = 10;
const activeSalesFilters = { day: [], week: [], month: [] };
let salesFilterOptionsBuilt = false;
let salesFilterMode = "all";
let realtimeReplenishmentNotifications = [];
let adminNotificationReadKeys = new Set();
let adminNotificationReadStateLoaded = false;
let adminNotificationReadStatePromise = null;

function loadAdminNotificationReadState() {
    if (adminNotificationReadStatePromise || adminNotificationReadStateLoaded) return;
    adminNotificationReadStatePromise = apiFetch("/api/notifications/read-state")
        .then(async response => {
            if (!response.ok) throw new Error(`Failed to load notification read state (HTTP ${response.status}).`);
            const keys = await response.json();
            if (!Array.isArray(keys)) throw new Error("Notification read state was not a list.");
            keys.forEach(key => adminNotificationReadKeys.add(key));
        })
        .catch(err => {
            console.error("Notification read state load error:", err);
            showToast("Couldn't load notification read status. Notifications are shown as unread.", "warning");
        })
        .finally(() => {
            adminNotificationReadStateLoaded = true;
            adminNotificationReadStatePromise = null;
            renderNotifications();
        });
}

async function markAdminNotificationsRead(keys) {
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
            batch.forEach(key => adminNotificationReadKeys.add(key));
        }
        renderNotifications();
    } catch (err) {
        console.error("Notification read state save error:", err);
        renderNotifications();
        showToast("Couldn't save notification read status. Please try again.", "error");
    }
}

function localDashboardDateStamp(date) {
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

function isCompletedOrder(order) {
    return String(order.status || "Completed") === "Completed";
}

function completedSalesForRange(orders, start, endExclusive) {
    return (orders || []).reduce((sum, order) => {
        const date = new Date(order.date);
        return isCompletedOrder(order) && date >= start && date < endExclusive
            ? sum + Number(order.total || 0)
            : sum;
    }, 0);
}

async function updateDailyPerformance(orders = latestOrders) {
    const performanceEl = document.getElementById("performanceValue");
    const subtitleEl = document.getElementById("performanceSubtitle");
    const todaySalesCountEl = document.getElementById("todaySalesCount");
    const netSalesEl = document.getElementById("todayNetSalesValue");
    const wasteCostEl = document.getElementById("todayWasteCost");
    const wasteCountEl = document.getElementById("todayWasteCount");
    const progressFillEl = document.getElementById("performanceProgressFill");
    const progressLabelEl = document.getElementById("performanceProgressLabel");
    if (!performanceEl || !subtitleEl) return;

    const today = new Date();
    const todayStamp = localDashboardDateStamp(today);
    const todayOrders = (orders || []).filter(order =>
        localDashboardDateStamp(new Date(order.date)) === todayStamp && isCompletedOrder(order)
    );
    const netSales = todayOrders.reduce((sum, order) => sum + Number(order.total || 0), 0);
    const todayWaste = (latestWaste || []).filter(entry =>
        localDashboardDateStamp(new Date(entry.date)) === todayStamp
    );
    const wastage = todayWaste.reduce((sum, entry) => sum + Number(entry.totalCost || 0), 0);
    if (todaySalesCountEl) todaySalesCountEl.textContent = `${todayOrders.length} Orders`;

    const money = value => `₱${Number(value || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
    if (netSalesEl) netSalesEl.textContent = money(netSales);
    if (wasteCostEl) wasteCostEl.textContent = money(wastage);
    if (wasteCountEl) wasteCountEl.textContent = `${todayWaste.length} items`;
    let targetAmount = null;
    let targetLoadError = "";
    try {
        const response = await apiFetch(`/api/sales-targets?date=${encodeURIComponent(todayStamp)}`);
        if (!response.ok) {
            const payload = await response.json().catch(() => null);
            throw new Error(payload?.error || "Failed to load today's sales target.");
        }
        const target = await response.json();
        targetAmount = target.targetAmount == null ? null : Number(target.targetAmount);
    } catch (err) {
        targetLoadError = err.message;
        console.error("Today's target could not be loaded:", err);
    }

    const percent = targetAmount > 0 ? netSales / targetAmount * 100 : null;
    let status = "No Sales Yet";
    let statusClass = "performance-none";
    if (todayOrders.length) {
        if (targetLoadError) {
            status = "Target Unavailable";
        } else if (targetAmount == null || targetAmount <= 0) {
            status = "No Target Set";
            statusClass = "performance-no-target";
        } else if (percent < 75) {
            status = "Needs Attention";
            statusClass = "performance-needs-attention";
        } else if (percent < 100) {
            status = "Good";
            statusClass = "performance-on-track";
        } else {
            status = "Better";
            statusClass = "performance-exceeding";
        }
    }
    performanceEl.textContent = status;
    performanceEl.className = `main-val performance-badge ${statusClass}`;
    const progress = percent == null ? 0 : Math.min(100, Math.max(0, percent));
    if (progressFillEl) progressFillEl.style.width = `${progress}%`;
    if (progressLabelEl) {
        progressLabelEl.textContent = targetLoadError
            ? "Unavailable"
            : targetAmount > 0 ? `${Number(percent.toFixed(1))}%` : "No target";
    }

    if (targetLoadError) {
        subtitleEl.textContent = `Today's net sales ${money(netSales)} • Target unavailable • ${money(wastage)} wastage today`;
    } else if (targetAmount == null || targetAmount <= 0) {
        subtitleEl.textContent = `${money(netSales)} net sales • No target set • ${money(wastage)} wastage today`;
    } else {
        const percentText = `${Number(percent.toFixed(1))}%`;
        subtitleEl.textContent = `${money(netSales)} / ${money(targetAmount)} target (${percentText}) • ${money(wastage)} wastage today`;
    }
}

function renderMonthlyComparison(orders = latestOrders) {
    const now = new Date();
    const currentStart = new Date(now.getFullYear(), now.getMonth(), 1);
    const nextStart = new Date(now.getFullYear(), now.getMonth() + 1, 1);
    const previousStart = new Date(now.getFullYear(), now.getMonth() - 1, 1);
    const current = completedSalesForRange(orders, currentStart, nextStart);
    const previous = completedSalesForRange(orders, previousStart, currentStart);
    const money = value => `₱${Number(value || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
    const currentEl = document.getElementById("thisMonthSales");
    const previousEl = document.getElementById("lastMonthSales");
    const deltaEl = document.getElementById("monthlyComparisonDelta");
    const progressEl = document.getElementById("monthlyComparisonProgress");
    if (currentEl) currentEl.textContent = money(current);
    if (previousEl) previousEl.textContent = money(previous);
    if (progressEl) {
        const total = current + previous;
        progressEl.style.width = `${total > 0 ? Math.min(100, Math.max(0, current / total * 100)) : 0}%`;
    }
    if (deltaEl) {
        if (previous > 0) {
            const change = ((current - previous) / previous) * 100;
            deltaEl.textContent = `${change >= 0 ? "Up" : "Down"} ${Math.abs(change).toFixed(1)}% vs. last month`;
        } else {
            deltaEl.textContent = current > 0 ? "Sales this month; no last-month baseline" : "No comparison yet";
        }
    }
}

function renderDashboardLatestTransactions(orders = latestOrders) {
    const body = document.getElementById("latestTransactionsBody");
    if (!body) return;
    const recent = [...(orders || [])]
        .sort((a, b) => new Date(b.date || 0).getTime() - new Date(a.date || 0).getTime())
        .slice(0, 4);
    body.innerHTML = recent.length ? recent.map(order => {
        const itemSummary = (order.items || []).slice(0, 2)
            .map(item => `${item.name} ×${Number(item.quantity || 0)}`)
            .join(", ");
        const extraItems = Math.max(0, (order.items || []).length - 2);
        return `<tr>
            <td>${escapeHtml(order.receiptId || "—")}</td>
            <td>${escapeHtml(order.customer || "Walk-in")}</td>
            <td>${escapeHtml(itemSummary || "No item details")}${extraItems ? ` +${extraItems} more` : ""}</td>
            <td>₱${Number(order.total || 0).toFixed(2)}</td>
            <td>${escapeHtml(order.paymentMethod || "—")}</td>
            <td>${escapeHtml(order.status || "—")}</td>
        </tr>`;
    }).join("") : `<tr><td colspan="6" class="tx-empty">No transactions yet.</td></tr>`;
}

let dashboardLinksBound = false;
function setupDashboardCardLinks() {
    if (dashboardLinksBound) return;
    dashboardLinksBound = true;
    document.getElementById("configureTargetLink")?.addEventListener("click", () => {
        document.querySelector('.nav-btn[data-target="sales-view"]')?.click();
        document.querySelector('#sales-view .admin-subtab[data-subtab="daily"]')?.click();
    });
    document.getElementById("viewFullAnalyticsLink")?.addEventListener("click", () => {
        document.querySelector('.nav-btn[data-target="sales-view"]')?.click();
    });
}

function getNotificationProductStock(product) {
    if (typeof getMenuStockStatus === "function") {
        return getMenuStockStatus(product, allInventory).saleableServings;
    }
    const supplies = (allInventory || []).filter(item => {
        const ids = Array.isArray(item.menuProductIds) ? item.menuProductIds.map(String) : [];
        if (item.menuProductId) ids.push(String(item.menuProductId));
        return ids.includes(String(product._id));
    });

    const directStock = product.stock === undefined || product.stock === null
        ? null
        : Math.max(0, Number(product.stock) || 0);
    const linkedStock = supplies.length
        ? Math.min(...supplies.map(item =>
            Math.floor(Math.max(0,
                (Number(item.stock) || 0) + (Number(item.kitchenStock) || 0)
            ) / Math.max(0.001, Number(item.unitsPerSale) || 1))
        ))
        : null;

    if (directStock === null) return linkedStock ?? 999;
    if (linkedStock === null) return directStock;
    return Math.min(directStock, linkedStock);
}

function isNotificationProductSoldOut(product, stock = getNotificationProductStock(product)) {
    const derivedStatus = typeof getMenuStockStatus === "function"
        ? getMenuStockStatus(product, allInventory).status
        : String(product.status || "");
    return String(derivedStatus).toLowerCase() === "out of stock"
        || (typeof getMenuStockStatus !== "function" && stock <= 0);
}

function getMenuProductNotificationStock(product) {
    if (typeof getMenuStockStatus === "function") {
        return getMenuStockStatus(product, allInventory).saleableServings;
    }
    return product.stock === undefined || product.stock === null
        ? String(product.status || "").toLowerCase() === "out of stock" ? 0 : 999
        : Math.max(0, Number(product.stock) || 0);
}

function getLowStockInventoryItems() {
    const statusFor = item => {
        const usableSupply = Number(item.stock ?? 0) + Number(item.kitchenStock ?? 0);
        const threshold = Number(item.lowStockThreshold ?? item.reorderThreshold ?? item.minStock ?? 0);
        const storedMax = Number(item.maxStock);
        const maxStock = Number.isFinite(storedMax) && storedMax > 0
            ? storedMax
            : Math.max(usableSupply, threshold * 4, 1);
        return typeof computeMenuStockStatus === "function"
            ? computeMenuStockStatus(item.stock, item.kitchenStock, maxStock, item.unitsPerSale, threshold)
            : { usableSupply, percentage: 0, status: usableSupply <= 0 ? "Out of Stock" : usableSupply <= threshold ? "Low Stock" : "Fresh / In Stock" };
    };
    return (allInventory || [])
        .filter(item => statusFor(item).status !== "Fresh / In Stock")
        .sort((a, b) => statusFor(a).percentage - statusFor(b).percentage);
}

function getLowStockNotificationProducts() {
    return (allProducts || []).filter(product => {
        const stock = getMenuProductNotificationStock(product);
        const status = typeof getMenuStockStatus === "function"
            ? getMenuStockStatus(product, allInventory).status
            : stock <= Number(product.lowStockThreshold ?? 10) ? "Low Stock" : "Fresh / In Stock";
        return status !== "Fresh / In Stock";
    }).sort((a, b) =>
        Number(isNotificationProductSoldOut(b, getMenuProductNotificationStock(b)))
        - Number(isNotificationProductSoldOut(a, getMenuProductNotificationStock(a)))
        || getMenuProductNotificationStock(a) - getMenuProductNotificationStock(b)
        || String(a.name || "").localeCompare(String(b.name || ""))
    );
}

function renderAdminPagination(containerId, currentPage, totalPages, onPageChange) {
    const container = document.getElementById(containerId);
    if (!container) return;
    if (totalPages <= 1) {
        container.innerHTML = "";
        return;
    }

    const visiblePages = new Set([1, totalPages]);
    for (let page = Math.max(1, currentPage - 1); page <= Math.min(totalPages, currentPage + 1); page += 1) {
        visiblePages.add(page);
    }
    const pageItems = [];
    let previousPage = 0;
    [...visiblePages].sort((a, b) => a - b).forEach(page => {
        if (page - previousPage > 1) {
            pageItems.push('<span class="pagination-ellipsis" aria-hidden="true">…</span>');
        }
        pageItems.push(`<button type="button" class="${page === currentPage ? "active" : ""}" data-page="${page}" aria-label="Go to page ${page}"${page === currentPage ? ' aria-current="page"' : ""}>${page}</button>`);
        previousPage = page;
    });

    container.innerHTML = `
        <span class="pagination-page-label">Page ${currentPage} of ${totalPages}</span>
        <button type="button" data-page="${currentPage - 1}" ${currentPage === 1 ? "disabled" : ""} aria-label="Previous page"><i class="fas fa-chevron-left"></i></button>
        ${pageItems.join("")}
        <button type="button" data-page="${currentPage + 1}" ${currentPage === totalPages ? "disabled" : ""} aria-label="Next page"><i class="fas fa-chevron-right"></i></button>
    `;
    container.querySelectorAll("button:not([disabled])").forEach(button => {
        button.addEventListener("click", () => onPageChange(Number(button.dataset.page)));
    });
}

// Orders payload cache — view switches reuse it for 30s; the manual refresh
// button passes force=true to bypass. Rendering always runs, so the row/card
// animations replay identically on every load.
let dashboardOrdersCache = null;
let dashboardOrdersAt = 0;
let dashboardFetching = false;
const DASHBOARD_CACHE_MS = 30000;

async function loadLiveDashboardData(force) {
    try {
        if (dashboardFetching) return;
        dashboardFetching = true;
        let orders;
        if (force || !dashboardOrdersCache || Date.now() - dashboardOrdersAt > DASHBOARD_CACHE_MS) {
            const response = await apiFetch("/api/orders?days=90&limit=5000");
            if (!response.ok) throw new Error("Network payload reading failed");
            orders = await response.json();
            dashboardOrdersCache = orders;
            dashboardOrdersAt = Date.now();
        } else {
            orders = dashboardOrdersCache;
        }
        latestOrders = orders;

        const tableBody = document.getElementById("transactionBody");
        const totalRevenueEl = document.getElementById("totalRevenue");
        const todaySalesCountEl = document.getElementById("todaySalesCount");

        if (!tableBody || !totalRevenueEl || !todaySalesCountEl) return;

        renderTransactionTable(orders);
        setupSalesFilterOptions(orders);

        const metricsResponse = await apiFetch("/api/dashboard/metrics");
        if (!metricsResponse.ok) {
            const result = await metricsResponse.json().catch(() => null);
            throw new Error(result?.error || "Could not load all-time dashboard metrics.");
        }
        const metrics = await metricsResponse.json();
        totalRevenueEl.innerText = `₱${Number(metrics.totalRevenue || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
        const orderCountEl = document.getElementById("allTimeOrderCount");
        const averageEl = document.getElementById("averageOrderValue");
        if (orderCountEl) orderCountEl.textContent = Number(metrics.completedOrders || 0).toLocaleString("en-US");
        if (averageEl) averageEl.textContent = `₱${Number(metrics.averageOrderValue || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

        await updateDailyPerformance(orders);
        renderMonthlyComparison(orders);
        renderDashboardLatestTransactions(orders);
        setupDashboardCardLinks();

        await loadActivityFeed();
        renderUpdates();
        renderNotifications();
        renderDailySnapshot();

        await setupCategoryPills();
        renderSalesCharts(orders, allProducts);
        renderUsageChart(orders);
        renderCalendar();
        loadInsights();
    } catch (err) {
        console.error("❌ Dashboard sync pipeline broken:", err);
    } finally {
        dashboardFetching = false;
    }
}

async function refreshNotificationSources() {
    try {
        const [ordersResponse, productsResponse, inventoryResponse, wasteResponse] = await Promise.all([
            apiFetch("/api/orders?days=90&limit=5000"),
            apiFetch("/api/products"),
            apiFetch("/api/inventory"),
            apiFetch("/api/waste")
        ]);
        if (!ordersResponse.ok || !productsResponse.ok || !inventoryResponse.ok || !wasteResponse.ok) {
            throw new Error("Could not refresh all notification data.");
        }

        const [orders, products, inventory, waste] = await Promise.all([
            ordersResponse.json(),
            productsResponse.json(),
            inventoryResponse.json(),
            wasteResponse.json()
        ]);
        latestOrders = Array.isArray(orders) ? orders : [];
        allProducts = Array.isArray(products) ? products : [];
        allInventory = Array.isArray(inventory) ? inventory : [];
        latestWaste = Array.isArray(waste) ? waste : [];
        dashboardOrdersCache = latestOrders;
        dashboardOrdersAt = Date.now();
        await updateDailyPerformance(latestOrders);
        await loadActivityFeed();
        renderUpdates();
        renderNotifications();
    } catch (err) {
        console.error("❌ Live notification refresh failed:", err);
    }
}

// Best-effort activity feed — who's logged in / active. Never breaks the dashboard.
async function loadActivityFeed() {
    try {
        const [usersRes, loginRes, logoutRes] = await Promise.allSettled([
            apiFetch("/api/users"),
            apiFetch("/api/audit?action=user.login&limit=2"),
            apiFetch("/api/audit?action=user.logout&limit=2")
        ]);
        if (usersRes.status === "fulfilled" && usersRes.value.ok) latestUsers = await usersRes.value.json();
        if (loginRes.status === "fulfilled" && loginRes.value.ok) latestLogins = await loginRes.value.json();
        if (logoutRes.status === "fulfilled" && logoutRes.value.ok) latestLogouts = await logoutRes.value.json();
    } catch (err) {
        // silent — the activity feed is optional
    }
}

// ── Updates Panel & Notification Feed ──────────────────────────────────────

function timeAgo(ts) {
    const s = Math.floor((Date.now() - ts) / 1000);
    if (s < 60) return "just now";
    if (s < 3600) return `${Math.floor(s / 60)}m ago`;
    if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
    return `${Math.floor(s / 86400)}d ago`;
}

function buildUpdates() {
    const updates = [];
    const activeCutoff = Date.now() - 5 * 60 * 1000;

    const sortedUsers = [...(latestUsers || [])].sort((a, b) => {
        const ta = a.lastActiveAt ? new Date(a.lastActiveAt).getTime() : 0;
        const tb = b.lastActiveAt ? new Date(b.lastActiveAt).getTime() : 0;
        return tb - ta;
    });

    if (sortedUsers.length) {
        updates.push({ section: "USERS" });
        sortedUsers.forEach(user => {
            const t = user.lastActiveAt ? new Date(user.lastActiveAt).getTime() : 0;
            const active = t > activeCutoff;
            updates.push({
                icon: active ? "fa-user-check" : "fa-user",
                kind: "activity",
                compact: true,
                title: `${active ? "🟢" : "⚪"} ${user.username} · ${active ? "active now" : t ? `last seen ${timeAgo(t)}` : "never seen"} · ${user.role}`,
                sub: ""
            });
        });
    }

    if ((latestLogins || []).length || (latestLogouts || []).length) {
        updates.push({ section: "LOGINS & LOGOUTS" });
        (latestLogins || []).forEach(log => updates.push({
            icon: "fa-right-to-bracket",
            kind: "activity",
            compact: true,
            title: `${log.actor || "someone"} logged in`,
            sub: new Date(log.date).toLocaleTimeString()
        }));
        (latestLogouts || []).forEach(log => updates.push({
            icon: "fa-arrow-right-from-bracket",
            kind: "activity",
            compact: true,
            title: `${log.actor || "someone"} logged out`,
            sub: new Date(log.date).toLocaleTimeString()
        }));
    }

    const businessUpdates = [];

    getLowStockNotificationProducts()
        .forEach(product => {
            const stock = getNotificationProductStock(product);
            const soldOut = isNotificationProductSoldOut(product, stock);
            businessUpdates.push({
                icon: "fa-box-open",
                flagged: true,
                compact: true,
                title: `${soldOut ? "Out of stock" : "Low stock"} — ${product.name}`,
                sub: `${stock} left · threshold ${Number(product.lowStockThreshold ?? 10)}`
            });
        });

    (latestWaste || []).slice(0, 3).forEach(waste => {
        businessUpdates.push({
            icon: "fa-recycle",
            flagged: true,
            compact: true,
            title: `Waste logged — ${waste.productName}`,
            sub: `${waste.cashier || "—"} · ${waste.reason || "Other"} · Qty ${waste.quantity} · ₱${Number(waste.totalCost || 0).toFixed(2)} · ${new Date(waste.date).toLocaleString()}`
        });
    });

    (latestOrders || []).slice(0, 4).forEach(order => {
        businessUpdates.push({
            icon: "fa-clipboard-check",
            flagged: false,
            compact: true,
            title: `${order.customer} placed an order`,
            sub: `${order.cashier || "—"} · ${order.receiptId} · ₱${Number(order.total || 0).toFixed(2)}`
        });
    });

    if (businessUpdates.length) {
        updates.push({ section: "STOCK & ORDERS" });
        updates.push(...businessUpdates);
    }

    if (!updates.length) {
        updates.push({
            icon: "fa-circle-check",
            flagged: false,
            title: "No recent updates yet",
            sub: "Orders, waste events, and stock alerts will appear here"
        });
    }

    return updates.slice(0, 30);
}

function renderUpdates() {
    const updateList = document.getElementById("updateList");
    if (!updateList) return;

    const items = buildUpdates();
    let html = "";
    let listOpen = false;
    let groupOpen = false;

    items.forEach(update => {
        if (update.section) {
            if (listOpen) {
                html += "</div>";
                listOpen = false;
            }
            if (groupOpen) {
                html += "</div>";
                groupOpen = false;
            }
            html += `<div class="update-section-group"><div class="update-section">${escapeHtml(update.section)}<button type="button" class="update-section-toggle" aria-label="Expand section"><span class="update-section-count"></span><i class="fas fa-chevron-down"></i></button></div>`;
            groupOpen = true;
        } else {
            if (!listOpen) {
                html += '<div class="update-section-list">';
                listOpen = true;
            }
            html += `
            <div class="update-item${update.compact ? " update-item--compact" : ""}">
                <div class="update-avatar${update.flagged ? " update-avatar-danger" : ""}">
                    <i class="fas ${update.icon}"></i>
                </div>
                <div class="update-text">
                    <strong>${escapeHtml(update.title)}</strong>
                    <span>${escapeHtml(update.sub)}</span>
                </div>
            </div>`;
        }
    });

    if (listOpen) html += "</div>";
    if (groupOpen) html += "</div>";

    updateList.innerHTML = html;

    // Fill each section's toggle button with its item count.
    updateList.querySelectorAll(".update-section-group").forEach(group => {
        const list = group.querySelector(".update-section-list");
        const count = list ? list.querySelectorAll(".update-item").length : 0;
        const countEl = group.querySelector(".update-section-count");
        if (countEl) countEl.textContent = count;
    });
}

// ── Updates section expander (opens the list over the Updates card) ────────

function setupUpdateSectionExpand() {
    const updateList = document.getElementById("updateList");
    if (!updateList || updateList.dataset.expandBound) return;
    updateList.dataset.expandBound = "1";

    // Delegated — survives renderUpdates() re-rendering the list every refresh.
    // The right-side button (count + chevron) is the trigger.
    updateList.addEventListener("click", e => {
        const toggle = e.target.closest(".update-section-toggle");
        if (!toggle) return;
        const header = toggle.closest(".update-section");
        if (header) openUpdatesSection(header);
    });

    const overlay = document.getElementById("updatesDetailOverlay");
    if (overlay) {
        const closeBtn = document.getElementById("updatesDetailClose");
        if (closeBtn) closeBtn.addEventListener("click", closeUpdatesSection);
        overlay.addEventListener("click", e => {
            if (e.target === overlay) closeUpdatesSection();
        });
    }
}

function openUpdatesSection(header) {
    const overlay = document.getElementById("updatesDetailOverlay");
    const titleEl = document.getElementById("updatesDetailTitle");
    const body = document.getElementById("updatesDetailBody");
    if (!overlay || !header) return;

    titleEl.textContent = (header.firstChild ? header.firstChild.textContent : header.textContent).trim();
    const group = header.closest(".update-section-group");
    const items = group ? group.querySelectorAll(".update-item") : [];

    const frag = document.createDocumentFragment();
    items.forEach(item => frag.appendChild(item.cloneNode(true)));
    body.innerHTML = "";
    body.appendChild(frag);

    overlay.classList.add("open");
    document.addEventListener("keydown", closeUpdatesSectionOnEsc);
}

function closeUpdatesSection() {
    const overlay = document.getElementById("updatesDetailOverlay");
    if (overlay) overlay.classList.remove("open");
    document.removeEventListener("keydown", closeUpdatesSectionOnEsc);
}

function closeUpdatesSectionOnEsc(e) {
    if (e.key === "Escape") closeUpdatesSection();
}

function replenishmentEntityKey(notification) {
    const itemId = notification.itemId || notification.inventoryId || notification.productId || notification.id;
    return `replenishment-item:${notification.itemKind || (notification.inventoryId ? "Inventory" : "Menu")}:${itemId}`;
}

function buildNotificationItems() {
    const items = [];
    const ai = window.__aiInsightsData || {};
    const lowStockProducts = getLowStockNotificationProducts();
    const lowStockInventory = getLowStockInventoryItems();
    const lowStockNames = new Set([
        ...lowStockProducts.map(product => product.name),
        ...lowStockInventory.map(item => item.productName)
    ].map(name => String(name || "").trim().toLowerCase()));

    lowStockProducts.forEach(product => {
        const stock = getMenuProductNotificationStock(product);
        const soldOut = isNotificationProductSoldOut(product, stock);
        items.push({
            key: `menu-stock:${product._id}:${soldOut ? "out" : "low"}`,
            entityKey: `replenishment-item:Menu:${product._id}`,
            icon: soldOut ? "fa-box-open" : "fa-triangle-exclamation",
            flagged: true,
            criticalActive: soldOut,
            nav: "menu-view",
            productId: product._id,
            title: `${soldOut ? "Out of stock" : "Low stock"} — ${product.name}`,
            sub: `${soldOut ? "Out of stock" : `${stock} available`} · threshold ${Number(product.lowStockThreshold ?? 10)} · Select to view and restock`
        });
    });

    lowStockInventory.forEach(inventoryItem => {
        const usableStock = Number(inventoryItem.stock ?? 0) + Number(inventoryItem.kitchenStock ?? 0);
        const outOfStock = usableStock <= 0;
        items.push({
            key: `inventory-stock:${inventoryItem._id}:${outOfStock ? "out" : "low"}`,
            entityKey: `replenishment-item:Inventory:${inventoryItem._id}`,
            icon: "fa-boxes-stacked",
            flagged: true,
            criticalActive: outOfStock,
            nav: "inventory-view",
            inventoryId: inventoryItem._id,
            title: `${outOfStock ? "Supply out of stock" : "Supply low"} — ${inventoryItem.productName}`,
            sub: `${usableStock} usable · threshold ${Number(inventoryItem.reorderThreshold ?? inventoryItem.lowStockThreshold ?? inventoryItem.minStock ?? 10)} · Select to view and restock`
        });
    });

    realtimeReplenishmentNotifications.forEach(notification => {
        items.push({
            key: `replenishment:${notification.id}`,
            entityKey: replenishmentEntityKey(notification),
            icon: "fa-boxes-stacked",
            flagged: true,
            nav: notification.inventoryId ? "inventory-view" : "menu-view",
            productId: notification.productId,
            inventoryId: notification.inventoryId,
            replenishmentEventId: notification.id,
            replenishAction: Boolean(notification.inventoryId),
            title: notification.title,
            sub: notification.body
        });
    });

    (ai.restock || []).filter(item => !lowStockNames.has(String(item.name || "").trim().toLowerCase())).slice(0, 3).forEach(r => {
        items.push({
            key: `ai-restock:${String(r.name || "").trim().toLowerCase()}`,
            icon: "fa-boxes-stacked",
            flagged: true,
            nav: "menu-view",
            title: `Restock — ${r.name}`,
            sub: `${r.stock} left${r.daysLeft !== null ? ` · ~${r.daysLeft} day${r.daysLeft === 1 ? "" : "s"}` : ""} · order ${r.suggestedOrder}`
        });
    });

    ((ai.wasteInsights && ai.wasteInsights.items) || []).slice(0, 3).forEach(w => {
        items.push({
            key: `waste-insight:${String(w.name || "").trim().toLowerCase()}`,
            icon: "fa-recycle",
            flagged: true,
            nav: "waste-view",
            title: `Over-preparing — ${w.name}`,
            sub: `${w.wastedQty} wasted vs ${w.soldQty} sold (${Math.round(w.ratio * 100)}%)`
        });
    });

    (ai.anomalies || []).slice(0, 3).forEach(a => {
        items.push({
            key: `anomaly:${String(a.label || "").trim().toLowerCase()}`,
            icon: "fa-exclamation-triangle",
            flagged: true,
            nav: "dashboard-view",
            title: a.label,
            sub: a.detail
        });
    });

    (latestWaste || []).slice(0, 2).forEach(waste => {
        items.push({
            key: `waste:${waste._id || `${waste.productName}:${waste.date}`}`,
            icon: "fa-trash-can",
            flagged: true,
            nav: "waste-view",
            title: `Waste logged — ${waste.productName}`,
            sub: `${waste.reason || "Other"} · Qty ${waste.quantity} · ₱${Number(waste.totalCost || 0).toFixed(2)}`
        });
    });

    [...(latestOrders || [])]
        .sort((a, b) => new Date(b.date || 0).getTime() - new Date(a.date || 0).getTime())
        .slice(0, 3)
        .forEach(order => {
            items.push({
                key: `order:${order.receiptId || order._id}`,
                icon: "fa-clipboard-check",
                flagged: false,
                nav: "dashboard-view",
                orderReceiptId: order.receiptId,
                title: `${order.customer} placed an order`,
                sub: `${order.cashier || "—"} · ${order.receiptId} · ₱${Number(order.total || 0).toFixed(2)} · ${new Date(order.date).toLocaleString()}`
            });
        });

    return items;
}

function renderNotifications() {
    const panel = document.getElementById("notificationDropdown");
    if (!panel) return;

    if (!adminNotificationReadStateLoaded) loadAdminNotificationReadState();
    const seenKeys = new Set();
    const items = buildNotificationItems().filter(item => {
        const identity = item.entityKey || item.key;
        if (!item.key || seenKeys.has(identity)) return false;
        seenKeys.add(identity);
        return true;
    });
    const unreadCount = items.filter(item => !adminNotificationReadKeys.has(item.key)).length;
    panel.innerHTML = `
        <div class="notification-panel-header">
            <strong>Notifications <span>${unreadCount} unread</span></strong>
        </div>
        ${items.length
        ? items.map(item => {
            const isRead = adminNotificationReadKeys.has(item.key);
            return `
            <div class="notification-alert-row${isRead ? " is-read" : " is-unread"}${item.criticalActive ? " is-active" : ""}">
                <button type="button" class="notification-item${item.flagged ? " notification-item-danger" : ""}"
                    data-nav="${item.nav}"
                    data-notification-key="${escapeHtml(item.key)}"
                    ${item.productId ? `data-menu-product-id="${escapeHtml(item.productId)}"` : ""}
                    ${item.inventoryId ? `data-inventory-id="${escapeHtml(item.inventoryId)}"` : ""}
                    ${item.orderReceiptId ? `data-order-receipt="${escapeHtml(item.orderReceiptId)}"` : ""}
                    ${item.replenishmentEventId ? `data-replenishment-event-id="${escapeHtml(item.replenishmentEventId)}"` : ""}
                    aria-label="${escapeHtml(item.title)}${isRead ? ", read" : ", unread"}">
                    <i class="fas ${item.icon}"></i>
                    <div><strong>${escapeHtml(item.title)}</strong><span>${escapeHtml(item.sub)}</span></div>
                </button>
                ${item.replenishAction ? `<button type="button" class="notification-replenish-action" data-notification-key="${escapeHtml(item.key)}" data-replenish-inventory="${escapeHtml(item.inventoryId)}">Replenish</button>` : ""}
            </div>`;
        }).join("")
        : `<div class="notification-item"><i class="fas fa-circle-check"></i><div><strong>All clear</strong><span>No alerts right now</span></div></div>`}`;
    window.syncDesktopAlertPermissionUi?.(panel);

    if (!window.__notifBound) {
        window.__notifBound = true;
        panel.addEventListener("click", event => {
            const replenishButton = event.target.closest("[data-replenish-inventory]");
            if (replenishButton) {
                markAdminNotificationsRead([replenishButton.dataset.notificationKey]);
                const inventoryId = replenishButton.dataset.replenishInventory;
                const item = (allInventory || []).find(entry => String(entry._id) === String(inventoryId));
                if (typeof closeNotificationDropdown === "function") closeNotificationDropdown();
                document.querySelector('.nav-btn[data-target="inventory-view"]')?.click();
                if (typeof prepareInventoryNotification === "function") prepareInventoryNotification(inventoryId);
                if (item && typeof openRestockModal === "function") {
                    openRestockModal({ id: item._id, type: "inventory", label: item.productName, item });
                }
                return;
            }
            const item = event.target.closest(".notification-item[data-nav]");
            if (!item) return;
            markAdminNotificationsRead([item.dataset.notificationKey]);
            if (typeof closeNotificationDropdown === "function") closeNotificationDropdown();
            if (item.dataset.menuProductId && typeof prepareMenuProductNotification === "function") {
                prepareMenuProductNotification(item.dataset.menuProductId);
            }
            if (item.dataset.inventoryId && typeof prepareInventoryNotification === "function") {
                prepareInventoryNotification(item.dataset.inventoryId);
            }
            if (item.dataset.orderReceipt) {
                transactionSearch = item.dataset.orderReceipt;
                transactionPage = 1;
                Object.keys(transactionFilters).forEach(key => { transactionFilters[key] = ""; });
                document.querySelectorAll("[data-tx-filter]").forEach(input => { input.value = ""; });
                const searchInput = document.getElementById("transactionSearch");
                if (searchInput) searchInput.value = transactionSearch;
            }
            if (item.dataset.replenishmentEventId) {
                realtimeReplenishmentNotifications = realtimeReplenishmentNotifications.filter(
                    notification => String(notification.id) !== item.dataset.replenishmentEventId
                );
                renderNotifications();
            }
            const navBtn = document.querySelector(`.nav-btn[data-target="${item.getAttribute("data-nav")}"]`);
            if (navBtn) navBtn.click();
            if (item.dataset.replenishmentEventId && item.dataset.inventoryId) {
                const inventory = (allInventory || []).find(entry => String(entry._id) === item.dataset.inventoryId);
                if (inventory && typeof openRestockModal === "function") {
                    openRestockModal({ id: inventory._id, type: "inventory", label: inventory.productName, item: inventory });
                }
            }
        });
    }

    const badge = document.getElementById("notificationBadge");
    if (badge) {
        if (unreadCount > 0) {
            badge.textContent = unreadCount > 99 ? "99+" : String(unreadCount);
            badge.style.display = "flex";
        } else {
            badge.style.display = "none";
        }
    }

}

if (!window.__adminReplenishmentListenerBound) {
    window.__adminReplenishmentListenerBound = true;
    window.addEventListener("pos:replenishment", event => {
        const notification = event.detail;
        if (!notification?.id) return;
        const entityKey = replenishmentEntityKey(notification);
        realtimeReplenishmentNotifications = realtimeReplenishmentNotifications.filter(
            item => replenishmentEntityKey(item) !== entityKey
        );
        realtimeReplenishmentNotifications.unshift(notification);
        realtimeReplenishmentNotifications = realtimeReplenishmentNotifications.slice(0, 10);
        renderNotifications();
    });
}

// ── Today at a Glance ──────────────────────────────────────────────────────

function renderDailySnapshot() {
    const el = document.getElementById("dailySnapshot");
    if (!el) return;

    const today = new Date();
    const isSameDay = d => {
        const t = new Date(d);
        return t.getFullYear() === today.getFullYear() &&
            t.getMonth() === today.getMonth() &&
            t.getDate() === today.getDate();
    };

    const todayOrders = (latestOrders || []).filter(o => isSameDay(o.date) && o.status !== "Voided" && o.status !== "Refunded");
    const revenue = todayOrders.reduce((s, o) => s + Number(o.total || 0), 0);

    const qtyByItem = {};
    todayOrders.forEach(o => (o.items || []).forEach(it => {
        qtyByItem[it.name] = (qtyByItem[it.name] || 0) + Number(it.quantity || 0);
    }));
    const topItem = Object.entries(qtyByItem).sort((a, b) => b[1] - a[1])[0] || null;

    const wasteToday = (latestWaste || [])
        .filter(w => isSameDay(w.date))
        .reduce((s, w) => s + Number(w.totalCost || 0), 0);

    const lowStock = getLowStockNotificationProducts().length;

    const ai = window.__aiInsightsData || {};
    const restock = (ai.restock || [])[0] || null;

    const money = n => `₱${Number(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
    const chip = (icon, label, value) => `
        <div class="snapshot-chip">
            <i class="fas ${icon}"></i>
            <span class="snapshot-chip-label">${label}</span>
            <strong>${value}</strong>
        </div>`;

    el.innerHTML = `
        <div class="snapshot-head"><i class="fas fa-sun"></i> Today at a Glance</div>
        <div class="snapshot-chips">
            ${chip("fa-peso-sign", "Revenue", money(revenue))}
            ${chip("fa-receipt", "Orders", String(todayOrders.length))}
            ${chip("fa-trophy", "Top item", topItem ? `${escapeHtml(topItem[0])} ×${topItem[1]}` : "—")}
            ${chip("fa-recycle", "Waste today", money(wasteToday))}
            ${chip("fa-box-open", "Low stock", String(lowStock))}
            ${chip("fa-boxes-stacked", "Restock soon", restock ? `${escapeHtml(restock.name)} · order ${restock.suggestedOrder}` : "—")}
        </div>`;
}

// ── Pivot-ready Excel Export (Sales Analytics) ──────────────────────────────

const SALES_EXPORT_PAGE_SIZE = 1000;

async function fetchSalesExportOrders() {
    const orders = [];
    let skip = 0;
    while (true) {
        const params = new URLSearchParams({ limit: String(SALES_EXPORT_PAGE_SIZE), skip: String(skip) });
        if (activeSalesRange !== "all") params.set("days", "90");
        const response = await apiFetch(`/api/orders?${params.toString()}`);
        if (!response.ok) throw new Error("Could not load all sales for export.");
        const page = await response.json();
        orders.push(...page);
        if (page.length < SALES_EXPORT_PAGE_SIZE) return orders;
        skip += page.length;
    }
}

function filterSalesExportOrders(orders) {
    if (activeSalesRange === "all") return orders;
    const selected = new Set(activeSalesFilters[activeSalesRange] || []);
    if (selected.size) {
        return orders.filter(order => {
            const date = new Date(order.date);
            if (Number.isNaN(date.getTime())) return false;
            if (activeSalesRange === "day") return selected.has(formatLocalDate(date));
            if (activeSalesRange === "month") return selected.has(formatLocalMonth(date));
            return selected.has(formatLocalWeek(date).key);
        });
    }
    const days = { day: 7, week: 28, month: 90 }[activeSalesRange] || 7;
    const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
    return orders.filter(order => new Date(order.date).getTime() >= cutoff);
}

function exportPaymentMethod(order) {
    const method = String(order.paymentMethod || "");
    return method.toLowerCase().replace(/[-\s]/g, "") === "gcash" ? "GCash" : method;
}

function excelDate(value) {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? "" : date;
}

function addExportTable(workbook, name, headers, rows, paymentHeader, duplicateHeader = "", statusHeader = "") {
    const sheet = workbook.addWorksheet(name);
    sheet.columns = headers.map(header => ({ width: Math.min(34, Math.max(13, header.length + 3)) }));
    sheet.addTable({
        name: name.replace(/[^A-Za-z0-9]/g, "") + "Table",
        ref: "A1",
        headerRow: true,
        totalsRow: false,
        style: { theme: "TableStyleMedium2", showRowStripes: true },
        columns: headers.map(header => ({ name: header, filterButton: true })),
        rows
    });
    sheet.views = [{ state: "frozen", ySplit: 1 }];
    sheet.getRow(1).font = { bold: true, color: { argb: "FFFFFFFF" } };
    sheet.getRow(1).fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF34423A" } };

    const paymentColumn = headers.indexOf(paymentHeader) + 1;
    for (let rowIndex = 2; paymentColumn && rowIndex <= sheet.rowCount; rowIndex++) {
        const cell = sheet.getRow(rowIndex).getCell(paymentColumn);
        const method = String(cell.value || "").toLowerCase().replace(/[-\s]/g, "");
        if (method === "cash") {
            cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFD9EAD3" } };
            cell.font = { color: { argb: "FF274E13" }, bold: true };
        } else if (method === "gcash") {
            cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFCFE2F3" } };
            cell.font = { color: { argb: "FF073763" }, bold: true };
        }
    }

    const duplicateColumn = headers.indexOf(duplicateHeader) + 1;
    if (duplicateColumn) {
        const counts = new Map();
        rows.forEach(row => {
            const value = String(row[duplicateColumn - 1] || "");
            if (value) counts.set(value, (counts.get(value) || 0) + 1);
        });
        for (let rowIndex = 2; rowIndex <= sheet.rowCount; rowIndex++) {
            const cell = sheet.getRow(rowIndex).getCell(duplicateColumn);
            if ((counts.get(String(cell.value || "")) || 0) > 1) {
                cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFFFF2CC" } };
                cell.font = { color: { argb: "FF7F6000" }, bold: true };
            }
        }
    }

    const statusColumn = headers.indexOf(statusHeader) + 1;
    for (let rowIndex = 2; statusColumn && rowIndex <= sheet.rowCount; rowIndex++) {
        const cell = sheet.getRow(rowIndex).getCell(statusColumn);
        const status = String(cell.value || "").toLowerCase();
        if (status === "completed") {
            cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFD9EAD3" } };
            cell.font = { color: { argb: "FF274E13" }, bold: true };
        } else if (status === "voided" || status === "refunded") {
            cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFF4CCCC" } };
            cell.font = { color: { argb: "FF990000" }, bold: true };
        }
    }
    return sheet;
}

function salesExportRangeLabel() {
    if (activeSalesRange === "all") return "All available order history";
    const selected = activeSalesFilters[activeSalesRange] || [];
    return selected.length
        ? `${activeSalesRange}: ${selected.join(", ")}`
        : `${activeSalesRange}: recent ${({ day: 7, week: 28, month: 90 })[activeSalesRange] || 7} days`;
}

async function exportSalesExcel() {
    const button = document.getElementById("exportCsvBtn");
    if (!window.ExcelJS) {
        showToast("Excel export is unavailable. Check the internet connection and try again.", "error");
        return;
    }
    if (button) button.disabled = true;
    showToast("Preparing Excel workbook…", "info");
    try {
        const allOrders = await fetchSalesExportOrders();
        const orders = filterSalesExportOrders(allOrders).sort((a, b) => new Date(b.date) - new Date(a.date));
        if (!orders.length) {
            showToast("No orders found for this export range.", "info");
            return;
        }

        const transactionHeaders = [
            "Order ID", "Date/Time", "Cashier", "Customer", "Mode", "Payment", "Payment Reference",
            "Status", "Subtotal", "Discount Type", "Discount IDs", "Customer Name(s)", "Discount Amount",
            "VAT Rate", "VATable Sales", "VAT Amount", "VAT-Exempt Sales", "Less VAT", "Order Total",
            "Completed Sales", "Voided Amount", "Refunded Amount", "Tendered", "Change", "Voided By",
            "Voided At", "Void Reason", "Refunded By", "Refunded At"
        ];
        const itemHeaders = [
            "Order ID", "Date/Time", "Cashier", "Mode", "Payment", "Payment Reference", "Status",
            "Item", "Quantity", "Unit Price", "Original Line Total"
        ];
        const itemRows = [];
        const transactionRows = orders.map(order => {
            const status = String(order.status || "Completed");
            const total = Number(order.total || 0);
            const payment = exportPaymentMethod(order);
            const orderId = String(order.receiptId || "");
            const date = excelDate(order.date);
            (order.items || []).forEach(item => {
                const quantity = Number(item.quantity || 0);
                const unitPrice = Number(item.price || 0);
                itemRows.push([
                    orderId, date, String(order.cashier || ""), String(order.mode || ""), payment,
                    String(order.referenceNo || ""), status, String(item.name || ""), quantity,
                    unitPrice, quantity * unitPrice
                ]);
            });
            return [
                orderId, date, String(order.cashier || ""), String(order.customer || ""),
                String(order.mode || ""), payment, String(order.referenceNo || ""), status,
                Number(order.subtotal ?? total), String(order.discountType || ""),
                getAdminDiscountIds(order).join(", "), getAdminDiscountNames(order).join(", "),
                Number(order.discountAmount || 0), Number(order.vatRate || 0) / 100,
                Number(order.vatableSales || 0), Number(order.vatAmount || 0),
                Number(order.vatExemptSales || 0), Number(order.lessVat || 0),
                total, status === "Completed" ? total : 0,
                status === "Voided" ? total : 0, status === "Refunded" ? total : 0,
                Number(order.tendered || 0), Number(order.change || 0), String(order.voidedBy || ""),
                excelDate(order.voidedAt), String(order.voidReason || ""), String(order.refundedBy || ""),
                excelDate(order.refundedAt)
            ];
        });

        const workbook = new ExcelJS.Workbook();
        workbook.creator = "Season 3 POS";
        workbook.created = new Date();
        const transactions = addExportTable(workbook, "Transactions", transactionHeaders, transactionRows, "Payment", "", "Status");
        const items = addExportTable(workbook, "Sales Items", itemHeaders, itemRows, "Payment", "Order ID", "Status");
        [transactions, items].forEach(sheet => {
            sheet.columns.forEach((column, index) => {
                const header = sheet.getRow(1).getCell(index + 1).value;
                if (["Date/Time", "Voided At", "Refunded At"].includes(header)) {
                    column.width = 24;
                    column.numFmt = "yyyy-mm-dd hh:mm";
                }
                if (header === "VAT Rate") {
                    column.width = 14;
                    column.numFmt = "0.00%";
                }
                if (["Subtotal", "Discount Amount", "VATable Sales", "VAT Amount", "VAT-Exempt Sales", "Less VAT", "Order Total", "Completed Sales", "Voided Amount", "Refunded Amount", "Tendered", "Change", "Unit Price", "Original Line Total"].includes(header)) {
                    column.width = 22;
                    column.numFmt = "#,##0.00;[Red](#,##0.00);-";
                }
                if (["Order ID", "Payment Reference"].includes(header)) column.numFmt = "@";
                if (header === "Item") {
                    column.width = 36;
                    sheet.getColumn(index + 1).alignment = { vertical: "top", wrapText: true };
                }
            });
        });

        const dateBounds = orders.reduce((bounds, order) => {
            const time = new Date(order.date).getTime();
            if (!Number.isFinite(time)) return bounds;
            bounds.min = Math.min(bounds.min, time);
            bounds.max = Math.max(bounds.max, time);
            return bounds;
        }, { min: Infinity, max: -Infinity });
        const info = workbook.addWorksheet("Export Info");
        info.addRows([
            ["Export Field", "Value"],
            ["Generated", new Date()],
            ["Selected Range", salesExportRangeLabel()],
            ["Transactions", orders.length],
            ["Item Rows", itemRows.length],
            ["Earliest Order", Number.isFinite(dateBounds.min) ? new Date(dateBounds.min) : ""],
            ["Latest Order", Number.isFinite(dateBounds.max) ? new Date(dateBounds.max) : ""]
        ]);
        info.columns = [{ width: 24 }, { width: 42 }];
        info.views = [{ state: "frozen", ySplit: 1 }];
        info.getRow(1).font = { bold: true, color: { argb: "FFFFFFFF" } };
        info.getRow(1).fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF34423A" } };
        [2, 6, 7].forEach(rowIndex => { info.getCell(`B${rowIndex}`).numFmt = "yyyy-mm-dd hh:mm"; });

        const dictionary = workbook.addWorksheet("Data Dictionary");
        dictionary.addRows([
            ["Sheet", "Field", "Meaning"],
            ["Transactions", "Completed Sales", "Order total for Completed orders; zero for Voided or Refunded orders."],
            ["Transactions", "Voided Amount / Refunded Amount", "Original order total grouped by reversal status; separate from completed sales."],
            ["Sales Items", "Original Line Total", "Quantity multiplied by unit price, before any order-level discount."],
            ["Sales Items", "Payment Reference", "Payment reference stored with the order; exported as text."],
            ["All", "Status", "Use this field to filter Completed, Voided, and Refunded records."],
            ["All", "Tax fields", "Not included; VAT treatment has not been confirmed for this business."]
        ]);
        dictionary.columns = [{ width: 22 }, { width: 30 }, { width: 90 }];
        dictionary.views = [{ state: "frozen", ySplit: 1 }];
        dictionary.getRow(1).font = { bold: true, color: { argb: "FFFFFFFF" } };
        dictionary.getRow(1).fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF34423A" } };

        const buffer = await workbook.xlsx.writeBuffer();
        const blob = new Blob([buffer], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" });
        const url = URL.createObjectURL(blob);
        const link = document.createElement("a");
        link.href = url;
        link.download = `season3-sales-${activeSalesRange}-${localDateStamp()}.xlsx`;
        document.body.appendChild(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        showToast(`Excel workbook exported: ${orders.length} transactions, ${itemRows.length} item rows.`, "success");
    } catch (error) {
        console.error("Sales Excel export failed:", error);
        showToast(error.message || "Could not create the Excel workbook.", "error");
    } finally {
        if (button) button.disabled = false;
    }
}

// ── Waste Food Panel (view + remove) ───────────────────────────────────────

function setupWasteFilters() {
    const dateEl = document.getElementById("wasteDate");
    if (dateEl) dateEl.addEventListener("change", () => {
        wastePage = 1;
        renderWasteTable();
    });
}

let wastePage = 1;

function filteredWaste() {
    const waste = latestWaste || [];
    const dateEl = document.getElementById("wasteDate");
    const selectedDate = dateEl && dateEl.value ? dateEl.value : "";
    return waste.filter(entry => {
        const d = new Date(entry.date);
        const stamp = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
        return !selectedDate || stamp === selectedDate;
    });
}

async function loadWasteData() {
    try {
        const response = await apiFetch("/api/waste");
        if (!response.ok) throw new Error("Failed to fetch waste");

        const waste = await response.json();
        latestWaste = Array.isArray(waste) ? waste : [];

        renderWasteTable();
        updateWasteStat();
        renderUpdates();
        renderNotifications();
    } catch (err) {
        console.error("❌ Waste load error:", err);
    }
}

function updateWasteStat() {
    updateDailyPerformance(latestOrders);
}

function renderWasteTopItems(filtered) {
    const el = document.getElementById("wasteTopItems");
    if (!el) return;
    if (!filtered.length) {
        el.innerHTML = "";
        return;
    }
    const byName = {};
    filtered.forEach(entry => {
        byName[entry.productName] = (byName[entry.productName] || 0) + Number(entry.totalCost || 0);
    });
    const top = Object.entries(byName).sort((a, b) => b[1] - a[1]).slice(0, 3);
    el.innerHTML = '<span class="waste-top-label"><i class="fas fa-fire"></i> Top wasted:</span> ' +
        top.map(([name, cost]) =>
            `<span class="waste-top-chip">${escapeHtml(name)} · ₱${cost.toFixed(2)}</span>`
        ).join(" ");
}

function renderWasteTable() {
    const tbody = document.getElementById("wasteTableBody");
    if (!tbody) return;

    const waste = filteredWaste();

    const totalEl = document.getElementById("wasteTotalCost");
    if (totalEl) {
        const total = waste.reduce((sum, entry) => sum + Number(entry.totalCost || 0), 0);
        totalEl.innerText = `Total Waste: ₱${total.toFixed(2)}`;
    }

    renderWasteTopItems(waste);

    if (!waste.length) {
        tbody.innerHTML = `
            <tr>
                <td colspan="11" style="text-align:center; color:#888; padding:22px;">
                    No food waste logged${latestWaste && latestWaste.length ? " in this date range" : ""}. Everything looks great!
                </td>
            </tr>`;
        renderAdminPagination("wastePagination", 1, 1, () => { });
        return;
    }

    const totalPages = Math.max(1, Math.ceil(waste.length / ADMIN_PAGE_SIZE));
    wastePage = Math.min(wastePage, totalPages);
    const visibleWaste = waste.slice((wastePage - 1) * ADMIN_PAGE_SIZE, wastePage * ADMIN_PAGE_SIZE);
    tbody.innerHTML = visibleWaste.map(entry => `
        <tr data-waste-id="${entry._id}">
            <td>${escapeHtml(entry.productName)}</td>
            <td>${escapeHtml(entry.cashier || "—")}</td>
            <td>${entry.quantity}</td>
            <td>₱${Number(entry.price || 0).toFixed(2)}</td>
            <td>₱${Number(entry.totalCost || 0).toFixed(2)}</td>
            <td>${escapeHtml(entry.reason || "Other")}</td>
            <td>${escapeHtml(entry.classification || "Spillage / Preparation Waste")}</td>
            <td>${escapeHtml(entry.stageDetected || "During Preparation")}</td>
            <td>${entry.supplierReturn ? "For Supplier Return/Replacement" : "—"}</td>
            <td>${new Date(entry.date).toLocaleString()}</td>
            <td>
                <button type="button" class="btn-pill resolve-btn" data-waste-id="${entry._id}">Remove</button>
            </td>
        </tr>
    `).join("");

    tbody.querySelectorAll(".resolve-btn").forEach(button => {
        button.addEventListener("click", async () => {
            const entryId = button.dataset.wasteId;
            const entry = (latestWaste || []).find(w => w._id === entryId);
            const confirmed = await showConfirmModal({
                title: "Remove waste entry?",
                message: entry
                    ? `"${entry.productName}" × ${entry.quantity} will be removed from the waste record. This cannot be undone.`
                    : "This waste entry will be permanently removed. This cannot be undone.",
                confirmLabel: "Remove",
                danger: true
            });
            if (!confirmed) return;
            await removeWasteEntry(entryId, button);
        });
    });
    renderAdminPagination("wastePagination", wastePage, totalPages, page => {
        wastePage = page;
        renderWasteTable();
    });
}

async function removeWasteEntry(entryId, button) {
    const row = button ? button.closest("tr") : null;
    const originalLabel = button ? button.textContent : "";
    if (button) {
        button.disabled = true;
        button.textContent = "Removing…";
    }
    if (row) row.classList.add("removing-row");
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 15000);
    try {
        const response = await apiFetch(`/api/waste/${entryId}`, { method: "DELETE", signal: controller.signal });
        if (!response.ok) throw new Error("Failed to delete waste entry");

        if (row) row.remove();
        showToast("Waste entry removed.", "success");
        await loadWasteData();
        loadLiveDashboardData();
    } catch (err) {
        if (row) row.classList.remove("removing-row");
        if (err.name === "AbortError") {
            showToast("The server took too long — refresh to check whether the entry was removed.", "error");
        } else {
            console.error("❌ Waste removal error:", err);
            showToast("Failed to remove the waste entry.", "error");
        }
    } finally {
        clearTimeout(timeoutId);
        if (button) {
            button.disabled = false;
            button.textContent = originalLabel;
        }
    }
}

function getAdminOrderTotalQuantity(order) {
    return (order.items || []).reduce(
        (total, item) => total + (Number(item.quantity) || 0),
        0
    );
}

function renderTransactionTable(orders) {
    const tbody = document.getElementById("transactionBody");
    if (!tbody) return;

    const search = String(transactionSearch || "").trim().toLowerCase();
    const statusFilter = document.getElementById("transactionColumnStatusFilter")?.value || "";
    const fromDate = document.getElementById("transactionDateFrom")?.value || "";
    const throughDate = document.getElementById("transactionDateTo")?.value || "";
    const localDateStamp = value => {
        const date = new Date(value);
        if (Number.isNaN(date.getTime())) return "";
        return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
    };
    const filtered = orders.filter(order => {
        const dateText = new Date(order.date).toLocaleString();
        const orderDate = localDateStamp(order.date);
        const values = {
            customer: order.customer,
            cashier: order.cashier,
            date: dateText,
            receiptId: order.receiptId,
            items: (order.items || []).map(item => item.name).join(", "),
            totalQuantity: getAdminOrderTotalQuantity(order),
            total: Number(order.total || 0).toFixed(2),
            paymentMethod: order.paymentMethod || "Cash",
            mode: order.mode || "Dine In",
            status: order.status || "Completed"
        };
        const matchesSearch = !search || [
            values.customer, values.receiptId, values.items
        ].join(" ").toLowerCase().includes(search);
        const matchesColumns = Object.entries(transactionFilters).every(([key, value]) =>
            !value || String(values[key] || "").toLowerCase().includes(value.toLowerCase())
        );
        const matchesStatus = !statusFilter || values.status === statusFilter;
        const matchesDate = (!fromDate || orderDate >= fromDate) && (!throughDate || orderDate <= throughDate);
        return matchesSearch && matchesColumns && matchesStatus && matchesDate;
    });

    const totalPages = Math.max(1, Math.ceil(filtered.length / ADMIN_PAGE_SIZE));
    transactionPage = Math.min(transactionPage, totalPages);
    const start = (transactionPage - 1) * ADMIN_PAGE_SIZE;
    const visible = filtered.slice(start, start + ADMIN_PAGE_SIZE);
    const countEl = document.getElementById("transactionCount");
    if (countEl) {
        countEl.textContent = search
            ? `${filtered.length} matching · page ${transactionPage} of ${totalPages}`
            : `${filtered.length} order${filtered.length === 1 ? "" : "s"} · page ${transactionPage} of ${totalPages}`;
    }

    if (!visible.length) {
        const hasFilters = search || Object.values(transactionFilters).some(Boolean) || statusFilter || fromDate || throughDate;
        tbody.innerHTML = `<tr><td colspan="11" class="tx-empty">${hasFilters
            ? "No transactions match the current filters."
            : "No transactions yet."
            }</td></tr>`;
        renderTransactionPagination(totalPages);
        return;
    }

    tbody.innerHTML = visible.map(order => {
        const isVoided = order.status === "Voided";
        const isRefunded = order.status === "Refunded";
        return `
        <tr class="${isVoided || isRefunded ? "voided-row" : ""}" data-order-id="${escapeHtml(order._id)}">
            <td>${escapeHtml(order.customer)}</td>
            <td>${escapeHtml(order.cashier || "—")}</td>
            <td>${new Date(order.date).toLocaleString()}</td>
            <td>${escapeHtml(order.receiptId)}${isVoided ? ' <span class="voided-badge">VOIDED</span>' : ""}${isRefunded ? ' <span class="refunded-badge">REFUNDED</span>' : ""}</td>
            <td>${escapeHtml((order.items || []).map(item => item.name).join(", "))}</td>
            <td>${getAdminOrderTotalQuantity(order)}</td>
            <td>₱${Number(order.total || 0).toFixed(2)}</td>
            <td>${escapeHtml(order.paymentMethod || "Cash")}</td>
            <td>${escapeHtml(order.mode || "Dine In")}</td>
            <td><span class="order-status-badge order-status-${String(order.status || "Completed").toLowerCase()}">${escapeHtml(order.status || "Completed")}</span></td>
            <td class="tx-action-cell">
                <button type="button" class="tx-action-btn" data-tx-action="print" aria-label="Print transaction ${escapeHtml(order.receiptId)}"><i class="fas fa-print"></i> Print</button>
                <button type="button" class="tx-action-btn" data-tx-action="view" aria-label="Preview receipt ${escapeHtml(order.receiptId)}"><i class="fas fa-eye"></i> View</button>
            </td>
        </tr>
    `;
    }).join("");
    renderTransactionPagination(totalPages);
}

// ── Recent Transactions search ─────────────────────────────────────────────
let transactionSearch = "";
const transactionFilters = {
    customer: "",
    cashier: "",
    date: "",
    receiptId: "",
    items: "",
    totalQuantity: "",
    total: "",
    paymentMethod: "",
    mode: ""
};

function setupTransactionSearch() {
    const input = document.getElementById("transactionSearch");
    setupReceiptPreviewDialog();
    const statusFilter = document.getElementById("transactionColumnStatusFilter");
    const fromDate = document.getElementById("transactionDateFrom");
    const throughDate = document.getElementById("transactionDateTo");
    [statusFilter, fromDate, throughDate].forEach(filter => {
        filter?.addEventListener("change", () => {
            transactionPage = 1;
            renderTransactionTable(latestOrders || []);
        });
    });
    document.querySelectorAll("[data-tx-filter]").forEach(filterInput => {
        const key = filterInput.dataset.txFilter;
        if (!(key in transactionFilters)) return;
        filterInput.value = "";
        transactionFilters[key] = "";
        filterInput.addEventListener("focus", () => {
            filterInput.readOnly = false;
        }, { once: true });
    });
    const tbody = document.getElementById("transactionBody");
    if (tbody) {
        tbody.addEventListener("click", event => {
            const button = event.target.closest("[data-tx-action]");
            if (!button) return;
            const row = button.closest("tr[data-order-id]");
            const order = (latestOrders || []).find(item => String(item._id) === row?.dataset.orderId);
            if (!order) return;
            if (button.dataset.txAction === "print") printTransaction(order);
            if (button.dataset.txAction === "view") showTransactionPreview(order);
        });
    }
    if (!input) return;
    input.addEventListener("input", () => {
        transactionSearch = input.value;
        transactionPage = 1;
        clearTimeout(setupTransactionSearch._t);
        setupTransactionSearch._t = setTimeout(() => renderTransactionTable(latestOrders || []), 150);
    });
    document.querySelectorAll("[data-tx-filter]").forEach(filterInput => {
        const key = filterInput.dataset.txFilter;
        if (!(key in transactionFilters)) return;
        filterInput.addEventListener("input", () => {
            transactionFilters[key] = filterInput.value.trim();
            transactionPage = 1;
            renderTransactionTable(latestOrders || []);
        });
    });
}

function renderTransactionPagination(totalPages) {
    renderAdminPagination("transactionPagination", transactionPage, totalPages, page => {
        transactionPage = page;
        renderTransactionTable(latestOrders || []);
    });
}

let previewingTransaction = null;

function setupReceiptPreviewDialog() {
    const dialog = document.getElementById("transactionReceiptPreview");
    const closeButtons = [
        document.getElementById("closeTransactionReceiptPreview"),
        document.getElementById("closeTransactionReceiptPreviewFooter")
    ];
    const printButton = document.getElementById("printPreviewTransaction");
    closeButtons.forEach(button => {
        if (button && dialog) button.addEventListener("click", () => dialog.close());
    });
    if (printButton) printButton.addEventListener("click", () => {
        if (previewingTransaction) printTransaction(previewingTransaction);
    });
    if (dialog) dialog.addEventListener("click", event => {
        if (event.target === dialog) dialog.close();
    });
}

function showTransactionPreview(order) {
    const dialog = document.getElementById("transactionReceiptPreview");
    const frame = document.getElementById("transactionReceiptFrame");
    if (!dialog || !frame) return;
    previewingTransaction = order;
    frame.srcdoc = buildTransactionReceiptDocument(order);
    dialog.showModal();
}

function getAdminDiscountIds(order) {
    return Array.isArray(order.discountIds)
        ? order.discountIds
        : String(order.discountId || "").split(",").map(value => value.trim()).filter(Boolean);
}

function getAdminDiscountNames(order) {
    return Array.isArray(order.discountCustomerNames)
        ? order.discountCustomerNames
        : String(order.discountName || "").split(",").map(value => value.trim()).filter(Boolean);
}

function adminReceiptBreakdownMarkup(order) {
    const hasTaxBreakdown = ["vatableSales", "vatAmount", "vatExemptSales", "lessVat", "vatRate"]
        .some(key => order[key] !== undefined);
    return `
        ${hasTaxBreakdown ? `
        <div><span>VATable Sales</span><strong>₱${Number(order.vatableSales || 0).toFixed(2)}</strong></div>
        <div><span>${Number(order.vatRate || 0)}% VAT Amount</span><strong>₱${Number(order.vatAmount || 0).toFixed(2)}</strong></div>
        <div><span>VAT-Exempt Sales</span><strong>₱${Number(order.vatExemptSales || 0).toFixed(2)}</strong></div>
        ${Number(order.lessVat || 0) > 0 ? `<div><span>Less: VAT</span><strong>−₱${Number(order.lessVat).toFixed(2)}</strong></div>` : ""}
        ` : ""}
        ${order.discountType ? `<div><span>Less: ${escapeHtml(order.discountType)}</span><strong>−₱${Number(order.discountAmount || 0).toFixed(2)}</strong></div>` : ""}
    `;
}

function adminReceiptBreakdownLines(order) {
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
        const ids = getAdminDiscountIds(order);
        const names = getAdminDiscountNames(order);
        if (ids.length) lines.push("ID NUMBER(S): " + ids.join(", "));
        if (names.length) lines.push("CUSTOMER NAME(S): " + names.join(", "));
        if (ids.length) lines.push("Signature over printed name");
    }
    return lines;
}

function printTransaction(order) {
    if (!order) return;
    const settings = getAdminPrintSettings();
    if (settings.mode === "bridge") {
        sendAdminReceiptToThermalBridge(order, settings);
        return;
    }

    const printWindow = window.open("", "_blank", "width=440,height=720");
    if (!printWindow) {
        showToast("Allow pop-ups to print this transaction.", "warning");
        return;
    }

    const stylesheetUrl = new URL("../CASHIER/pos.css", window.location.href).href;
    const logoUrl = new URL("../assets/logo.png", window.location.href).href;
    const items = sortAdminReceiptItems(order.items || []).map(item => `
        <div class="print-line"><span>${escapeHtml(item.name)} × ${Number(item.quantity || 0)}</span>
        <span>₱${(Number(item.price || 0) * Number(item.quantity || 0)).toFixed(2)}</span></div>
    `).join("");
    const receiptMarkup = `
        <div class="print-receipt${settings.width === "58" ? " thermal-58" : ""}">
            <div class="print-head">
                <img src="${logoUrl}" alt="logo">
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
                ${adminReceiptBreakdownMarkup(order)}
                <div><span>Total Quantity</span><strong>${getAdminOrderTotalQuantity(order)}</strong></div>
                <div><span>Total Amount Due</span><strong>₱${Number(order.total || 0).toFixed(2)}</strong></div>
                ${String(order.paymentMethod || "").toLowerCase().includes("cash") ? `
                <div><span>Tendered</span><strong>₱${Number(order.tendered ?? 0).toFixed(2)}</strong></div>
                <div><span>Change</span><strong>₱${Number(order.change ?? 0).toFixed(2)}</strong></div>` : ""}
            </div>
            ${getAdminDiscountIds(order).length ? `
            <div class="print-senior">
                <div>ID Number(s): ${escapeHtml(getAdminDiscountIds(order).join(", "))}</div>
                <div>Customer Name(s): ${escapeHtml(getAdminDiscountNames(order).join(", "))}</div>
                <div class="print-signature-line">Signature over printed name</div>
            </div>` : ""}
            <div class="print-foot">Thank you for your order!<br>Please come again.</div>
        </div>
        ${settings.kot === false ? "" : buildAdminKotHtml(order, settings)}`;
    const markup = `<!doctype html><html><head><meta charset="utf-8">
        <title>Receipt ${escapeHtml(order.receiptId || "")}</title>
        <link rel="stylesheet" href="${stylesheetUrl}">
        <style>@page{size:${settings.width === "58" ? "58mm" : "80mm"} auto;margin:0.5mm}</style>
        </head><body><div id="printReceiptHost">${receiptMarkup}</div>
        <script>window.addEventListener("load",()=>window.print(),{once:true});window.addEventListener("afterprint",()=>window.close(),{once:true});</script>
        </body></html>`;
    printWindow.document.open();
    printWindow.document.write(markup);
    printWindow.document.close();
}

function buildTransactionReceiptDocument(order) {
    const items = (order.items || []).map(item => `
        <tr>
            <td>${escapeHtml(item.name)}</td>
            <td>${Number(item.quantity || 0)}</td>
            <td>₱${Number(item.price || 0).toFixed(2)}</td>
            <td>₱${(Number(item.quantity || 0) * Number(item.price || 0)).toFixed(2)}</td>
        </tr>`).join("");
    return `<!doctype html><html><head><meta charset="utf-8"><title>Receipt ${escapeHtml(order.receiptId || "")}</title>
        <style>
            body{font:14px Arial,sans-serif;max-width:380px;margin:24px auto;color:#222}
            h1,p{text-align:center;margin:5px 0}h1{font-size:20px}
            table{width:100%;border-collapse:collapse;margin:18px 0}
            th,td{text-align:left;padding:6px 3px;border-bottom:1px solid #ddd}
            th{font-size:12px}.total{font-weight:bold;font-size:17px}
            .meta{margin-top:16px;line-height:1.55}.right{text-align:right}
        </style></head><body>
        <h1>Season 3 POS</h1><p>Transaction Receipt</p>
        <div class="meta">Receipt: ${escapeHtml(order.receiptId || "")}<br>
        Date: ${escapeHtml(new Date(order.date || Date.now()).toLocaleString())}<br>
        Customer: ${escapeHtml(order.customer || "Walk-in Customer")}<br>
        Cashier: ${escapeHtml(order.cashier || "—")}<br>
        Status: ${escapeHtml(order.status || "Completed")}</div>
        <table><thead><tr><th>Item</th><th>Qty</th><th>Price</th><th>Total</th></tr></thead><tbody>${items}</tbody></table>
        <p class="right">Total quantity: <strong>${getAdminOrderTotalQuantity(order)}</strong></p>
        <div class="right">${adminReceiptBreakdownMarkup(order)}</div>
        <p class="right total">Total Amount Due: ₱${Number(order.total || 0).toFixed(2)}</p>
        ${getAdminDiscountIds(order).length ? `<p>ID Number(s): ${escapeHtml(getAdminDiscountIds(order).join(", "))}<br>Customer Name(s): ${escapeHtml(getAdminDiscountNames(order).join(", "))}</p>` : ""}
        <p>Payment: ${escapeHtml(order.paymentMethod || "Cash")} · ${escapeHtml(order.mode || "Dine In")}</p>
        </body></html>`;
}

function getAdminPrintSettings() {
    const defaults = { mode: "dialog", width: "58", url: "http://127.0.0.1:8080", kot: true };
    try {
        return { ...defaults, ...JSON.parse(localStorage.getItem("posPrintSettings") || "{}") };
    } catch (err) {
        console.error("Could not read receipt printer settings:", err);
        return defaults;
    }
}

function buildAdminKotHtml(order, settings) {
    const barista = [];
    const kitchen = [];
    (order.items || []).forEach(item => {
        const station = String(item.preparationStation || item.station || item.productStation || "").trim();
        const category = String(item.preparationStation || item.station || item.productStation || item.category || item.productCategory || item.name || "").trim().toLowerCase();
        const resolvedStation = ["Barista", "Kitchen", "Counter"].includes(station)
            ? station
            : /coffee|frappe|tea|drink|beverage|juice|milk/.test(category) ? "Barista" : "Kitchen";
        (resolvedStation === "Barista" ? barista : kitchen).push(item);
    });
    const renderItems = entries => entries.map(item => `
        <div class="print-line kot-line"><span>${escapeHtml(item.name)}</span><strong>× ${Number(item.quantity || 0)}</strong></div>
    `).join("");
    return `
        <div class="print-cut-line">------ CUT HERE ------</div>
        <div class="print-receipt print-kot${settings.width === "58" ? " thermal-58" : ""}">
            <div class="kot-title">*** KITCHEN ORDER ***</div>
            <div class="print-meta">
                <div><span>Receipt</span><strong>${escapeHtml(order.receiptId || "")}</strong></div>
                <div><span>${escapeHtml(order.mode || "Dine In")}</span><strong>${escapeHtml(order.tableNo || "")}</strong></div>
                <div><span>Customer</span><strong>${escapeHtml(order.customer || "Walk-in Customer")}</strong></div>
                <div><span>Time</span><strong>${new Date(order.date || Date.now()).toLocaleTimeString()}</strong></div>
            </div>
            <div class="print-items kot-items">${renderItems(kitchen.length ? kitchen : order.items || []) || '<div class="print-line kot-line"><span>—</span><strong>× 0</strong></div>'}</div>
            ${barista.length ? `<div class="kot-title" style="margin-top:10px">*** BARISTA ORDER ***</div><div class="print-items kot-items">${renderItems(barista)}</div>` : ""}
            <div class="print-foot kot-foot">Make it fresh!</div>
        </div>`;
}

function sortAdminReceiptItems(items = []) {
    const grouped = new Map();
    const order = [];
    items.forEach(item => {
        const key = String(item && (item.category || item.productCategory || "")).trim().toLowerCase() || "uncategorized";
        if (!grouped.has(key)) {
            grouped.set(key, []);
            order.push(key);
        }
        grouped.get(key).push(item);
    });
    return order.flatMap(key => grouped.get(key));
}

async function sendAdminReceiptToThermalBridge(order, settings) {
    const url = String(settings.url || "").trim();
    if (!/^https?:\/\/.+/i.test(url)) {
        showToast("Set a valid receipt printer address in cashier printer settings.", "error");
        return;
    }
    const line = "--------------------------------";
    const items = sortAdminReceiptItems(order.items || []).map(item => {
        const name = String(item.name || "");
        const quantity = Number(item.quantity || 0);
        const amount = (Number(item.price || 0) * quantity).toFixed(2);
        const left = name.length > 22 ? name.slice(0, 21) + "." : name;
        const right = quantity + "x  P" + amount;
        return left + " ".repeat(Math.max(2, 30 - left.length - right.length)) + right;
    });
    const total = ["", line, ...adminReceiptBreakdownLines(order)];
    total.push("TOTAL QTY              " + getAdminOrderTotalQuantity(order));
    total.push("TOTAL AMOUNT DUE       P" + Number(order.total || 0).toFixed(2));
    if (String(order.paymentMethod || "").toLowerCase().includes("cash")) {
        total.push("Tendered               P" + Number(order.tendered ?? 0).toFixed(2));
        total.push("Change                 P" + Number(order.change ?? 0).toFixed(2));
    }
    total.push(line, "  Thank you! Please come again.", "");
    const text = [
        "   Season 3 Kitchen & Cafe",
        "740 Vitales St., Pasay City,",
        "Philippines, 1300",
        "Phone: 09563174336",
        "FB: Season 3 Kitchen & Cafe",
        "   " + new Date(order.date || Date.now()).toLocaleString(),
        line,
        "Receipt: " + (order.receiptId || ""),
        "Cashier: " + (order.cashier || ""),
        "Customer: " + (order.customer || "Walk-in Customer"),
        "Mode: " + (order.mode || "Dine In") + "  Payment: " + (order.paymentMethod || "Cash"),
        ...(order.paymentMethod === "G-Cash" && order.referenceNo ? ["Reference: " + order.referenceNo] : []),
        line,
        ...items,
        ...total
    ].join("\n") + "\x1D\x56\x40" + (settings.kot === false ? "" : "\n\x1D\x56\x40");
    try {
        const response = await fetch(url, { method: "POST", headers: { "Content-Type": "text/plain" }, body: text });
        if (!response.ok) throw new Error("Printer returned HTTP " + response.status);
        showToast("Receipt sent to printer.", "success");
    } catch (err) {
        console.error("Receipt printer request failed:", err);
        showToast("Could not reach the receipt printer. Check the printer app and try again.", "error");
    }
}

// Chart colors follow the active theme — Chart.js paints on canvas, so CSS
// dark-mode rules cannot touch it.
function getChartTheme() {
    const dark = document.body.classList.contains("dark");
    return {
        text: dark ? "#b09a80" : "#666",
        strong: dark ? "#e8dccb" : "#666",
        grid: dark ? "rgba(232, 220, 203, 0.12)" : "rgba(0, 0, 0, 0.08)",
        backdrop: "transparent"
    };
}

function filterOrdersByRange(orders, range = activeSalesRange) {
    if (!Array.isArray(orders) || !orders.length) return [];
    if (range === "all" || salesFilterMode === "all") {
        return orders.filter(order => order.status !== "Voided" && order.status !== "Refunded");
    }
    const selected = new Set(activeSalesFilters[range] || []);
    if (!selected.size) return orders.filter(order => order.status !== "Voided" && order.status !== "Refunded");

    return orders.filter(order => {
        if (order.status === "Voided" || order.status === "Refunded") return false;
        const date = new Date(order.date);
        if (Number.isNaN(date.getTime())) return false;
        if (range === "day") return selected.has(formatLocalDate(date));
        if (range === "month") return selected.has(formatLocalMonth(date));
        return selected.has(formatLocalWeek(date).key);
    });
}

function formatLocalDate(date) {
    const month = String(date.getMonth() + 1).padStart(2, "0");
    const day = String(date.getDate()).padStart(2, "0");
    return `${date.getFullYear()}-${month}-${day}`;
}

function formatLocalMonth(date) {
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`;
}

function formatLocalWeek(date) {
    const week = Math.floor((date.getDate() - 1) / 7) + 1;
    const start = new Date(date.getFullYear(), date.getMonth(), (week - 1) * 7 + 1);
    const end = new Date(start);
    end.setDate(start.getDate() + 6);
    const monthEnd = new Date(date.getFullYear(), date.getMonth() + 1, 0);
    if (end > monthEnd) end.setTime(monthEnd.getTime());
    return {
        key: `${start.getFullYear()}-${String(start.getMonth() + 1).padStart(2, "0")}-${week}`,
        week,
        start,
        end,
        month: start.toLocaleString("en-US", { month: "long" }),
        year: start.getFullYear()
    };
}

function setupSalesFilterOptions(orders) {
    if (salesFilterOptionsBuilt) return;
    const validOrders = (orders || []).filter(order => order.status !== "Voided" && order.status !== "Refunded" && !Number.isNaN(new Date(order.date).getTime()));
    salesFilterMode = "all";
    activeSalesRange = "all";
    const allButton = document.querySelector(".all-sales-filter");
    allButton?.classList.add("active");
    allButton?.setAttribute("aria-pressed", "true");
    const activeYear = new Date().getFullYear();
    const months = [];
    for (let month = 11; month >= 0; month -= 1) {
        months.push(formatLocalMonth(new Date(activeYear, month, 1)));
    }
    // Build every calendar day for every available month, not only days with
    // orders. This keeps zero-sales days selectable in the analytics filter.
    const dates = [];
    for (const month of months) {
        const [year, monthNumber] = month.split("-").map(Number);
        const daysInMonth = new Date(year, monthNumber, 0).getDate();
        for (let day = daysInMonth; day >= 1; day--) {
            dates.push(`${month}-${String(day).padStart(2, "0")}`);
        }
    }
    const weeks = new Map();
    for (const month of months) {
        const [year, monthNumber] = month.split("-").map(Number);
        const monthEnd = new Date(year, monthNumber, 0);
        for (let day = 1; day <= monthEnd.getDate(); day += 7) {
            const week = formatLocalWeek(new Date(year, monthNumber - 1, day));
            if (!weeks.has(week.key)) weeks.set(week.key, week);
        }
    }
    const optionSets = {
        day: dates.map(value => ({ value, label: new Date(`${value}T00:00:00`).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" }) })),
        week: [...weeks.values()].sort((a, b) => b.start - a.start).map(week => ({
            value: week.key,
            label: `Week ${week.week} · ${week.start.toLocaleDateString("en-US", { month: "short", day: "numeric" })}–${week.end.toLocaleDateString("en-US", { month: "short", day: "numeric" })}`
        })),
        month: months.map(value => ({ value, label: new Date(`${value}-01T00:00:00`).toLocaleDateString("en-US", { month: "long", year: "numeric" }) }))
    };
    Object.entries(optionSets).forEach(([type, options]) => {
        const menu = document.querySelector(`.filter-dropdown[data-filter="${type}"] .filter-dropdown-menu`);
        if (!menu) return;
        menu.innerHTML = options.map(option => `
            <label class="filter-option">
                <input type="checkbox" value="${option.value}" data-filter-type="${type}">
                <span class="filter-radio" aria-hidden="true"></span>
                <span>${option.label}</span>
            </label>
        `).join("");
        menu.querySelectorAll("input").forEach(input => {
            input.addEventListener("change", () => {
                salesFilterMode = type;
                activeSalesRange = type;
                Object.keys(activeSalesFilters).forEach(key => {
                    if (key !== type) activeSalesFilters[key] = [];
                });
                activeSalesFilters[type] = [...menu.querySelectorAll("input:checked")].map(item => item.value);
                document.querySelectorAll(".filter-dropdown").forEach(dropdown => {
                    if (dropdown.dataset.filter !== type) {
                        dropdown.querySelectorAll("input").forEach(item => { item.checked = false; });
                    }
                });
                Object.keys(activeSalesFilters).forEach(key => updateSalesFilterLabel(key));
                const allButton = document.querySelector(".all-sales-filter");
                allButton?.classList.remove("active");
                allButton?.setAttribute("aria-pressed", "false");
                renderSalesCharts(latestOrders, allProducts);
                renderUsageChart(latestOrders);
            });
        });
        document.querySelectorAll(".filter-dropdown-toggle").forEach(toggle => {
            if (toggle.dataset.bound === "true") return;
            toggle.dataset.bound = "true";
            toggle.addEventListener("click", event => {
                event.stopPropagation();
                const dropdown = toggle.closest(".filter-dropdown");
                document.querySelectorAll(".filter-dropdown.open").forEach(item => {
                    if (item !== dropdown) item.classList.remove("open");
                });
                dropdown?.classList.toggle("open");
                toggle.setAttribute("aria-expanded", String(dropdown?.classList.contains("open")));
            });
        });
        const allButton = document.querySelector(".all-sales-filter");
        if (allButton && allButton.dataset.bound !== "true") {
            allButton.dataset.bound = "true";
            allButton.addEventListener("click", () => {
                salesFilterMode = "all";
                activeSalesRange = "all";
                Object.keys(activeSalesFilters).forEach(key => {
                    activeSalesFilters[key] = [];
                    document.querySelectorAll(`.filter-dropdown[data-filter="${key}"] input`)
                        .forEach(input => { input.checked = false; });
                    updateSalesFilterLabel(key);
                });
                allButton.classList.add("active");
                allButton.setAttribute("aria-pressed", "true");
                renderSalesCharts(latestOrders, allProducts, "all");
                renderUsageChart(latestOrders, "all");
            });
        }
    });
    Object.keys(activeSalesFilters).forEach(key => {
        activeSalesFilters[key] = [];
        document.querySelectorAll(`.filter-dropdown[data-filter="${key}"] input`)
            .forEach(input => { input.checked = false; });
        updateSalesFilterLabel(key);
    });
    salesFilterOptionsBuilt = true;
}

function updateSalesFilterLabel(type) {
    const dropdown = document.querySelector(`.filter-dropdown[data-filter="${type}"]`);
    const toggle = dropdown?.querySelector(".filter-dropdown-toggle");
    if (!toggle) return;
    const count = activeSalesFilters[type].length;
    toggle.innerHTML = `${type[0].toUpperCase() + type.slice(1)}${count ? ` <span class="filter-selection-count">${count}</span>` : ""} <i class="fas fa-chevron-down"></i>`;
}

function formatPeso(value) {
    return `₱${Number(value || 0).toLocaleString("en-US", { minimumFractionDigits: 0, maximumFractionDigits: 2 })}`;
}

function renderSalesCharts(orders, products, range = activeSalesRange) {
    if (!window.Chart) return;

    const theme = getChartTheme();

    const salesCanvas = document.getElementById("salesLineChart");
    const radarCanvas = document.getElementById("itemsRadarChart");
    if (!salesCanvas || !radarCanvas) return;

    const filteredOrders = filterOrdersByRange(orders, range);

    const dailyTotals = filteredOrders.reduce((acc, order) => {
        if (!isCompletedOrder(order)) return acc;
        const day = new Date(order.date).toLocaleDateString();
        acc[day] = (acc[day] || 0) + Number(order.total || 0);
        return acc;
    }, {});

    const allDays = Object.keys(dailyTotals);
    const rangeLimit = { day: 7, week: 28, month: 90, all: Infinity }[range] || 7;
    const lineLabels = allDays.slice(-rangeLimit);
    const lineData = lineLabels.map(label => dailyTotals[label]);

    if (salesLineChart) salesLineChart.destroy();

    salesLineChart = new Chart(salesCanvas, {
        type: "line",
        data: {
            labels: lineLabels,
            datasets: [{
                label: "Sales (₱)",
                data: lineData,
                borderColor: "#4e73df",
                backgroundColor: "rgba(78,115,223,0.1)",
                fill: true,
                tension: 0.4
            }]
        },
        options: {
            responsive: true,
            maintainAspectRatio: false,
            plugins: { legend: { display: false } },
            scales: {
                x: { ticks: { color: theme.text }, grid: { color: theme.grid } },
                y: {
                    beginAtZero: true,
                    ticks: {
                        color: theme.text,
                        callback: value => formatPeso(value)
                    },
                    grid: { color: theme.grid }
                }
            }
        }
    });

    const categoryByProductId = new Map();
    const categoryByProductName = new Map();
    const productNamesById = new Map();
    (products || []).forEach(product => {
        const category = String(product.category || "Unknown").trim();
        categoryByProductId.set(String(product._id || ""), category);
        categoryByProductName.set(String(product.name || "").trim().toLowerCase(), category);
        productNamesById.set(String(product._id || ""), product.name);
    });

    const itemCounts = new Map();
    const activeCategoryKey = String(activeRadarCategory || "").trim().toLowerCase();
    filteredOrders.forEach(order => {
        if (!isCompletedOrder(order)) return;
        (order.items || []).forEach(item => {
            const productId = String(item.productId || item._id || "");
            const category = categoryByProductId.get(productId)
                || categoryByProductName.get(String(item.name || "").trim().toLowerCase())
                || item.category
                || "Unknown";
            if (String(category).trim().toLowerCase() !== activeCategoryKey) return;
            const key = productId || `name:${String(item.name || "Unknown").trim().toLowerCase()}`;
            const current = itemCounts.get(key) || { name: "", quantity: 0 };
            current.name = productNamesById.get(productId) || item.name || "Unknown";
            current.quantity += Number(item.quantity || 0);
            itemCounts.set(key, current);
        });
    });

    const chartItems = [...itemCounts.values()].filter(item => item.quantity > 0)
        .sort((a, b) => b.quantity - a.quantity || a.name.localeCompare(b.name))
        .slice(0, 20);
    const emptyMessage = document.getElementById("itemsPerformanceEmpty");
    if (!chartItems.length) {
        if (itemsRadarChart) itemsRadarChart.destroy();
        itemsRadarChart = null;
        radarCanvas.classList.add("hidden");
        emptyMessage?.classList.remove("hidden");
        if (radarCanvas.parentElement) radarCanvas.parentElement.style.height = "220px";
        return;
    }
    radarCanvas.classList.remove("hidden");
    emptyMessage?.classList.add("hidden");
    const chartLabels = chartItems.map(item => item.name);
    const chartData = chartItems.map(item => item.quantity);
    if (radarCanvas.parentElement) {
        radarCanvas.parentElement.style.height = `${Math.max(280, Math.min(chartLabels.length * 34, 620))}px`;
    }

    if (itemsRadarChart) itemsRadarChart.destroy();

    itemsRadarChart = new Chart(radarCanvas, {
        type: "bar",
        data: {
            labels: chartLabels,
            datasets: [{
                label: "Quantity sold",
                data: chartData,
                backgroundColor: "#a67c52",
                borderRadius: 6,
                maxBarThickness: 24,
                categoryPercentage: 0.78,
                barPercentage: 0.82
            }]
        },
        options: {
            indexAxis: "y",
            responsive: true,
            maintainAspectRatio: false,
            plugins: { legend: { display: false } },
            scales: {
                x: { beginAtZero: true, ticks: { precision: 0, color: theme.text }, grid: { color: theme.grid } },
                y: { ticks: { autoSkip: false, color: theme.text, padding: 10 }, grid: { color: theme.grid } }
            }
        }
    });
}

// ── Orders & Revenue bar chart (usage analytics) ──────────────────────────

function renderUsageChart(orders, range = activeSalesRange) {
    if (!window.Chart) return;

    const theme = getChartTheme();

    const usageCanvas = document.getElementById("usageBarChart");
    if (!usageCanvas) return;
    const filteredOrders = filterOrdersByRange(orders, range);

    const dailyRevenue = {};
    const dailyCount = {};
    filteredOrders.forEach(order => {
        if (order.status === "Voided" || order.status === "Refunded") return;
        const key = new Date(order.date).toLocaleDateString();
        dailyRevenue[key] = (dailyRevenue[key] || 0) + Number(order.total || 0);
        dailyCount[key] = (dailyCount[key] || 0) + 1;
    });

    const rangeLimit = { day: 7, week: 28, month: 90, all: Infinity }[range] || 7;
    let labels = [];
    let revenueByLabel = [];
    let countByLabel = [];

    if (range === "all") {
        const monthlyRevenue = {};
        const monthlyCount = {};
        filteredOrders.forEach(order => {
            if (order.status === "Voided" || order.status === "Refunded") return;
            const key = new Date(order.date).toLocaleDateString("en-US", { month: "short", year: "numeric" });
            monthlyRevenue[key] = (monthlyRevenue[key] || 0) + Number(order.total || 0);
            monthlyCount[key] = (monthlyCount[key] || 0) + 1;
        });
        labels = Object.keys(monthlyRevenue).sort((a, b) => new Date(a) - new Date(b));
        revenueByLabel = labels.map(label => monthlyRevenue[label]);
        countByLabel = labels.map(label => monthlyCount[label]);
    } else {
        for (let i = rangeLimit - 1; i >= 0; i--) {
            const label = new Date(Date.now() - i * 24 * 60 * 60 * 1000).toLocaleDateString();
            labels.push(label);
            revenueByLabel.push(dailyRevenue[label] || 0);
            countByLabel.push(dailyCount[label] || 0);
        }
    }

    if (usageBarChart) usageBarChart.destroy();

    usageBarChart = new Chart(usageCanvas, {
        type: "bar",
        data: {
            labels,
            datasets: [{
                type: "bar",
                label: "Revenue",
                data: revenueByLabel,
                backgroundColor: "#4e73df",
                yAxisID: "y",
                maxBarThickness: 56,
                barPercentage: 0.55,
                categoryPercentage: 0.65
            }, {
                type: "line",
                label: "Orders",
                data: countByLabel,
                borderColor: "#e74a3b",
                backgroundColor: "rgba(231,74,59,0.1)",
                fill: true,
                tension: 0.3,
                yAxisID: "y1"
            }]
        },
        options: {
            responsive: true,
            maintainAspectRatio: false,
            interaction: { mode: "index", intersect: false },
            scales: {
                x: { ticks: { color: theme.text }, grid: { color: theme.grid } },
                y: {
                    beginAtZero: true,
                    title: { display: true, text: "Revenue (₱)" },
                    ticks: {
                        color: theme.text,
                        callback: value => formatPeso(value)
                    },
                    grid: { color: theme.grid }
                },
                y1: {
                    beginAtZero: true,
                    position: "right",
                    grid: { drawOnChartArea: false },
                    title: { display: true, text: "Orders" },
                    ticks: { color: theme.text }
                }
            },
            plugins: { legend: { position: "top", labels: { color: theme.text } } }
        }
    });
}

// ── Category filter pills (Items Performance radar) ────────────────────────

async function setupCategoryPills() {
    const container = document.querySelector(".category-pills");
    if (!container) return;

    if (!salesMenuCategoriesLoaded) {
        try {
            const response = await apiFetch("/api/reference/categories?scope=Menu");
            if (!response.ok) throw new Error("Could not load active menu categories.");
            const payload = await response.json();
            salesMenuCategories = (Array.isArray(payload) ? payload : [])
                .filter(category => category.status === "Active")
                .map(category => String(category.name || "").trim())
                .filter(Boolean);
            salesMenuCategoriesLoaded = true;
        } catch (err) {
            console.error("Sales category filters could not load active references:", err);
            salesMenuCategories = [];
        }
    }
    const categories = salesMenuCategories.length
        ? salesMenuCategories
        : [...new Set((allProducts || []).map(product => String(product.category || "").trim()).filter(Boolean))];
    if (!activeRadarCategory || !categories.includes(activeRadarCategory)) {
        activeRadarCategory = categories[0] || "";
    }
    const key = categories.join("|");
    if (builtPillCategories === key) {
        container.querySelectorAll(".pill").forEach(pill =>
            pill.classList.toggle("active", pill.dataset.category === activeRadarCategory));
        return;
    }
    builtPillCategories = key;

    container.innerHTML = categories.map(category => `
        <button type="button" class="pill${category === activeRadarCategory ? " active" : ""}"
            data-category="${escapeHtml(category)}">${escapeHtml(category)}</button>
    `).join("");

    container.querySelectorAll(".pill").forEach(pill => {
        pill.addEventListener("click", () => {
            container.querySelectorAll(".pill").forEach(p => p.classList.remove("active"));
            pill.classList.add("active");
            activeRadarCategory = pill.dataset.category;
            renderSalesCharts(latestOrders, allProducts);
        });
    });

    const salesRoot = document.getElementById("sales-view");
    if (salesRoot && salesRoot.dataset.itemsPerformanceBound !== "true") {
        salesRoot.dataset.itemsPerformanceBound = "true";
        salesRoot.addEventListener("admin:subtab-change", event => {
            if (event.detail?.view !== "items") return;
            void setupCategoryPills().then(() => {
                renderSalesCharts(latestOrders, allProducts);
                requestAnimationFrame(() => itemsRadarChart?.resize());
            });
        });
    }
}

// ── Sales Range Filter Tabs (Day / Week / Month / All) ─────────────────────
function setupSalesFilterTabs() {
    const monthNames = [
        "January", "February", "March", "April", "May", "June",
        "July", "August", "September", "October", "November", "December"
    ];
    const currentYear = new Date().getFullYear();

    const setupDropdownSet = (prefix, filters, refresh) => {
        const month = document.getElementById(`${prefix}MonthFilter`);
        const day = document.getElementById(`${prefix}DayFilter`);
        const year = document.getElementById(`${prefix}YearFilter`);
        if (!month || !day || !year) return;

        // 1. Static Months List
        month.innerHTML = '<option value="">All months</option>' +
            monthNames.map((name, index) => `<option value="${index + 1}">${name}</option>`).join("");

        // 2. Static Years List
        year.innerHTML = '<option value="">All years</option>' +
            Array.from({ length: 6 }, (_, index) => currentYear - index)
                .map(val => `<option value="${val}">${val}</option>`).join("");

        // 3. Static Days List (1 to 31)
        const populateDays = () => {
            const selectedMonth = Number(month.value);
            const selectedYear = Number(year.value) || currentYear;
            const maxDays = selectedMonth ? new Date(selectedYear, selectedMonth, 0).getDate() : 31;

            const currentSelectedDay = Number(day.value);
            let dayOptions = '<option value="">All days</option>';
            for (let d = 1; d <= maxDays; d++) {
                dayOptions += `<option value="${d}">${d}</option>`;
            }
            day.innerHTML = dayOptions;

            if (currentSelectedDay && currentSelectedDay <= maxDays) {
                day.value = String(currentSelectedDay);
                filters.day = String(currentSelectedDay);
            } else {
                day.value = "";
                filters.day = "";
            }
        };

        month.value = filters.months ? filters.months[0] || "" : (filters.month || "");
        year.value = filters.years ? filters.years[0] || "" : (filters.year || "");
        populateDays();
        day.value = filters.days ? filters.days[0] || "" : (filters.day || "");

        month.addEventListener("change", () => {
            filters.month = month.value;
            filters.months = month.value ? [month.value] : [];
            populateDays();
            refresh();
        });

        year.addEventListener("change", () => {
            filters.year = year.value;
            filters.years = year.value ? [year.value] : [];
            populateDays();
            refresh();
        });

        day.addEventListener("change", () => {
            filters.day = day.value;
            filters.days = day.value ? [day.value] : [];
            refresh();
        });
    };

    setupDropdownSet("sales", activeSalesFilters, () => renderSalesCharts(latestOrders, allProducts, activeSalesFilters));
    // The legacy usage filter controls are no longer rendered in admin.html.
    // Do not evaluate the removed state object during bootstrap.
    if (typeof activeUsageFilters !== "undefined") {
        setupDropdownSet("usage", activeUsageFilters, () => renderUsageChart(latestOrders, activeUsageFilters));
    }
}

// ── Sales Calendar (month navigation + days with orders) ───────────────────

function setupCalendarControls() {
    const prevBtn = document.getElementById("prevMonthBtn");
    const nextBtn = document.getElementById("nextMonthBtn");
    const yearSelect = document.getElementById("yearSelect");

    if (!prevBtn || !nextBtn || !yearSelect) return;

    const currentYear = new Date().getFullYear();
    for (let year = currentYear - 3; year <= currentYear + 1; year++) {
        const option = document.createElement("option");
        option.value = year;
        option.textContent = year;
        if (year === currentYear) option.selected = true;
        yearSelect.appendChild(option);
    }

    prevBtn.addEventListener("click", () => {
        calendarViewDate.setMonth(calendarViewDate.getMonth() - 1);
        renderCalendar();
    });

    nextBtn.addEventListener("click", () => {
        calendarViewDate.setMonth(calendarViewDate.getMonth() + 1);
        renderCalendar();
    });

    yearSelect.addEventListener("change", () => {
        calendarViewDate.setFullYear(Number(yearSelect.value));
        renderCalendar();
    });

    renderCalendar();
}

function renderCalendar() {
    const monthDisplay = document.getElementById("monthDisplay");
    const yearSelect = document.getElementById("yearSelect");
    const calendarGrid = document.getElementById("calendarGrid");
    if (!monthDisplay || !yearSelect || !calendarGrid) return;

    const year = calendarViewDate.getFullYear();
    const month = calendarViewDate.getMonth();
    const today = new Date();

    monthDisplay.textContent = calendarViewDate.toLocaleDateString("en-US", { month: "long" });
    yearSelect.value = year;

    const firstDay = new Date(year, month, 1).getDay();
    const daysInMonth = new Date(year, month + 1, 0).getDate();

    const ordersByDay = (latestOrders || []).reduce((acc, order) => {
        const date = new Date(order.date);
        if (date.getFullYear() === year && date.getMonth() === month) {
            const day = date.getDate();
            acc[day] = (acc[day] || 0) + 1;
        }
        return acc;
    }, {});

    let html = "";
    for (let i = 0; i < firstDay; i++) html += `<span></span>`;

    for (let day = 1; day <= daysInMonth; day++) {
        const count = ordersByDay[day] || 0;
        const isToday = day === today.getDate()
            && month === today.getMonth()
            && year === today.getFullYear();
        html += `
            <div class="calendar-day${count ? " has-orders" : ""}${isToday ? " today" : ""}"
                 title="${count ? `${count} order(s)` : ""}">
                ${day}${count ? `<small>${count}</small>` : ""}
            </div>`;
    }

    calendarGrid.innerHTML = html;
}
