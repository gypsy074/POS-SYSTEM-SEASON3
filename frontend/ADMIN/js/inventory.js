/* ==========================================================================
   inventory.js — Stock & supply inventory module
   Handles: CRUD for inventory items, linking to MULTIPLE menu products
   (each sale of any linked item deducts stock), low-stock highlighting,
   search + category/status filters, and summary stat chips.
   ========================================================================== */

// ── Filter state ───────────────────────────────────────────────────────────

let inventorySearch = "";
let inventoryFilterCategory = "";
let inventoryFilterStatus = "";
let inventoryPage = 1;
let pendingInventoryNotificationId = "";
let inventoryAuditOnly = false;

function computeMenuStockStatus(mainStock, maxStock, unitsPerSale, lowStockThreshold) {
    const usableSupply = Number(mainStock || 0);
    const requestedPerSale = Number(unitsPerSale || 1);
    const perSale = Number(unitsPerSale) === 0
        ? 1
        : Math.max(1, Number.isFinite(requestedPerSale) ? requestedPerSale : 1);
    const effectiveMax = Math.max(usableSupply, Number(maxStock || 0), perSale);
    const saleableServings = Math.floor(usableSupply / perSale);
    const maxServings = Math.max(1, Math.floor(effectiveMax / perSale));
    const percentage = Math.min(100, Math.max(0, Math.round((saleableServings / maxServings) * 100)));
    const threshold = Number(lowStockThreshold || 0);
    const status = usableSupply <= 0 || saleableServings <= 0
        ? "Out of Stock"
        : usableSupply <= threshold
            ? "Low Stock"
            : "Fresh / In Stock";
    return { usableSupply, perSale, effectiveMax, saleableServings, maxServings, percentage, status };
}

function getInventoryMaxStock(item, usableSupply) {
    const storedMax = Number(item.maxStock);
    if (Number.isFinite(storedMax) && storedMax > 0) return storedMax;
    const threshold = Number(item.lowStockThreshold ?? item.reorderThreshold ?? item.minStock ?? 0);
    return Math.max(usableSupply, threshold * 4, 1);
}

