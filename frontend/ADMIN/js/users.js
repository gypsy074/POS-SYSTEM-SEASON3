/* ==========================================================================
   users.js — User account management module
   Handles: CRUD for crew user accounts.
   ========================================================================== */

// ── Setup ──────────────────────────────────────────────────────────────────

let refreshUserPasswordStrength = () => {};

function setupUserTableSelection() {
    const userTableBody = document.getElementById("userTableBody");
    if (!userTableBody) return;

    userTableBody.addEventListener("click", event => {
        const row = event.target.closest("tr[data-user-id]");
        if (!row) return;

        const user = allUsers.find(item => item._id === row.dataset.userId);
        if (user) selectUserRow(user);
    });
}

function setupUserActionButtons() {
    const addUserBtn    = document.getElementById("addUserBtn");
    const updateUserBtn = document.getElementById("updateUserBtn");
    const removeUserBtn = document.getElementById("removeUserBtn");
    const clearUserBtn  = document.getElementById("clearUserBtn");
    const passwordInput = document.getElementById("passwordInput");
    const usernameInput = document.getElementById("usernameInput");
    const strengthIndicator = document.getElementById("userPasswordStrength");

    if (passwordInput && strengthIndicator) {
        refreshUserPasswordStrength = window.setupPosPasswordStrength(
            passwordInput,
            strengthIndicator,
            () => usernameInput ? usernameInput.value.trim() : ""
        );
        if (usernameInput) usernameInput.addEventListener("input", refreshUserPasswordStrength);
    }
    if (addUserBtn)    addUserBtn.addEventListener("click", addUser);
    if (updateUserBtn) updateUserBtn.addEventListener("click", updateUser);
    if (removeUserBtn) removeUserBtn.addEventListener("click", deleteUser);
    if (clearUserBtn)  clearUserBtn.addEventListener("click", clearUserForm);
}

// ── Row Selection ──────────────────────────────────────────────────────────

function selectUserRow(user) {
    selectedUserId = user._id;

    const usernameInput = document.getElementById("usernameInput");
    const passwordInput = document.getElementById("passwordInput");
    const roleSelect    = document.getElementById("roleSelect");

    if (usernameInput) usernameInput.value = user.username || "";
    if (passwordInput) passwordInput.value = user.password || "";
    if (roleSelect)    roleSelect.value    = user.role     || "Admin";
    refreshUserPasswordStrength();
    updateRemoveUserButton();
}

function isCurrentAdminUser(user) {
    if (!user) return false;
    if (currentAdminId && String(user._id) === String(currentAdminId)) return true;

    let activeUsername = String(currentAdminUsername || "").trim().toLowerCase();
    if (!activeUsername) {
        try {
            const storedUser = JSON.parse(
                sessionStorage.getItem("posAdminUser")
                || localStorage.getItem("posAdminUser")
                || "null"
            );
            activeUsername = String(storedUser && storedUser.username || "").trim().toLowerCase();
        } catch (err) {
            console.warn("Unable to read the active Admin profile while checking account deletion.", err);
        }
    }
    return Boolean(activeUsername && String(user.username || "").trim().toLowerCase() === activeUsername);
}

// ── Form Reset ─────────────────────────────────────────────────────────────

function clearUserForm() {
    selectedUserId = null;

    const usernameInput = document.getElementById("usernameInput");
    const passwordInput = document.getElementById("passwordInput");
    const roleSelect    = document.getElementById("roleSelect");

    if (usernameInput) usernameInput.value = "";
    if (passwordInput) passwordInput.value = "";
    if (roleSelect)    roleSelect.value    = "Admin";
    refreshUserPasswordStrength();
    updateRemoveUserButton();
}

function updateRemoveUserButton() {
    const removeUserBtn = document.getElementById("removeUserBtn");
    if (!removeUserBtn) return;
    const selectedUser = (allUsers || []).find(user => String(user._id) === String(selectedUserId));
    const isSelf = isCurrentAdminUser(selectedUser);
    removeUserBtn.disabled = isSelf;
    removeUserBtn.title = isSelf ? "You cannot delete your own Admin account." : "";
}

// ── Payload Builder ────────────────────────────────────────────────────────

