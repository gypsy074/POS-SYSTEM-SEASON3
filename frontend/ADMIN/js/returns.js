let supplierReturnSources = [];
let returnRecords = [];

function isReturnBatchExpired(batch) {
    if (!batch?.expirationDate) return false;
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    return new Date(batch.expirationDate) < today;
}

function setupReturns() {
    document.getElementById("createSupplierReturnBtn")?.addEventListener("click", createSupplierReturn);
    document.getElementById("supplierReturnSource")?.addEventListener("change", updateSupplierReturnFields);
    document.getElementById("returnsTableBody")?.addEventListener("click", handleReturnAction);
    document.getElementById("supplierReturnQuantity")?.addEventListener("input", event => {
        const input = event.currentTarget;
        const whole = String(input.value || "").split(/[.,]/, 1)[0].replace(/\D/g, "");
        if (whole) input.value = String(Math.min(999, Number(whole)));
    });
    loadReturnData();
}

async function loadReturnData() {
    try {
        const [returnsResponse, inventoryResponse] = await Promise.all([
            apiFetch("/api/returns"),
            apiFetch("/api/inventory")
        ]);
        for (const [response, label] of [
            [returnsResponse, "return history"],
            [inventoryResponse, "inventory batches"]
        ]) {
            if (!response.ok) {
                const error = await response.json().catch(() => null);
                throw new Error(error?.error || `Could not load ${label}.`);
            }
        }
        const [returns, inventory] = await Promise.all([
            returnsResponse.json(),
            inventoryResponse.json()
        ]);
        returnRecords = (Array.isArray(returns) ? returns : []).filter(record => record.type === "Supplier");
        supplierReturnSources = (Array.isArray(inventory) ? inventory : []).flatMap(item =>
            (Array.isArray(item.batches) ? item.batches : [])
                .filter(batch => Number(batch.remainingQuantity) > 0)
                .filter(batch => batch.classification === "Defective / Damaged on Delivery"
                    || isReturnBatchExpired(batch))
                .map(batch => ({ ...batch, item }))
        );
        renderSupplierReturnSources();
        renderReturnHistory();
    } catch (err) {
        console.error("Returns data load failed:", err);
        showToast(`Could not load return data: ${err.message}`, "error");
    }
}

function renderSupplierReturnSources() {
    const select = document.getElementById("supplierReturnSource");
    if (!select) return;
    select.innerHTML = `<option value="">Select defective or expired batch</option>` + supplierReturnSources.map(source => {
        const expired = isReturnBatchExpired(source);
        const condition = source.classification === "Defective / Damaged on Delivery" ? "Defective" : "Expired";
        const supplier = source.supplierName || source.item?.supplierName || "Supplier not set";
        return `<option value="${escapeHtml(source._id)}"
            data-supplier="${escapeHtml(source.supplierName || source.item?.supplierName || "")}"
            data-quantity="${Number(source.remainingQuantity)}">
            ${escapeHtml(source.item?.productName || "Inventory supply")} · Batch ${escapeHtml(source.batchNumber || "N/A")} · ${condition}${expired && source.classification === "Defective / Damaged on Delivery" ? " / Expired" : ""}: ${Number(source.remainingQuantity)} ${escapeHtml(source.item?.unit || "")} · ${escapeHtml(supplier)}
        </option>`;
    }).join("");
    updateSupplierReturnFields();
}

function updateSupplierReturnFields() {
    const select = document.getElementById("supplierReturnSource");
    const option = select?.selectedOptions?.[0];
    const supplierInput = document.getElementById("supplierReturnSupplier");
    const quantityInput = document.getElementById("supplierReturnQuantity");
    if (supplierInput && option?.dataset.supplier && !supplierInput.value.trim()) {
        supplierInput.value = option.dataset.supplier;
    }
    if (quantityInput) {
        const hasSelection = Boolean(option?.value);
        const maxQuantity = hasSelection
            ? Math.min(999, Math.floor(Number(option?.dataset.quantity) || 0))
            : 999;
        quantityInput.max = String(maxQuantity);
        quantityInput.disabled = hasSelection && maxQuantity < 1;
        if (option?.dataset.quantity) quantityInput.placeholder = `Up to ${option.dataset.quantity}`;
        if (maxQuantity < 1) quantityInput.value = "";
        else if (Number(quantityInput.value) > maxQuantity) quantityInput.value = String(maxQuantity);
    }
}

