/* Reference Tables page and shared category-reference cache. */

let referenceCategoryCache = { Menu: [], Inventory: [] };
let referenceDiscountCache = [];
let referenceUnitCache = ["g", "mL", "pcs", "packs"];

async function loadReferenceUnits() {
    const response = await apiFetch("/api/reference/units");
    if (!response.ok) {
        const payload = await response.json().catch(() => null);
        throw new Error(payload?.error || "Failed to load inventory units.");
    }
    const units = await response.json();
    referenceUnitCache = Array.isArray(units) ? units : [];
    const select = document.getElementById("invUnit");
    if (select) {
        const current = select.value;
        select.innerHTML = referenceUnitCache.map(unit =>
            `<option value="${escapeHtml(unit)}">${escapeHtml(unit)}</option>`
        ).join("");
        select.value = referenceUnitCache.includes(current) ? current : (referenceUnitCache.includes("pcs") ? "pcs" : referenceUnitCache[0] || "");
    }
    return referenceUnitCache;
}

async function loadReferenceCategories(scope, includeInactive = false) {
    const query = new URLSearchParams({ scope });
    if (includeInactive) query.set("includeInactive", "true");
    const response = await apiFetch(`/api/reference/categories?${query}`);
    if (!response.ok) {
        const payload = await response.json().catch(() => null);
        throw new Error(payload?.error || `Failed to load ${scope.toLowerCase()} categories.`);
    }
    const categories = await response.json();
    referenceCategoryCache[scope] = categories;
    return categories;
}

function setupReferenceTables() {
    if (currentAdminRole !== "Admin") return;
    document.getElementById("saveReferenceUnitBtn")?.addEventListener("click", saveReferenceUnit);
    document.getElementById("saveReferenceCategoryBtn")?.addEventListener("click", saveReferenceCategory);
    document.getElementById("referenceCategoriesBody")?.addEventListener("click", handleReferenceCategoryAction);
    document.getElementById("saveReferenceDiscountBtn")?.addEventListener("click", saveReferenceDiscount);
    document.getElementById("clearReferenceDiscountBtn")?.addEventListener("click", clearReferenceDiscountForm);
    document.getElementById("referenceDiscountScope")?.addEventListener("change", updateDiscountCategoryVisibility);
    document.getElementById("referenceDiscountsBody")?.addEventListener("click", handleReferenceDiscountAction);
    document.querySelectorAll(".reference-go-inventory").forEach(button => button.addEventListener("click", () => {
        document.querySelector('.nav-btn[data-target="inventory-view"]')?.click();
    }));
    document.querySelector('.nav-btn[data-target="reference-view"]')?.addEventListener("click", loadReferenceTables);
    clearReferenceDiscountForm();
    loadReferenceTables();
}

async function saveReferenceUnit() {
    const input = document.getElementById("referenceUnitName");
    const button = document.getElementById("saveReferenceUnitBtn");
    const name = input?.value.trim() || "";
    if (!name) {
        showToast("Enter an inventory unit name.", "warning");
        input?.focus();
        return;
    }

    if (button) button.disabled = true;
    try {
        const response = await apiFetch("/api/reference/units", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ name })
        });
        if (!response.ok) {
            const payload = await response.json().catch(() => null);
            throw new Error(payload?.error || "Failed to add inventory unit.");
        }

        input.value = "";
        showToast(`Inventory unit "${name}" added.`);
        try {
            await loadReferenceItems();
        } catch (err) {
            console.error("Inventory unit added but reference refresh failed:", err);
            showToast(`Inventory unit "${name}" was added, but the list could not be refreshed.`, "warning");
        }
    } catch (err) {
        console.error("Inventory unit save failed:", err);
        showToast(err.message, "error");
    } finally {
        if (button) button.disabled = false;
    }
}

