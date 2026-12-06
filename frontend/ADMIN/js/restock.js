/* ==========================================================================
   restock.js — Quick restock flow for menu products and supply items.
   A small modal asks for the quantity (+ optional reason), calls the
   product/inventory restock endpoint, and refreshes the affected views.
    Entry points: menu table rows and inventory table rows.
   ========================================================================== */

let restockRequest = null;

function openRestockModal({ id, type, label, suggested }) {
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
                            <label class="restock-field-label" for="restockGoodQty">Good quantity</label>
                            <input type="number" class="restock-field" id="restockGoodQty" min="0" step="0.001" inputmode="decimal">
                        </div>
                        <div>
                            <label class="restock-field-label" for="restockDefectiveQty">Defective / damaged</label>
                            <input type="number" class="restock-field" id="restockDefectiveQty" min="0" step="0.001" inputmode="decimal">
                        </div>
                        <div>
                            <label class="restock-field-label" for="restockPurchaseDate">Purchase date</label>
                            <input type="date" class="restock-field" id="restockPurchaseDate">
                        </div>
                        <div>
                            <label class="restock-field-label" for="restockExpirationDate">Expiration date</label>
                            <input type="date" class="restock-field" id="restockExpirationDate">
                        </div>
                        <div>
                            <label class="restock-field-label" for="restockUnitCost">Unit cost</label>
                            <input type="number" class="restock-field" id="restockUnitCost" min="0" step="0.01" inputmode="decimal">
                        </div>
                        <div class="restock-field-wide">
                            <label class="restock-field-label" for="restockRemarks">Remarks (optional)</label>
                            <input type="text" class="restock-field" id="restockRemarks" maxlength="300" placeholder="Inspection notes">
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

    document.getElementById("restockModalTitle").textContent = type === "inventory" ? `Inspect delivery: ${label}` : `Restock ${label}`;
    document.getElementById("restockModalSub").textContent = type === "inventory"
        ? "Only accepted good quantity enters usable stock. Delivery defects are logged for supplier return."
        : "Menu item — stock will be raised by the quantity below.";
    document.getElementById("restockOkBtn").textContent = type === "inventory" ? "Record Inspection" : "Restock";

    const qtyInput = document.getElementById("restockQty");
    const reasonInput = document.getElementById("restockReason");
    const simpleFields = document.getElementById("restockSimpleFields");
    const receivingFields = document.getElementById("restockReceivingFields");
    overlay.querySelector(".confirm-modal").classList.toggle("receiving-inspection-modal", type === "inventory");
    qtyInput.value = suggested ? String(suggested) : "";
    reasonInput.value = "";
    simpleFields.hidden = type === "inventory";
    receivingFields.hidden = type !== "inventory";
    if (type === "inventory") {
        document.getElementById("restockGoodQty").value = "";
        document.getElementById("restockDefectiveQty").value = "";
        document.getElementById("restockPurchaseDate").value = new Date().toISOString().slice(0, 10);
        document.getElementById("restockExpirationDate").value = "";
        document.getElementById("restockUnitCost").value = "";
        document.getElementById("restockRemarks").value = "";
    }

    restockRequest = { id, type, label };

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
            const goodQuantity = Number(document.getElementById("restockGoodQty").value || 0);
            const defectiveQuantity = Number(document.getElementById("restockDefectiveQty").value || 0);
            if (![goodQuantity, defectiveQuantity].every(value => Number.isFinite(value) && value >= 0) || goodQuantity + defectiveQuantity <= 0) {
                showToast("Enter a good or defective quantity above zero.", "warning");
                document.getElementById("restockGoodQty").focus();
                return;
            }
            const unitCostValue = document.getElementById("restockUnitCost").value;
            const receiving = {
                goodQuantity,
                defectiveQuantity,
                purchaseDate: document.getElementById("restockPurchaseDate").value,
                expirationDate: document.getElementById("restockExpirationDate").value,
                unitCost: unitCostValue === "" ? undefined : Number(unitCostValue),
                remarks: document.getElementById("restockRemarks").value.trim()
            };
            close();
            await doRestock({ id: req.id, type: req.type, label: req.label, receiving });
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

async function doRestock({ id, type, label, quantity, reason, receiving }) {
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
            ? `Received "${label}": ${receiving.goodQuantity} good, ${receiving.defectiveQuantity} defective.`
            : `Restocked "${label}" +${quantity}.`);
        if (typeof loadLiveInventoryData === "function") loadLiveInventoryData();
        if (typeof loadLiveMenuData === "function") loadLiveMenuData();
        if (typeof loadInsights === "function") loadInsights();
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
            if (item) openRestockModal({ id: item._id, type: "inventory", label: item.productName });
        });
    }

}