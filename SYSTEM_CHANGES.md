# System Changes

Updated: December 11, 2026

This file summarizes Gypsy's commits starting at `0b8102af4bffca29528df13d9dd83f6adf0adc59`,
follow-up commits in that three-day period, and changes made during this work
session. It is not a complete historical changelog for the entire project.

## Gypsy changes from the requested starting commit

- **December 7 — [`0b8102a`](https://github.com/gypsy074/POS-SYSTEM-SEASON3/commit/0b8102af4bffca29528df13d9dd83f6adf0adc59):** Fixed inventory batch tracking, strengthened receiving validation, and added loss-reporting tests. Updated the inventory receiving UI, admin dashboard/styles, backend APIs, tests, and service-worker cache.
- **December 7 — [`5f5d456`](https://github.com/gypsy074/POS-SYSTEM-SEASON3/commit/5f5d4566b9edb60ab619d04f19a1a1abc1b8bc0f):** Resolved conflicts between manager-override and inventory changes in the backend, with additional regression tests.
- **December 8 — [`c70fffe`](https://github.com/gypsy074/POS-SYSTEM-SEASON3/commit/c70fffe499dbf020bf8142b750b1b82ef15f2da5):** Delivered a broad POS-system update across backend APIs and tests, Admin screens (dashboard, inventory, references, returns, sales reports, settings), cashier checkout, replenishment, and service-worker assets. Updated backend dependencies and the example environment file.

## Earlier committed changes

- **[`3885f4c`](https://github.com/gypsy074/POS-SYSTEM-SEASON3/commit/3885f4c):** Added per-user notification read-state persistence and alert navigation; improved inventory category summaries, usable-batch reporting, refresh/error handling, notification navigation, and regression coverage.
- **[`15778b0`](https://github.com/gypsy074/POS-SYSTEM-SEASON3/commit/15778b0):** Improved checkout and report presentation, including discounted exact-tender calculation, report date formatting, and dark-mode discount fields.
- **[`2077b23`](https://github.com/gypsy074/POS-SYSTEM-SEASON3/commit/2077b23):** Refactored inventory management and sales reporting features.

## Recent Admin and cashier updates

- **December 11 — [`fa183f6`](https://github.com/gypsy074/POS-SYSTEM-SEASON3/commit/fa183f6):** Added a live inventory-form preview for opening stock, unit cost, total opening purchase value, and estimated menu servings supported by the supply. The cashier estimate updates with relevant inputs and uses the lowest availability across linked supplies. Fixed the inventory category picker to show all active categories and improved its dark-mode styling. Pushed to `origin/ulan`.
- **[`7e8d5de`](https://github.com/gypsy074/POS-SYSTEM-SEASON3/commit/7e8d5de):** Adjusted Admin navigation link alignment and spacing.
- **[`08bae23`](https://github.com/gypsy074/POS-SYSTEM-SEASON3/commit/08bae23):** Added the cashier checkout discount modal and related interface updates.
- **Merge [`6df777a`](https://github.com/gypsy074/POS-SYSTEM-SEASON3/commit/6df777a):** Pulled the two `origin/main` updates above into `ulan`. This merge is local and has not been pushed to `origin/ulan`.

## Notification review

- Read-state storage is per user, and the backend tests cover persistence, duplicate/concurrent reads, malformed keys, and stream authentication.
- Fixed false “New item” alerts when a replenishment notification arrived before the cashier menu loaded; the notification baseline now waits for an API or cached product snapshot. Updated both service-worker app-shell caches so the fix is available to installed/offline clients.
- Cashier out-of-stock alerts remain unread even after being opened, and stop counting as unread when the item is restocked.
- Cashier menu search now looks across all menu items regardless of the selected category; clearing the search restores the selected category view.
- Cashier search now highlights the category of the first matching result. Stock alerts use plain wording, and the Cashier notification no longer offers or navigates to the Admin restock action.
- Cashier replenishment history is reconciled against current menu and inventory stock before display; resolved alerts are hidden and active quantities show the correct unit. Active low-stock and out-of-stock alerts remain unread until stock rises above the threshold.
- The empty-cart illustration now refreshes its colors immediately when switching between light and dark mode.
- A repeated low-stock alert for the same item and stock status can remain marked read: the UI reuses a status-based key and deduplicates real-time events by item. This edge case was identified during review and has not been fixed.

## Validation performed

- Backend Jest suite: 4 suites and 127 tests passed.
- Targeted notification tests: 4 passed; unrelated tests were skipped by the filter.
- Live inventory preview input checks passed for package quantity, units per sale, linked-supply limits, and out-of-stock status.
- Server startup and root-page HTTP probe passed.
- JavaScript syntax checks and `git diff --check` passed after merging `origin/main`.
- Cashier notification/search regression tests and cart-illustration theme test passed, including category highlighting, persistent active alerts, resolved-alert filtering, current inventory units, removal of the Cashier restock action, and light/dark cart illustration colors.

## Related files

- [`backend/server.js`](./backend/server.js)
- [`backend/tests/app.test.js`](./backend/tests/app.test.js)
- [`frontend/ADMIN/js/dashboard.js`](./frontend/ADMIN/js/dashboard.js)
- [`frontend/ADMIN/js/inventory.js`](./frontend/ADMIN/js/inventory.js)
- [`frontend/ADMIN/js/sales-report.js`](./frontend/ADMIN/js/sales-report.js)
- [`frontend/ADMIN/admin.css`](./frontend/ADMIN/admin.css)
- [`frontend/ADMIN/admin.html`](./frontend/ADMIN/admin.html)
- [`frontend/CASHIER/pos.js`](./frontend/CASHIER/pos.js)
- [`frontend/CASHIER/pos.css`](./frontend/CASHIER/pos.css)
- [`frontend/CASHIER/pos.html`](./frontend/CASHIER/pos.html)
