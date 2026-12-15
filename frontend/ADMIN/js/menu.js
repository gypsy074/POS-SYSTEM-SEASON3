/* ==========================================================================
   menu.js — Menu management module
   Handles: CRUD for menu items, image upload, Add button state fix.
   ========================================================================== */

// ── Setup ──────────────────────────────────────────────────────────────────

function openMenuModal(title) {
    const overlay = document.getElementById("menuModalOverlay");
    if (!overlay) return;
    if (title) {
        const titleEl = document.getElementById("menuModalTitle");
        if (titleEl) titleEl.innerHTML = title;
    }
    overlay.classList.add("open");
}

function closeMenuModal() {
    const overlay = document.getElementById("menuModalOverlay");
    if (overlay) overlay.classList.remove("open");
    document.querySelectorAll(".menu-row-selected").forEach(row => row.classList.remove("menu-row-selected"));
}

function setupMenuTableSelection() {
    const menuTableBody = document.getElementById("menuItemsTableBody");
    if (!menuTableBody) return;

    menuTableBody.addEventListener("click", event => {
        const row = event.target.closest("tr[data-product-id]");
        if (!row) return;

        const product = allProducts.find(item => item._id === row.dataset.productId);
        if (product) {
            selectMenuRow(product);
            openMenuModal(`<i class="fas fa-edit"></i> Edit Menu Item: <em>${escapeHtml(product.name)}</em>`);
        }
    });
}

let menuTableSearch = "";
let menuTableCategory = "";
let menuTableAvailability = "";
let pendingMenuNotificationProductId = "";

function prepareMenuProductNotification(productId) {
    pendingMenuNotificationProductId = String(productId);
    menuTableSearch = "";
    menuTableCategory = "";
    menuTableAvailability = "";
    const search = document.getElementById("menuTableSearch");
    const category = document.getElementById("menuTableCategoryFilter");
    const availability = document.getElementById("menuTableAvailabilityFilter");
    if (search) search.value = "";
    if (category) category.value = "";
    if (availability) availability.value = "";
}

function getMenuStockStatus(product, inventory = null) {
    const inventoryItems = inventory || (typeof allInventory !== "undefined" ? allInventory : []);
    const linkedSupplies = (inventoryItems || []).filter(item => {
        const linkedIds = Array.isArray(item.menuProductIds) ? item.menuProductIds.map(String) : [];
        if (item.menuProductId) linkedIds.push(String(item.menuProductId));
        return linkedIds.includes(String(product._id));
    });
    if (linkedSupplies.length && typeof computeMenuStockStatus === "function") {
        const supplyStatuses = linkedSupplies.map(item => {
            const usableSupply = Number(item.stock || 0);
            const threshold = Number(item.lowStockThreshold ?? item.reorderThreshold ?? item.minStock ?? 0);
            const storedMax = Number(item.maxStock);
            const maxStock = Number.isFinite(storedMax) && storedMax > 0
                ? storedMax
                : Math.max(usableSupply, threshold * 4, 1);
            return computeMenuStockStatus(
                item.stock,
                maxStock,
                item.unitsPerSale,
                threshold
            );
        });
        const saleableServings = Math.max(0, Math.min(...supplyStatuses.map(status => status.saleableServings)));
        const status = supplyStatuses.some(result => result.status === "Out of Stock")
            ? "Out of Stock"
            : supplyStatuses.some(result => result.status === "Low Stock")
                ? "Low Stock"
                : "Fresh / In Stock";
        return { status, saleableServings };
    }

    const stock = Number(product.stock ?? 0);
    if (typeof computeMenuStockStatus === "function") {
        const result = computeMenuStockStatus(
            stock,
            0,
            product.maxStock,
            1,
            product.lowStockThreshold ?? 0
        );
        return { status: result.status, saleableServings: result.saleableServings };
    }
    return {
        status: stock <= 0 ? "Out of Stock"
            : stock <= Number(product.lowStockThreshold ?? 10) ? "Low Stock"
                : "Fresh / In Stock",
        saleableServings: stock
    };
}

function getMenuAvailability(product) {
    const status = getMenuStockStatus(product).status;
    return status === "Out of Stock" ? "out-of-stock"
        : status === "Low Stock" ? "low-stock"
            : "available";
}