async function loadReferenceTables() {
    try {
        const [menuCategories, inventoryCategories, discounts] = await Promise.all([
            loadReferenceCategories("Menu", true),
            loadReferenceCategories("Inventory", true),
            apiFetch("/api/reference/discounts?includeInactive=true").then(async response => {
                if (!response.ok) {
                    const payload = await response.json().catch(() => null);
                    throw new Error(payload?.error || "Failed to load discount references.");
                }
                return response.json();
            })
        ]);
        referenceDiscountCache = discounts;
        renderReferenceCategories([...menuCategories, ...inventoryCategories]);
        renderReferenceDiscounts();
        renderDiscountCategoryOptions();
        await loadReferenceItems();
    } catch (err) {
        console.error("Reference tables load failed:", err);
        showToast(`Could not load reference tables: ${err.message}`, "error");
    }
}

function renderReferenceCategories(categories) {
    const body = document.getElementById("referenceCategoriesBody");
    if (!body) return;
    body.innerHTML = categories.map(category => `
        <tr data-category-id="${escapeHtml(category._id)}">
            <td>${escapeHtml(category.name)}</td>
            <td>${escapeHtml(category.scope)}</td>
            <td><span class="reference-status-${category.status === "Active" ? "active" : "inactive"}">${escapeHtml(category.status)}</span></td>
            <td>
                <button type="button" class="reference-action-btn" data-reference-category-action="edit">Edit</button>
                <button type="button" class="reference-action-btn" data-reference-category-action="toggle">${category.status === "Active" ? "Deactivate" : "Activate"}</button>
            </td>
        </tr>
    `).join("") || '<tr><td colspan="4">No category references yet.</td></tr>';
}

async function saveReferenceCategory() {
    const nameInput = document.getElementById("referenceCategoryName");
    const scopeInput = document.getElementById("referenceCategoryScope");
    const saveButton = document.getElementById("saveReferenceCategoryBtn");
    const id = document.getElementById("referenceCategoryId")?.value || "";
    const name = nameInput?.value.trim();
    if (!name) {
        showToast("Enter a category name.", "warning");
        return;
    }
    if (saveButton) saveButton.disabled = true;
    try {
        const response = await apiFetch(id ? `/api/reference/categories/${encodeURIComponent(id)}` : "/api/reference/categories", {
            method: id ? "PUT" : "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ name, scope: scopeInput?.value })
        });
        if (!response.ok) {
            const payload = await response.json().catch(() => null);
            throw new Error(payload?.error || "Failed to save category reference.");
        }
        nameInput.value = "";
        document.getElementById("referenceCategoryId").value = "";
        scopeInput.disabled = false;
        saveButton.textContent = "Add Category";
        showToast(id ? "Category updated." : "Category added.");
        await loadReferenceTables();
        await loadLiveMenuData();
        await loadLiveInventoryData();
    } catch (err) {
        console.error("Category reference save failed:", err);
        showToast(err.message, "error");
    } finally {
        if (saveButton) saveButton.disabled = false;
    }
}

async function handleReferenceCategoryAction(event) {
    const button = event.target.closest("[data-reference-category-action]");
    const row = button?.closest("[data-category-id]");
    if (!button || !row) return;
    const category = [...referenceCategoryCache.Menu, ...referenceCategoryCache.Inventory]
        .find(item => String(item._id) === row.dataset.categoryId);
    if (!category) return;
    if (button.dataset.referenceCategoryAction === "edit") {
        document.getElementById("referenceCategoryId").value = category._id;
        document.getElementById("referenceCategoryName").value = category.name;
        const scope = document.getElementById("referenceCategoryScope");
        scope.value = category.scope;
        scope.disabled = true;
        document.getElementById("saveReferenceCategoryBtn").textContent = "Save Category";
        document.getElementById("referenceCategoryName").focus();
        return;
    }
    try {
        const response = await apiFetch(`/api/reference/categories/${encodeURIComponent(category._id)}`, {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ status: category.status === "Active" ? "Inactive" : "Active" })
        });
        if (!response.ok) {
            const payload = await response.json().catch(() => null);
            throw new Error(payload?.error || "Failed to update category status.");
        }
        await loadReferenceTables();
        await loadLiveMenuData();
        await loadLiveInventoryData();
    } catch (err) {
        console.error("Category status update failed:", err);
        showToast(err.message, "error");
    }
}