function inventoryDateInputValue(date = new Date()) {
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

function inventoryQuantityText(value) {
    return Number(value || 0).toLocaleString("en-US", { maximumFractionDigits: 3 });
}

function updateInventoryPurchaseUnitHints() {
    const inventoryUnit = document.getElementById("invUnit")?.value || "pcs";
    const purchaseUnit = document.getElementById("invPurchaseUnitName")?.value.trim() || "unit";
    const purchaseUnitSize = Number(document.getElementById("invPurchaseUnitSize")?.value);
    const conversion = Number.isFinite(purchaseUnitSize) && purchaseUnitSize > 0
        ? `1 ${purchaseUnit} = ${inventoryQuantityText(purchaseUnitSize)} ${inventoryUnit}`
        : `Enter the ${inventoryUnit} amount in one ${purchaseUnit}`;
    const priceHint = document.getElementById("invPriceUnitHint");
    const sizeHint = document.getElementById("invPurchaseUnitSizeHint");
    if (priceHint) priceHint.textContent = `Price paid for one ${purchaseUnit}`;
    if (sizeHint) sizeHint.textContent = conversion;
}

function updateInventoryOpeningStockPreview() {
    const purchaseUnit = document.getElementById("invPurchaseUnitName")?.value.trim() || "unit";
    const purchaseUnitSize = Number(document.getElementById("invPurchaseUnitSize")?.value);
    const openingQuantity = Number(document.getElementById("invOpeningPackageQuantity")?.value || 0);
    const inventoryUnit = document.getElementById("invUnit")?.value || "pcs";
    const purchasePriceInput = document.getElementById("invPrice");
    const preview = document.getElementById("invOpeningStockPreview");
    if (!preview) return;
    if (!Number.isFinite(purchaseUnitSize) || purchaseUnitSize <= 0 || !Number.isFinite(openingQuantity)) {
        preview.textContent = "Enter a valid purchase quantity and package size to calculate opening stock.";
        updateInventoryCashierStockPreview();
        return;
    }
    const openingStock = openingQuantity * purchaseUnitSize;
    const calculations = [
        `Opening stock: ${inventoryQuantityText(openingQuantity)} ${purchaseUnit} × ${inventoryQuantityText(purchaseUnitSize)} ${inventoryUnit} = ${inventoryQuantityText(openingStock)} ${inventoryUnit}.`
    ];
    const purchasePrice = Number(purchasePriceInput?.value);
    if (purchasePriceInput?.value.trim() !== "" && Number.isFinite(purchasePrice) && purchasePrice >= 0) {
        calculations.push(`Cost per ${inventoryUnit}: ₱${(purchasePrice / purchaseUnitSize).toFixed(2)}.`);
        calculations.push(`Opening purchase value: ₱${(purchasePrice * openingQuantity).toFixed(2)}.`);
    }
    preview.textContent = calculations.join(" ");
    const maxInput = document.getElementById("invStock");
    if (!selectedInventoryId && openingStock > Number(maxInput?.value || 0) && maxInput) {
        maxInput.value = String(openingStock);
    }
    updateInventoryCashierStockPreview();
}

function updateInventoryCashierStockPreview() {
    const preview = document.getElementById("invCashierStockPreview");
    if (!preview) return;

    const productIds = getLinkedProductIds();
    if (!productIds.length) {
        preview.textContent = "Cashier availability: this standalone supply will not affect menu item stock until it is linked to a menu item.";
        return;
    }

    const purchaseUnitSize = Number(document.getElementById("invPurchaseUnitSize")?.value);
    const openingQuantity = Number(document.getElementById("invOpeningPackageQuantity")?.value || 0);
    const currentItem = selectedInventoryId
        ? (allInventory || []).find(item => item._id === selectedInventoryId)
        : null;
    const supplyStock = selectedInventoryId
        ? Number(currentItem?.stock || 0)
        : openingQuantity * purchaseUnitSize;
    const unitsInput = document.getElementById("invUnitsPerSale");
    const unitsPerSale = unitsInput && unitsInput.value !== "" ? Number(unitsInput.value) : 1;
    const maxStock = Number(document.getElementById("invStock")?.value || 0);
    const threshold = Number(document.getElementById("invThreshold")?.value || 0);

    if (!Number.isFinite(supplyStock) || supplyStock < 0
        || !Number.isFinite(unitsPerSale) || unitsPerSale < 0
        || !Number.isFinite(threshold) || threshold < 0) {
        preview.textContent = "Enter valid stock and Units per Sale values to preview cashier availability.";
        return;
    }

    const draftStatus = computeMenuStockStatus(supplyStock, maxStock, unitsPerSale, threshold);
    const lines = productIds.map(productId => {
        const otherStatuses = (allInventory || [])
            .filter(item => item._id !== selectedInventoryId)
            .filter(item => {
                const linkedIds = Array.isArray(item.menuProductIds) && item.menuProductIds.length
                    ? item.menuProductIds.map(String)
                    : item.menuProductId ? [String(item.menuProductId)] : [];
                return linkedIds.includes(productId);
            })
            .map(item => {
                const stock = Math.max(0, Number(item.stock) || 0);
                return computeMenuStockStatus(
                    stock,
                    getInventoryMaxStock(item, stock),
                    item.unitsPerSale,
                    item.lowStockThreshold ?? item.reorderThreshold ?? item.minStock
                );
            });
        const allStatuses = [...otherStatuses, draftStatus];
        const availableServings = Math.max(0, Math.min(...allStatuses.map(status => status.saleableServings)));
        const status = allStatuses.some(result => result.status === "Out of Stock")
            ? "Out of Stock"
            : allStatuses.some(result => result.status === "Low Stock")
                ? "Low Stock"
                : "Fresh / In Stock";
        const product = (allProducts || []).find(item => String(item._id) === productId);
        const productName = product?.name || "Menu item";
        const limitedByOtherSupply = otherStatuses.some(result => result.saleableServings < draftStatus.saleableServings);
        const limitText = limitedByOtherSupply
            ? "; limited by another linked supply"
            : "";
        return `${productName}: ${inventoryQuantityText(availableServings)} servings (${status}${limitText}).`;
    });

    const inventoryUnit = document.getElementById("invUnit")?.value || "units";
    const calculation = `This supply: ${inventoryQuantityText(draftStatus.usableSupply)} ${inventoryUnit} ÷ ${inventoryQuantityText(draftStatus.perSale)} ${inventoryUnit} per serving = ${inventoryQuantityText(draftStatus.saleableServings)} servings.`;
    preview.textContent = `Estimated cashier menu availability — ${lines.join(" | ")} ${calculation} Other linked supplies can reduce the final count.`;
}

function resetInventoryFilters() {
    inventorySearch = "";
    inventoryFilterCategory = "";
    inventoryFilterStatus = "";
    inventoryAuditOnly = false;

    const searchInput = document.getElementById("invSearch");
    const categorySelect = document.getElementById("invFilterCategory");
    const statusSelect = document.getElementById("invFilterStatus");
    const categoryLabel = document.querySelector("#invFilterCategoryDropdown .category-dropdown-value");
    if (searchInput) searchInput.value = "";
    if (categorySelect) categorySelect.value = "";
    if (statusSelect) statusSelect.value = "";
    if (categoryLabel) categoryLabel.textContent = "All Categories";
}

function prepareInventoryNotification(itemId) {
    pendingInventoryNotificationId = String(itemId);
    resetInventoryFilters();
    document.querySelector('#inventory-view .admin-subtab[data-subtab="items"]')?.click();
}

// ── Setup ──────────────────────────────────────────────────────────────────

function openInventoryModal(title) {
    const overlay = document.getElementById("inventoryModalOverlay");
    if (!overlay) return;
    if (title) {
        const titleEl = document.getElementById("invModalTitle");
        if (titleEl) titleEl.innerHTML = title;
    }
    overlay.classList.add("open");
}

function closeInventoryModal() {
    const overlay = document.getElementById("inventoryModalOverlay");
    if (overlay) overlay.classList.remove("open");
    document.querySelectorAll(".inv-row-selected").forEach(row => row.classList.remove("inv-row-selected"));
}

function setupInventoryTableSelection() {
    const inventoryTableBody = document.getElementById("inventoryTableBody");
    if (!inventoryTableBody) return;

    inventoryTableBody.addEventListener("click", event => {
        if (event.target.closest(".restock-btn")) return;
        const linkedToggle = event.target.closest("[data-linked-toggle]");
        if (linkedToggle) {
            event.stopPropagation();
            const badges = linkedToggle.closest(".inv-linked-badges");
            const expanded = badges.classList.toggle("expanded");
            linkedToggle.setAttribute("aria-expanded", String(expanded));
            linkedToggle.textContent = expanded ? "Show less" : `+${linkedToggle.dataset.linkedMore} more`;
            return;
        }
        const lossButton = event.target.closest(".loss-btn");
        if (lossButton) {
            event.stopPropagation();
            const item = allInventory.find(entry => entry._id === lossButton.dataset.lossId);
            if (item) openInventoryLossModal(item);
            return;
        }
        const row = event.target.closest("tr[data-inventory-id]");
        if (!row) return;

        const inventory = allInventory.find(item => item._id === row.dataset.inventoryId);
        if (inventory) {
            selectInventoryRow(inventory);
            openInventoryModal(`<i class="fas fa-edit"></i> Edit Supply Item: <em>${escapeHtml(inventory.productName)}</em>`);
        }
    });
}

function setupInventoryActionButtons() {
    const addInvBtn = document.getElementById("addInvBtn");
    const updateInvBtn = document.getElementById("updateInvBtn");
    const removeInvBtn = document.getElementById("removeInvBtn");
    const clearInvBtn = document.getElementById("clearInvBtn");

    if (addInvBtn) addInvBtn.addEventListener("click", addInventoryItem);
    if (updateInvBtn) updateInvBtn.addEventListener("click", updateInventoryItem);
    if (removeInvBtn) removeInvBtn.addEventListener("click", deleteInventoryItem);
    if (clearInvBtn) clearInvBtn.addEventListener("click", clearInventoryForm);
    if (typeof loadReferenceUnits === "function") {
        loadReferenceUnits().catch(err => {
            console.error("Inventory unit references could not be loaded:", err);
            showToast(`Could not load inventory units: ${err.message}`, "error");
        });
    }
    const inventoryModal = document.getElementById("inventoryModalOverlay");
    const refreshInventoryPreview = event => {
        const fieldId = event.target?.id;
        if (![
            "invUnit",
            "invPurchaseUnitName",
            "invPurchaseUnitSize",
            "invOpeningPackageQuantity",
            "invPrice",
            "invStock",
            "invThreshold",
            "invUnitsPerSale"
        ].includes(fieldId)) return;
        if (fieldId === "invUnit" || fieldId === "invPurchaseUnitName" || fieldId === "invPurchaseUnitSize") {
            updateInventoryPurchaseUnitHints();
        }
        updateInventoryOpeningStockPreview();
    };
    inventoryModal?.addEventListener("input", refreshInventoryPreview);
    inventoryModal?.addEventListener("change", refreshInventoryPreview);
    updateInventoryPurchaseUnitHints();
    updateInventoryOpeningStockPreview();
    const itemTypeInput = document.getElementById("invItemType");
    if (itemTypeInput) itemTypeInput.addEventListener("change", updateInventoryRotationRule);
    updateInventoryRotationRule();

    const openAddBtn = document.getElementById("openAddInvModalBtn");
    if (openAddBtn) {
        openAddBtn.addEventListener("click", () => {
            clearInventoryForm();
            openInventoryModal('<i class="fas fa-boxes-stacked"></i> Add Supply Item');
        });
    }

    const closeBtn = document.getElementById("closeInvModalBtn");
    if (closeBtn) closeBtn.addEventListener("click", closeInventoryModal);

    const cancelBtn = document.getElementById("cancelInvModalBtn");
    if (cancelBtn) cancelBtn.addEventListener("click", closeInventoryModal);

    const overlay = document.getElementById("inventoryModalOverlay");
    if (overlay) {
        overlay.addEventListener("click", event => {
            if (event.target === overlay) closeInventoryModal();
        });
    }

    document.addEventListener("keydown", event => {
        if (event.key === "Escape") {
            const invOverlay = document.getElementById("inventoryModalOverlay");
            if (invOverlay && invOverlay.classList.contains("open")) closeInventoryModal();
        }
    });

    updateInventoryButtonStates(false);
}

function openInventoryLossModal(initialItem) {
    document.querySelectorAll(".inventory-loss-overlay").forEach(overlay => overlay.remove());
    const overlay = document.createElement("div");
    overlay.className = "confirm-modal-overlay restock-modal-overlay inventory-loss-overlay";
    const itemOptions = allInventory.map(item =>
        `<option value="${escapeHtml(item._id)}"${item._id === initialItem._id ? " selected" : ""}>${escapeHtml(item.productName)}</option>`
    ).join("");
    overlay.innerHTML = `
        <section class="confirm-modal inventory-loss-modal" role="dialog" aria-modal="true" aria-labelledby="inventoryLossTitle">
            <div class="confirm-modal-icon"><i class="fas fa-triangle-exclamation"></i></div>
            <h3 class="confirm-modal-title" id="inventoryLossTitle">Report Loss / Adjust Stock</h3>
            <label class="restock-field-label" for="lossItemSelect">Inventory item</label>
            <select class="restock-field" id="lossItemSelect">${itemOptions}</select>
            <label class="restock-field-label" for="lossBatchSelect">Batch</label>
            <select class="restock-field" id="lossBatchSelect"></select>
            <label class="restock-field-label" for="lossQuantity">Quantity affected</label>
            <input type="number" class="restock-field" id="lossQuantity" min="1" max="999" step="1" value="1" inputmode="numeric">
            <label class="restock-field-label" for="lossClassification">Condition status</label>
            <select class="restock-field" id="lossClassification">
                <option value="Expired">Expired</option>
                <option value="Spoiled / Contaminated">Spoiled / Contaminated</option>
                <option value="Defective / Damaged on Delivery">Defective / Damaged on Delivery</option>
                <option value="Spillage / Preparation Waste">Spillage / Preparation Waste</option>
            </select>
            <label class="restock-field-label" for="lossStage">Stage detected</label>
            <select class="restock-field" id="lossStage">
                <option value="In Storage">In Storage</option>
                <option value="Upon Delivery">Upon Delivery</option>
            </select>
            <div class="inventory-loss-cost">Calculated loss: <strong id="lossValuePreview">₱0.00</strong></div>
            <label class="restock-field-label" for="lossRemarks">Remarks (optional)</label>
            <input type="text" class="restock-field" id="lossRemarks" maxlength="300">
            <div class="confirm-modal-actions">
                <button type="button" class="confirm-btn confirm-btn-cancel" id="lossCancelBtn">Cancel</button>
                <button type="button" class="confirm-btn confirm-btn-primary" id="lossSubmitBtn">Record loss</button>
            </div>
        </section>`;
    document.body.appendChild(overlay);

    const itemSelect = overlay.querySelector("#lossItemSelect");
    const batchSelect = overlay.querySelector("#lossBatchSelect");
    const quantityInput = overlay.querySelector("#lossQuantity");
    const classificationSelect = overlay.querySelector("#lossClassification");
    const preview = overlay.querySelector("#lossValuePreview");
    const getSelectedItem = () => allInventory.find(item => item._id === itemSelect.value);
    const isExpiredBatch = batch => batch.expirationDate && new Date(batch.expirationDate) < new Date(new Date().setHours(0, 0, 0, 0));
    const sortBatchesByRotation = (a, b) => {
        if (getSelectedItem()?.itemType === "Non-Perishable") {
            return new Date(a.purchaseDate || 0) - new Date(b.purchaseDate || 0);
        }
        if (!a.expirationDate && !b.expirationDate) return new Date(a.purchaseDate) - new Date(b.purchaseDate);
        if (!a.expirationDate) return 1;
        if (!b.expirationDate) return -1;
        return new Date(a.expirationDate) - new Date(b.expirationDate);
    };

    const renderBatchOptions = () => {
        const item = getSelectedItem();
        const expiredOnly = classificationSelect.value === "Expired";
        const batches = (item?.batches || []).filter(batch => batch.classification === "Good / Usable Stock"
            && Number(batch.remainingQuantity) > 0 &&
            (expiredOnly ? isExpiredBatch(batch) : !isExpiredBatch(batch))).sort(sortBatchesByRotation);
        const rotation = item?.itemType === "Non-Perishable" ? "FIFO" : "FEFO";
        batchSelect.innerHTML = `<option value="">Auto-select ${rotation}</option>` + batches.map(batch => {
            const expiry = batch.expirationDate ? new Date(batch.expirationDate).toLocaleDateString() : "No expiry";
            return `<option value="${escapeHtml(batch._id)}">${escapeHtml(expiry)} · ${Number(batch.remainingQuantity)} available · ₱${Number(batch.unitCost || 0).toFixed(2)}/unit</option>`;
        }).join("");
        updateLossPreview();
    };

    const updateLossPreview = () => {
        const item = getSelectedItem();
        const selected = (item?.batches || []).find(batch => batch._id === batchSelect.value);
        const candidates = selected ? [selected] : (item?.batches || []).filter(batch =>
            batch.classification === "Good / Usable Stock" && Number(batch.remainingQuantity) > 0
                && (classificationSelect.value === "Expired" ? isExpiredBatch(batch) : !isExpiredBatch(batch))
        ).sort(sortBatchesByRotation);
        const quantity = Math.max(0, Number(quantityInput.value) || 0);
        let remaining = quantity;
        let estimatedLoss = 0;
        candidates.forEach(batch => {
            if (remaining <= 0) return;
            const taken = Math.min(remaining, Number(batch.remainingQuantity || 0));
            estimatedLoss += taken * Number(batch.unitCost || 0);
            remaining -= taken;
        });
        if (!candidates.length) estimatedLoss = quantity * Number(item?.price || 0);
        preview.textContent = `₱${estimatedLoss.toFixed(2)}`;
    };

    itemSelect.addEventListener("change", renderBatchOptions);
    classificationSelect.addEventListener("change", renderBatchOptions);
    batchSelect.addEventListener("change", updateLossPreview);
    quantityInput.addEventListener("input", () => {
        const whole = String(quantityInput.value || "").split(/[.,]/, 1)[0].replace(/\D/g, "");
        if (whole) quantityInput.value = String(Math.min(999, Number(whole)));
        updateLossPreview();
    });
    renderBatchOptions();

    const close = () => {
        overlay.remove();
        document.removeEventListener("keydown", onKey);
    };
    overlay.querySelector("#lossCancelBtn").addEventListener("click", close);
    overlay.addEventListener("click", event => {
        if (event.target === overlay) close();
    });
    const onKey = event => {
        if (event.key === "Escape") {
            close();
            document.removeEventListener("keydown", onKey);
        }
    };
    document.addEventListener("keydown", onKey);
    overlay.querySelector("#lossSubmitBtn").addEventListener("click", async () => {
        const quantity = Number(quantityInput.value);
        if (!Number.isInteger(quantity) || quantity < 1 || quantity > 999) {
            showToast("Enter a whole-number quantity from 1 to 999.", "warning");
            quantityInput.focus();
            return;
        }
        const item = getSelectedItem();
        const payload = {
            quantity,
            classification: classificationSelect.value,
            stageDetected: overlay.querySelector("#lossStage").value,
            remarks: overlay.querySelector("#lossRemarks").value.trim()
        };
        if (batchSelect.value) payload.batchId = batchSelect.value;
        try {
            const response = await apiFetch(`/api/inventory/${item._id}/loss`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(payload)
            });
            const result = await response.json().catch(() => null);
            if (!response.ok) throw new Error(result?.error || "Failed to record inventory loss.");
            document.removeEventListener("keydown", onKey);
            close();
            showToast(`Loss recorded: ₱${Number(result.record.totalCost || 0).toFixed(2)}.`);
            loadLiveInventoryData();
            if (typeof loadLiveMenuData === "function") loadLiveMenuData();
        } catch (error) {
            showToast(error.message || "Failed to record inventory loss.", "error");
        }
    });
}

