/* Daily target management and Sales / Target report export. */

let salesTargetReportRows = [];

function currentLocalDateStamp(date = new Date()) {
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

function salesReportMoney(value) {
    return `₱${Number(value || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function formatSalesReportDate(dateStamp) {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateStamp || ""));
    return match ? `${match[3]}/${match[2]}/${match[1]}` : String(dateStamp || "");
}

function setupSalesTargetReport() {
    const targetDate = document.getElementById("salesTargetDate");
    const reportFrom = document.getElementById("salesReportFrom");
    const reportTo = document.getElementById("salesReportTo");
    const expenseFrom = document.getElementById("salesExpenseFrom");
    const expenseTo = document.getElementById("salesExpenseTo");
    const saveButton = document.getElementById("saveSalesTargetBtn");
    const loadButton = document.getElementById("loadSalesReportBtn");
    const loadExpensesButton = document.getElementById("loadSalesExpensesBtn");
    const monthToDateButton = document.getElementById("monthToDateExpensesBtn");
    const exportButton = document.getElementById("exportSalesTargetXlsxBtn");
    const expensesHelpButton = document.getElementById("salesExpenseHelpBtn");
    const expensesInfoDialog = document.getElementById("salesExpenseInfoDialog");
    const expensesInfoCloseButton = document.getElementById("salesExpenseInfoCloseBtn");
    if (!targetDate || !reportFrom || !reportTo) return;

    const today = currentLocalDateStamp();
    const monthStart = `${today.slice(0, 8)}01`;
    targetDate.value = today;
    reportFrom.value = monthStart;
    reportTo.value = today;
    if (expenseFrom) expenseFrom.value = monthStart;
    if (expenseTo) expenseTo.value = today;

    targetDate.addEventListener("change", loadSelectedSalesTarget);
    saveButton?.addEventListener("click", saveSelectedSalesTarget);
    loadButton?.addEventListener("click", loadSalesTargetReport);
    loadExpensesButton?.addEventListener("click", loadSalesExpensesBySelectedDates);
    monthToDateButton?.addEventListener("click", loadSalesExpensesMonthToDate);
    exportButton?.addEventListener("click", exportSalesTargetReport);
    expensesHelpButton?.addEventListener("click", () => expensesInfoDialog?.showModal());
    expensesInfoCloseButton?.addEventListener("click", () => expensesInfoDialog?.close());
    expensesInfoDialog?.addEventListener("click", event => {
        if (event.target === expensesInfoDialog) expensesInfoDialog.close();
    });

    if (currentAdminRole !== "Admin") {
        if (saveButton) saveButton.hidden = true;
        const amountInput = document.getElementById("salesTargetAmount");
        if (amountInput) amountInput.disabled = true;
    }

    loadSelectedSalesTarget();
    loadSalesTargetReport();
}

async function loadSelectedSalesTarget() {
    const dateInput = document.getElementById("salesTargetDate");
    const amountInput = document.getElementById("salesTargetAmount");
    if (!dateInput?.value || !amountInput) return;
    try {
        const response = await apiFetch(`/api/sales-targets?date=${encodeURIComponent(dateInput.value)}`);
        if (!response.ok) {
            const payload = await response.json().catch(() => null);
            throw new Error(payload?.error || "Failed to load the selected date's target.");
        }
        const target = await response.json();
        amountInput.value = target.targetAmount == null ? "" : String(target.targetAmount);
    } catch (err) {
        console.error("Sales target load failed:", err);
        showToast(err.message, "error");
    }
}

async function saveSelectedSalesTarget() {
    const dateInput = document.getElementById("salesTargetDate");
    const amountInput = document.getElementById("salesTargetAmount");
    const saveButton = document.getElementById("saveSalesTargetBtn");
    const targetAmount = Number(amountInput?.value);
    if (!dateInput?.value || !Number.isFinite(targetAmount) || targetAmount <= 0) {
        showToast("Choose a target date and enter an amount greater than zero.", "warning");
        return false;
    }
    if (saveButton) saveButton.disabled = true;
    try {
        const response = await apiFetch("/api/sales-targets", {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ targetDate: dateInput.value, targetAmount })
        });
        if (!response.ok) {
            const payload = await response.json().catch(() => null);
            throw new Error(payload?.error || "Failed to save the sales target.");
        }
        const saved = await response.json();
        amountInput.value = String(saved.targetAmount);
        showToast(`Sales target saved for ${saved.targetDate}.`);
        await loadSalesTargetReport();
        if (dateInput.value === currentLocalDateStamp()) {
            await loadLiveDashboardData(true);
        }
        return true;
    } catch (err) {
        console.error("Sales target save failed:", err);
        showToast(`Could not save sales target: ${err.message}`, "error");
        return false;
    } finally {
        if (saveButton) saveButton.disabled = false;
    }
}

function loadSalesExpensesBySelectedDates() {
    const from = document.getElementById("salesExpenseFrom")?.value;
    const to = document.getElementById("salesExpenseTo")?.value;
    if (!from || !to || from > to) {
        showToast("Choose valid expense dates with the start on or before the end.", "warning");
        return;
    }
    document.getElementById("salesReportFrom").value = from;
    document.getElementById("salesReportTo").value = to;
    loadSalesTargetReport();
}

function loadSalesExpensesMonthToDate() {
    const today = currentLocalDateStamp();
    const from = `${today.slice(0, 8)}01`;
    document.getElementById("salesExpenseFrom").value = from;
    document.getElementById("salesExpenseTo").value = today;
    document.getElementById("salesReportFrom").value = from;
    document.getElementById("salesReportTo").value = today;
    loadSalesTargetReport();
}

async function loadSalesTargetReport() {
    const from = document.getElementById("salesReportFrom")?.value;
    const to = document.getElementById("salesReportTo")?.value;
    const body = document.getElementById("salesTargetReportBody");
    if (!from || !to || !body) return;
    if (from > to) {
        showToast("Report start date must be on or before its end date.", "warning");
        return;
    }
    const expenseFrom = document.getElementById("salesExpenseFrom");
    const expenseTo = document.getElementById("salesExpenseTo");
    if (expenseFrom) expenseFrom.value = from;
    if (expenseTo) expenseTo.value = to;
    body.innerHTML = '<tr><td colspan="12">Loading sales report…</td></tr>';
    try {
        const response = await apiFetch(`/api/sales-report?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`);
        if (!response.ok) {
            const payload = await response.json().catch(() => null);
            throw new Error(payload?.error || "Failed to load sales report.");
        }
        const rows = await response.json();
        salesTargetReportRows = (Array.isArray(rows) ? rows : [])
            .slice()
            .sort((a, b) => String(b.date || "").localeCompare(String(a.date || "")));
        renderSalesTargetReport();
    } catch (err) {
        salesTargetReportRows = [];
        body.innerHTML = '<tr><td colspan="12">Unable to load sales report.</td></tr>';
        renderSalesTargetSummary(null);
        renderSalesExpenseSummary();
        console.error("Sales report load failed:", err);
        showToast(err.message, "error");
    }
}

function renderSalesTargetReport() {
    const body = document.getElementById("salesTargetReportBody");
    if (!body) return;
    if (!salesTargetReportRows.length) {
        body.innerHTML = '<tr><td colspan="12">No daily rows in this date range.</td></tr>';
        renderSalesTargetSummary(null);
        renderSalesExpenseSummary();
        return;
    }
    body.innerHTML = salesTargetReportRows.map(row => `
        <tr>
            <td>${escapeHtml(formatSalesReportDate(row.date))}</td>
            <td>${salesReportMoney(row.targetSales)}</td>
            <td>${salesReportMoney(row.grossSales)}</td>
            <td>${salesReportMoney(row.voidsAndRefunds)}</td>
            <td>${salesReportMoney(row.netSales)}</td>
            <td>${salesReportMoney(row.orderCogs)}</td>
            <td>${salesReportMoney(row.wastedFoodCost)}</td>
            <td>${salesReportMoney(row.totalExpenses)}</td>
            <td>${salesReportMoney(row.inventoryPurchases)}</td>
            <td>${Number(row.uncostedCompletedOrders || 0)}</td>
            <td>${salesReportMoney(row.variance)}</td>
            <td>${row.achievementPercent == null ? "—" : `${Number(row.achievementPercent).toFixed(2)}%`}</td>
        </tr>
    `).join("");
    const today = currentLocalDateStamp();
    renderSalesTargetSummary(
        salesTargetReportRows.find(row => row.date === today)
        || salesTargetReportRows[0]
    );
    renderSalesExpenseSummary();
}

function renderSalesExpenseSummary() {
    const periodEl = document.getElementById("salesExpensePeriod");
    const totalEl = document.getElementById("salesExpenseTotal");
    const cogsEl = document.getElementById("salesExpenseOrderCogs");
    const wasteEl = document.getElementById("salesExpenseWaste");
    const purchasesEl = document.getElementById("salesExpensePurchases");
    const coverageEl = document.getElementById("salesExpenseCoverage");
    if (!periodEl || !totalEl || !cogsEl || !wasteEl || !purchasesEl || !coverageEl) return;
    const from = document.getElementById("salesReportFrom")?.value;
    const to = document.getElementById("salesReportTo")?.value;
    const today = currentLocalDateStamp();
    const monthStart = `${today.slice(0, 8)}01`;
    const periodLabel = from === monthStart && to === today ? "Month to date" : "Selected period";
    periodEl.textContent = `${periodLabel} · ${formatSalesReportDate(from)} – ${formatSalesReportDate(to)}`;
    if (!salesTargetReportRows.length) {
        totalEl.textContent = cogsEl.textContent = wasteEl.textContent = purchasesEl.textContent = "—";
        coverageEl.textContent = "Inventory purchases are reported separately. Order COGS requires saved inventory-linked recipe costs.";
        return;
    }

    const totals = salesTargetReportRows.reduce((summary, row) => ({
        orderCogs: summary.orderCogs + Number(row.orderCogs || 0),
        waste: summary.waste + Number(row.wastedFoodCost || 0),
        inventoryPurchases: summary.inventoryPurchases + Number(row.inventoryPurchases || 0),
        uncostedOrders: summary.uncostedOrders + Number(row.uncostedCompletedOrders || 0)
    }), { orderCogs: 0, waste: 0, inventoryPurchases: 0, uncostedOrders: 0 });
    cogsEl.textContent = salesReportMoney(totals.orderCogs);
    wasteEl.textContent = salesReportMoney(totals.waste);
    totalEl.textContent = salesReportMoney(totals.orderCogs + totals.waste);
    purchasesEl.textContent = salesReportMoney(totals.inventoryPurchases);
    coverageEl.textContent = totals.uncostedOrders
        ? `${totals.uncostedOrders} completed order(s) have no complete saved recipe cost and are not fully included in Order COGS. Inventory purchases are shown separately to avoid double-counting.`
        : "Order COGS uses saved costs from inventory-linked recipes. Inventory purchases are shown separately to avoid double-counting.";
}

function renderSalesTargetSummary(row) {
    const dateEl = document.getElementById("salesTargetSummaryDate");
    const targetEl = document.getElementById("salesTargetSummaryTarget");
    const netEl = document.getElementById("salesTargetSummaryNet");
    const achievementEl = document.getElementById("salesTargetSummaryAchievement");
    const wasteEl = document.getElementById("salesTargetSummaryWaste");
    if (!dateEl || !targetEl || !netEl || !achievementEl || !wasteEl) return;
    if (!row) {
        dateEl.textContent = "No daily report data available.";
        targetEl.textContent = netEl.textContent = achievementEl.textContent = wasteEl.textContent = "—";
        return;
    }
    dateEl.textContent = `Daily summary · ${formatSalesReportDate(row.date)}`;
    targetEl.textContent = Number(row.targetSales) > 0 ? salesReportMoney(row.targetSales) : "No target";
    netEl.textContent = salesReportMoney(row.netSales);
    achievementEl.textContent = row.achievementPercent == null
        ? "—"
        : `${Number(row.achievementPercent).toFixed(1)}%`;
    wasteEl.textContent = salesReportMoney(row.wastedFoodCost);
}

async function exportSalesTargetReport() {
    const button = document.getElementById("exportSalesTargetXlsxBtn");
    if (!window.ExcelJS) {
        showToast("Excel export is unavailable. Check the internet connection and try again.", "error");
        return;
    }
    if (!salesTargetReportRows.length) {
        showToast("Load a report with daily rows before exporting.", "warning");
        return;
    }
    if (button) button.disabled = true;
    try {
        const workbook = new ExcelJS.Workbook();
        workbook.creator = "Season 3 POS";
        workbook.created = new Date();
        const sheet = workbook.addWorksheet("Sales Expenses");
        sheet.columns = [
            { header: "Date", key: "date", width: 16 },
            { header: "Target Sales", key: "targetSales", width: 18 },
            { header: "Gross Sales", key: "grossSales", width: 18 },
            { header: "Voids & Refunds", key: "voidsAndRefunds", width: 20 },
            { header: "Net Sales", key: "netSales", width: 18 },
            { header: "Order COGS", key: "orderCogs", width: 18 },
            { header: "Wasted Food Cost", key: "wastedFoodCost", width: 22 },
            { header: "Total Expenses", key: "totalExpenses", width: 18 },
            { header: "Inventory Purchases (separate)", key: "inventoryPurchases", width: 30 },
            { header: "Orders without full COGS", key: "uncostedCompletedOrders", width: 24 },
            { header: "Variance (Net - Target)", key: "variance", width: 25 },
            { header: "Achievement %", key: "achievementPercent", width: 18 }
        ];
        sheet.addRows(salesTargetReportRows.map(row => ({
            ...row,
            achievementPercent: row.achievementPercent == null ? null : Number(row.achievementPercent) / 100
        })));
        sheet.views = [{ state: "frozen", ySplit: 1 }];
        sheet.autoFilter = { from: "A1", to: "L1" };
        sheet.getRow(1).font = { bold: true, color: { argb: "FFFFFFFF" } };
        sheet.getRow(1).fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFA67C52" } };
        for (const column of ["B", "C", "D", "E", "F", "G", "H", "I", "K"]) {
            sheet.getColumn(column).numFmt = '"₱"#,##0.00;[Red]("₱"#,##0.00);-';
        }
        sheet.getColumn("J").numFmt = "0";
        sheet.getColumn("L").numFmt = "0.00%";
        const buffer = await workbook.xlsx.writeBuffer();
        const blob = new Blob([buffer], {
            type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
        });
        const url = URL.createObjectURL(blob);
        const link = document.createElement("a");
        link.href = url;
        link.download = `sales-expense-report-${document.getElementById("salesReportFrom").value}-to-${document.getElementById("salesReportTo").value}.xlsx`;
        link.click();
        URL.revokeObjectURL(url);
    } catch (err) {
        console.error("Sales report Excel export failed:", err);
        showToast(`Could not export sales report: ${err.message}`, "error");
    } finally {
        if (button) button.disabled = false;
    }
}