function renderDiscountCategoryOptions(selectedIds = []) {
    const select = document.getElementById("referenceDiscountCategories");
    if (!select) return;
    const activeCategories = referenceCategoryCache.Menu.filter(category => category.status === "Active");
    select.innerHTML = activeCategories.map(category => `
        <option value="${escapeHtml(category._id)}"${selectedIds.includes(String(category._id)) ? " selected" : ""}>
            ${escapeHtml(category.name)}
        </option>
    `).join("");
}

function updateDiscountCategoryVisibility() {
    const scope = document.getElementById("referenceDiscountScope")?.value;
    const field = document.querySelector(".reference-category-picker");
    const select = document.getElementById("referenceDiscountCategories");
    const visible = scope === "specific_categories";
    if (field) {
        field.classList.toggle("is-visible", visible);
        field.setAttribute("aria-hidden", String(!visible));
    }
    if (select) select.disabled = !visible;
}

function renderReferenceDiscounts() {
    const body = document.getElementById("referenceDiscountsBody");
    if (!body) return;
    body.innerHTML = referenceDiscountCache.map(discount => `
        <tr data-discount-id="${escapeHtml(discount._id)}">
            <td>${escapeHtml(discount.discountName)}</td>
            <td>${escapeHtml(discount.discountType)} · ${discount.discountType === "percentage" ? `${Number(discount.discountValue)}%` : `₱${Number(discount.discountValue).toFixed(2)}`}</td>
            <td>${discount.isVatExempt ? "Exempt" : "Standard"}</td>
            <td>${discount.requiresIdAndName ? "Required" : "No"}</td>
            <td>${discount.applicableScope === "all_items" ? "All items" : "Selected categories"}</td>
            <td><span class="reference-status-${discount.status === "Active" ? "active" : "inactive"}">${escapeHtml(discount.status)}</span></td>
            <td>
                <button type="button" class="reference-action-btn" data-reference-discount-action="edit">Edit</button>
                <button type="button" class="reference-action-btn" data-reference-discount-action="toggle">${discount.status === "Active" ? "Deactivate" : "Activate"}</button>
            </td>
        </tr>
    `).join("") || '<tr><td colspan="7">No discount references yet.</td></tr>';
}

function clearReferenceDiscountForm() {
    const id = document.getElementById("referenceDiscountId");
    if (id) id.value = "";
    document.getElementById("referenceDiscountName").value = "";
    document.getElementById("referenceDiscountType").value = "percentage";
    document.getElementById("referenceDiscountValue").value = "";
    document.getElementById("referenceDiscountScope").value = "all_items";
    document.getElementById("referenceDiscountVatExempt").checked = false;
    document.getElementById("referenceDiscountRequiresId").checked = false;
    document.getElementById("referenceDiscountMaxItems").value = "1";
    renderDiscountCategoryOptions();
    updateDiscountCategoryVisibility();
    document.getElementById("saveReferenceDiscountBtn").textContent = "Add Discount";
}

function editReferenceDiscount(discount) {
    document.getElementById("referenceDiscountId").value = discount._id;
    document.getElementById("referenceDiscountName").value = discount.discountName;
    document.getElementById("referenceDiscountType").value = discount.discountType;
    document.getElementById("referenceDiscountValue").value = discount.discountValue;
    document.getElementById("referenceDiscountScope").value = discount.applicableScope;
    document.getElementById("referenceDiscountVatExempt").checked = Boolean(discount.isVatExempt);
    document.getElementById("referenceDiscountRequiresId").checked = Boolean(discount.requiresIdAndName);
    document.getElementById("referenceDiscountMaxItems").value = discount.maxItemsPerId ?? "";
    renderDiscountCategoryOptions((discount.categoryIds || []).map(String));
    updateDiscountCategoryVisibility();
    document.getElementById("saveReferenceDiscountBtn").textContent = "Save Discount";
    document.getElementById("referenceDiscountName").focus();
}