function normalizeMenuCategoryName(category) {
    return String(category || "").trim().replace(/\s+/g, " ");
}

let menuPage = 1;

function setupMenuTableFilters() {
    const search = document.getElementById("menuTableSearch");
    const category = document.getElementById("menuTableCategoryFilter");
    const availability = document.getElementById("menuTableAvailabilityFilter");
    if (search) {
        search.addEventListener("input", () => {
            menuTableSearch = search.value.trim().toLowerCase();
            menuPage = 1;
            renderMenuTable(allProducts);
        });
    }
    if (category) {
        category.addEventListener("change", () => {
            menuTableCategory = category.value;
            menuPage = 1;
            renderMenuTable(allProducts);
        });
    }
    if (availability) {
        availability.addEventListener("change", () => {
            menuTableAvailability = availability.value;
            menuPage = 1;
            renderMenuTable(allProducts);
        });
    }

    window.addEventListener("pos:menu-stock-update", () => {
        if (activePanelId === "menu-view") loadLiveMenuData();
    });
}

function setupMenuActionButtons() {
    document.querySelectorAll("[data-menu-action]").forEach(button => {
        button.addEventListener("click", () => {
            const action = button.getAttribute("data-menu-action");
            if (action === "add")    addMenuItem();
            if (action === "update") updateMenuItem();
            if (action === "delete") deleteMenuItem();
            if (action === "clear")  clearMenuForm();
        });
    });

    ["productNameInput", "priceInput"].forEach(id => {
        const input = document.getElementById(id);
        if (!input) return;
        input.addEventListener("keydown", event => {
            if (event.key === "Enter") addMenuItem();
        });
    });

    const openAddBtn = document.getElementById("openAddMenuModalBtn");
    if (openAddBtn) {
        openAddBtn.addEventListener("click", () => {
            clearMenuForm();
            openMenuModal('<i class="fas fa-utensils"></i> Add Menu Item');
        });
    }

    const closeBtn = document.getElementById("closeMenuModalBtn");
    if (closeBtn) closeBtn.addEventListener("click", closeMenuModal);

    const cancelBtn = document.getElementById("cancelMenuModalBtn");
    if (cancelBtn) cancelBtn.addEventListener("click", closeMenuModal);

    const overlay = document.getElementById("menuModalOverlay");
    if (overlay) {
        overlay.addEventListener("click", event => {
            if (event.target === overlay) closeMenuModal();
        });
    }

    document.addEventListener("keydown", event => {
        if (event.key === "Escape") {
            const menuOverlay = document.getElementById("menuModalOverlay");
            if (menuOverlay && menuOverlay.classList.contains("open")) closeMenuModal();
        }
    });

    updateMenuButtonStates(false);
}

function setupImageUploadEngine() {
    const importBtn = document.getElementById("importBtn");
    const fileInput = document.getElementById("menuImageInput");
    if (!importBtn || !fileInput) return;

    importBtn.addEventListener("click", () => fileInput.click());

    fileInput.addEventListener("change", event => {
        const file = event.target.files && event.target.files[0];
        if (!file) {
            selectedImageData = "";
            renderImagePreview("");
            return;
        }

        compressImage(file, 800, 0.72)
            .then(compressed => {
                selectedImageData = compressed;
                renderImagePreview(selectedImageData);
            })
            .catch(() => {
                // Fallback: raw FileReader
                const reader = new FileReader();
                reader.onload = e => {
                    selectedImageData = e.target.result;
                    renderImagePreview(selectedImageData);
                };
                reader.readAsDataURL(file);
            });
    });
}

// ── Button State Control ───────────────────────────────────────────────────

/**
 * Controls Add / Update / Remove button enable states.
 * When a row is selected the Add button is greyed out to prevent duplication.
 * @param {boolean} hasSelection - true when a table row is selected
 */
function updateMenuButtonStates(hasSelection) {
    const addBtn    = document.querySelector('[data-menu-action="add"]');
    const updateBtn = document.querySelector('[data-menu-action="update"]');
    const deleteBtn = document.querySelector('[data-menu-action="delete"]');

    if (addBtn) {
        addBtn.disabled = hasSelection;
        addBtn.style.opacity = hasSelection ? "0.4" : "1";
        addBtn.style.cursor  = hasSelection ? "not-allowed" : "pointer";
    }
    if (updateBtn) updateBtn.disabled = !hasSelection;
    if (deleteBtn) deleteBtn.disabled = !hasSelection;
}