function setupInventoryFilters() {
    const searchInput = document.getElementById("invSearch");
    const categorySel = document.getElementById("invFilterCategory");
    const statusSel = document.getElementById("invFilterStatus");

    if (searchInput) searchInput.addEventListener("input", () => {
        inventorySearch = searchInput.value.trim().toLowerCase();
        inventoryPage = 1;
        renderInventoryTable(allInventory);
    });
    if (categorySel) categorySel.addEventListener("change", () => {
        inventoryFilterCategory = categorySel.value;
        inventoryPage = 1;
        renderInventoryTable(allInventory);
    });
    if (statusSel) statusSel.addEventListener("change", () => {
        inventoryFilterStatus = statusSel.value;
        inventoryPage = 1;
        renderInventoryTable(allInventory);
    });
    document.getElementById("inventory-view")?.addEventListener("admin:subtab-change", event => {
        inventoryAuditOnly = event.detail?.view === "audit";
        inventoryPage = 1;
        renderInventoryTable(allInventory);
    });
    setupInventoryLinkPicker();
    setupCategoryDropdowns();
}

function getInventoryCategories() {
    return (referenceCategoryCache.Inventory || [])
        .filter(category => category.status === "Active")
        .map(category => category.name)
        .sort((a, b) => a.localeCompare(b));
}

