const fs = require('fs');
const path = require('path');
const vm = require('vm');

const cashierScript = fs.readFileSync(
    path.resolve(__dirname, '..', '..', 'frontend', 'CASHIER', 'pos.js'),
    'utf8'
);

function createCashierContext({ withNotificationPanel = false } = {}) {
    const listeners = new Map();
    const storage = new Map();
    const panelListeners = new Map();
    const panel = {
        innerHTML: '',
        dataset: {},
        addEventListener(name, callback) {
            panelListeners.set(name, callback);
        }
    };
    const context = {
        console,
        document: {
            addEventListener() {},
            getElementById(id) {
                return withNotificationPanel && id === 'notificationDropdown' ? panel : null;
            },
            querySelector() { return null; }
        },
        window: {
            location: {
                protocol: 'http:',
                hostname: 'localhost',
                port: '3000',
                origin: 'http://localhost:3000'
            },
            addEventListener(name, callback) {
                listeners.set(name, callback);
            }
        },
        sessionStorage: {
            getItem(key) { return storage.get(key) || null; },
            setItem(key, value) { storage.set(key, value); }
        },
        localStorage: {
            getItem() { return null; },
            setItem() {}
        },
        setInterval() {},
        setTimeout,
        clearTimeout,
        fetch: async () => ({ ok: true, json: async () => [] }),
        URLSearchParams,
        Date,
        Math,
        Set,
        Map,
        Array,
        Number,
        String,
        JSON
    };

    vm.createContext(context);
    vm.runInContext(cashierScript, context, { filename: 'frontend/CASHIER/pos.js' });
    context.productStock = () => 25;
    context.isCashierNotificationSoldOut = () => false;
    if (!withNotificationPanel) context.renderCashierNotificationPanel = jest.fn();
    context.updateCashierNotificationBadge = () => {};
    vm.runInContext('cashierNotificationState.readStateLoaded = true;', context);

    return { context, listeners, panel, panelListeners };
}

async function loadMenu(context, products) {
    context.apiFetch = async path => ({
        ok: true,
        json: async () => path === '/api/products' ? products : []
    });
    context.refreshBestSellingCounts = async () => {};
    context.renderCategoryTabs = () => {};
    context.displayCategoryItems = () => {};
    context.buildWasteProductSearch = () => {};
    await context.refreshCashierProducts();
}