function getUserPayload(requirePassword) {
    const usernameInput = document.getElementById("usernameInput");
    const passwordInput = document.getElementById("passwordInput");
    const roleSelect    = document.getElementById("roleSelect");

    const username = usernameInput ? usernameInput.value.trim() : "";
    const password = passwordInput ? passwordInput.value        : "";
    const role     = roleSelect    ? roleSelect.value           : "Admin";

    if (!username || !role) {
        showToast("Please complete username and role before saving.", "warning");
        return null;
    }

    if (requirePassword && !password) {
        showToast("Please enter a password before saving.", "warning");
        return null;
    }
    if (password) {
        const passwordError = window.getPosPasswordPolicyError(password, username);
        if (passwordError) {
            showToast(passwordError, "warning");
            return null;
        }
    }

    const payload = {
        username,
        role,
        status: "Active",
        date: new Date().toLocaleDateString()
    };

    if (password) payload.password = password;

    return payload;
}

// ── CRUD Operations ────────────────────────────────────────────────────────

async function addUser() {
    const payload = getUserPayload(true);
    if (!payload) return;

    try {
        const response = await apiFetch("/api/users", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload)
        });

        if (response.ok) {
            showToast("New user added successfully!");
            clearUserForm();
            loadLiveUserData();
            return;
        }

        const errorPayload = await response.json().catch(() => null);
        throw new Error(errorPayload?.error || "Failed to create user.");
    } catch (err) {
        console.error("❌ User creation pipeline error:", err);
        showToast("Failed to save user to database server.", "error");
    }
}

async function updateUser() {
    if (!selectedUserId) {
        showToast("Please select a user row from the table first before updating.", "warning");
        return;
    }

    const payload = getUserPayload(false);
    if (!payload) return;

    try {
        const response = await apiFetch(`/api/users/${selectedUserId}`, {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload)
        });

        if (response.ok) {
            showToast("User updated successfully!");
            clearUserForm();
            loadLiveUserData();
            return;
        }

        const errorPayload = await response.json().catch(() => null);
        throw new Error(errorPayload?.error || "Failed to update user.");
    } catch (err) {
        console.error("❌ User update pipeline error:", err);
        showToast("Failed to update user.", "error");
    }
}

async function deleteUser() {
    if (!selectedUserId) {
        showToast("Please select a user row from the table first to delete.", "warning");
        return;
    }

    const user = (allUsers || []).find(u => String(u._id) === String(selectedUserId));
    if (isCurrentAdminUser(user)) {
        showToast("You cannot delete your own Admin account.", "warning");
        return;
    }
    const confirmed = await showConfirmModal({
        title: "Delete user?",
        message: user
            ? `Account "${user.username}" will be permanently removed. This cannot be undone.`
            : "This user account will be permanently removed. This cannot be undone.",
        confirmLabel: "Delete",
        danger: true
    });
    if (!confirmed) return;

    try {
        const response = await apiFetch(`/api/users/${selectedUserId}`, {
            method: "DELETE"
        });

        if (response.ok) {
            showToast("User deleted successfully.");
            clearUserForm();
            loadLiveUserData();
            return;
        }

        const errorPayload = await response.json().catch(() => null);
        throw new Error(errorPayload?.error || "Failed to delete user.");
    } catch (err) {
        console.error("❌ User deletion pipeline error:", err);
        showToast(err.message.startsWith("You cannot delete your own Admin account.")
            ? err.message
            : "Failed to delete user: " + err.message, "error");
    }
}

// ── Data Loader & Renderer ─────────────────────────────────────────────────

let userPage = 1;

async function loadLiveUserData() {
    try {
        const response = await apiFetch("/api/users");
        if (!response.ok) throw new Error("Failed to fetch user list");

        const users = await response.json();
        allUsers = users;
        renderUserTable(users);
        updateRemoveUserButton();
    } catch (err) {
        console.error("❌ User data load error:", err);
    }
}

function renderUserTable(users) {
    const tbody = document.getElementById("userTableBody");
    if (!tbody) return;

    const totalPages = Math.max(1, Math.ceil(users.length / ADMIN_PAGE_SIZE));
    userPage = Math.min(userPage, totalPages);
    const visibleUsers = users.slice((userPage - 1) * ADMIN_PAGE_SIZE, userPage * ADMIN_PAGE_SIZE);
    tbody.innerHTML = visibleUsers.map(user => `
        <tr data-user-id="${user._id}">
            <td>${escapeHtml(user._id)}</td>
            <td>${escapeHtml(user.username)}</td>
            <td>${escapeHtml(user.role)}</td>
            <td>${escapeHtml(user.status)}</td>
            <td>${escapeHtml(user.date)}</td>
        </tr>
    `).join("") || `<tr><td colspan="5" class="tx-empty">No user accounts found.</td></tr>`;
    renderAdminPagination("userPagination", userPage, totalPages, page => {
        userPage = page;
        renderUserTable(allUsers);
    });
}
