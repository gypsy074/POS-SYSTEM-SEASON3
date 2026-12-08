/* ==========================================================================
   settings.js — Owner email alerts settings panel
   Loads/saves the OwnerAlertSettings document via /api/settings/owner-alerts.
   ========================================================================== */

let ownerAlertSettings = null;

async function loadSettings() {
    const recipientsBox = document.getElementById("alertRecipients");
    const lowStockToggle = document.getElementById("lowStockToggle");
    const dailySummaryToggle = document.getElementById("dailySummaryToggle");
    const hourSelect = document.getElementById("dailySummaryHour");
    const statusLine = document.getElementById("smtpStatusLine");
    if (!recipientsBox) return;

    if (currentAdminRole === "Admin") await loadTaxDiscountPolicy();
    try {
        const response = await apiFetch("/api/settings/owner-alerts");
        if (!response.ok) throw new Error("Failed to load settings.");
        ownerAlertSettings = await response.json();

        recipientsBox.value = (ownerAlertSettings.recipients || []).join("\n");
        lowStockToggle.checked = Boolean(ownerAlertSettings.lowStockEnabled);
        dailySummaryToggle.checked = Boolean(ownerAlertSettings.dailySummaryEnabled);

        const currentHour = ownerAlertSettings.dailySummaryHour;
        hourSelect.innerHTML = "";
        for (let h = 0; h < 24; h++) {
            const option = document.createElement("option");
            option.value = h;
            option.textContent = `${String(h).padStart(2, "0")}:00`;
            if (h === currentHour) option.selected = true;
            hourSelect.appendChild(option);
        }

        if (statusLine) {
            statusLine.className = "settings-smtp-status " + (ownerAlertSettings.smtpConfigured ? "ok" : "err");
            statusLine.innerHTML = ownerAlertSettings.smtpConfigured
                ? '<i class="fas fa-check-circle"></i> Email sending is configured — alerts will be sent.'
                : '<i class="fas fa-exclamation-triangle"></i> Email sending is NOT configured — add SMTP_HOST/SMTP_USER/SMTP_PASS or RESEND_API_KEY + EMAIL_FROM to the server environment.';
        }
    } catch (err) {
        console.error("❌ Load settings error:", err);
        if (statusLine) {
            statusLine.className = "settings-smtp-status err";
            statusLine.textContent = "Failed to load settings.";
        }
    }
}

function setupSettingsForm() {
    const saveBtn = document.getElementById("saveAlertSettingsBtn");
    const testBtn = document.getElementById("testAlertEmailBtn");
    const taxSaveBtn = document.getElementById("saveTaxDiscountSettingsBtn");

    taxSaveBtn?.addEventListener("click", saveTaxDiscountPolicy);

    saveBtn?.addEventListener("click", async () => {
        const recipientsBox = document.getElementById("alertRecipients");
        const lowStockToggle = document.getElementById("lowStockToggle");
        const dailySummaryToggle = document.getElementById("dailySummaryToggle");
        const hourSelect = document.getElementById("dailySummaryHour");

        const recipients = recipientsBox.value
            .split("\n")
            .map(e => e.trim())
            .filter(Boolean);

        if (!recipients.length) {
            showToast("Add at least one recipient email.", "warning");
            recipientsBox.focus();
            return;
        }

        if (recipients.length > 5) {
            showToast("Maximum of 5 recipient emails.", "warning");
            return;
        }
        const emailRe = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
        if (recipients.some(e => !emailRe.test(e))) {
            showToast("One or more recipient emails are invalid.", "warning");
            return;
        }

        try {
            const response = await apiFetch("/api/settings/owner-alerts", {
                method: "PUT",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    recipients,
                    lowStockEnabled: lowStockToggle.checked,
                    dailySummaryEnabled: dailySummaryToggle.checked,
                    dailySummaryHour: Number(hourSelect.value)
                })
            });
            if (!response.ok) {
                const payload = await response.json().catch(() => null);
                throw new Error(payload?.error || "Failed to save settings.");
            }
            ownerAlertSettings = await response.json();
            showToast("Alert settings saved!");
            loadSettings();
        } catch (err) {
            console.error("❌ Save settings error:", err);
            showToast("Failed to save settings: " + err.message, "error");
        }
    });

    testBtn?.addEventListener("click", async () => {
        testBtn.disabled = true;
        try {
            const response = await apiFetch("/api/settings/owner-alerts/test", {
                method: "POST"
            });
            if (response.ok) {
                showToast("Sales summary preview sent — check your inbox!");
                return;
            }
            const payload = await response.json().catch(() => null);
            throw new Error(payload?.error || "Test email failed.");
        } catch (err) {
            console.error("❌ Test email error:", err);
            showToast("Test email failed: " + err.message, "error");
        } finally {
            testBtn.disabled = false;
        }
    });
}

async function loadTaxDiscountPolicy() {
    try {
        const response = await apiFetch("/api/settings/tax-discounts");
        if (!response.ok) {
            const payload = await response.json().catch(() => null);
            throw new Error(payload?.error || "Failed to load tax and discount settings.");
        }
        const policy = await response.json();
        document.getElementById("vatRateInput").value = String(policy.vatRate ?? 12);
        document.getElementById("pricesVatInclusiveToggle").checked = Boolean(policy.pricesVatInclusive);
        document.getElementById("maxEligibleItemsPerIdInput").value = String(policy.maxEligibleItemsPerId ?? 1);
    } catch (err) {
        console.error("Tax and discount settings load failed:", err);
        showToast(err.message, "error");
    }
}

async function saveTaxDiscountPolicy() {
    const button = document.getElementById("saveTaxDiscountSettingsBtn");
    const payload = {
        vatRate: Number(document.getElementById("vatRateInput").value),
        pricesVatInclusive: document.getElementById("pricesVatInclusiveToggle").checked,
        maxEligibleItemsPerId: Number(document.getElementById("maxEligibleItemsPerIdInput").value)
    };
    if (!Number.isFinite(payload.vatRate) || payload.vatRate < 0 || payload.vatRate > 100
        || !Number.isInteger(payload.maxEligibleItemsPerId) || payload.maxEligibleItemsPerId < 1) {
        showToast("Enter a VAT rate from 0 to 100 and an eligible item limit of at least 1.", "warning");
        return;
    }
    if (button) button.disabled = true;
    try {
        const response = await apiFetch("/api/settings/tax-discounts", {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload)
        });
        if (!response.ok) {
            const result = await response.json().catch(() => null);
            throw new Error(result?.error || "Failed to save tax and discount settings.");
        }
        showToast("Tax and discount settings saved. New orders will use this policy.");
    } catch (err) {
        console.error("Tax and discount settings save failed:", err);
        showToast(err.message, "error");
    } finally {
        if (button) button.disabled = false;
    }
}