function setupCategoryDropdowns() {
    const filterDropdown = document.getElementById("invFilterCategoryDropdown");
    const categoryDropdown = document.getElementById("invCategoryDropdown");
    const filterSelect = document.getElementById("invFilterCategory");
    const categoryInput = document.getElementById("invCategory");
    if (!filterDropdown || !categoryDropdown || !filterSelect || !categoryInput) return;

    const categories = getInventoryCategories();
    const currentFilter = filterSelect.value;
    filterSelect.innerHTML = `<option value="">All Categories</option>` + categories.map(category =>
        `<option value="${escapeHtml(category)}">${escapeHtml(category)}</option>`
    ).join("");
    filterSelect.value = categories.includes(currentFilter) ? currentFilter : "";
    const renderOptions = (menu, values, selectedValue, allowAll = false) => {
        const options = allowAll ? ["", ...values] : values;
        menu.innerHTML = options.map(value => `
            <button type="button" class="category-dropdown-option${value === selectedValue ? " selected" : ""}"
                role="option" data-value="${escapeHtml(value)}" aria-selected="${value === selectedValue}">
                ${escapeHtml(value || "All Categories")}
            </button>
        `).join("") || `<span class="category-dropdown-empty">No categories yet</span>`;
    };

    const filterMenu = filterDropdown.querySelector(".category-dropdown-menu");
    const filterValue = filterDropdown.querySelector(".category-dropdown-value");
    const filterTrigger = filterDropdown.querySelector(".category-dropdown-trigger");
    renderOptions(filterMenu, categories, filterSelect.value, true);
    filterValue.textContent = filterSelect.value || "All Categories";

    filterTrigger.addEventListener("click", () => {
        renderOptions(filterMenu, getInventoryCategories(), filterSelect.value, true);
        const open = filterDropdown.classList.toggle("open");
        filterTrigger.setAttribute("aria-expanded", String(open));
    });
    filterMenu.addEventListener("click", event => {
        const option = event.target.closest(".category-dropdown-option");
        if (!option) return;
        filterSelect.value = option.dataset.value || "";
        filterSelect.dispatchEvent(new Event("change", { bubbles: true }));
        filterValue.textContent = filterSelect.value || "All Categories";
        renderOptions(filterMenu, getInventoryCategories(), filterSelect.value, true);
        filterDropdown.classList.remove("open");
        filterTrigger.setAttribute("aria-expanded", "false");
    });

    const editableMenu = categoryDropdown.querySelector(".category-dropdown-menu");
    const categoryArrow = categoryDropdown.querySelector(".category-dropdown-arrow");
    const renderEditableOptions = () => {
        const categories = getInventoryCategories();
        const current = categoryInput.value.trim();
        if (current && !categories.includes(current)) categories.push(current);
        renderOptions(editableMenu, categories, current);
    };
    const openEditable = () => {
        renderEditableOptions();
        categoryDropdown.classList.add("open");
        categoryInput.setAttribute("aria-expanded", "true");
    };
    categoryArrow.addEventListener("click", () => {
        if (categoryDropdown.classList.contains("open")) {
            categoryDropdown.classList.remove("open");
            categoryInput.setAttribute("aria-expanded", "false");
        } else {
            openEditable();
            categoryInput.focus();
        }
    });
    categoryInput.addEventListener("focus", openEditable);
    categoryInput.addEventListener("input", renderEditableOptions);
    editableMenu.addEventListener("click", event => {
        const option = event.target.closest(".category-dropdown-option");
        if (!option) return;
        categoryInput.value = option.dataset.value || "";
        categoryDropdown.classList.remove("open");
        categoryInput.setAttribute("aria-expanded", "false");
    });

    document.addEventListener("click", event => {
        [filterDropdown, categoryDropdown].forEach(dropdown => {
            if (dropdown.contains(event.target)) return;
            dropdown.classList.remove("open");
            const input = dropdown.querySelector("input");
            const trigger = dropdown.querySelector("[aria-expanded]");
            if (input) input.setAttribute("aria-expanded", "false");
            if (trigger) trigger.setAttribute("aria-expanded", "false");
        });
    });
}

// ── Multi-link Picker ──────────────────────────────────────────────────────
// The hidden field `invLinkedProducts` holds a JSON array of product IDs.
// The tag container `invLinkedTags` shows chips with × buttons to remove.

function getLinkedProductIds() {
    const hidden = document.getElementById("invLinkedProducts");
    if (!hidden || !hidden.value) return [];
    try {
        const parsed = JSON.parse(hidden.value);
        if (Array.isArray(parsed)) {
            return [...new Set(parsed.map(id => String(id).trim()).filter(Boolean))];
        }
        return [];
    } catch {
        return [];
    }
}

function setLinkedProductIds(ids) {
    const hidden = document.getElementById("invLinkedProducts");
    if (hidden) hidden.value = JSON.stringify(ids || []);
    renderLinkedTags();
    updateInventoryCashierStockPreview();
}

function renderLinkedTags() {
    const container = document.getElementById("invLinkedTags");
    if (!container) return;
    const ids = getLinkedProductIds();
    if (!ids.length) {
        container.innerHTML = `<span class="inv-linked-empty">None — standalone supply</span>`;
        return;
    }
    container.innerHTML = ids.map(id => {
        const product = (allProducts || []).find(p => p._id === id);
        const safeName = product ? escapeHtml(product.name || "(Unnamed)") : `<em>Unknown</em>`;
        return `<span class="inv-link-tag" data-link-id="${id}">${safeName}<button type="button" class="inv-link-tag-remove" data-remove-id="${id}" aria-label="Remove link">&times;</button></span>`;
    }).join("");

    container.querySelectorAll(".inv-link-tag-remove").forEach(btn => {
        btn.addEventListener("click", e => {
            e.stopPropagation();
            const removeId = btn.dataset.removeId;
            setLinkedProductIds(getLinkedProductIds().filter(id => id !== removeId));
            renderInventoryProductPickerOptions();
        });
    });
}

function setupInventoryLinkPicker() {
    const trigger = document.getElementById("invLinkProductButton");
    const dialog = document.getElementById("invProductPickerDialog");
    const search = document.getElementById("invProductPickerSearch");
    const optionsEl = document.getElementById("invProductPickerOptions");
    const closeBtn = document.getElementById("invProductPickerClose");
    const doneBtn = document.getElementById("invProductPickerDone");

    if (!trigger || !dialog || !search || !optionsEl || !closeBtn) return;

    trigger.addEventListener("click", () => {
        search.value = "";
        renderInventoryProductPickerOptions();
        dialog.showModal();
        trigger.setAttribute("aria-expanded", "true");
        search.focus();
    });

    const closeDialog = () => {
        dialog.close();
        trigger.setAttribute("aria-expanded", "false");
        trigger.focus();
    };

    closeBtn.addEventListener("click", closeDialog);
    if (doneBtn) doneBtn.addEventListener("click", closeDialog);
    dialog.addEventListener("click", event => {
        if (event.target === dialog) closeDialog();
    });
    dialog.addEventListener("close", () => {
        trigger.setAttribute("aria-expanded", "false");
    });
    search.addEventListener("input", renderInventoryProductPickerOptions);

    // Checkbox toggle inside the options list
    optionsEl.addEventListener("change", event => {
        const checkbox = event.target.closest("input[type='checkbox'][data-product-id]");
        if (!checkbox) return;
        const productId = checkbox.dataset.productId;
        const current = getLinkedProductIds();
        if (checkbox.checked) {
            if (!current.includes(productId)) setLinkedProductIds([...current, productId]);
        } else {
            setLinkedProductIds(current.filter(id => id !== productId));
        }
    });
}

function populateInventoryLinkSelect() {
    renderInventoryProductPickerOptions();
    renderLinkedTags();
}

function renderInventoryProductPickerOptions() {
    const optionsEl = document.getElementById("invProductPickerOptions");
    const emptyEl = document.getElementById("invProductPickerEmpty");
    const searchEl = document.getElementById("invProductPickerSearch");
    if (!optionsEl || !emptyEl || !searchEl) return;

    const query = searchEl.value.trim().toLocaleLowerCase();
    const selected = new Set(getLinkedProductIds());

    const products = [...(allProducts || [])]
        .sort((a, b) => String(a.name || "").localeCompare(String(b.name || ""), undefined, { sensitivity: "base" }))
        .filter(product => String(product.name || "").toLocaleLowerCase().includes(query));

    optionsEl.replaceChildren();
    products.forEach(product => {
        const label = document.createElement("label");
        label.className = "inv-product-picker-option inv-product-picker-checkbox-row";

        const checkbox = document.createElement("input");
        checkbox.type = "checkbox";
        checkbox.className = "inv-product-picker-check";
        checkbox.dataset.productId = product._id;
        checkbox.checked = selected.has(product._id);

        const nameSpan = document.createElement("span");
        nameSpan.className = "inv-product-picker-name";
        nameSpan.textContent = product.name || "(Unnamed product)";

        label.appendChild(checkbox);
        label.appendChild(nameSpan);
        optionsEl.appendChild(label);
    });

    emptyEl.hidden = products.length > 0;
}

