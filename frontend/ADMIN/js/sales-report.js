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
    const saveButton = document.getElementById("saveSalesTargetBtn");
    const loadButton = document.getElementById("loadSalesReportBtn");
    const exportButton = document.getElementById("exportSalesTargetXlsxBtn");
    if (!targetDate || !reportFrom || !reportTo) return;

    const today = currentLocalDateStamp();
    const monthStart = `${today.slice(0, 8)}01`;
    targetDate.value = today;
    reportFrom.value = monthStart;
    reportTo.value = today;

    targetDate.addEventListener("change", loadSelectedSalesTarget);
    saveButton?.addEventListener("click", saveSelectedSalesTarget);
    loadButton?.addEventListener("click", loadSalesTargetReport);
    exportButton?.addEventListener("click", exportSalesTargetReport);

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
        return;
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
    } catch (err) {
        console.error("Sales target save failed:", err);
        showToast(`Could not save sales target: ${err.message}`, "error");
    } finally {
        if (saveButton) saveButton.disabled = false;
    }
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
    body.innerHTML = '<tr><td colspan="8">Loading sales report…</td></tr>';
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
        body.innerHTML = '<tr><td colspan="8">Unable to load sales report.</td></tr>';
        renderSalesTargetSummary(null);
        console.error("Sales report load failed:", err);
        showToast(err.message, "error");
    }
}

function renderSalesTargetReport() {
    const body = document.getElementById("salesTargetReportBody");
    if (!body) return;
    if (!salesTargetReportRows.length) {
        body.innerHTML = '<tr><td colspan="8">No daily rows in this date range.</td></tr>';
        renderSalesTargetSummary(null);
        return;
    }
    body.innerHTML = salesTargetReportRows.map(row => `
        <tr>
            <td>${escapeHtml(formatSalesReportDate(row.date))}</td>
            <td>${salesReportMoney(row.targetSales)}</td>
            <td>${salesReportMoney(row.grossSales)}</td>
            <td>${salesReportMoney(row.voidsAndRefunds)}</td>
            <td>${salesReportMoney(row.netSales)}</td>
            <td>${salesReportMoney(row.wastedFoodCost)}</td>
            <td>${salesReportMoney(row.variance)}</td>
            <td>${row.achievementPercent == null ? "—" : `${Number(row.achievementPercent).toFixed(2)}%`}</td>
        </tr>
    `).join("");
    const today = currentLocalDateStamp();
    renderSalesTargetSummary(
        salesTargetReportRows.find(row => row.date === today)
        || salesTargetReportRows[0]
    );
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
        const sheet = workbook.addWorksheet("Sales Targets");
        sheet.columns = [
            { header: "Date", key: "date", width: 16 },
            { header: "Target Sales", key: "targetSales", width: 18 },
            { header: "Gross Sales", key: "grossSales", width: 18 },
            { header: "Voids & Refunds", key: "voidsAndRefunds", width: 20 },
            { header: "Net Sales", key: "netSales", width: 18 },
            { header: "Wasted Food Cost", key: "wastedFoodCost", width: 22 },
            { header: "Variance (Net - Target)", key: "variance", width: 25 },
            { header: "Achievement %", key: "achievementPercent", width: 18 }
        ];
        sheet.addRows(salesTargetReportRows.map(row => ({
            ...row,
            achievementPercent: row.achievementPercent == null ? null : Number(row.achievementPercent) / 100
        })));
        sheet.views = [{ state: "frozen", ySplit: 1 }];
        sheet.autoFilter = { from: "A1", to: "H1" };
        sheet.getRow(1).font = { bold: true, color: { argb: "FFFFFFFF" } };
        sheet.getRow(1).fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFA67C52" } };
        for (const column of ["B", "C", "D", "E", "F", "G"]) {
            sheet.getColumn(column).numFmt = '"₱"#,##0.00;[Red]("₱"#,##0.00);-';
        }
        sheet.getColumn("H").numFmt = "0.00%";
        const buffer = await workbook.xlsx.writeBuffer();
        const blob = new Blob([buffer], {
            type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
        });
        const url = URL.createObjectURL(blob);
        const link = document.createElement("a");
        link.href = url;
        link.download = `sales-target-report-${document.getElementById("salesReportFrom").value}-to-${document.getElementById("salesReportTo").value}.xlsx`;
        link.click();
        URL.revokeObjectURL(url);
    } catch (err) {
        console.error("Sales report Excel export failed:", err);
        showToast(`Could not export sales report: ${err.message}`, "error");
    } finally {
        if (button) button.disabled = false;
    }
}