// ── Row Selection ──────────────────────────────────────────────────────────

function selectMenuRow(product) {
    selectedProductId  = product._id;
    selectedImageData  = product.image || "";

    const productNameInput = document.getElementById("productNameInput");
    const priceInput       = document.getElementById("priceInput");
    const categorySelect   = document.getElementById("categorySelect");
    const statusSelect     = document.getElementById("statusSelect");
    const minStockInput    = document.getElementById("minStockInput");
    const maxStockInput    = document.getElementById("maxStockInput");
    const lowStockInput    = document.getElementById("lowStockInput");
    const prepSelect       = document.getElementById("preparationStationSelect");

    if (productNameInput) productNameInput.value = product.name || "";
    if (priceInput)       priceInput.value       = product.price ?? "";
    if (categorySelect)   categorySelect.value   = product.category || "Coffee";
    if (statusSelect)     statusSelect.value     = product.status   || "Available";
    if (minStockInput)    minStockInput.value    = product.minStock ?? "";
    if (maxStockInput)    maxStockInput.value    = product.maxStock ?? "";
    if (lowStockInput)    lowStockInput.value    = product.lowStockThreshold ?? "";
    if (prepSelect)       prepSelect.value       = product.preparationStation || "Kitchen";

    renderImagePreview(selectedImageData);
    updateMenuButtonStates(true); // ← grey out Add, enable Update/Remove

    document.querySelectorAll(".menu-row-selected").forEach(row => row.classList.remove("menu-row-selected"));
    const selectedRow = document.querySelector(`tr[data-product-id="${product._id}"]`);
    if (selectedRow) selectedRow.classList.add("menu-row-selected");
}

// ── Image Preview ──────────────────────────────────────────────────────────

function renderImagePreview(imageData) {
    const previewBox  = document.getElementById("imagePreviewBox");
    const previewIcon = document.getElementById("previewIcon");
    const previewText = document.getElementById("previewText");
    if (!previewBox || !previewIcon || !previewText) return;

    if (!imageData) {
        previewBox.style.backgroundImage = "none";
        previewIcon.style.display = "block";
        previewText.style.display = "block";
        previewText.innerText = "No Image Uploaded";
        return;
    }

    previewIcon.style.display = "none";
    previewText.style.display = "none";
    previewBox.style.backgroundImage    = `url('${imageData}')`;
    previewBox.style.backgroundSize     = "contain";
    previewBox.style.backgroundPosition = "center";
    previewBox.style.backgroundRepeat   = "no-repeat";
}

// ── Form Reset ─────────────────────────────────────────────────────────────

function clearMenuForm() {
    selectedProductId = null;
    selectedImageData = "";

    const productNameInput = document.getElementById("productNameInput");
    const priceInput       = document.getElementById("priceInput");
    const categorySelect   = document.getElementById("categorySelect");
    const statusSelect     = document.getElementById("statusSelect");
    const minStockInput    = document.getElementById("minStockInput");
    const maxStockInput    = document.getElementById("maxStockInput");
    const lowStockInput    = document.getElementById("lowStockInput");
    const prepSelect       = document.getElementById("preparationStationSelect");
    const fileInput        = document.getElementById("menuImageInput");

    if (productNameInput) productNameInput.value = "";
    if (priceInput)       priceInput.value       = "";
    if (categorySelect)   categorySelect.value   = "Coffee";
    if (statusSelect)     statusSelect.value     = "Available";
    if (minStockInput)    minStockInput.value    = "10";
    if (maxStockInput)    maxStockInput.value    = "50";
    if (lowStockInput)    lowStockInput.value    = "10";
    if (prepSelect)       prepSelect.value       = "Kitchen";
    if (fileInput)        fileInput.value        = "";

    renderImagePreview("");
    updateMenuButtonStates(false); // ← re-enable Add

    const titleEl = document.getElementById("menuModalTitle");
    if (titleEl) titleEl.innerHTML = '<i class="fas fa-utensils"></i> Add Menu Item';

    document.querySelectorAll(".menu-row-selected").forEach(row => row.classList.remove("menu-row-selected"));
}