// ── Button State Control ───────────────────────────────────────────────────

function updateInventoryButtonStates(hasSelection) {
    const addBtn = document.getElementById("addInvBtn");
    const updateBtn = document.getElementById("updateInvBtn");
    const removeBtn = document.getElementById("removeInvBtn");

    if (addBtn) {
        addBtn.disabled = hasSelection;
        addBtn.style.opacity = hasSelection ? "0.4" : "1";
        addBtn.style.cursor = hasSelection ? "not-allowed" : "pointer";
    }
    if (updateBtn) updateBtn.disabled = !hasSelection;
    if (removeBtn) removeBtn.disabled = !hasSelection;
}

// ── Row Selection ──────────────────────────────────────────────────────────

function selectInventoryRow(item) {
    selectedInventoryId = item._id;

    const nameInput = document.getElementById("invProdName");
    const categoryInput = document.getElementById("invCategory");
    const priceInput = document.getElementById("invPrice");
    const stockInput = document.getElementById("invStock");
    const purchaseUnitNameInput = document.getElementById("invPurchaseUnitName");
    const purchaseUnitSizeInput = document.getElementById("invPurchaseUnitSize");
    const openingQuantityInput = document.getElementById("invOpeningPackageQuantity");
    const openingQuantityGroup = document.getElementById("invOpeningQuantityGroup");
    const openingStockPreview = document.getElementById("invOpeningStockPreview");
    const thresholdInput = document.getElementById("invThreshold");
    const unitsInput = document.getElementById("invUnitsPerSale");
    const unitSelect = document.getElementById("invUnit");
    const statusInput = document.getElementById("invStatus");
    const itemTypeInput = document.getElementById("invItemType");
    const storageLocationInput = document.getElementById("invStorageLocation");
    const supplierInput = document.getElementById("invSupplierName");
    const batchNumberInput = document.getElementById("invBatchNumber");
    const dateReceivedInput = document.getElementById("invDateReceived");
    const expirationInput = document.getElementById("invExpirationDate");
    const batchIdInput = document.getElementById("invBatchId");

    // Normalise: support legacy single menuProductId or new array menuProductIds
    let ids = [];
    if (Array.isArray(item.menuProductIds) && item.menuProductIds.length) {
        ids = item.menuProductIds;
    } else if (item.menuProductId) {
        ids = [item.menuProductId];
    }
    setLinkedProductIds(ids);

    if (nameInput) nameInput.value = item.productName || "";
    if (categoryInput) categoryInput.value = item.category || "";
    if (stockInput) stockInput.value = getInventoryMaxStock(
        item,
        Number(item.stock || 0)
    );
    if (purchaseUnitNameInput) purchaseUnitNameInput.value = item.purchaseUnitName || "unit";
    if (purchaseUnitSizeInput) purchaseUnitSizeInput.value = String(Number(item.purchaseUnitSize) > 0 ? item.purchaseUnitSize : 1);
    if (openingQuantityInput) {
        openingQuantityInput.value = "";
        openingQuantityInput.disabled = true;
    }
    if (openingQuantityGroup) openingQuantityGroup.hidden = true;
    if (openingStockPreview) openingStockPreview.hidden = true;
    if (thresholdInput) thresholdInput.value = item.lowStockThreshold ?? "";
    if (unitsInput) unitsInput.value = item.unitsPerSale ?? "";
    if (unitSelect) {
        const unit = item.unit || "pcs";
        if (![...unitSelect.options].some(option => option.value === unit)) {
            unitSelect.add(new Option(unit, unit));
        }
        unitSelect.value = unit;
    }
    updateInventoryPurchaseUnitHints();
    if (statusInput) statusInput.value = item.status || "Available";
    if (itemTypeInput) itemTypeInput.value = item.itemType || "Perishable";
    if (storageLocationInput) storageLocationInput.value = item.storageLocation || "Main Storage";
    if (supplierInput) supplierInput.value = item.supplierName || "";
    const latestBatch = [...(item.batches || [])]
        .filter(batch => batch.classification === "Good / Usable Stock")
        .sort((a, b) => new Date(b.purchaseDate || 0) - new Date(a.purchaseDate || 0))[0];
    const packageSize = Number(item.purchaseUnitSize) > 0 ? Number(item.purchaseUnitSize) : 1;
    const latestUnitCost = latestBatch && Number.isFinite(Number(latestBatch.unitCost))
        ? Number(latestBatch.unitCost)
        : Number(item.price || 0);
    if (priceInput) priceInput.value = String(Number((latestUnitCost * packageSize).toFixed(2)));
    if (batchNumberInput) batchNumberInput.value = latestBatch?.batchNumber || "";
    if (dateReceivedInput) dateReceivedInput.value = latestBatch?.purchaseDate
        ? new Date(latestBatch.purchaseDate).toISOString().slice(0, 10)
        : "";
    if (expirationInput) expirationInput.value = latestBatch?.expirationDate
        ? new Date(latestBatch.expirationDate).toISOString().slice(0, 10)
        : "";
    if (batchIdInput) batchIdInput.value = latestBatch?._id || "";
    updateInventoryRotationRule();
    updateInventoryCashierStockPreview();

    updateInventoryButtonStates(true);

    document.querySelectorAll(".inv-row-selected").forEach(row => row.classList.remove("inv-row-selected"));
    const selectedRow = document.querySelector(`tr[data-inventory-id="${item._id}"]`);
    if (selectedRow) selectedRow.classList.add("inv-row-selected");
}

// ── Form Reset ─────────────────────────────────────────────────────────────

function clearInventoryForm() {
    selectedInventoryId = null;

    const nameInput = document.getElementById("invProdName");
    const categoryInput = document.getElementById("invCategory");
    const priceInput = document.getElementById("invPrice");
    const stockInput = document.getElementById("invStock");
    const purchaseUnitNameInput = document.getElementById("invPurchaseUnitName");
    const purchaseUnitSizeInput = document.getElementById("invPurchaseUnitSize");
    const openingQuantityInput = document.getElementById("invOpeningPackageQuantity");
    const openingQuantityGroup = document.getElementById("invOpeningQuantityGroup");
    const openingStockPreview = document.getElementById("invOpeningStockPreview");
    const thresholdInput = document.getElementById("invThreshold");
    const unitsInput = document.getElementById("invUnitsPerSale");
    const unitSelect = document.getElementById("invUnit");
    const statusInput = document.getElementById("invStatus");
    const itemTypeInput = document.getElementById("invItemType");
    const storageLocationInput = document.getElementById("invStorageLocation");
    const supplierInput = document.getElementById("invSupplierName");
    const batchNumberInput = document.getElementById("invBatchNumber");
    const dateReceivedInput = document.getElementById("invDateReceived");
    const expirationInput = document.getElementById("invExpirationDate");
    const batchIdInput = document.getElementById("invBatchId");

    setLinkedProductIds([]);
    if (nameInput) nameInput.value = "";
    if (categoryInput) categoryInput.value = "";
    if (priceInput) priceInput.value = "";
    if (stockInput) stockInput.value = "50";
    if (purchaseUnitNameInput) purchaseUnitNameInput.value = "unit";
    if (purchaseUnitSizeInput) purchaseUnitSizeInput.value = "1";
    if (openingQuantityInput) {
        openingQuantityInput.value = "0";
        openingQuantityInput.disabled = false;
    }
    if (openingQuantityGroup) openingQuantityGroup.hidden = false;
    if (openingStockPreview) openingStockPreview.hidden = false;
    if (thresholdInput) thresholdInput.value = "10";
    if (unitsInput) unitsInput.value = "1";
    if (unitSelect) unitSelect.value = "pcs";
    updateInventoryPurchaseUnitHints();
    updateInventoryOpeningStockPreview();
    if (statusInput) statusInput.value = "Available";
    if (itemTypeInput) itemTypeInput.value = "Perishable";
    if (storageLocationInput) storageLocationInput.value = "Main Storage";
    if (supplierInput) supplierInput.value = "";
    if (batchNumberInput) batchNumberInput.value = "";
    if (dateReceivedInput) dateReceivedInput.value = inventoryDateInputValue();
    if (expirationInput) expirationInput.value = "";
    if (batchIdInput) batchIdInput.value = "";
    updateInventoryRotationRule();

    updateInventoryButtonStates(false);

    const titleEl = document.getElementById("invModalTitle");
    if (titleEl) titleEl.innerHTML = '<i class="fas fa-boxes-stacked"></i> Add Supply Item';

    document.querySelectorAll(".inv-row-selected").forEach(row => row.classList.remove("inv-row-selected"));
}

