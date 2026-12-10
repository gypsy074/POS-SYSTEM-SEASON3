# System Changes

Updated: December 10, 2026

This file summarizes Gypsy's commits starting at `0b8102af4bffca29528df13d9dd83f6adf0adc59`,
follow-up commits in that three-day period, and changes made during this work
session. It is not a complete historical changelog for the entire project.

## Gypsy changes from the requested starting commit

- **December 7 — [`0b8102a`](https://github.com/gypsy074/POS-SYSTEM-SEASON3/commit/0b8102af4bffca29528df13d9dd83f6adf0adc59):** Fixed inventory batch tracking, strengthened receiving validation, and added loss-reporting tests. Updated the inventory receiving UI, admin dashboard/styles, backend APIs, tests, and service-worker cache.
- **December 7 — [`5f5d456`](https://github.com/gypsy074/POS-SYSTEM-SEASON3/commit/5f5d4566b9edb60ab619d04f19a1a1abc1b8bc0f):** Resolved conflicts between manager-override and inventory changes in the backend, with additional regression tests.
- **December 8 — [`c70fffe`](https://github.com/gypsy074/POS-SYSTEM-SEASON3/commit/c70fffe499dbf020bf8142b750b1b82ef15f2da5):** Delivered a broad POS-system update across backend APIs and tests, Admin screens (dashboard, inventory, references, returns, sales reports, settings), cashier checkout, replenishment, and service-worker assets. Updated backend dependencies and the example environment file.

## Committed and pushed

Commit `3885f4c` (`feat: improve POS workflows and notifications`) was pushed
to `origin/ulan`.

- **Admin notifications:** Added per-user notification read-state persistence
  and actions for navigating to inventory or menu items from alerts.
- **Inventory:** Improved the category stock summary, usable-batch stock
  reporting, inventory refresh/error handling, and item-focused notification
  navigation.
- **Admin and cashier interfaces:** Updated layouts and styling for the
  inventory and point-of-sale workflows.
- **Regression coverage:** Added backend tests for inventory and checkout
  behavior.

## Local changes pending commit

- **Sales report dates:** Daily report rows and their summary display dates as
  `DD/MM/YYYY`, matching the date controls. The report script cache version
  was incremented.
- **Discounted exact tender:** The cashier's **Exact** button now fills in the
  calculated amount due, including applicable discounts, instead of the
  original cart subtotal.
- **Dark-mode discount fields:** PWD/Senior Citizen ID and customer-name
  textareas now use dark surfaces and readable placeholder text. The cashier
  stylesheet cache version was incremented.

## Validation performed

- Backend Jest suite: 4 suites and 117 tests passed.
- Sales-report date formatter output check passed (`2026-12-10` →
  `10/12/2026`).
- Cashier JavaScript syntax check and a focused **Exact** tender behavior
  check passed.
- `git diff --check` passed for the local changes.

## Related files

- [`backend/server.js`](./backend/server.js)
- [`backend/tests/app.test.js`](./backend/tests/app.test.js)
- [`frontend/ADMIN/js/dashboard.js`](./frontend/ADMIN/js/dashboard.js)
- [`frontend/ADMIN/js/inventory.js`](./frontend/ADMIN/js/inventory.js)
- [`frontend/ADMIN/js/sales-report.js`](./frontend/ADMIN/js/sales-report.js)
- [`frontend/ADMIN/admin.html`](./frontend/ADMIN/admin.html)
- [`frontend/CASHIER/pos.js`](./frontend/CASHIER/pos.js)
- [`frontend/CASHIER/pos.css`](./frontend/CASHIER/pos.css)
- [`frontend/CASHIER/pos.html`](./frontend/CASHIER/pos.html)