// ── Payload Builder ────────────────────────────────────────────────────────

function getMenuPayload() {
    const nameInput      = document.getElementById("productNameInput");
    const priceInput     = document.getElementById("priceInput");
    const categorySelect = document.getElementById("categorySelect");
    const statusSelect   = document.getElementById("statusSelect");
    const minStockInput  = document.getElementById("minStockInput");
    const maxStockInput  = document.getElementById("maxStockInput");
    const lowStockInput  = document.getElementById("lowStockInput");
    const prepSelect     = document.getElementById("preparationStationSelect");

    const name     = nameInput      ? nameInput.value.trim()  : "";
    const price    = priceInput     ? Number(priceInput.value) : NaN;
    const category = categorySelect ? categorySelect.value     : "";
    const status   = statusSelect   ? statusSelect.value       : "Available";
    const minStock = minStockInput ? Number(minStockInput.value) : NaN;
    const maxStock = maxStockInput ? Number(maxStockInput.value) : NaN;
    const lowStockThreshold = lowStockInput ? Number(lowStockInput.value) : NaN;
    const preparationStation = prepSelect ? prepSelect.value : "Kitchen";

    if (!name || !Number.isFinite(price) || price < 0) {
        showToast("Please complete the product name and a valid price before saving.", "warning");
        return null;
    }

    const safeMinStock = Number.isFinite(minStock) ? Math.max(0, minStock) : 10;
    const safeMaxStock = Number.isFinite(maxStock) ? Math.max(safeMinStock, maxStock) : Math.max(safeMinStock, 50);

    const payload = {
        name,
        price,
        category,
        status,
        minStock: safeMinStock,
        maxStock: safeMaxStock,
        lowStockThreshold: Number.isFinite(lowStockThreshold) ? Math.max(0, lowStockThreshold) : 10,
        preparationStation,
        image: selectedImageData ||
            (selectedProductId
                ? (allProducts.find(p => p._id === selectedProductId)?.image || "")
                : "")
    };
    return payload;
}

// ── Categories ──────────────────────────────────────────────────────────────

function setupCategoryManager() {
    const addBtn = document.getElementById("addCategoryBtn");
    const input = document.getElementById("newCategoryInput");
    if (addBtn) addBtn.addEventListener("click", addCategory);
    if (input) input.addEventListener("keydown", event => {
        if (event.key === "Enter") addCategory();
    });

    const list = document.getElementById("categoryManagerList");
    if (!list) return;
    list.addEventListener("click", event => {
        const item = event.target.closest(".category-manager-item");
        if (!item) return;
        const name = item.dataset.category;
        const action = event.target.closest("[data-cat-action]")?.dataset.catAction;
        if (action === "rename") startRenameCategory(item, name);
        if (action === "rename-save") {
            const input = item.querySelector("input");
            finishRenameCategory(item, name, input ? input.value.trim() : "");
        }
        if (action === "rename-cancel") loadCategories();
        if (action === "delete") deleteCategory(name);
    });
}

async function loadCategories() {
    try {
        const references = await loadReferenceCategories("Menu");
        const categories = references.filter(category => category.status === "Active").map(category => category.name);
        populateCategorySelect(categories);
        renderCategoryManager(categories);
    } catch (err) {
        console.error("❌ Category load fault:", err);
    }
}

function populateCategorySelect(categories) {
    const select = document.getElementById("categorySelect");
    if (!select) return;
    const current = select.value;
    select.innerHTML = categories
        .map(cat => `<option value="${escapeHtml(cat)}">${escapeHtml(cat)}</option>`)
        .join("") || `<option value="">Add an active menu category in Reference Menu</option>`;
    select.value = categories.includes(current) ? current : (categories[0] || "");
}