// ── Payload Builder ────────────────────────────────────────────────────────

function getInventoryPayload() {
    const nameInput = document.getElementById("invProdName");
    const categoryInput = document.getElementById("invCategory");
    const priceInput = document.getElementById("invPrice");
    const stockInput = document.getElementById("invStock");
    const purchaseUnitNameInput = document.getElementById("invPurchaseUnitName");
    const purchaseUnitSizeInput = document.getElementById("invPurchaseUnitSize");
    const openingQuantityInput = document.getElementById("invOpeningPackageQuantity");
    const thresholdInput = document.getElementById("invThreshold");
    const unitsInput = document.getElementById("invUnitsPerSale");
    const unitSelect = document.getElementById("invUnit");
    const statusInput = document.getElementById("invStatus");
    const itemTypeInput = document.getElementById("invItemType");
    const storageLocationInput = document.getElementById("invStorageLocation");
    const supplierInput = document.getElementById("invSupplierName");
    const batchNumberInput = document.getElementById("invBatchNumber");
    const dateReceivedInput = document.getElementById("invDateReceived");
    const expirationInput = document.getElementById("invExpirationDate");
    const batchIdInput = document.getElementById("invBatchId");

    const menuProductIds = getLinkedProductIds();
    const productName = nameInput ? nameInput.value.trim() : "";
    const category = categoryInput ? categoryInput.value.trim() : "";
    const purchasePrice = priceInput && priceInput.value.trim() !== "" ? Number(priceInput.value) : NaN;
    const purchaseUnitName = purchaseUnitNameInput?.value.trim() || "unit";
    const purchaseUnitSize = purchaseUnitSizeInput ? Number(purchaseUnitSizeInput.value) : NaN;
    const openingPackageQuantity = openingQuantityInput ? Number(openingQuantityInput.value) : NaN;
    const price = purchasePrice / purchaseUnitSize;
    const maxStock = stockInput ? Number(stockInput.value) : NaN;
    const lowStockThreshold = thresholdInput ? Number(thresholdInput.value) : NaN;
    const unitsPerSale = unitsInput && unitsInput.value !== "" ? Number(unitsInput.value) : 1;
    const status = statusInput ? statusInput.value : "Available";

    if (!productName || !Number.isFinite(purchasePrice) || purchasePrice < 0
        || !Number.isFinite(purchaseUnitSize) || purchaseUnitSize <= 0
        || !Number.isFinite(price) || !Number.isFinite(maxStock) || !Number.isFinite(lowStockThreshold)) {
        showToast("Enter the item name, package size, purchase price, Main Stock Max, and Low Stock Min.", "warning");
        return null;
    }
    if (!selectedInventoryId && (!Number.isInteger(openingPackageQuantity) || openingPackageQuantity < 0 || openingPackageQuantity > 999)) {
        showToast("Opening quantity must be a whole number of packages from 0 to 999.", "warning");
        openingQuantityInput?.focus();
        return null;
    }
    if (!selectedInventoryId && openingPackageQuantity * purchaseUnitSize > maxStock) {
        showToast("Main Inventory Stock (Max) must be at least the converted opening stock.", "warning");
        stockInput?.focus();
        return null;
    }
    if (maxStock <= lowStockThreshold) {
        showToast("Main Inventory Stock (Max) must be greater than Low Stock Threshold (Min).", "warning");
        stockInput?.focus();
        return null;
    }
    if (!Number.isFinite(unitsPerSale) || unitsPerSale < 0) {
        showToast("Units per Sale must be zero or greater.", "warning");
        unitsInput?.focus();
        return null;
    }
    if (unitsPerSale > 0 && lowStockThreshold < unitsPerSale) {
        showToast("Low Stock Threshold (Min) must be at least Units per Sale.", "warning");
        thresholdInput?.focus();
        return null;
    }
    const currentItem = (allInventory || []).find(item => String(item._id) === String(selectedInventoryId));
    const mainStock = currentItem
        ? Math.max(0, Number(currentItem.stock) || 0)
        : openingPackageQuantity * purchaseUnitSize;

    const payload = {
        productName,
        category,
        purchasePrice,
        purchaseUnitName,
        purchaseUnitSize,
        stock: mainStock,
        maxStock,
        status,
        itemType: itemTypeInput?.value || "Perishable",
        rotationRule: itemTypeInput?.value === "Non-Perishable" ? "FIFO" : "FEFO",
        storageLocation: storageLocationInput?.value || "Main Storage",
        supplierName: supplierInput?.value.trim() || "",
        batchNumber: batchNumberInput?.value.trim() || "",
        purchaseDate: dateReceivedInput?.value || undefined,
        expirationDate: itemTypeInput?.value === "Non-Perishable" ? null : (expirationInput?.value || null),
        batchId: batchIdInput?.value || undefined,
        unit: unitSelect?.value || "pcs",
        lowStockThreshold: Number.isFinite(lowStockThreshold) ? Math.max(0, lowStockThreshold) : 10,
        reorderThreshold: Number.isFinite(lowStockThreshold) ? Math.max(0, lowStockThreshold) : 10,
        unitsPerSale: Number.isFinite(unitsPerSale) ? Math.max(0, unitsPerSale) : 1,
        date: new Date().toLocaleDateString(),
        menuProductIds: menuProductIds
    };
    if (!selectedInventoryId) payload.openingPackageQuantity = openingPackageQuantity;
    if (menuProductIds.length) payload.menuProductId = menuProductIds[0];
    return payload;
}

function updateInventoryRotationRule() {
    const itemType = document.getElementById("invItemType")?.value;
    const rotation = document.getElementById("invRotationRule");
    const expiration = document.getElementById("invExpirationDate");
    const hint = document.getElementById("invExpirationHint");
    const nonPerishable = itemType === "Non-Perishable";
    if (rotation) rotation.textContent = nonPerishable ? "FIFO" : "FEFO";
    if (expiration) {
        expiration.disabled = nonPerishable;
        if (nonPerishable) expiration.value = "";
    }
    if (hint) hint.textContent = nonPerishable
        ? "N/A — non-perishable items use FIFO."
        : "Optional; perishable batches use the earliest expiry first.";
}

// ── CRUD Operations ────────────────────────────────────────────────────────

async function addInventoryItem() {
    const payload = getInventoryPayload();
    if (!payload) return;

    try {
        const response = await apiFetch("/api/inventory", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload)
        });

        if (response.ok) {
            const createdItem = await response.json();
            if (!createdItem?._id) throw new Error("The server did not return the saved supply item.");

            resetInventoryFilters();
            inventoryPage = 1;
            document.querySelector('#inventory-view .admin-subtab[data-subtab="items"]')?.click();
            const refreshed = await loadLiveInventoryData();
            const foundInInventory = allInventory.some(item => String(item._id) === String(createdItem._id));
            if (!foundInInventory) {
                const visibleItem = {
                    ...createdItem,
                    batches: createdItem.batch ? [createdItem.batch] : (createdItem.batches || [])
                };
                allInventory = [visibleItem, ...allInventory.filter(item => String(item._id) !== String(createdItem._id))];
                populateInventoryLinkSelect();
                renderInventoryTable(allInventory);
            }

            clearInventoryForm();
            closeInventoryModal();
            if (typeof loadLiveMenuData === "function") loadLiveMenuData();
            showToast(refreshed && foundInInventory
                ? "Inventory item added successfully!"
                : "Supply item saved, but the list could not be refreshed. The saved item is shown; reload if it disappears.",
            refreshed && foundInInventory ? "success" : "warning");
            return;
        }

        const errorPayload = await response.json().catch(() => null);
        throw new Error(errorPayload?.error || "Failed to create inventory item.");
    } catch (err) {
        console.error("❌ Inventory creation pipeline error:", err);
        showToast(`Failed to save supply item: ${err.message || "Please try again."}`, "error");
    }
}