async function saveReferenceDiscount() {
    const id = document.getElementById("referenceDiscountId").value;
    const categorySelect = document.getElementById("referenceDiscountCategories");
    const maxItemsValue = document.getElementById("referenceDiscountMaxItems").value;
    const payload = {
        discountName: document.getElementById("referenceDiscountName").value.trim(),
        discountType: document.getElementById("referenceDiscountType").value,
        discountValue: Number(document.getElementById("referenceDiscountValue").value),
        isVatExempt: document.getElementById("referenceDiscountVatExempt").checked,
        requiresIdAndName: document.getElementById("referenceDiscountRequiresId").checked,
        maxItemsPerId: maxItemsValue ? Number(maxItemsValue) : 1,
        applicableScope: document.getElementById("referenceDiscountScope").value,
        categoryIds: Array.from(categorySelect.selectedOptions, option => option.value)
    };
    if (!payload.discountName || !Number.isFinite(payload.discountValue) || payload.discountValue <= 0) {
        showToast("Enter a discount name and a value greater than zero.", "warning");
        return;
    }
    if (payload.applicableScope === "specific_categories" && !payload.categoryIds.length) {
        showToast("Choose at least one menu category for this discount.", "warning");
        return;
    }
    const button = document.getElementById("saveReferenceDiscountBtn");
    button.disabled = true;
    try {
        const response = await apiFetch(id ? `/api/reference/discounts/${encodeURIComponent(id)}` : "/api/reference/discounts", {
            method: id ? "PUT" : "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload)
        });
        if (!response.ok) {
            const result = await response.json().catch(() => null);
            throw new Error(result?.error || "Failed to save discount reference.");
        }
        clearReferenceDiscountForm();
        showToast(id ? "Discount reference updated." : "Discount reference added.");
        await loadReferenceTables();
    } catch (err) {
        console.error("Discount reference save failed:", err);
        showToast(err.message, "error");
    } finally {
        button.disabled = false;
    }
}

async function handleReferenceDiscountAction(event) {
    const button = event.target.closest("[data-reference-discount-action]");
    const row = button?.closest("[data-discount-id]");
    if (!button || !row) return;
    const discount = referenceDiscountCache.find(item => String(item._id) === row.dataset.discountId);
    if (!discount) return;
    if (button.dataset.referenceDiscountAction === "edit") {
        editReferenceDiscount(discount);
        return;
    }
    try {
        const response = await apiFetch(`/api/reference/discounts/${encodeURIComponent(discount._id)}`, {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ status: discount.status === "Active" ? "Inactive" : "Active" })
        });
        if (!response.ok) {
            const payload = await response.json().catch(() => null);
            throw new Error(payload?.error || "Failed to update discount status.");
        }
        await loadReferenceTables();
    } catch (err) {
        console.error("Discount status update failed:", err);
        showToast(err.message, "error");
    }
}

async function loadReferenceItems() {
    const [inventory, units] = await Promise.all([
        apiFetch("/api/reference/inventory-items").then(async response => {
            if (!response.ok) throw new Error("Failed to load inventory item references.");
            const items = await response.json();
            return Array.isArray(items) ? items : [];
        }),
        loadReferenceUnits()
    ]);
    renderReferenceItems(inventory, units);
}

function renderReferenceItems(inventory, units = referenceUnitCache) {
    const inventoryBody = document.getElementById("referenceInventoryItemsBody");
    if (inventoryBody) {
        inventoryBody.innerHTML = inventory.map(item => `
            <tr><td>${escapeHtml(item.productName)}</td><td>${escapeHtml(item.category)}</td>
                <td>${escapeHtml(item.unit || "pcs")}</td><td>${escapeHtml(item.status)}</td></tr>
        `).join("") || '<tr><td colspan="4">No inventory items.</td></tr>';
    }
    const unitsBody = document.getElementById("referenceUnitsBody");
    if (unitsBody) {
        unitsBody.innerHTML = units.map(unit => `<tr><td>${escapeHtml(unit)}</td><td>Selectable for inventory quantities</td></tr>`).join("")
            || '<tr><td colspan="2">No units available.</td></tr>';
    }
}
