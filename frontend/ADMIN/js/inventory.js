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

function prepareInventoryNotification(itemId) {
    pendingInventoryNotificationId = String(itemId);
    inventorySearch = "";
    inventoryFilterCategory = "";
    inventoryFilterStatus = "";
    const searchInput = document.getElementById("invSearch");
    const categorySelect = document.getElementById("invFilterCategory");
    const statusSelect = document.getElementById("invFilterStatus");
    const categoryLabel = document.querySelector("#invFilterCategoryDropdown .category-dropdown-value");
    if (searchInput) searchInput.value = "";
    if (categorySelect) categorySelect.value = "";
    if (statusSelect) statusSelect.value = "";
    if (categoryLabel) categoryLabel.textContent = "All Categories";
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
            <input type="number" class="restock-field" id="lossQuantity" min="0.001" step="0.001" inputmode="decimal">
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
    const sortBatchesByFefo = (a, b) => {
        if (!a.expirationDate && !b.expirationDate) return new Date(a.purchaseDate) - new Date(b.purchaseDate);
        if (!a.expirationDate) return 1;
        if (!b.expirationDate) return -1;
        return new Date(a.expirationDate) - new Date(b.expirationDate);
    };

    const renderBatchOptions = () => {
        const item = getSelectedItem();
        const expiredOnly = classificationSelect.value === "Expired";
        const batches = (item?.batches || []).filter(batch => Number(batch.remainingQuantity) > 0 &&
            (expiredOnly ? isExpiredBatch(batch) : !isExpiredBatch(batch))).sort(sortBatchesByFefo);
        batchSelect.innerHTML = `<option value="">Auto-select FEFO</option>` + batches.map(batch => {
            const expiry = batch.expirationDate ? new Date(batch.expirationDate).toLocaleDateString() : "No expiry";
            return `<option value="${escapeHtml(batch._id)}">${escapeHtml(expiry)} · ${Number(batch.remainingQuantity)} available · ₱${Number(batch.unitCost || 0).toFixed(2)}/unit</option>`;
        }).join("");
        updateLossPreview();
    };

    const updateLossPreview = () => {
        const item = getSelectedItem();
        const selected = (item?.batches || []).find(batch => batch._id === batchSelect.value);
        const candidates = selected ? [selected] : (item?.batches || []).filter(batch =>
            Number(batch.remainingQuantity) > 0 && (classificationSelect.value === "Expired" ? isExpiredBatch(batch) : !isExpiredBatch(batch))
        ).sort(sortBatchesByFefo);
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
    quantityInput.addEventListener("input", updateLossPreview);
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
        if (!Number.isFinite(quantity) || quantity <= 0) {
            showToast("Enter a quantity above zero.", "warning");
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
    setupInventoryLinkPicker();
    setupCategoryDropdowns();
}

function getInventoryCategories() {
    const categories = new Set();
    document.querySelectorAll("#invFilterCategory option").forEach(option => {
        if (option.value) categories.add(option.value);
    });
    (allInventory || []).forEach(item => {
        const category = String(item.category || "").trim();
        if (category) categories.add(category);
    });
    return [...categories].sort((a, b) => a.localeCompare(b));
}

function setupCategoryDropdowns() {
    const filterDropdown = document.getElementById("invFilterCategoryDropdown");
    const categoryDropdown = document.getElementById("invCategoryDropdown");
    const filterSelect = document.getElementById("invFilterCategory");
    const categoryInput = document.getElementById("invCategory");
    if (!filterDropdown || !categoryDropdown || !filterSelect || !categoryInput) return;

    const categories = getInventoryCategories();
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
        const query = categoryInput.value.trim().toLowerCase();
        renderOptions(editableMenu, getInventoryCategories().filter(category =>
            !query || category.toLowerCase().includes(query)
        ), categoryInput.value.trim());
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
    const thresholdInput = document.getElementById("invThreshold");
    const unitsInput = document.getElementById("invUnitsPerSale");
    const statusInput = document.getElementById("invStatus");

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
    if (priceInput) priceInput.value = item.price ?? "";
    if (stockInput) stockInput.value = item.stock ?? "";
    if (thresholdInput) thresholdInput.value = item.lowStockThreshold ?? "";
    if (unitsInput) unitsInput.value = item.unitsPerSale ?? "";
    if (statusInput) statusInput.value = item.status || "Available";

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
    const thresholdInput = document.getElementById("invThreshold");
    const unitsInput = document.getElementById("invUnitsPerSale");
    const statusInput = document.getElementById("invStatus");

    setLinkedProductIds([]);
    if (nameInput) nameInput.value = "";
    if (categoryInput) categoryInput.value = "";
    if (priceInput) priceInput.value = "";
    if (stockInput) stockInput.value = "";
    if (thresholdInput) thresholdInput.value = "";
    if (unitsInput) unitsInput.value = "";
    if (statusInput) statusInput.value = "Available";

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
    const thresholdInput = document.getElementById("invThreshold");
    const unitsInput = document.getElementById("invUnitsPerSale");
    const statusInput = document.getElementById("invStatus");

    const menuProductIds = getLinkedProductIds();
    const productName = nameInput ? nameInput.value.trim() : "";
    const category = categoryInput ? categoryInput.value.trim() : "";
    const price = priceInput ? Number(priceInput.value) : NaN;
    const stock = stockInput ? Number(stockInput.value) : NaN;
    const lowStockThreshold = thresholdInput ? Number(thresholdInput.value) : NaN;
    const unitsPerSale = unitsInput ? Number(unitsInput.value) : NaN;
    const status = statusInput ? statusInput.value : "Available";

    if (!productName || !Number.isFinite(price) || !Number.isFinite(stock)) {
        showToast("Please complete inventory product name, price, and stock before saving.", "warning");
        return null;
    }

    const payload = {
        productName,
        category,
        price,
        stock,
        status,
        lowStockThreshold: Number.isFinite(lowStockThreshold) ? Math.max(0, lowStockThreshold) : 10,
        unitsPerSale: Number.isFinite(unitsPerSale) ? Math.max(0, unitsPerSale) : 1,
        date: new Date().toLocaleDateString(),
        menuProductIds: menuProductIds
    };
    if (menuProductIds.length) payload.menuProductId = menuProductIds[0];
    return payload;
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
            showToast("Inventory item added successfully!");
            clearInventoryForm();
            closeInventoryModal();
            loadLiveInventoryData();
            if (typeof loadLiveMenuData === "function") loadLiveMenuData();
            return;
        }

        const errorPayload = await response.json().catch(() => null);
        throw new Error(errorPayload?.error || "Failed to create inventory item.");
    } catch (err) {
        console.error("❌ Inventory creation pipeline error:", err);
        showToast("Failed to save inventory item to database server.", "error");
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
        showToast("Failed to update inventory item.", "error");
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
        if (!response.ok) throw new Error("Failed to fetch inventory list");

        const items = await response.json();
        allInventory = items;
        populateInventoryLinkSelect();
        renderInventoryTable(items);
    } catch (err) {
        console.error("❌ Inventory data load error:", err);
    }
}