async function updateInventoryItem() {
    if (!selectedInventoryId) {
        showToast("Please select an inventory row from the table first before updating.", "warning");
        return;
    }

    const payload = getInventoryPayload();
    if (!payload) return;

    try {
        const response = await apiFetch(`/api/inventory/${selectedInventoryId}`, {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload)
        });

        if (response.ok) {
            showToast("Inventory item updated successfully!");
            clearInventoryForm();
            closeInventoryModal();
            loadLiveInventoryData();
            if (typeof loadLiveMenuData === "function") loadLiveMenuData();
            return;
        }

        const errorPayload = await response.json().catch(() => null);
        throw new Error(errorPayload?.error || "Failed to update inventory item.");
    } catch (err) {
        console.error("❌ Inventory update pipeline error:", err);
        showToast(`Failed to update inventory item: ${err.message || "Please try again."}`, "error");
    }
}

async function deleteInventoryItem() {
    if (!selectedInventoryId) {
        showToast("Please select an inventory row from the table first to delete.", "warning");
        return;
    }

    const item = (allInventory || []).find(i => i._id === selectedInventoryId);
    const confirmed = await showConfirmModal({
        title: "Delete inventory item?",
        message: item
            ? `"${item.productName}" will be permanently removed from inventory. This cannot be undone.`
            : "This inventory item will be permanently removed. This cannot be undone.",
        confirmLabel: "Delete",
        danger: true
    });
    if (!confirmed) return;

    try {
        const response = await apiFetch(`/api/inventory/${selectedInventoryId}`, {
            method: "DELETE"
        });

        if (response.ok) {
            showToast("Inventory item deleted successfully.");
            clearInventoryForm();
            closeInventoryModal();
            loadLiveInventoryData();
            if (typeof loadLiveMenuData === "function") loadLiveMenuData();
            return;
        }

        const errorPayload = await response.json().catch(() => null);
        throw new Error(errorPayload?.error || "Failed to delete inventory item.");
    } catch (err) {
        console.error("❌ Inventory deletion pipeline error:", err);
        showToast("Failed to delete inventory item.", "error");
    }
}

// ── Data Loader & Renderer ─────────────────────────────────────────────────

async function loadLiveInventoryData() {
    try {
        const response = await apiFetch("/api/inventory");
        if (!response.ok) throw new Error(`Failed to fetch inventory list (HTTP ${response.status}).`);

        const items = await response.json();
        if (!Array.isArray(items)) throw new Error("The inventory response was not a list.");
        allInventory = items;
        populateInventoryLinkSelect();
        renderInventoryTable(items);
        return true;
    } catch (err) {
        console.error("❌ Inventory data load error:", err);
        return false;
    }
}

function getInventoryHealthStatus(item) {
    const inventoryStock = Math.max(0, Number(item.stock) || 0);
    return computeMenuStockStatus(
        inventoryStock,
        getInventoryMaxStock(item, inventoryStock),
        item.unitsPerSale,
        item.lowStockThreshold ?? item.reorderThreshold ?? item.minStock
    ).status;
}

