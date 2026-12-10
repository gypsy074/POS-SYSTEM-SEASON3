# Admin Inventory Process and Stock Calculations

This document explains how the Admin inventory module records supplies, manages stock locations, calculates menu availability, and handles stock during orders.

## 1. Inventory item setup

Create a supply item from **Admin → Inventory → Add Supply Item**. Enter the item name, category, unit, unit cost, starting Main Inventory stock, reorder threshold, and optional menu item links.

For linked menu items, configure **Units per Sale** to indicate how much of this supply one menu item consumes. For example, enter `20` if one drink uses 20 g of coffee beans. An item can also be left unlinked and managed as a standalone supply.

Item setup and menu-link calculations are implemented in [`backend/server.js`](backend/server.js) and the Admin form is in [`frontend/ADMIN/admin.html`](frontend/ADMIN/admin.html).

## 2. Receiving supplies

Use **Receive** to record each delivery as a batch. The receiving form can record:

- Good quantity and defective quantity
- Unit cost
- Date received and expiration date
- Supplier, storage location, and batch/lot number
- Item type: perishable or non-perishable

Good quantity is added to usable Main Inventory stock. Defective quantity is retained as a defective batch record, but is not included in usable stock. Receiving more stock creates another batch rather than replacing the history of earlier deliveries.

For example, receiving 12 good units and 2 defective units adds 12 usable units; the other 2 are recorded but excluded from available stock.

See the [`Receive` API handler](backend/server.js#L2954).

## 3. Batch usability and rotation

Main Inventory stock is based on the remaining quantity of good, usable batches. Expired batches are excluded from ordinary usable stock. Batches without an expiration date are treated as usable.

When stock is consumed:

- **Perishable items:** FEFO — earliest expiration date first. Batches without an expiration date are used after batches with one.
- **Non-perishable items:** FIFO — oldest received first.

These rules keep batch consumption predictable and preserve traceability for losses and audits. See the [batch usability and consumption helpers](backend/server.js#L796).

## 4. Main Inventory and Kitchen stock

Each supply has two stock locations:

- `stock`: usable quantity in Main Inventory
- `kitchenStock`: quantity transferred to the Kitchen

The Admin table shows both amounts, plus their combined quantity:

```text
Total available supply = Main Inventory stock + Kitchen stock
```

Example:

```text
Main: 10 units
Kitchen: 2 units
Total: 12 units
```

**Transfer to Kitchen** moves stock between locations; it does not increase the total:

```text
Before: Main 10 + Kitchen 2 = 12
Transfer: 3
After:  Main  7 + Kitchen 5 = 12
```

Transfers consume usable Main batches using the item's rotation rule. The quantity must be a whole number from 1 to 999. See the [Kitchen transfer handler](backend/server.js#L3035).

## 5. How an order consumes supply

For every linked supply, the backend calculates the required quantity:

```text
Required supply = menu quantity ordered × units per sale
```

It uses Kitchen stock first, then Main Inventory if **Fallback to Inventory** is enabled:

```text
Kitchen quantity used = min(required supply, Kitchen stock)
Main quantity used = required supply - Kitchen quantity used
```

Example: three drinks use 20 g of beans each, so the order needs 60 g. If Kitchen has 40 g, the order uses 40 g from Kitchen and 20 g from Main. If fallback is disabled, stock in Main cannot cover a Kitchen shortage.

If any required supply is unavailable, the order is rejected and any stock already reserved for that order is restored. See the [order reservation logic](backend/server.js#L1948).

## 6. Calculated menu availability

For a linked supply, the number of menu servings supported by it is:

```text
Servings supported = floor(available supply quantity ÷ units per sale)
```

When fallback is enabled, available supply includes usable Main stock and Kitchen stock. When fallback is disabled, only Kitchen stock counts. If a menu item requires multiple linked supplies, the supply that supports the fewest servings limits the menu item's available stock.

Example: a menu item uses 20 g of beans per serving and there are 75 g available:

```text
floor(75 ÷ 20) = 3 servings
```

See [`syncProductsFromInventory`](backend/server.js#L628).

## 7. Low-stock status, totals, and audit

- **Low stock:** Main plus Kitchen stock is compared with the item's reorder/low-stock threshold. At or below the threshold, the item is considered low.
- **Displayed stock value:** calculated as `item price × (Main stock + Kitchen stock)`. This is an estimate based on the item's configured price, not a weighted average of batch costs.
- **Expiry status:** active batches expiring within five days are highlighted; past-expiry batches are flagged.
- **Aging stock:** the Audit & Aging Stock view highlights items that have not been used for 14 or more days.

The Admin calculations and filters are in [`frontend/ADMIN/js/inventory.js`](frontend/ADMIN/js/inventory.js).

## 8. Reporting stock loss

Use **Report Loss / Adjust Stock** to record unusable or wasted quantities, such as expired, spoiled, damaged, or spilled stock. The loss is deducted from the relevant usable batch and recorded for audit. Select the affected batch when possible so the stock history remains accurate.

The loss endpoint validates the quantity and condition and updates remaining batch stock in [`backend/server.js`](backend/server.js#L3066).
