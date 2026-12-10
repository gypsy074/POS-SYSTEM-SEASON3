# Admin Inventory Process and Stock Calculations

This document explains how the Admin inventory module records supplies, manages stock locations, calculates menu availability, and handles stock during orders.

## 1. Inventory item setup

Create a supply item from **Admin → Inventory → Add Supply Item**. Choose the inventory unit used by recipes and stock tracking, name the purchase unit (for example, bottle or bag), then enter how many inventory units are in one package, how many packages you already have, and the price per package. The app converts the opening quantity and purchase price into inventory units for stock and costing. Set **Main Inventory Stock (Max)** separately as the capacity ceiling.

For example, `2` bottles with `1,000 mL` each add `2,000 mL` to opening stock. If each bottle costs `₱200`, the stored inventory cost is `₱0.20/mL`.

For linked menu items, configure **Units per Sale** to indicate how much of this supply one menu item consumes. For example, enter `20` if one drink uses 20 g of coffee beans. An item can also be left unlinked and managed as a standalone supply.

To use a unit not in the default list, add it under **Admin → Reference Tables → Inventory Item / Unit Reference** (for example, `pump`). It then becomes selectable for inventory supplies. Choose a unit that matches how stock is counted, since stock quantities and recipe usage use that same unit.

Item setup and menu-link calculations are implemented in [`backend/server.js`](backend/server.js) and the Admin form is in [`frontend/ADMIN/admin.html`](frontend/ADMIN/admin.html).

## 2. Receiving supplies

Use **Restock** to record each delivery as a batch. Enter good and defective package counts, contents per package, and the purchase price per package. The app converts those counts and price into inventory units. The form can also record:

- Good and defective package counts
- Contents per package and purchase price per package
- Date received and expiration date
- Supplier, storage location, and batch/lot number
- Item type: perishable or non-perishable

Good quantity is added to usable Main Inventory stock. Defective quantity is retained as a defective batch record, but is not included in usable stock. Receiving more stock creates another batch rather than replacing the history of earlier deliveries.

For example, restocking 2 good bottles and 1 defective bottle, each containing `1,000 mL`, adds `2,000 mL` to usable stock and records `1,000 mL` as defective.

See the [`Receive` API handler](backend/server.js#L2954).

## 3. Batch usability and rotation

Main Inventory stock is based on the remaining quantity of good, usable batches. Expired batches are excluded from ordinary usable stock. Batches without an expiration date are treated as usable.

When stock is consumed:

- **Perishable items:** FEFO — earliest expiration date first. Batches without an expiration date are used after batches with one.
- **Non-perishable items:** FIFO — oldest received first.

These rules keep batch consumption predictable and preserve traceability for losses and audits. See the [batch usability and consumption helpers](backend/server.js#L796).

## 4. Inventory stock

Each supply has one stock quantity, `stock`, representing all usable inventory. Restocking adds a batch to this same stock, and there is no separate location transfer.

When older records contain stock in a separate kitchen location, startup moves that quantity into Main Inventory as a traceable legacy batch before removing the old location field.

## 5. How an order consumes supply

For every linked supply, the backend calculates the required quantity:

```text
Required supply = menu quantity ordered × units per sale
```

The required quantity is deducted directly from the supply's usable inventory batches:

```text
Inventory quantity used = required supply
```

Example: three drinks use 20 g of beans each, so the order needs 60 g. The order can proceed when at least 60 usable grams are available.

If any required supply is unavailable, the order is rejected and any stock already reserved for that order is restored. See the [order reservation logic](backend/server.js#L1948).

## 6. Calculated menu availability

For a linked supply, the number of menu servings supported by it is:

```text
Servings supported = floor(available supply quantity ÷ units per sale)
```

Available supply is the usable inventory quantity. If a menu item requires multiple linked supplies, the supply that supports the fewest servings limits the menu item's available stock.

Example: a menu item uses 20 g of beans per serving and there are 75 g available:

```text
floor(75 ÷ 20) = 3 servings
```

See [`syncProductsFromInventory`](backend/server.js#L628).

## 7. Low-stock status, totals, and audit

- **Low stock:** usable inventory stock is compared with the item's reorder/low-stock threshold. At or below the threshold, the item is considered low.
- **Displayed stock value:** calculated as `item price × usable inventory stock`. This is an estimate based on the item's configured price, not a weighted average of batch costs.
- **Expiry status:** active batches expiring within five days are highlighted; past-expiry batches are flagged.
- **Aging stock:** the Audit & Aging Stock view highlights items that have not been used for 14 or more days.

The Admin calculations and filters are in [`frontend/ADMIN/js/inventory.js`](frontend/ADMIN/js/inventory.js).

## 8. Reporting stock loss

Use **Report Loss / Adjust Stock** to record unusable or wasted quantities, such as expired, spoiled, damaged, or spilled stock. The loss is deducted from the relevant usable batch and recorded for audit. Select the affected batch when possible so the stock history remains accurate.

The loss endpoint validates the quantity and condition and updates remaining batch stock in [`backend/server.js`](backend/server.js#L3066).