function renderInventoryTable(items) {
    const tbody = document.getElementById("inventoryTableBody");
    if (!tbody) return;

    const filtered = (items || []).filter(item => {
        const haystack = [item._id, item.productName, item.category, item.storageLocation,
            ...(item.batches || []).map(batch => batch.batchNumber || "")].join(" ").toLowerCase();
        if (inventorySearch && !haystack.includes(inventorySearch)) return false;
        if (inventoryFilterCategory && item.category !== inventoryFilterCategory) return false;
        if (inventoryFilterStatus && getInventoryHealthStatus(item) !== inventoryFilterStatus) return false;
        if (inventoryAuditOnly) {
            const cutoff = Date.now() + 5 * 24 * 60 * 60 * 1000;
            const staleCutoff = Date.now() - 14 * 24 * 60 * 60 * 1000;
            const expiringOrExpired = (item.batches || []).some(batch => Number(batch.remainingQuantity) > 0
                && batch.expirationDate && new Date(batch.expirationDate).getTime() <= cutoff);
            const lastUsed = item.lastUsedAt ? new Date(item.lastUsedAt).getTime() : 0;
            if (!expiringOrExpired && lastUsed > staleCutoff) return false;
        }
        return true;
    });
    if (pendingInventoryNotificationId) {
        const targetIndex = filtered.findIndex(item => String(item._id) === pendingInventoryNotificationId);
        if (targetIndex >= 0) inventoryPage = Math.floor(targetIndex / ADMIN_PAGE_SIZE) + 1;
    }

    const statsEls = {
        value: document.getElementById("invStatValue"),
        count: document.getElementById("invStatCount"),
        low: document.getElementById("invStatLow"),
        expiring: document.getElementById("invStatExpiring"),
        expired: document.getElementById("invStatExpired")
    };
    if (Object.values(statsEls).some(Boolean)) {
        const totalValue = (items || []).reduce((sum, item) =>
            sum + Number(item.price || 0) * Number(item.stock || 0), 0);
        const lowCount = (items || []).filter(item =>
            computeMenuStockStatus(
                item.stock,
                getInventoryMaxStock(item, Number(item.stock || 0)),
                item.unitsPerSale,
                item.lowStockThreshold ?? item.reorderThreshold ?? item.minStock
            ).status !== "Fresh / In Stock"
        ).length;
        const today = new Date();
        today.setHours(0, 0, 0, 0);
        const expiringCutoff = new Date(today);
        expiringCutoff.setDate(expiringCutoff.getDate() + 5);
        const batches = (items || []).flatMap(item => item.batches || []).filter(batch => Number(batch.remainingQuantity) > 0 && batch.expirationDate);
        const expiredCount = batches.filter(batch => new Date(batch.expirationDate) < today).length;
        const expiringCount = batches.filter(batch => {
            const expiration = new Date(batch.expirationDate);
            return expiration >= today && expiration <= expiringCutoff;
        }).length;
        if (statsEls.value) statsEls.value.textContent = `₱${totalValue.toFixed(2)}`;
        if (statsEls.count) statsEls.count.textContent = String((items || []).length);
        if (statsEls.low) statsEls.low.textContent = String(lowCount);
        if (statsEls.expiring) statsEls.expiring.textContent = String(expiringCount);
        if (statsEls.expired) statsEls.expired.textContent = String(expiredCount);
    }

    renderInventorySummary(items || []);

    if (!filtered.length) {
        tbody.innerHTML = `
            <tr>
                <td colspan="11" style="text-align:center; color:#888; padding:22px;">
                    No inventory items match. ${(items || []).length ? "Try clearing the filters." : "Add your first supply item with the form."}
                </td>
            </tr>`;
        renderAdminPagination("inventoryPagination", 1, 1, () => { });
        return;
    }

    const totalPages = Math.max(1, Math.ceil(filtered.length / ADMIN_PAGE_SIZE));
    inventoryPage = Math.min(inventoryPage, totalPages);
    const visibleItems = filtered.slice((inventoryPage - 1) * ADMIN_PAGE_SIZE, inventoryPage * ADMIN_PAGE_SIZE);
    tbody.innerHTML = visibleItems.map(item => {
        const stock = Number(item.stock ?? 0);
        const threshold = Number(item.reorderThreshold ?? item.lowStockThreshold ?? item.minStock ?? 10);
        const capacity = getInventoryMaxStock(item, stock);
        const stockStatus = computeMenuStockStatus(stock, capacity, item.unitsPerSale, threshold);
        const low = stockStatus.status !== "Fresh / In Stock";
        const unitsPerSale = Number(item.unitsPerSale);
        const stockDisplay = unitsPerSale === 0
            ? `${stock} / ${stockStatus.effectiveMax} ${escapeHtml(item.unit || "pcs")} (${stockStatus.percentage}%)`
            : `${stockStatus.saleableServings} / ${stockStatus.maxServings} servings (${stockStatus.percentage}%)`;
        const today = new Date();
        today.setHours(0, 0, 0, 0);
        const expiringCutoff = new Date(today);
        expiringCutoff.setDate(expiringCutoff.getDate() + 5);
        const usableBatches = (item.batches || []).filter(batch =>
            batch.classification === "Good / Usable Stock" && Number(batch.remainingQuantity) > 0
        );
        const liveBatches = usableBatches.filter(batch => batch.expirationDate);
        const nearestBatch = liveBatches.slice().sort((a, b) =>
            new Date(a.expirationDate) - new Date(b.expirationDate)
        )[0];
        const expiredBatches = liveBatches.filter(batch => new Date(batch.expirationDate) < today);
        const expiringBatches = liveBatches.filter(batch => {
            const expiration = new Date(batch.expirationDate);
            return expiration >= today && expiration <= expiringCutoff;
        });
        const expiryBadges = [
            expiredBatches.length
                ? `<span class="inv-expiry-badge inv-expiry-expired" title="${expiredBatches.length} batch(es) past expiration">${expiredBatches.length} expired batch${expiredBatches.length === 1 ? "" : "es"}</span>`
                : "",
            expiringBatches.length
                ? `<span class="inv-expiry-badge inv-expiry-soon" title="${expiringBatches.length} batch(es) expire within 5 days">${expiringBatches.length} expiring soon</span>`
                : ""
        ].filter(Boolean).join("");

        // Support both legacy single menuProductId and new array menuProductIds
        const linkedIds = Array.isArray(item.menuProductIds) && item.menuProductIds.length
            ? item.menuProductIds
            : item.menuProductId ? [item.menuProductId] : [];

        const linkedNames = linkedIds.map(id => {
            const product = (allProducts || []).find(p => p._id === id);
            return product ? String(product.name || "Linked") : "Linked item";
        });
        const visibleLinkedBadges = linkedNames.slice(0, 2).map(name =>
            `<span class="inv-link-badge" title="Linked to: ${escapeHtml(name)}"><i class="fas fa-link"></i><span class="inv-link-badge-name">${escapeHtml(name)}</span></span>`
        ).join(" ");
        const remainingLinked = Math.max(0, linkedNames.length - 2);
        const linkedBadges = linkedNames.length
            ? `<div class="inv-linked-badges">${visibleLinkedBadges}<span class="inv-link-badge inv-link-badge-extra">${linkedNames.slice(2).map(name =>
                `<span title="Linked to: ${escapeHtml(name)}"><i class="fas fa-link"></i><span class="inv-link-badge-name">${escapeHtml(name)}</span></span>`
            ).join("")}</span>${remainingLinked ? `<button type="button" class="inv-linked-more" data-linked-toggle data-linked-more="${remainingLinked}" aria-expanded="false">+${remainingLinked} more</button>` : ""}</div>`
            : '<span class="inv-standalone-badge">Standalone</span>';
        const healthStatus = stockStatus.status;
        const nearestExpiryText = nearestBatch
            ? new Date(nearestBatch.expirationDate).toLocaleDateString()
            : "—";
        const recentBatch = [...usableBatches].sort((a, b) =>
            new Date(b.purchaseDate || 0) - new Date(a.purchaseDate || 0)
        )[0];
        const ageDate = item.lastUsedAt ? new Date(item.lastUsedAt) : null;
        const agingBadge = inventoryAuditOnly && (!ageDate || Date.now() - ageDate.getTime() >= 14 * 24 * 60 * 60 * 1000)
            ? `<span class="inv-aging-badge">No usage 14+ days</span>`
            : "";
        const batchLabel = recentBatch?.batchNumber || recentBatch?._id || "N/A";
        const rotationRule = item.itemType === "Non-Perishable" ? "FIFO" : "FEFO";
        const statusClass = healthStatus.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

        return `
        <tr data-inventory-id="${escapeHtml(item._id)}"${String(item._id) === pendingInventoryNotificationId ? ' class="notification-target-row"' : ""}>
            <td><strong>${escapeHtml(item.productName)}</strong><small>${escapeHtml(String(item._id).slice(-8))} · ${escapeHtml(item.category)}</small><small>Batch ${escapeHtml(String(batchLabel))}</small>${agingBadge}</td>
            <td><span class="inv-rotation-badge">${escapeHtml(item.itemType || "Perishable")}</span><small>${rotationRule}</small></td>
            <td>${escapeHtml(recentBatch?.storageLocation || item.storageLocation || "Main Storage")}</td>
            <td class="${low ? "low-stock-cell" : ""}"><strong>${stockDisplay}</strong><small>${stock} / ${stockStatus.effectiveMax} ${escapeHtml(item.unit || "pcs")} in inventory</small></td>
            <td>₱${Number(item.price).toFixed(2)}</td>
            <td>${recentBatch?.purchaseDate ? new Date(recentBatch.purchaseDate).toLocaleDateString() : "—"}</td>
            <td class="${expiringBatches.length ? "inv-nearest-expiry-soon" : ""}">${escapeHtml(nearestExpiryText)}${expiryBadges ? `<div class="inv-expiry-alerts">${expiryBadges}</div>` : ""}</td>
            <td>${escapeHtml(String(threshold))} ${escapeHtml(item.unit || "pcs")}</td>
            <td>${linkedBadges}</td>
            <td><span class="inventory-health-${statusClass}">${escapeHtml(healthStatus)}</span></td>
            <td>
                <div class="inventory-row-actions">
                <button type="button" class="restock-btn" data-restock-id="${item._id}" data-restock-type="inventory"
                    title="Add stock to this item">Restock</button>
                <button type="button" class="loss-btn" data-loss-id="${item._id}"
                    title="Report loss or adjust batch stock">Report Loss / Adjust Stock</button>
                </div>
            </td>
        </tr>`;
    }).join("");
    renderAdminPagination("inventoryPagination", inventoryPage, totalPages, page => {
        inventoryPage = page;
        renderInventoryTable(allInventory);
    });
    if (pendingInventoryNotificationId) {
        const targetRow = Array.from(tbody.querySelectorAll("tr[data-inventory-id]"))
            .find(row => row.dataset.inventoryId === pendingInventoryNotificationId);
        pendingInventoryNotificationId = "";
        if (targetRow) targetRow.scrollIntoView({ block: "center", behavior: "smooth" });
    }
}

function renderInventorySummary(items) {
    const container = document.getElementById("inventorySummaryContent");
    if (!container) return;

    if (!items.length) {
        container.innerHTML = '<div class="inventory-summary-empty">No supply items yet. Add an item to see its stock summary.</div>';
        return;
    }

    const categories = new Map();
    items.forEach(item => {
        const category = String(item.category || "").trim() || "Uncategorized";
        const unit = String(item.unit || "pcs");
        const quantity = Math.max(0, Number(item.stock) || 0);
        const summary = categories.get(category) || { name: category, items: 0, units: new Map(), value: 0, attention: 0 };
        summary.items += 1;
        summary.units.set(unit, (summary.units.get(unit) || 0) + quantity);
        summary.value += Number(item.price || 0) * quantity;
        if (getInventoryHealthStatus(item) !== "Fresh / In Stock") summary.attention += 1;
        categories.set(category, summary);
    });

    const rows = [...categories.values()]
        .sort((a, b) => b.value - a.value || a.name.localeCompare(b.name))
        .map(category => {
            const usableStock = [...category.units.entries()]
                .map(([unit, quantity]) => `${quantity.toLocaleString()} ${escapeHtml(unit)}`)
                .join(" · ");
            return `
            <tr>
                <td>${escapeHtml(category.name)}</td>
                <td>${category.items}</td>
                <td>${usableStock}</td>
                <td>₱${category.value.toFixed(2)}</td>
                <td>${category.attention}</td>
            </tr>`;
        })
        .join("");

    container.innerHTML = `
        <div class="inventory-summary-heading">
            <div>
                <h3>Stock by Category</h3>
                <span>Counts include current usable inventory stock.</span>
            </div>
            <span class="inventory-summary-total">${categories.size} categor${categories.size === 1 ? "y" : "ies"}</span>
        </div>
        <div class="inventory-summary-table-wrap">
            <table class="design-table inventory-summary-table">
            <thead><tr><th>Category</th><th>Items</th><th>Usable Stock</th><th>Stock Value</th><th>Needs Attention</th></tr></thead>
                <tbody>${rows}</tbody>
            </table>
        </div>`;
}