function renderCategoryManager(categories) {
    const list = document.getElementById("categoryManagerList");
    if (!list) return;

    const counts = (allProducts || []).reduce((map, product) => {
        const cat = product.category || "Uncategorized";
        map[cat] = (map[cat] || 0) + 1;
        return map;
    }, {});

    list.innerHTML = categories.map(category => `
        <div class="category-manager-item" data-category="${escapeHtml(category)}">
            <span class="category-manager-name">${escapeHtml(category)}</span>
            <span class="category-manager-count">${counts[category] || 0} product(s)</span>
            <span class="category-manager-actions">
                <button type="button" class="category-manager-btn" data-cat-action="rename">Rename</button>
                <button type="button" class="category-manager-btn danger" data-cat-action="delete">Delete</button>
            </span>
        </div>
    `).join("") || `<span class="category-manager-count">No categories yet — add one or create a product with a new category.</span>`;
}

async function addCategory() {
    const input = document.getElementById("newCategoryInput");
    if (!input) return;
    const name = input.value.trim();
    if (!name) {
        showToast("Enter a category name first.", "warning");
        return;
    }
    try {
        const response = await apiFetch("/api/categories", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ name })
        });
        if (response.ok) {
            showToast(`Category "${name}" created.`);
            input.value = "";
            loadCategories();
            return;
        }
        const errorPayload = await response.json().catch(() => null);
        showToast(errorPayload?.error || `Failed to create category (HTTP ${response.status}).`, "error");
    } catch (err) {
        showToast(`Failed to create category. ${err.message}`, "error");
    }
}

function startRenameCategory(item, oldName) {
    const nameEl = item.querySelector(".category-manager-name");
    if (!nameEl) return;
    const actionsEl = item.querySelector(".category-manager-actions");
    const input = document.createElement("input");
    input.value = oldName;
    nameEl.replaceWith(input);
    actionsEl.innerHTML = `
        <button type="button" class="category-manager-btn" data-cat-action="rename-save">Save</button>
        <button type="button" class="category-manager-btn danger" data-cat-action="rename-cancel">Cancel</button>`;
    input.focus();
    input.select();
}

async function finishRenameCategory(item, oldName, newName) {
    if (!newName || newName === oldName) {
        loadCategories();
        return;
    }
    try {
        const response = await apiFetch(`/api/categories/${encodeURIComponent(oldName)}`, {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ name: newName })
        });
        if (response.ok) {
            showToast(`Category "${oldName}" renamed to "${newName}".`);
            loadCategories();
            loadLiveMenuData();
            return;
        }
        const errorPayload = await response.json().catch(() => null);
        showToast(errorPayload?.error || `Failed to rename category (HTTP ${response.status}).`, "error");
        loadCategories();
    } catch (err) {
        showToast(`Failed to rename category. ${err.message}`, "error");
        loadCategories();
    }
}

async function deleteCategory(name) {
    const counts = (allProducts || []).filter(p => p.category === name).length;
    const confirmed = await showConfirmModal({
        title: "Delete category?",
        message: counts > 0
            ? `"${name}" still has ${counts} product(s). You must move them to another category first — deleting is blocked while products use it.`
            : `Category "${name}" is empty and will be removed.`,
        confirmLabel: "Delete",
        danger: true
    });
    if (!confirmed) return;
    try {
        const response = await apiFetch(`/api/categories/${encodeURIComponent(name)}`, {
            method: "DELETE"
        });
        if (response.ok) {
            showToast(`Category "${name}" deleted.`);
            loadCategories();
            return;
        }
        const errorPayload = await response.json().catch(() => null);
        showToast(errorPayload?.error || `Failed to delete category (HTTP ${response.status}).`, "error");
        loadCategories();
    } catch (err) {
        showToast(`Failed to delete category. ${err.message}`, "error");
    }
}

// ── CRUD Operations ────────────────────────────────────────────────────────

async function addMenuItem() {
    const payload = getMenuPayload();
    if (!payload) return;

    try {
        const response = await apiFetch("/api/products", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload)
        });

        if (response.ok) {
            showToast("New menu item uploaded to MongoDB!");
            clearMenuForm();
            closeMenuModal();
            loadLiveMenuData();
            return;
        }

        const errorPayload = await response.json().catch(() => null);
        const reason = errorPayload?.error || `HTTP ${response.status}`;
        showToast(`Failed to save product. ${reason}`, "error");
    } catch (err) {
        console.error("❌ Product creation pipeline error:", err);
        showToast(`Failed to save product. ${err.message}`, "error");
    }
}

