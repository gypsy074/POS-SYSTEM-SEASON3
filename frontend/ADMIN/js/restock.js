/* ==========================================================================
   restock.js — Quick restock flow for menu products and supply items.
   A small modal asks for the quantity (+ optional reason), calls the
   product/inventory restock endpoint, and refreshes the affected views.
    Entry points: menu table rows and inventory table rows.
   ========================================================================== */

let restockRequest = null;

function restockDateInputValue(date = new Date()) {
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

function openRestockModal({ id, type, label, suggested, item = null }) {
    let overlay = document.getElementById("restockModalOverlay");
    if (!overlay) {
        overlay = document.createElement("div");
        overlay.id = "restockModalOverlay";
        overlay.className = "confirm-modal-overlay restock-modal-overlay";
        overlay.innerHTML = `
            <div class="confirm-modal restock-modal">
                <div class="confirm-modal-icon"><i class="fas fa-boxes-stacked"></i></div>
                <h3 class="confirm-modal-title" id="restockModalTitle"></h3>
                <p class="confirm-modal-message" id="restockModalSub"></p>
                <div id="restockSimpleFields">
                    <label class="restock-field-label" for="restockQty">Quantity to add</label>
                    <input type="number" class="restock-field" id="restockQty" min="1" step="1" inputmode="numeric">
                    <label class="restock-field-label" for="restockReason">Reason (optional)</label>
                    <input type="text" class="restock-field" id="restockReason" placeholder="Manual restock" maxlength="100">
                </div>
                <div id="restockReceivingFields" hidden>
                    <div class="restock-field-grid">
                        <div>
                            <label class="restock-field-label" for="restockPurchaseUnitName">Purchase unit</label>
                            <input type="text" class="restock-field" id="restockPurchaseUnitName" maxlength="40">
                        </div>
                        <div>
                            <label class="restock-field-label" for="restockPurchaseUnitSize">Contents per purchase unit</label>
                            <input type="number" class="restock-field" id="restockPurchaseUnitSize" min="0.001" step="0.001" inputmode="decimal">
                        </div>
                        <div>
                            <label class="restock-field-label" for="restockGoodQty">Good packages received</label>
                            <input type="number" class="restock-field" id="restockGoodQty" min="0" max="999" step="1" inputmode="numeric">
                        </div>
                        <div>
                            <label class="restock-field-label" for="restockDefectiveQty">Defective packages</label>
                            <input type="number" class="restock-field" id="restockDefectiveQty" min="0" max="999" step="1" inputmode="numeric">
                        </div>
                        <div class="restock-field-wide">
                            <small class="restock-field-help" id="restockPackageConversionHint"></small>
                        </div>
                        <div>
                            <label class="restock-field-label" for="restockSupplierName">Supplier</label>
                            <input type="text" class="restock-field" id="restockSupplierName" maxlength="120">
                        </div>
                        <div>
                            <label class="restock-field-label" for="restockPurchaseDate">Date received</label>
                            <input type="date" class="restock-field" id="restockPurchaseDate">
                        </div>
                        <div>
                            <label class="restock-field-label" for="restockExpirationDate">Expiration / Best-before (N/A if non-perishable)</label>
                            <input type="date" class="restock-field" id="restockExpirationDate">
                        </div>
                        <div>
                            <label class="restock-field-label" id="restockUnitCostLabel" for="restockUnitCost">Price upon purchase</label>
                            <input type="number" class="restock-field" id="restockUnitCost" min="0" step="0.01" inputmode="decimal">
                            <small class="restock-field-help" id="restockUnitCostHelp">Enter the purchase price for one package.</small>
                        </div>
                        <div class="restock-field-wide">
                            <label class="restock-field-label" for="restockRemarks">Remarks (optional)</label>
                            <input type="text" class="restock-field" id="restockRemarks" maxlength="300" placeholder="Restock notes">
                        </div>
                    </div>
                </div>
                <div class="confirm-modal-actions">
                    <button type="button" class="confirm-btn confirm-btn-cancel" id="restockCancelBtn">Cancel</button>
                    <button type="button" class="confirm-btn confirm-btn-primary" id="restockOkBtn">Restock</button>
                </div>
            </div>`;
        document.body.appendChild(overlay);
    }

    document.getElementById("restockModalTitle").textContent = `Restock ${label}`;
    document.getElementById("restockModalSub").textContent = type === "inventory"
        ? "Add good stock to inventory. Any defective quantity is recorded separately."
        : "Menu item — stock will be raised by the quantity below.";
    document.getElementById("restockOkBtn").textContent = "Restock";

    const qtyInput = document.getElementById("restockQty");
    const reasonInput = document.getElementById("restockReason");
    const simpleFields = document.getElementById("restockSimpleFields");
    const receivingFields = document.getElementById("restockReceivingFields");
    overlay.querySelector(".confirm-modal").classList.toggle("receiving-inspection-modal", type === "inventory");
    qtyInput.value = suggested ? String(suggested) : "";
    reasonInput.value = "";
    simpleFields.hidden = type === "inventory";
    receivingFields.hidden = type !== "inventory";
    restockRequest = { id, type, label, item };
    if (type === "inventory") {
        document.getElementById("restockGoodQty").value = "";
        document.getElementById("restockDefectiveQty").value = "";
        document.getElementById("restockPurchaseUnitName").value = item?.purchaseUnitName || "unit";
        const purchaseUnitSize = Number(item?.purchaseUnitSize) > 0 ? Number(item.purchaseUnitSize) : 1;
        document.getElementById("restockPurchaseUnitSize").value = String(purchaseUnitSize);
        document.getElementById("restockPurchaseDate").value = restockDateInputValue();
        document.getElementById("restockExpirationDate").value = "";
        document.getElementById("restockRemarks").value = "";
        document.getElementById("restockSupplierName").value = item?.supplierName || "";
        const latestGoodBatch = (item?.batches || [])
            .filter(batch => batch.classification === "Good / Usable Stock" && Number.isFinite(Number(batch.unitCost)))
            .sort((a, b) => new Date(b.purchaseDate || 0) - new Date(a.purchaseDate || 0))[0];
        const originalUnitCost = latestGoodBatch
            ? Number(latestGoodBatch.unitCost)
            : Number(item?.price);
        document.getElementById("restockUnitCost").value = Number.isFinite(originalUnitCost)
            ? String(Number((originalUnitCost * purchaseUnitSize).toFixed(2)))
            : "0";
        document.getElementById("restockUnitCostLabel").textContent =
            `Unit cost (per ${item?.purchaseUnitName || "unit"})`;
        document.getElementById("restockUnitCostHelp").textContent =
            `Enter the purchase price for one package; cost per ${item?.unit || "pcs"} is calculated from its contents.`;
        updateRestockExpiryAvailability(item);
        updateRestockPackageConversionHint();
        ["restockGoodQty", "restockDefectiveQty", "restockPurchaseUnitName", "restockPurchaseUnitSize"]
            .forEach(id => {
                document.getElementById(id).oninput = updateRestockPackageConversionHint;
            });
    }

    const overlayEl = overlay;
    const close = () => {
        overlayEl.classList.remove("open");
        document.removeEventListener("keydown", onKey);
        restockRequest = null;
    };

    const onKey = e => {
        if (e.key === "Escape") close();
        if (e.key === "Enter") { e.preventDefault(); submitRestock(); }
    };

    const submitRestock = async () => {
        const req = restockRequest;
        if (req.type === "inventory") {
            const goodPackageQuantity = Number(document.getElementById("restockGoodQty").value || 0);
            const defectivePackageQuantity = Number(document.getElementById("restockDefectiveQty").value || 0);
            const purchaseUnitSize = Number(document.getElementById("restockPurchaseUnitSize").value);
            const purchaseUnitName = document.getElementById("restockPurchaseUnitName").value.trim();
            const purchasePriceInput = document.getElementById("restockUnitCost").value;
            const purchasePrice = Number(purchasePriceInput);
            if (![goodPackageQuantity, defectivePackageQuantity].every(value => Number.isInteger(value) && value >= 0 && value <= 999)
                || goodPackageQuantity + defectivePackageQuantity <= 0) {
                showToast("Enter a whole number of good or defective packages above zero.", "warning");
                document.getElementById("restockGoodQty").focus();
                return;
            }
            if (!Number.isFinite(purchaseUnitSize) || purchaseUnitSize <= 0 || !purchaseUnitName) {
                showToast("Enter the purchase unit and the contents in inventory units for each package.", "warning");
                document.getElementById("restockPurchaseUnitSize").focus();
                return;
            }
            if (purchasePriceInput.trim() === "" || !Number.isFinite(purchasePrice) || purchasePrice < 0) {
                showToast("Enter a valid price upon purchase.", "warning");
                document.getElementById("restockUnitCost").focus();
                return;
            }
            const receiving = {
                goodPackageQuantity,
                defectivePackageQuantity,
                purchaseUnitName,
                purchaseUnitSize,
                purchasePrice,
                purchaseDate: document.getElementById("restockPurchaseDate").value,
                expirationDate: document.getElementById("restockExpirationDate").value,
                supplierName: document.getElementById("restockSupplierName").value.trim(),
                remarks: document.getElementById("restockRemarks").value.trim()
            };
            close();
            await doRestock({ id: req.id, type: req.type, label: req.label, item: req.item, receiving });
            return;
        }
        const quantity = Number(qtyInput.value);
        if (!Number.isFinite(quantity) || quantity <= 0) {
            showToast("Restock quantity must be a number above zero.", "warning");
            qtyInput.focus();
            return;
        }
        const reason = reasonInput.value.trim();
        close();
        await doRestock({ id: req.id, type: req.type, label: req.label, quantity, reason });
    };

    overlay.onclick = e => { if (e.target === overlayEl) close(); };
    document.addEventListener("keydown", onKey);
    document.getElementById("restockOkBtn").onclick = submitRestock;
    document.getElementById("restockCancelBtn").onclick = close;
    overlayEl.classList.add("open");
    (type === "inventory" ? document.getElementById("restockGoodQty") : qtyInput).focus();
}

function updateRestockExpiryAvailability(item) {
    const expiry = document.getElementById("restockExpirationDate");
    if (!expiry) return;
    const nonPerishable = item?.itemType === "Non-Perishable";
    expiry.disabled = nonPerishable;
    if (nonPerishable) expiry.value = "";
}

function updateRestockPackageConversionHint() {
    const hint = document.getElementById("restockPackageConversionHint");
    if (!hint) return;
    const packageName = document.getElementById("restockPurchaseUnitName")?.value.trim() || "unit";
    const packageSize = Number(document.getElementById("restockPurchaseUnitSize")?.value);
    const goodCount = Number(document.getElementById("restockGoodQty")?.value || 0);
    const defectiveCount = Number(document.getElementById("restockDefectiveQty")?.value || 0);
    const unit = restockRequest?.item?.unit || "pcs";
    if (!Number.isFinite(packageSize) || packageSize <= 0) {
        hint.textContent = `Enter the amount of ${unit} contained in one ${packageName}.`;
        return;
    }
    hint.textContent = `1 ${packageName} = ${packageSize} ${unit}. Good stock: ${goodCount * packageSize} ${unit}; defective: ${defectiveCount * packageSize} ${unit}.`;
}

async function doRestock({ id, type, label, item, quantity, reason, receiving }) {
    const endpoint = type === "inventory"
        ? `/api/inventory/${id}/restock`
        : `/api/products/${id}/restock`;

    try {
        const response = await apiFetch(endpoint, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(type === "inventory" ? receiving : { quantity, reason })
        });

        if (!response.ok) {
            const errorPayload = await response.json().catch(() => null);
            throw new Error(errorPayload?.error || "Failed to restock item.");
        }

        showToast(type === "inventory"
            ? `Restocked "${label}": ${receiving.goodPackageQuantity} ${receiving.purchaseUnitName} (${receiving.goodPackageQuantity * receiving.purchaseUnitSize} ${item?.unit || "units"}) good, ${receiving.defectivePackageQuantity} ${receiving.purchaseUnitName} (${receiving.defectivePackageQuantity * receiving.purchaseUnitSize} ${item?.unit || "units"}) defective.`
            : `Restocked "${label}" +${quantity}.`);
        const refreshTasks = [];
        let inventoryRefresh;
        if (typeof loadLiveInventoryData === "function") {
            inventoryRefresh = loadLiveInventoryData();
            refreshTasks.push(inventoryRefresh);
        }
        if (typeof loadLiveMenuData === "function") refreshTasks.push(loadLiveMenuData());
        if (typeof loadInsights === "function") refreshTasks.push(loadInsights());
        const refreshResults = await Promise.allSettled(refreshTasks);
        const inventoryRefreshResult = inventoryRefresh ? refreshResults[0] : null;
        if (inventoryRefreshResult?.status === "rejected" || inventoryRefreshResult?.value === false) {
            showToast("Restock was saved, but the inventory list could not be refreshed.", "warning");
        }
        if (typeof renderAdminDailyRestockList === "function") renderAdminDailyRestockList();
        if (typeof renderNotifications === "function") renderNotifications();
    } catch (err) {
        console.error("❌ Restock pipeline error:", err);
        showToast(`Failed to restock "${label}": ${err.message || "Unknown server error."}`, "error");
    }
}

function setupRestockButtons() {
    // Menu table rows — restock without triggering row selection.
    const menuTbody = document.getElementById("menuItemsTableBody");
    if (menuTbody) {
        menuTbody.addEventListener("click", event => {
            const btn = event.target.closest("[data-restock-id][data-restock-type]");
            if (!btn || btn.dataset.restockType !== "menu") return;
            event.stopPropagation();
            const product = allProducts.find(p => p._id === btn.dataset.restockId);
            if (product) openRestockModal({ id: product._id, type: "menu", label: product.name });
        });
    }

    // Inventory table rows — same pattern.
    const invTbody = document.getElementById("inventoryTableBody");
    if (invTbody) {
        invTbody.addEventListener("click", event => {
            const btn = event.target.closest("[data-restock-id][data-restock-type]");
            if (!btn || btn.dataset.restockType !== "inventory") return;
            event.stopPropagation();
            const item = allInventory.find(i => i._id === btn.dataset.restockId);
            if (item) openRestockModal({ id: item._id, type: "inventory", label: item.productName, item });
        });
    }

}