function renderInventoryTable(items) {
    const tbody = document.getElementById("inventoryTableBody");
    if (!tbody) return;

    const filtered = (items || []).filter(item => {
        const haystack = [item.productName, item.category].join(" ").toLowerCase();
        if (inventorySearch && !haystack.includes(inventorySearch)) return false;
        if (inventoryFilterCategory && item.category !== inventoryFilterCategory) return false;
        if (inventoryFilterStatus && item.status !== inventoryFilterStatus) return false;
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
        const totalValue = (items || []).reduce((sum, item) => sum + Number(item.price || 0) * Number(item.stock || 0), 0);
        const lowCount = (items || []).filter(item =>
            Number(item.stock || 0) <= Number(item.lowStockThreshold ?? 10)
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

    if (!filtered.length) {
        tbody.innerHTML = `
            <tr>
                <td colspan="10" style="text-align:center; color:#888; padding:22px;">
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
        const threshold = Number(item.lowStockThreshold ?? item.minStock ?? 10);
        const low = stock <= threshold;
        const maxStock = Number(item.maxStock) > 0 ? Number(item.maxStock) : Math.max(threshold * 3, stock, 50);
        const stockPercent = Math.min(100, Math.max(0, Math.round((stock / maxStock) * 100)));
        const today = new Date();
        today.setHours(0, 0, 0, 0);
        const expiringCutoff = new Date(today);
        expiringCutoff.setDate(expiringCutoff.getDate() + 5);
        const liveBatches = (item.batches || []).filter(batch => Number(batch.remainingQuantity) > 0 && batch.expirationDate);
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

        const linkedBadges = linkedIds.map(id => {
            const product = (allProducts || []).find(p => p._id === id);
            const name = product ? escapeHtml(product.name) : "Linked";
            return `<span class="inv-link-badge" title="Linked to: ${name}"><i class="fas fa-link"></i> ${name}</span>`;
        }).join(" ");

        return `
        <tr data-inventory-id="${escapeHtml(item._id)}"${String(item._id) === pendingInventoryNotificationId ? ' class="notification-target-row"' : ""}>
            <td>${escapeHtml(item.productName)}</td>
            <td>${escapeHtml(item.category)}</td>
            <td>₱${Number(item.price).toFixed(2)}</td>
            <td class="${low ? "low-stock-cell" : ""}">
                <div class="inv-stock-cell-wrap">
                    <span class="inv-stock-qty">${stock}</span>
                    <span class="inv-stock-pct" title="Stock level: ${stockPercent}% of capacity (${maxStock} max)">${stockPercent}%</span>
                </div>
                ${stock > 0 ? '<span class="inv-good-stock-badge">Good / Usable Stock</span>' : ""}
                ${expiryBadges ? `<div class="inv-expiry-alerts">${expiryBadges}</div>` : ""}
            </td>
            <td>${escapeHtml(String(item.lowStockThreshold ?? 10))}</td>
            <td>${escapeHtml(String(item.unitsPerSale ?? 1))}</td>
            <td>${linkedBadges || '<span class="inv-standalone-badge">Standalone</span>'}</td>
            <td>${escapeHtml(item.status)}</td>
            <td>${escapeHtml(item.date)}</td>
            <td>
                <button type="button" class="restock-btn" data-restock-id="${item._id}" data-restock-type="inventory"
                    title="Inspect and receive a delivery">Receive</button>
                <button type="button" class="loss-btn" data-loss-id="${item._id}"
                    title="Report loss or adjust batch stock">Report Loss / Adjust Stock</button>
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