async function updateMenuItem() {
    if (!selectedProductId) {
        showToast("Please select a menu product row from the table first before updating.", "warning");
        return;

    }

    const payload = getMenuPayload();
    if (!payload) return;

    try {
        const response = await apiFetch(`/api/products/${selectedProductId}`, {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload)
        });

        if (response.ok) {
          showToast("Menu item configuration updated on MongoDB!");
          clearMenuForm();
          closeMenuModal();
          await loadLiveMenuData();
          // Automatically reload the inventory table so stock reflects immediately
          if (typeof loadLiveInventoryData === "function") {
              await loadLiveInventoryData();
          }
          return;
      }

        const errorPayload = await response.json().catch(() => null);
        const reason = errorPayload?.error || `HTTP ${response.status}`;
        showToast(`Failed to update product. ${reason}`, "error");
    } catch (err) {
        console.error("❌ Update communication fault:", err);
        showToast(`Failed to update product. ${err.message}`, "error");
    }
}

async function deleteMenuItem() {
    if (!selectedProductId) {
        showToast("Please select a menu product row from the table first to delete.", "warning");
        return;
    }

    const product = allProducts.find(p => p._id === selectedProductId);
    const confirmed = await showConfirmModal({
        title: "Delete menu item?",
        message: product
            ? `"${product.name}" will be permanently removed from the menu. This cannot be undone.`
            : "This menu item will be permanently removed. This cannot be undone.",
        confirmLabel: "Delete",
        danger: true
    });
    if (!confirmed) return;

    try {
        const response = await apiFetch(`/api/products/${selectedProductId}`, {
            method: "DELETE"
        });

        if (response.ok) {
            showToast("Menu item completely deleted from the system.");
            clearMenuForm();         // ← clears form AND re-enables Add
            closeMenuModal();
            loadLiveMenuData();
            return;
        }

        const errorPayload = await response.json().catch(() => null);
        throw new Error(errorPayload?.error || "Failed to delete product");
    } catch (err) {
        console.error("❌ Delete database pipeline fault:", err);
        showToast("Failed to delete product.", "error");
    }
}

// ── Table Renderer ─────────────────────────────────────────────────────────

async function loadLiveMenuData() {
    try {
        const [productsResponse, inventoryResponse] = await Promise.all([
            apiFetch("/api/products"),
            apiFetch("/api/inventory")
        ]);
        if (!productsResponse.ok) throw new Error("Failed to pull product list");
        if (!inventoryResponse.ok) throw new Error("Failed to pull inventory list");

        const [products, inventory] = await Promise.all([
            productsResponse.json(),
            inventoryResponse.json()
        ]);
        if (!Array.isArray(products) || !Array.isArray(inventory)) {
            throw new Error("Menu or inventory response was not a list");
        }
        allProducts = products;
        allInventory = inventory;

        await loadCategories();
        renderMenuTable(products);
        renderSalesCharts(latestOrders, products);

        if (selectedProductId && !products.some(p => p._id === selectedProductId)) {
            clearMenuForm();
        }
    } catch (err) {
        console.error("❌ Menu table render mapping fault:", err);
    }
}