describe('cashier notifications and menu search', () => {
    test('category tabs include active menu categories without products', () => {
        const { context } = createCashierContext();
        const tabs = { innerHTML: '' };
        context.document.getElementById = id => id === 'categoryTabsContainer' ? tabs : null;

        vm.runInContext(`
            allProducts = [];
            allMenuCategories = ['New Empty Category'];
            renderCategoryTabs();
        `, context);

        expect(tabs.innerHTML).toContain('data-category="New Empty Category"');
        expect(tabs.innerHTML).toContain('0 items');
    });

    test('menu availability uses linked inventory and treats unlinked items as unavailable', () => {
        const { context } = createCashierContext();
        const product = { _id: 'inventory-menu-item', stock: 99 };

        expect(context.getComputedProductStock(product)).toBe(0);
        vm.runInContext(`
            allInventoryItems = [{
                _id: 'linked-supply',
                menuProductId: 'inventory-menu-item',
                stock: 12,
                unitsPerSale: 3
            }];
        `, context);
        expect(context.getComputedProductStock(product)).toBe(4);
    });

    test('search finds matching menu items outside the selected category and best sellers', () => {
        const { context } = createCashierContext();
        const grid = {
            innerHTML: '',
            scrollTop: 0,
            querySelectorAll() { return []; }
        };
        const categoryTabs = { innerHTML: '' };
        context.document.getElementById = id => {
            if (id === 'menuGrid') return grid;
            if (id === 'categoryTabsContainer') return categoryTabs;
            return null;
        };
        context.getTopSellingProducts = products => products.slice(0, 1);
        vm.runInContext(`
            allProducts = [
                { _id: 'coffee', name: 'Coffee', category: 'Drinks', price: 4, stock: 25 },
                { _id: 'burger', name: 'Burger', category: 'Food', price: 8, stock: 25 }
            ];
        `, context);

        context.displayCategoryItems('Drinks', 'Burger', false);
        expect(grid.innerHTML).toContain('Burger');
        expect(grid.innerHTML).not.toContain('Coffee');
        expect(vm.runInContext('activeCategory', context)).toBe('Food');
        expect(categoryTabs.innerHTML).toMatch(/class="tab-item active" data-category="Food"/);

        context.displayCategoryItems('Best Selling Item', 'Burger', false);
        expect(grid.innerHTML).toContain('Burger');
        expect(grid.innerHTML).not.toContain('Coffee');

        const matchedCategory = vm.runInContext('activeCategory', context);
        context.displayCategoryItems(matchedCategory, '', false);
        expect(grid.innerHTML).toContain('Burger');
        expect(grid.innerHTML).not.toContain('Coffee');
    });

    test('an early replenishment event does not baseline an empty menu', async () => {
        const { context, listeners } = createCashierContext();

        listeners.get('pos:replenishment')({
            detail: {
                id: 'early-event',
                itemId: 'supply-1',
                itemKind: 'Inventory',
                title: 'Restocked',
                body: 'Stock received'
            }
        });

        expect(vm.runInContext('cashierNotificationState.initialized', context)).toBe(false);

        const existingProducts = Array.from({ length: 32 }, (_, index) => ({
            _id: `existing-${index}`,
            name: `Existing ${index}`
        }));
        await loadMenu(context, existingProducts);

        expect(vm.runInContext('cashierNotificationState.pendingNewIds.size', context)).toBe(0);
    });

    test('a product added after the initial snapshot is still announced', async () => {
        const { context } = createCashierContext();
        await loadMenu(context, [{ _id: 'existing', name: 'Existing' }]);

        vm.runInContext(`
            allProducts.push({ _id: 'new-product', name: 'New product' });
            syncCashierNotifications();
        `, context);

        expect(vm.runInContext(
            'cashierNotificationState.pendingNewIds.has("new-product")',
            context
        )).toBe(true);
    });

    test('an out-of-stock alert stays unread until the item is restocked', async () => {
        const { context, panel, panelListeners } = createCashierContext({ withNotificationPanel: true });
        await loadMenu(context, [{ _id: 'sold-out', name: 'Sold out item', status: 'Out of Stock' }]);
        vm.runInContext(`
            allInventoryItems = [{
                _id: 'sold-out-supply',
                menuProductId: 'sold-out',
                stock: 0,
                unitsPerSale: 1,
                lowStockThreshold: 5
            }];
        `, context);
        context.productStock = product => context.getComputedProductStock(product);
        context.isCashierNotificationSoldOut = (product, stock) =>
            String(product.status || '').toLowerCase() === 'out of stock' || stock <= 0;
        context.markCashierNotificationsRead = jest.fn();
        context.dismissSeenNotifications = jest.fn();
        context.closeCashierNotificationDropdown = jest.fn();
        context.displayCategoryItems = jest.fn();

        vm.runInContext(`
            cashierNotificationState.readKeys.add('menu-stock:sold-out:out');
            syncCashierNotifications();
        `, context);

        expect(panel.innerHTML).toContain('1 unread');
        expect(panel.innerHTML).toContain('data-persistent-unread="true"');
        expect(panel.innerHTML).toContain('notification-alert-row is-unread is-active');

        const notification = {
            dataset: {
                notificationKey: 'menu-stock:sold-out:out',
                productId: 'sold-out',
                persistentUnread: panel.innerHTML.includes('data-persistent-unread="true"') ? 'true' : 'false'
            }
        };
        await panelListeners.get('click')({
            target: {
                closest(selector) {
                    return selector.startsWith('a[') ? null : notification;
                }
            }
        });

        expect(context.markCashierNotificationsRead).not.toHaveBeenCalled();
        expect(panel.innerHTML).toContain('is-unread is-active');

        vm.runInContext(`
            allInventoryItems[0].stock = 25;
            allProducts[0].status = 'Fresh / In Stock';
        `, context);
        vm.runInContext('syncCashierNotifications();', context);

        expect(panel.innerHTML).toContain('0 unread');
        expect(panel.innerHTML).not.toContain('Out of stock');
    });

    test('a low-stock alert stays unread until stock rises above the threshold', async () => {
        const { context, panel, panelListeners } = createCashierContext({ withNotificationPanel: true });
        await loadMenu(context, [{
            _id: 'low-stock',
            name: 'Low stock item',
            category: 'Food',
            status: 'Low Stock'
        }]);
        vm.runInContext(`
            allInventoryItems = [{
                _id: 'low-stock-supply',
                menuProductId: 'low-stock',
                stock: 5,
                unitsPerSale: 1,
                lowStockThreshold: 5
            }];
        `, context);
        context.productStock = product => context.getComputedProductStock(product);
        context.isCashierNotificationSoldOut = (product, stock) =>
            String(product.status || '').toLowerCase() === 'out of stock' || stock <= 0;
        context.markCashierNotificationsRead = jest.fn();
        context.dismissSeenNotifications = jest.fn();
        context.closeCashierNotificationDropdown = jest.fn();
        context.displayCategoryItems = jest.fn();

        vm.runInContext(`
            cashierNotificationState.readKeys.add('menu-stock:low-stock:low');
            syncCashierNotifications();
        `, context);

        expect(panel.innerHTML).toContain('1 unread');
        expect(panel.innerHTML).toContain('data-persistent-unread="true"');
        expect(panel.innerHTML).toContain('notification-alert-row is-unread');

        const notification = {
            dataset: {
                notificationKey: 'menu-stock:low-stock:low',
                productId: 'low-stock',
                persistentUnread: 'true'
            }
        };
        await panelListeners.get('click')({
            target: {
                closest(selector) {
                    return selector.startsWith('a[') ? null : notification;
                }
            }
        });

        expect(context.markCashierNotificationsRead).not.toHaveBeenCalled();

        vm.runInContext(`
            allInventoryItems[0].stock = 20;
            allProducts[0].status = 'Fresh / In Stock';
        `, context);
        vm.runInContext('syncCashierNotifications();', context);

        expect(panel.innerHTML).toContain('0 unread');
        expect(panel.innerHTML).not.toContain('Low stock — Low stock item');
    });

    test('cashier stock alert has no restock action or Admin navigation', async () => {
        const { context, panel, panelListeners } = createCashierContext({ withNotificationPanel: true });
        context.markCashierNotificationsRead = jest.fn().mockResolvedValue(undefined);
        context.window.location.href = '/CASHIER/pos.html';

        vm.runInContext(`
            allInventoryItems = [{
                _id: 'inventory-1',
                stock: 4,
                lowStockThreshold: 5,
                unit: 'kg'
            }];
            cashierNotificationState.replenishmentNotifications = [{
                id: 'alert-1',
                itemId: 'inventory-1',
                inventoryId: 'inventory-1',
                itemKind: 'Inventory',
                itemName: 'Baked Rice',
                remainingStock: 1,
                threshold: 5,
                title: 'Replenishment needed — Baked Rice',
                body: '1 remaining · reorder point 5'
            }];
            renderCashierNotificationPanel([], []);
        `, context);

        expect(panel.innerHTML).toContain('Stock running low — Baked Rice');
        expect(panel.innerHTML).toContain('4 kg left · alert at 5 kg');
        expect(panel.innerHTML).not.toContain('1 kg left');
        expect(panel.innerHTML).toContain('data-replenishment-event-id="alert-1"');
        expect(panel.innerHTML).not.toContain('notification-replenish-action');
        expect(panel.innerHTML).not.toContain('Add stock');
        expect(panel.innerHTML).not.toContain('Replenish');

        const notification = {
            dataset: {
                notificationKey: 'replenishment:alert-1',
                replenishmentEventId: 'alert-1',
                persistentUnread: 'true'
            }
        };
        await panelListeners.get('click')({
            target: {
                closest() { return notification; }
            }
        });

        expect(context.markCashierNotificationsRead).not.toHaveBeenCalled();
        expect(context.window.location.href).toBe('/CASHIER/pos.html');
        expect(vm.runInContext('cashierNotificationState.replenishmentNotifications.length', context)).toBe(1);
        expect(panel.innerHTML).toContain('1 unread');

        vm.runInContext('allInventoryItems[0].stock = 10;', context);
        vm.runInContext('renderCashierNotificationPanel([], []);', context);

        expect(panel.innerHTML).toContain('0 unread');
        expect(panel.innerHTML).not.toContain('Stock running low — Baked Rice');
    });

    test('a saved menu alert is hidden when current stock is above its threshold', () => {
        const { context, panel } = createCashierContext({ withNotificationPanel: true });

        vm.runInContext(`
            allProducts = [{
                _id: 'baked-rice',
                name: 'Baked Rice (chicken)',
                category: 'Rice Meals',
                status: 'Fresh / In Stock',
                lowStockThreshold: 5
            }];
            allInventoryItems = [{
                _id: 'baked-rice-supply',
                menuProductId: 'baked-rice',
                stock: 125,
                unitsPerSale: 1,
                lowStockThreshold: 5
            }];
            cashierNotificationState.replenishmentNotifications = [{
                id: 'stale-alert',
                itemId: 'baked-rice',
                productId: 'baked-rice',
                itemKind: 'Menu',
                itemName: 'Baked Rice (chicken)',
                remainingStock: 4,
                threshold: 5
            }];
            renderCashierNotificationPanel([], []);
        `, context);

        expect(panel.innerHTML).toContain('0 unread');
        expect(panel.innerHTML).not.toContain('Stock running low — Baked Rice');
        expect(panel.innerHTML).not.toContain('4 left');
    });
});