async function createSupplierReturn() {
    const button = document.getElementById("createSupplierReturnBtn");
    const payload = {
        inventoryBatchId: document.getElementById("supplierReturnSource")?.value || "",
        supplierName: document.getElementById("supplierReturnSupplier")?.value.trim() || "",
        quantity: Number(document.getElementById("supplierReturnQuantity")?.value),
        creditAmount: Number(document.getElementById("supplierReturnCredit")?.value || 0),
        status: document.getElementById("supplierReturnStatus")?.value || "Pending",
        reason: document.getElementById("supplierReturnReason")?.value.trim() || ""
    };
    if (!payload.inventoryBatchId || !payload.supplierName || !Number.isInteger(payload.quantity)
        || payload.quantity < 1 || payload.quantity > 999) {
        showToast("Select a defective or expired batch, confirm its supplier, and enter a whole-number quantity from 1 to 999.", "warning");
        return;
    }
    if (payload.status === "Credited" && payload.creditAmount <= 0) {
        showToast("Enter an expected credit greater than zero for a Credited return.", "warning");
        return;
    }
    button.disabled = true;
    try {
        const response = await apiFetch("/api/returns/supplier", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload)
        });
        if (!response.ok) {
            const result = await response.json().catch(() => null);
            throw new Error(result?.error || "Failed to log supplier return.");
        }
        document.getElementById("supplierReturnQuantity").value = "";
        document.getElementById("supplierReturnCredit").value = "0";
        document.getElementById("supplierReturnStatus").value = "Pending";
        document.getElementById("supplierReturnReason").value = "";
        showToast("Supplier return logged as Pending; returned quantity removed from inventory.");
        await Promise.all([
            loadReturnData(),
            typeof loadLiveInventoryData === "function" ? loadLiveInventoryData() : Promise.resolve()
        ]);
    } catch (err) {
        console.error("Supplier return creation failed:", err);
        showToast(err.message, "error");
    } finally {
        button.disabled = false;
    }
}

function renderReturnHistory() {
    const body = document.getElementById("returnsTableBody");
    if (!body) return;
    body.innerHTML = returnRecords.map(record => `
        <tr data-return-id="${escapeHtml(record._id)}">
            <td>${escapeHtml(record.supplierName)}</td>
            <td>${escapeHtml(record.productName)}${record.batchNumber ? `<small>Batch ${escapeHtml(record.batchNumber)}</small>` : ""}</td>
            <td>${Number(record.quantity)} ${escapeHtml(record.category || "")}</td>
            <td><select data-return-status aria-label="Supplier return status">
                ${["Pending", "Returned", "Credited", "Rejected"].map(status =>
                    `<option value="${status}"${record.status === status ? " selected" : ""}>${status}</option>`
                ).join("")}
            </select></td>
            <td><label class="return-credit-input">₱<input type="number" min="0" step="0.01" value="${Number(record.creditAmount || 0)}" data-return-credit aria-label="Supplier credit amount"></label></td>
            <td>${new Date(record.date).toLocaleString()}</td>
            <td><button type="button" class="reference-action-btn" data-save-return-status>Save status</button></td>
        </tr>
    `).join("") || `<tr><td colspan="7" class="tx-empty">No supplier returns have been recorded.</td></tr>`;
}

async function handleReturnAction(event) {
    const button = event.target.closest("[data-save-return-status]");
    const row = button?.closest("[data-return-id]");
    if (!button || !row) return;
    const status = row.querySelector("[data-return-status]")?.value;
    const creditAmount = Number(row.querySelector("[data-return-credit]")?.value || 0);
    button.disabled = true;
    try {
        const response = await apiFetch(`/api/returns/${encodeURIComponent(row.dataset.returnId)}/status`, {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ status, creditAmount })
        });
        if (!response.ok) {
            const result = await response.json().catch(() => null);
            throw new Error(result?.error || "Failed to update supplier return.");
        }
        showToast("Supplier return status updated.");
        await loadReturnData();
    } catch (err) {
        console.error("Supplier return status update failed:", err);
        showToast(err.message, "error");
    } finally {
        button.disabled = false;
    }
}