function renderMenuTable(products) {
    const tbody = document.getElementById("menuItemsTableBody");
    if (!tbody) return;

    const categoryFilter = document.getElementById("menuTableCategoryFilter");
    if (categoryFilter) {
        const referenceCategories = typeof referenceCategoryCache !== "undefined"
            && Array.isArray(referenceCategoryCache.Menu)
            ? referenceCategoryCache.Menu
                .filter(category => category.status === "Active")
                .map(category => category.name)
            : [];
        const categoriesByKey = new Map();
        [...referenceCategories, ...allProducts.map(product => product.category)]
            .map(normalizeMenuCategoryName)
            .filter(Boolean)
            .forEach(category => {
                const key = category.toLocaleLowerCase();
                if (!categoriesByKey.has(key)) categoriesByKey.set(key, category);
            });
        const categories = [...categoriesByKey.values()]
            .sort((a, b) => a.localeCompare(b));
        const currentValue = normalizeMenuCategoryName(categoryFilter.value).toLocaleLowerCase();
        categoryFilter.innerHTML = `<option value="">All Categories</option>${
            categories.map(category => `<option value="${escapeHtml(category)}">${escapeHtml(category)}</option>`).join("")
        }`;
        categoryFilter.value = categoriesByKey.get(currentValue) || "";
        menuTableCategory = categoryFilter.value;
    }

    const visibleProducts = products
        .filter(product => !menuTableCategory
            || normalizeMenuCategoryName(product.category).toLocaleLowerCase() === menuTableCategory.toLocaleLowerCase())
        .filter(product => !menuTableAvailability || getMenuAvailability(product) === menuTableAvailability)
        .filter(product => !menuTableSearch || [
            product.name, product.category, product.status, product.date
        ].join(" ").toLowerCase().includes(menuTableSearch))
        .slice()
        .sort((a, b) => String(a.name || "").localeCompare(String(b.name || ""), undefined, { sensitivity: "base" }));
    if (pendingMenuNotificationProductId) {
        const targetIndex = visibleProducts.findIndex(product => String(product._id) === pendingMenuNotificationProductId);
        if (targetIndex >= 0) menuPage = Math.floor(targetIndex / ADMIN_PAGE_SIZE) + 1;
    }
    const totalPages = Math.max(1, Math.ceil(visibleProducts.length / ADMIN_PAGE_SIZE));
    menuPage = Math.min(menuPage, totalPages);
    const pageProducts = visibleProducts.slice((menuPage - 1) * ADMIN_PAGE_SIZE, menuPage * ADMIN_PAGE_SIZE);

    const invList = (Array.isArray(window.allInventory) ? window.allInventory : (typeof allInventory !== "undefined" && Array.isArray(allInventory) ? allInventory : []));

    tbody.innerHTML = pageProducts.map(product => {
        const linkedInv = invList.filter(inv => {
            const ids = Array.isArray(inv.menuProductIds) ? inv.menuProductIds.map(String) : [];
            if (inv.menuProductId) ids.push(String(inv.menuProductId));
            return ids.includes(String(product._id));
        });
        const linkedBadge = linkedInv.length
            ? `<span class="inv-link-badge" title="Linked to supplies: ${linkedInv.map(i => escapeHtml(i.productName)).join(', ')}" style="margin-left: 6px; font-size: 0.72rem; padding: 2px 6px;"><i class="fas fa-link"></i> Linked</span>`
            : "";
        const stockStatus = getMenuStockStatus(product, invList);
        const availability = stockStatus.status === "Out of Stock" ? "out-of-stock"
            : stockStatus.status === "Low Stock" ? "low-stock" : "available";
        const stockLabel = stockStatus.status;
        const stock = stockStatus.saleableServings;
        const isNotificationTarget = String(product._id) === pendingMenuNotificationProductId;

        return `
        <tr data-product-id="${escapeHtml(product._id)}"${isNotificationTarget ? ' class="notification-target-row"' : ""}>
            <td>${escapeHtml(product.name)}${linkedBadge}</td>
            <td>${escapeHtml(product.category)}</td>
            <td>₱${Number(product.price).toFixed(2)}</td>
            <td class="menu-stock-cell menu-stock-${availability}">
                ${stock}
            </td>
            <td><span class="menu-availability-badge menu-availability-${availability}">${stockLabel}</span></td>
            <td>${escapeHtml(product.date)}</td>
            <td><button type="button" class="reference-action-btn menu-edit-btn"
                aria-label="Edit ${escapeHtml(product.name)}">Edit</button></td>
        </tr>
    `;
    }).join("") || `<tr><td colspan="7" class="tx-empty">No menu items match the current filter.</td></tr>`;
    renderAdminPagination("menuPagination", menuPage, totalPages, page => {
        menuPage = page;
        renderMenuTable(allProducts);
    });
    if (pendingMenuNotificationProductId) {
        const targetRow = Array.from(tbody.querySelectorAll("tr[data-product-id]"))
            .find(row => row.dataset.productId === pendingMenuNotificationProductId);
        pendingMenuNotificationProductId = "";
        if (targetRow) targetRow.scrollIntoView({ block: "center", behavior: "smooth" });
    }
}
