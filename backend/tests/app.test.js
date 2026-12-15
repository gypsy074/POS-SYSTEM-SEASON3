/* ==========================================================================
   Season 3 POS — backend API tests
   Runs against an in-memory MongoDB (mongodb-memory-server).
   ========================================================================== */

process.env.JWT_SECRET = 'test-secret';
process.env.SEED_ADMIN_PASSWORD = 'Cafe!Demo Table 2026';

const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const http = require('http');
const { MongoMemoryServer } = require('mongodb-memory-server');
const mongoose = require('mongoose');
const bcrypt = require('bcryptjs');
const request = require('supertest');

let mongod;
let app;
let adminToken;
let cashierToken;

async function login(username, password) {
    const res = await request(app).post('/api/login').send({ username, password });
    return { status: res.status, token: res.body.token, role: res.body.role };
}

async function waitForMongo() {
    if (mongoose.connection.readyState === 1) return;
    await new Promise(resolve => mongoose.connection.once('connected', resolve));
}

// The default admin is seeded asynchronously on connect — poll until it exists.
async function waitForSeed() {
    for (let i = 0; i < 50; i++) {
        try {
            const count = await mongoose.connection.db.collection('users').countDocuments();
            if (count > 0) return;
        } catch (err) { /* collection may not exist yet */ }
        await new Promise(resolve => setTimeout(resolve, 200));
    }
}

beforeAll(async () => {
    mongod = await MongoMemoryServer.create();
    process.env.MONGO_URI = mongod.getUri('pos_test');
    app = require('../server');
    await waitForMongo();
    await waitForSeed();

    // The default admin (admin/Cafe!Demo Table 2026) is seeded automatically on connect;
    // a 409 means it already exists — either way the account is available.
    const adminLogin = await login('admin', 'Cafe!Demo Table 2026');
    adminToken = adminLogin.token;
    expect(adminLogin.status).toBe(200);

    // Create a cashier account for role-based tests.
    const userRes = await request(app)
        .post('/api/users')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ username: 'tester', password: 'Cafe Crew!Table 27', role: 'Cashier' });
    expect([201, 409]).toContain(userRes.status);

    const cashierLogin = await login('tester', 'Cafe Crew!Table 27');
    cashierToken = cashierLogin.token;
    expect(cashierLogin.status).toBe(200);
}, 120000);

afterAll(async () => {
    await mongoose.disconnect();
    if (mongod) await mongod.stop();
}, 120000);

describe('Notification stream', () => {
    test('stores read notification keys per authenticated user', async () => {
        const adminRead = await request(app)
            .post('/api/notifications/read-state')
            .set('Authorization', `Bearer ${adminToken}`)
            .send({ keys: ['low-stock:supply-1', 'low-stock:supply-1'] });
        expect(adminRead.status).toBe(200);
        expect(adminRead.body.read).toBe(1);

        const adminState = await request(app)
            .get('/api/notifications/read-state')
            .set('Authorization', `Bearer ${adminToken}`);
        expect(adminState.status).toBe(200);
        expect(adminState.body).toContain('low-stock:supply-1');

        const cashierState = await request(app)
            .get('/api/notifications/read-state')
            .set('Authorization', `Bearer ${cashierToken}`);
        expect(cashierState.status).toBe(200);
        expect(cashierState.body).not.toContain('low-stock:supply-1');
    });

    test('concurrent reads of the same notification are idempotent', async () => {
        const responses = await Promise.all(Array.from({ length: 8 }, () => request(app)
            .post('/api/notifications/read-state')
            .set('Authorization', `Bearer ${adminToken}`)
            .send({ keys: ['concurrent-notification-key'] })));

        expect(responses.map(response => response.status)).toEqual(Array(8).fill(200));
        const state = await request(app)
            .get('/api/notifications/read-state')
            .set('Authorization', `Bearer ${adminToken}`);
        expect(state.body.filter(key => key === 'concurrent-notification-key')).toHaveLength(1);
    });

    test('rejects malformed notification read state', async () => {
        const response = await request(app)
            .post('/api/notifications/read-state')
            .set('Authorization', `Bearer ${adminToken}`)
            .send({ keys: [''] });
        expect(response.status).toBe(400);
        expect(response.body.error).toMatch(/Notification keys/);
    });

    test('requires authentication and accepts the EventSource query token', async () => {
        const unauthorized = await request(app).get('/api/notifications/stream');
        expect(unauthorized.status).toBe(401);

        const server = app.listen(0);
        try {
            await new Promise((resolve, reject) => {
                let settled = false;
                let timeout;
                const finish = error => {
                    if (settled) return;
                    settled = true;
                    clearTimeout(timeout);
                    if (error) reject(error);
                    else resolve();
                };
                const address = server.address();
                const streamRequest = http.get({
                    hostname: '127.0.0.1',
                    port: address.port,
                    path: `/api/notifications/stream?token=${encodeURIComponent(adminToken)}`
                }, response => {
                    response.on('error', () => {});
                    expect(response.statusCode).toBe(200);
                    expect(response.headers['content-type']).toContain('text/event-stream');
                    response.once('data', chunk => {
                        expect(chunk.toString()).toContain(': connected');
                        streamRequest.destroy();
                        finish();
                    });
                });
                streamRequest.on('error', error => {
                    if (error.code !== 'ECONNRESET') finish(error);
                });
                timeout = setTimeout(() => {
                    streamRequest.destroy();
                    finish(new Error('Authenticated SSE stream did not send its initial comment.'));
                }, 3000);
            });
        } finally {
            await new Promise(resolve => server.close(resolve));
        }
    });
});

async function createProduct(name, price, stock, category = 'Test', linkStock = true) {
    const res = await request(app)
        .post('/api/products')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ name, price, category });
    expect(res.status).toBe(201);
    if (!linkStock) return res.body;
    const supply = await request(app)
        .post('/api/inventory')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
            productName: `${name} Test Stock`,
            category: 'Test Supplies',
            price: 0,
            stock,
            menuProductId: res.body._id,
            unitsPerSale: 1
        });
    expect(supply.status).toBe(201);
    return getProductById(res.body._id);
}

async function getProduct(name) {
    const res = await request(app)
        .get('/api/products')
        .set('Authorization', `Bearer ${adminToken}`);
    return (res.body || []).find(p => p.name === name);
}

async function getProductById(id) {
    const res = await request(app)
        .get('/api/products')
        .set('Authorization', `Bearer ${adminToken}`);
    return (res.body || []).find(product => String(product._id) === String(id));
}

describe('Auth', () => {
    test('production server refuses to start without an explicit JWT secret', () => {
        const env = { ...process.env, NODE_ENV: 'production', JWT_SECRET: ' ' };
        delete env.RENDER;
        delete env.MONGO_URI;
        const result = spawnSync(process.execPath, [path.join(__dirname, '..', 'server.js')], {
            cwd: path.join(__dirname, '..'),
            env,
            encoding: 'utf8',
            timeout: 10000
        });

        expect(result.status).toBe(1);
        expect(`${result.stdout}\n${result.stderr}`).toContain('JWT_SECRET must be configured');
    });

    test('password reset rejects command-line passwords without echoing them', () => {
        const sentinel = 'do-not-print-this-password';
        const scriptPath = path.join(__dirname, '..', 'scripts', 'reset-admin-password.js');
        const result = spawnSync(process.execPath, [scriptPath, 'admin', sentinel], {
            cwd: path.join(__dirname, '..'),
            env: { ...process.env, MONGO_URI: '' },
            encoding: 'utf8',
            timeout: 10000
        });
        const output = `${result.stdout}\n${result.stderr}`;

        expect(result.status).toBe(1);
        expect(output).toContain('Do not pass passwords as command-line arguments');
        expect(output).not.toContain(sentinel);
    });

    test('restore requires an explicit database confirmation before connecting', () => {
        const scriptPath = path.join(__dirname, '..', 'scripts', 'restore.js');
        const result = spawnSync(process.execPath, [scriptPath, path.join(__dirname, '..', 'scripts')], {
            cwd: path.join(__dirname, '..'),
            env: { ...process.env, MONGO_URI: '' },
            encoding: 'utf8',
            timeout: 10000
        });
        expect(result.status).toBe(1);
        expect(`${result.stdout}\n${result.stderr}`).toContain('--confirm-database');
    });

    test('backup and restore preserve MongoDB ObjectIds and dates in a staging database', async () => {
        const backendPath = path.join(__dirname, '..');
        const backupScript = path.join(backendPath, 'scripts', 'backup.js');
        const restoreScript = path.join(backendPath, 'scripts', 'restore.js');
        const backupRoot = path.join(backendPath, 'backup');
        const targetDatabase = 'pos_backup_restore_test';
        const targetUri = mongod.getUri(targetDatabase);
        const target = mongoose.connection.getClient().db(targetDatabase);
        const collectionName = `backup_roundtrip_${Date.now()}`;
        const id = new mongoose.Types.ObjectId();
        const relatedId = new mongoose.Types.ObjectId();
        const createdAt = new Date('2026-10-30T12:34:56.000Z');
        let generatedBackupPath = null;
        const existingBackups = new Set(fs.existsSync(backupRoot) ? fs.readdirSync(backupRoot) : []);

        try {
            await target.dropDatabase();
            await target.collection(collectionName).insertOne({ _id: id, relatedId, createdAt });
            const backup = spawnSync(process.execPath, [backupScript], {
                cwd: backendPath,
                env: { ...process.env, MONGO_URI: targetUri },
                encoding: 'utf8',
                timeout: 45000
            });
            const createdFolders = fs.existsSync(backupRoot)
                ? fs.readdirSync(backupRoot).filter(name => !existingBackups.has(name))
                : [];
            if (createdFolders.length === 1) {
                generatedBackupPath = path.join(backupRoot, createdFolders[0]);
            }
            expect(backup.status).toBe(0);
            expect(createdFolders).toHaveLength(1);

            await target.collection(collectionName).deleteMany({});
            const restore = spawnSync(process.execPath, [
                restoreScript,
                generatedBackupPath,
                '--confirm-database',
                targetDatabase
            ], {
                cwd: backendPath,
                env: { ...process.env, MONGO_URI: targetUri },
                encoding: 'utf8',
                timeout: 45000
            });
            expect(restore.status).toBe(0);
            const restored = await target.collection(collectionName).findOne({ _id: id });
            expect(restored._id.equals(id)).toBe(true);
            expect(restored.relatedId.equals(relatedId)).toBe(true);
            expect(restored.createdAt).toBeInstanceOf(Date);
            expect(restored.createdAt.getTime()).toBe(createdAt.getTime());
        } finally {
            await target.dropDatabase();
            if (generatedBackupPath && path.dirname(generatedBackupPath) === path.resolve(backupRoot)) {
                fs.rmSync(generatedBackupPath, { recursive: true, force: true });
            }
        }
    }, 90000);

    test('rejects invalid credentials', async () => {
        const res = await request(app).post('/api/login').send({ username: 'admin', password: 'wrong' });
        expect(res.status).toBe(401);
    });

    test('GET /api/orders without a token → 401', async () => {
        const res = await request(app).get('/api/orders');
        expect(res.status).toBe(401);
    });

    test('cashier cannot hard-delete an order (admin only) → 403', async () => {
        const res = await request(app)
            .delete('/api/orders/000000000000000000000000')
            .set('Authorization', `Bearer ${cashierToken}`);
        expect(res.status).toBe(403);
    });
});

describe('Session authorization changes', () => {
    test('Admin cannot delete their own account', async () => {
        const identity = await request(app)
            .get('/api/auth/me')
            .set('Authorization', `Bearer ${adminToken}`);
        expect(identity.status).toBe(200);
        expect(identity.body.id).toBeTruthy();

        const deleted = await request(app)
            .delete(`/api/users/${identity.body.id}`)
            .set('Authorization', `Bearer ${adminToken}`);
        expect(deleted.status).toBe(409);
        expect(deleted.body.error).toBe('You cannot delete your own Admin account.');

        const stillAuthenticated = await request(app)
            .get('/api/auth/me')
            .set('Authorization', `Bearer ${adminToken}`);
        expect(stillAuthenticated.status).toBe(200);
        expect(stillAuthenticated.body.id).toBe(identity.body.id);
    });

    test('same account can list both active sign-ins and identify its own session', async () => {
        const created = await request(app)
            .post('/api/users')
            .set('Authorization', `Bearer ${adminToken}`)
            .send({ username: 'multi-session-test', password: 'Cafe Crew!Table 27', role: 'Cashier' });
        expect(created.status).toBe(201);

        const firstLogin = await login('multi-session-test', 'Cafe Crew!Table 27');
        const secondLogin = await login('multi-session-test', 'Cafe Crew!Table 27');
        expect(firstLogin.status).toBe(200);
        expect(secondLogin.status).toBe(200);

        const sessions = await request(app)
            .get('/api/auth/sessions')
            .set('Authorization', `Bearer ${firstLogin.token}`);
        expect(sessions.status).toBe(200);
        expect(sessions.headers['cache-control']).toContain('no-store');
        expect(sessions.body.sessions).toHaveLength(2);
        expect(sessions.body.sessions.filter(session => session.isCurrent)).toHaveLength(1);
        expect(sessions.body.sessions.every(session => session.jti)).toBe(true);
    });

    test('changing a user role invalidates their existing token', async () => {
        const created = await request(app)
            .post('/api/users')
            .set('Authorization', `Bearer ${adminToken}`)
            .send({ username: 'session-role-test', password: 'Cafe Crew!Table 27', role: 'Cashier' });
        expect(created.status).toBe(201);

        const userLogin = await login('session-role-test', 'Cafe Crew!Table 27');
        expect(userLogin.status).toBe(200);

        const updated = await request(app)
            .put(`/api/users/${created.body._id}`)
            .set('Authorization', `Bearer ${adminToken}`)
            .send({ role: 'Manager' });
        expect(updated.status).toBe(200);

        const oldSession = await request(app)
            .get('/api/auth/me')
            .set('Authorization', `Bearer ${userLogin.token}`);
        expect(oldSession.status).toBe(401);

        const newLogin = await login('session-role-test', 'Cafe Crew!Table 27');
        expect(newLogin.status).toBe(200);
        expect(newLogin.role).toBe('Manager');
    });

    test('deleting a user revokes their active session immediately', async () => {
        const created = await request(app)
            .post('/api/users')
            .set('Authorization', `Bearer ${adminToken}`)
            .send({ username: 'session-revoke-test', password: 'Cafe Crew!Table 27', role: 'Cashier' });
        expect(created.status).toBe(201);

        const userLogin = await login('session-revoke-test', 'Cafe Crew!Table 27');
        expect(userLogin.status).toBe(200);
        const beforeDelete = await request(app)
            .get('/api/auth/me')
            .set('Authorization', `Bearer ${userLogin.token}`);
        expect(beforeDelete.status).toBe(200);

        const deleted = await request(app)
            .delete(`/api/users/${created.body._id}`)
            .set('Authorization', `Bearer ${adminToken}`);
        expect(deleted.status).toBe(200);

        const afterDelete = await request(app)
            .get('/api/auth/me')
            .set('Authorization', `Bearer ${userLogin.token}`);
        expect(afterDelete.status).toBe(401);
    });

    test('cashier manager-override failures are rate-limited', async () => {
        await createProduct('TestOverrideThrottle', 40, 2);
        const created = await request(app)
            .post('/api/orders')
            .set('Authorization', `Bearer ${cashierToken}`)
            .send({ items: [{ name: 'TestOverrideThrottle', quantity: 1, price: 40 }], total: 40 });
        expect(created.status).toBe(201);

        const clientIp = '203.0.113.42';
        for (let attempt = 0; attempt < 10; attempt++) {
            const denied = await request(app)
                .patch(`/api/orders/${created.body._id}/void`)
                .set('Authorization', `Bearer ${cashierToken}`)
                .set('X-Forwarded-For', clientIp)
                .send({ managerOverrideUsername: 'admin', managerOverridePassword: 'wrong-pin' });
            expect(denied.status).toBe(403);
        }
        const limited = await request(app)
            .patch(`/api/orders/${created.body._id}/void`)
            .set('Authorization', `Bearer ${cashierToken}`)
            .set('X-Forwarded-For', clientIp)
            .send({ managerOverrideUsername: 'admin', managerOverridePassword: 'wrong-pin' });
        expect(limited.status).toBe(429);
    }, 30000);
});

describe('Audit log export paging', () => {
    test('date-bounded pages include target IDs and do not repeat entries', async () => {
        const uniqueSuffix = Date.now();
        const from = '2099-01-01';
        const to = '2099-01-01';
        const fixtureDate = new Date(2099, 0, 1, 12);
        await mongoose.connection.db.collection('auditlogs').insertMany([0, 1, 2].map(index => ({
            action: 'user.create',
            actor: 'admin',
            targetId: `audit-target-${uniqueSuffix}-${index}`,
            detail: `Audit paging fixture ${index}`,
            date: new Date(fixtureDate.getTime() + index)
        })));

        const query = `action=user.create&from=${encodeURIComponent(from)}&to=${to}&limit=2&sort=asc`;
        const first = await request(app)
            .get(`/api/audit?${query}&skip=0`)
            .set('Authorization', `Bearer ${adminToken}`);
        const second = await request(app)
            .get(`/api/audit?${query}&skip=2`)
            .set('Authorization', `Bearer ${adminToken}`);
        expect(first.status).toBe(200);
        expect(second.status).toBe(200);
        expect(first.body).toHaveLength(2);
        expect(second.body).toHaveLength(1);
        const targetIds = [...first.body, ...second.body].map(entry => entry.targetId);
        expect(new Set(targetIds).size).toBe(3);
        expect(targetIds).toEqual(expect.arrayContaining([0, 1, 2].map(index => `audit-target-${uniqueSuffix}-${index}`)));
    });
});

describe('Orders & stock', () => {
    test('cashier identity is server-controlled and order history is isolated', async () => {
        const userRes = await request(app)
            .post('/api/users')
            .set('Authorization', `Bearer ${adminToken}`)
            .send({ username: 'othercashier', password: 'Cafe Crew!Table 27', role: 'Cashier' });
        expect([201, 409]).toContain(userRes.status);
        const otherLogin = await login('othercashier', 'Cafe Crew!Table 27');
        expect(otherLogin.status).toBe(200);

        await createProduct('TestIdentityDish', 75, 3);
        const created = await request(app)
            .post('/api/orders')
            .set('Authorization', `Bearer ${cashierToken}`)
            .send({
                cashier: 'othercashier',
                items: [{ name: 'TestIdentityDish', quantity: 1, price: 75 }],
                total: 75
            });
        expect(created.status).toBe(201);
        expect(created.body.cashier).toBe('tester');

        const otherOrders = await request(app)
            .get('/api/orders')
            .set('Authorization', `Bearer ${otherLogin.token}`);
        expect(otherOrders.status).toBe(200);
        expect(otherOrders.body.some(order => String(order._id) === String(created.body._id))).toBe(false);

        const adminOrders = await request(app)
            .get('/api/orders')
            .set('Authorization', `Bearer ${adminToken}`);
        expect(adminOrders.status).toBe(200);
        expect(adminOrders.body.some(order => String(order._id) === String(created.body._id))).toBe(true);
    });

    test('placing an order deducts menu stock', async () => {
        await createProduct('TestPancit', 120, 5, 'Rice Meals');

        const orderRes = await request(app)
            .post('/api/orders')
            .set('Authorization', `Bearer ${cashierToken}`)
            .send({
                customer: 'Unit Test',
                cashier: 'tester',
                paymentMethod: 'Cash',
                items: [{ name: 'TestPancit', quantity: 2, price: 120 }],
                total: 240,
                tendered: 500,
                change: 260
            });
        expect(orderRes.status).toBe(201);

        const product = await getProduct('TestPancit');
        expect(Number(product.stock)).toBe(3);
        expect(orderRes.body.status).toBe('Completed');
        expect(orderRes.body.tendered).toBe(500);
        expect(orderRes.body.change).toBe(260);
        expect(orderRes.body.items[0].category).toBe('Rice Meals');
    });

    test('product ID selects the correct item when menu names are duplicated', async () => {
        const soldOut = await createProduct('TestDuplicateChicken', 80, 0, 'Chicken');
        const selected = await createProduct('TestDuplicateChicken', 80, 4, 'Rice Meals');

        const orderRes = await request(app)
            .post('/api/orders')
            .set('Authorization', `Bearer ${cashierToken}`)
            .send({
                items: [{
                    productId: selected._id,
                    name: selected.name,
                    category: selected.category,
                    quantity: 1,
                    price: selected.price
                }],
                total: 80
            });

        expect(orderRes.status).toBe(201);
        expect(orderRes.body.items[0].productId).toBe(String(selected._id));
        expect(Number((await getProductById(selected._id)).stock)).toBe(3);
        expect(Number((await getProductById(soldOut._id)).stock)).toBe(0);

        const voided = await request(app)
            .patch(`/api/orders/${orderRes.body._id}/void`)
            .set('Authorization', `Bearer ${adminToken}`)
            .send({ reason: 'Duplicate-name regression test' });
        expect(voided.status).toBe(200);
        expect(Number((await getProductById(selected._id)).stock)).toBe(4);
        expect(Number((await getProductById(soldOut._id)).stock)).toBe(0);
    });

    test('product ID reserves and restores only its linked inventory', async () => {
        const other = await createProduct('TestDuplicateLinkedMenu', 50, 20, 'Coffee');
        const selected = await createProduct('TestDuplicateLinkedMenu', 50, 2, 'Frappe');
        const supplyRes = await request(app)
            .post('/api/inventory')
            .set('Authorization', `Bearer ${adminToken}`)
            .send({
                productName: 'TestDuplicateLinkedSupply',
                category: 'Test',
                price: 1,
                stock: 2,
                menuProductId: selected._id,
                unitsPerSale: 1
            });
        expect(supplyRes.status).toBe(201);

        const orderRes = await request(app)
            .post('/api/orders')
            .set('Authorization', `Bearer ${cashierToken}`)
            .send({
                items: [{
                    productId: selected._id,
                    name: selected.name,
                    category: selected.category,
                    quantity: 1,
                    price: selected.price
                }],
                total: 50
            });
        expect(orderRes.status).toBe(201);

        let inventoryRes = await request(app)
            .get('/api/inventory')
            .set('Authorization', `Bearer ${adminToken}`);
        expect(Number(inventoryRes.body.find(item => item.productName === 'TestDuplicateLinkedSupply').stock)).toBe(1);
        expect(Number((await getProductById(selected._id)).stock)).toBe(1);
        expect(Number((await getProductById(other._id)).stock)).toBe(20);

        const voided = await request(app)
            .patch(`/api/orders/${orderRes.body._id}/void`)
            .set('Authorization', `Bearer ${adminToken}`)
            .send({ reason: 'Duplicate linked-item regression test' });
        expect(voided.status).toBe(200);
        inventoryRes = await request(app)
            .get('/api/inventory')
            .set('Authorization', `Bearer ${adminToken}`);
        expect(Number(inventoryRes.body.find(item => item.productName === 'TestDuplicateLinkedSupply').stock)).toBe(2);
        expect(Number((await getProductById(selected._id)).stock)).toBe(2);
        expect(Number((await getProductById(other._id)).stock)).toBe(20);
    });

    test('a linked inventory shortage resynchronizes stale menu stock', async () => {
        const product = await createProduct('TestStaleLinkedMenuStock', 75, 30, 'Frappe');
        const supplyRes = await request(app)
            .post('/api/inventory')
            .set('Authorization', `Bearer ${adminToken}`)
            .send({
                productName: 'TestStaleLinkedSupply',
                category: 'Test Supplies',
                price: 1,
                stock: 0,
                menuProductId: product._id,
                unitsPerSale: 1
            });
        expect(supplyRes.status).toBe(201);

        await mongoose.connection.db.collection('products').updateOne(
            { _id: new mongoose.Types.ObjectId(product._id) },
            { $set: { stock: 30, status: 'Fresh / In Stock' } }
        );

        const orderRes = await request(app)
            .post('/api/orders')
            .set('Authorization', `Bearer ${cashierToken}`)
            .send({
                items: [{
                    productId: product._id,
                    name: product.name,
                    category: product.category,
                    quantity: 3,
                    price: product.price
                }],
                total: 225
            });

        expect(orderRes.status).toBe(409);
        expect(orderRes.body.error).toContain('only 0 left (needed 3)');
        expect(Number((await getProductById(product._id)).stock)).toBe(0);
    });

    test('legacy queued orders resolve duplicate names by their category', async () => {
        const other = await createProduct('TestLegacyDuplicate', 45, 5, 'Coffee');
        const selected = await createProduct('TestLegacyDuplicate', 45, 3, 'Frappe');

        const orderRes = await request(app)
            .post('/api/orders')
            .set('Authorization', `Bearer ${cashierToken}`)
            .send({
                items: [{
                    name: selected.name,
                    category: selected.category,
                    quantity: 1,
                    price: selected.price
                }],
                total: 45
            });

        expect(orderRes.status).toBe(201);
        expect(orderRes.body.items[0].productId).toBe(String(selected._id));
        expect(Number((await getProductById(selected._id)).stock)).toBe(2);
        expect(Number((await getProductById(other._id)).stock)).toBe(5);
    });

    test('ambiguous legacy orders are rejected without changing stock', async () => {
        const first = await createProduct('TestAmbiguousLegacyItem', 55, 4, 'Chicken');
        const second = await createProduct('TestAmbiguousLegacyItem', 55, 6, 'Chicken');

        const orderRes = await request(app)
            .post('/api/orders')
            .set('Authorization', `Bearer ${cashierToken}`)
            .send({
                items: [{ name: first.name, category: first.category, quantity: 1, price: first.price }],
                total: 55
            });

        expect(orderRes.status).toBe(409);
        expect(orderRes.body.error).toContain('More than one menu item');
        expect(Number((await getProductById(first._id)).stock)).toBe(4);
        expect(Number((await getProductById(second._id)).stock)).toBe(6);
    });

    test('an already-saved offline retry bypasses newly ambiguous product names', async () => {
        const selected = await createProduct('TestAmbiguousRetryItem', 65, 4, 'Chicken');
        const other = await createProduct('TestAmbiguousRetryItem', 65, 6, 'Chicken');
        const first = await request(app)
            .post('/api/orders')
            .set('Authorization', `Bearer ${cashierToken}`)
            .send({
                clientOrderId: 'duplicate-product-retry-001',
                items: [{
                    productId: selected._id,
                    name: selected.name,
                    category: selected.category,
                    quantity: 1,
                    price: selected.price
                }],
                total: 65
            });
        expect(first.status).toBe(201);

        const retry = await request(app)
            .post('/api/orders')
            .set('Authorization', `Bearer ${cashierToken}`)
            .send({
                clientOrderId: 'duplicate-product-retry-001',
                items: [{ name: selected.name, category: selected.category, quantity: 1, price: selected.price }],
                total: 65
            });

        expect(retry.status).toBe(200);
        expect(String(retry.body._id)).toBe(String(first.body._id));
        expect(Number((await getProductById(selected._id)).stock)).toBe(3);
        expect(Number((await getProductById(other._id)).stock)).toBe(6);
    });

    test('concurrent orders cannot sell more than the final available unit', async () => {
        await createProduct('TestLastUnitRace', 35, 1);
        const createOrder = clientOrderId => request(app)
            .post('/api/orders')
            .set('Authorization', `Bearer ${cashierToken}`)
            .send({
                clientOrderId,
                items: [{ name: 'TestLastUnitRace', quantity: 1, price: 35 }],
                total: 35
            });

        const results = await Promise.all([
            createOrder('last-unit-race-a'),
            createOrder('last-unit-race-b')
        ]);
        expect(results.map(result => result.status).sort()).toEqual([201, 409]);
        expect(Number((await getProduct('TestLastUnitRace')).stock)).toBe(0);
    });

    test('concurrent orders cannot oversell the last linked inventory unit', async () => {
        await createProduct('TestLinkedLastUnit', 45, 1);
        const product = await getProduct('TestLinkedLastUnit');
        const linkedSupply = await request(app)
            .post('/api/inventory')
            .set('Authorization', `Bearer ${adminToken}`)
            .send({
                productName: 'TestLinkedLastUnitSupply',
                category: 'Test',
                price: 1,
                stock: 1,
                menuProductId: product._id,
                unitsPerSale: 1
            });
        expect(linkedSupply.status).toBe(201);

        const createOrder = clientOrderId => request(app)
            .post('/api/orders')
            .set('Authorization', `Bearer ${cashierToken}`)
            .send({
                clientOrderId,
                items: [{ name: 'TestLinkedLastUnit', quantity: 1, price: 45 }],
                total: 45
            });
        const results = await Promise.all([
            createOrder('linked-last-unit-race-a'),
            createOrder('linked-last-unit-race-b')
        ]);
        expect(results.map(result => result.status).sort()).toEqual([201, 409]);
        const inventory = await request(app)
            .get('/api/inventory')
            .set('Authorization', `Bearer ${adminToken}`);
        const supply = inventory.body.find(item => item.productName === 'TestLinkedLastUnitSupply');
        expect(Number(supply.stock)).toBe(0);
        expect(supply.status).toBe('Sold Out');
        expect(Number((await getProduct('TestLinkedLastUnit')).stock)).toBe(0);
    });

    test('gcash orders persist a numeric reference number', async () => {
        await createProduct('TestGcashItem', 110, 4);

        const res = await request(app)
            .post('/api/orders')
            .set('Authorization', `Bearer ${cashierToken}`)
            .send({
                cashier: 'tester',
                paymentMethod: 'G-Cash',
                referenceNo: '123456',
                items: [{ name: 'TestGcashItem', quantity: 1, price: 110 }],
                total: 110
            });

        expect(res.status).toBe(201);
        expect(res.body.referenceNo).toBe('123456');
    });

    test('order exceeding stock → 409 and no stock change', async () => {
        await createProduct('TestSisig', 150, 2);

        const before = await getProduct('TestSisig');
        const res = await request(app)
            .post('/api/orders')
            .set('Authorization', `Bearer ${cashierToken}`)
            .send({
                cashier: 'tester',
                items: [{ name: 'TestSisig', quantity: 99, price: 150 }]
            });
        expect(res.status).toBe(409);

        const after = await getProduct('TestSisig');
        expect(Number(after.stock)).toBe(Number(before.stock));
    });

    test('retried order with the same clientOrderId is not duplicated or re-deducted', async () => {
        await createProduct('TestLumpia', 60, 4);

        const first = await request(app)
            .post('/api/orders')
            .set('Authorization', `Bearer ${cashierToken}`)
            .send({
                cashier: 'tester',
                clientOrderId: 'offline-retry-001',
                items: [{ name: 'TestLumpia', quantity: 2, price: 60 }],
                total: 120
            });
        expect(first.status).toBe(201);
        expect(Number((await getProduct('TestLumpia')).stock)).toBe(2);

        const retry = await request(app)
            .post('/api/orders')
            .set('Authorization', `Bearer ${cashierToken}`)
            .send({
                cashier: 'tester',
                clientOrderId: 'offline-retry-001',
                items: [{ name: 'TestLumpia', quantity: 2, price: 60 }],
                total: 120
            });
        expect(retry.status).toBe(200);
        expect(String(retry.body._id)).toBe(String(first.body._id));
        expect(Number((await getProduct('TestLumpia')).stock)).toBe(2);
    });

    test('orders without clientOrderId are never deduplicated', async () => {
        await createProduct('TestTuron', 45, 6);

        const one = await request(app)
            .post('/api/orders')
            .set('Authorization', `Bearer ${cashierToken}`)
            .send({
                cashier: 'tester',
                items: [{ name: 'TestTuron', quantity: 1, price: 45 }]
            });
        const two = await request(app)
            .post('/api/orders')
            .set('Authorization', `Bearer ${cashierToken}`)
            .send({
                cashier: 'tester',
                items: [{ name: 'TestTuron', quantity: 1, price: 45 }]
            });
        expect(one.status).toBe(201);
        expect(two.status).toBe(201);
        expect(String(one.body._id)).not.toBe(String(two.body._id));
        expect(Number((await getProduct('TestTuron')).stock)).toBe(4);
    });
});

describe('Waste & stock', () => {
    test('waste cost is calculated from linked inventory costs instead of submitted prices', async () => {
        const product = await createProduct('TestWasteCostMenu', 100, 8);
        const supplyResponse = await request(app)
            .post('/api/inventory')
            .set('Authorization', `Bearer ${adminToken}`)
            .send({
                productName: 'TestWasteCostIngredient',
                category: 'Test Supplies',
                price: 17,
                stock: 0,
                unitsPerSale: 2,
                menuProductIds: [product._id]
            });
        expect(supplyResponse.status).toBe(201);
        const received = await request(app)
            .post(`/api/inventory/${supplyResponse.body._id}/restock`)
            .set('Authorization', `Bearer ${adminToken}`)
            .send({ goodQuantity: 4, unitCost: 17 });
        expect(received.status).toBe(200);

        const waste = await request(app)
            .post('/api/waste')
            .set('Authorization', `Bearer ${adminToken}`)
            .send({
                menuProductId: product._id,
                productName: product.name,
                quantity: 2,
                price: 5600,
                reason: 'Unit Test'
            });
        expect(waste.status).toBe(201);
        expect(waste.body.price).toBe(34);
        expect(waste.body.totalCost).toBe(68);
    });

    test('inventory-supply waste uses consumed batch cost and rejects a missing quantity', async () => {
        const supply = await request(app)
            .post('/api/inventory')
            .set('Authorization', `Bearer ${adminToken}`)
            .send({ productName: 'TestWasteCostSupply', category: 'Test Supplies', price: 11, stock: 0 });
        const received = await request(app)
            .post(`/api/inventory/${supply.body._id}/restock`)
            .set('Authorization', `Bearer ${adminToken}`)
            .send({ goodQuantity: 3, unitCost: 13 });
        expect(received.status).toBe(200);

        const waste = await request(app)
            .post('/api/waste')
            .set('Authorization', `Bearer ${adminToken}`)
            .send({
                inventoryItemId: supply.body._id,
                productName: 'Forged name',
                quantity: 2,
                price: 5600,
                reason: 'Unit Test'
            });
        expect(waste.status).toBe(201);
        expect(waste.body.productName).toBe('TestWasteCostSupply');
        expect(waste.body.price).toBe(13);
        expect(waste.body.totalCost).toBe(26);

        const invalid = await request(app)
            .post('/api/waste')
            .set('Authorization', `Bearer ${adminToken}`)
            .send({ inventoryItemId: supply.body._id, productName: 'TestWasteCostSupply' });
        expect(invalid.status).toBe(400);
    });

    test('waste endpoint rejects fractional quantities before authorization processing', async () => {
        const product = await createProduct('TestFractionalWaste', 10, 4);
        const response = await request(app)
            .post('/api/waste')
            .set('Authorization', `Bearer ${cashierToken}`)
            .send({ productName: product.name, quantity: 1.5 });
        expect(response.status).toBe(400);
        expect(response.body.error).toMatch(/whole-number quantity from 1 to 999/);
    });

    test('cashier cannot log waste without manager username and password', async () => {
        await createProduct('TestKapeNoAuth', 90, 10);
        const res = await request(app)
            .post('/api/waste')
            .set('Authorization', `Bearer ${cashierToken}`)
            .send({ productName: 'TestKapeNoAuth', quantity: 1, price: 90, reason: 'Unit Test' });
        expect(res.status).toBe(403);
        expect(res.body.error).toBe('Manager or Admin authorization is required for this action.');
    });

    test('cashier can log waste with matching manager username and password', async () => {
        await createProduct('TestKape', 90, 10);

        const res = await request(app)
            .post('/api/waste')
            .set('Authorization', `Bearer ${cashierToken}`)
            .send({
                productName: 'TestKape',
                quantity: 3,
                price: 90,
                reason: 'Unit Test',
                managerOverrideUsername: 'admin',
                managerOverridePassword: 'Cafe!Demo Table 2026'
            });
        expect(res.status).toBe(201);

        const product = await getProduct('TestKape');
        expect(Number(product.stock)).toBe(7);
    });

    test('waste authorization rejects cashier credentials even when password matches a manager', async () => {
        await createProduct('TestKapeWrongManager', 90, 10);
        const manager = await request(app)
            .post('/api/users')
            .set('Authorization', `Bearer ${adminToken}`)
            .send({ username: 'waste-manager', password: 'Cafe!Demo Table 2026', role: 'Manager' });
        expect([201, 409]).toContain(manager.status);

        const res = await request(app)
            .post('/api/waste')
            .set('Authorization', `Bearer ${cashierToken}`)
            .send({
                productName: 'TestKapeWrongManager',
                quantity: 1,
                price: 90,
                reason: 'Unit Test',
                managerOverrideUsername: 'tester',
                managerOverridePassword: 'Cafe!Demo Table 2026'
            });
        expect(res.status).toBe(403);
        expect(res.body.error).toBe('The Manager or Admin username/password is invalid.');
        expect(Number((await getProduct('TestKapeWrongManager')).stock)).toBe(10);
    });
});

describe('Inventory batches and receiving', () => {
    test('new supply items appear in the inventory list', async () => {
        const created = await request(app)
            .post('/api/inventory')
            .set('Authorization', `Bearer ${adminToken}`)
            .send({ productName: 'TestVisibleSupply', category: 'Test Supplies', price: 20, stock: 0 });

        expect(created.status).toBe(201);

        const inventory = await request(app)
            .get('/api/inventory')
            .set('Authorization', `Bearer ${adminToken}`);

        expect(inventory.status).toBe(200);
        expect(inventory.body).toEqual(expect.arrayContaining([
            expect.objectContaining({
                _id: created.body._id,
                productName: 'TestVisibleSupply'
            })
        ]));
    });

    test('inventory reads do not fail if an item is deleted after the initial query', async () => {
        const supply = await createSupply('TestDeletedDuringInventoryRead');
        const InventoryItem = mongoose.model('InventoryItem');
        const originalFind = InventoryItem.find;
        let deletedDuringRead = false;

        InventoryItem.find = async function (...args) {
            const items = await originalFind.apply(this, args);
            if (!deletedDuringRead && items.some(item => String(item._id) === String(supply._id))) {
                deletedDuringRead = true;
                await InventoryItem.collection.deleteOne({ _id: supply._id });
            }
            return items;
        };

        try {
            const response = await request(app)
                .get('/api/inventory')
                .set('Authorization', `Bearer ${adminToken}`);
            expect(response.status).toBe(200);
            expect(deletedDuringRead).toBe(true);
        } finally {
            InventoryItem.find = originalFind;
        }
    });

    test('inventory capacity validation requires Max above Min and Min at least Units per Sale', async () => {
        const base = {
            productName: 'TestCapacityValidation',
            category: 'Test Supplies',
            price: 20,
            stock: 8
        };
        const maxNotAboveMin = await request(app)
            .post('/api/inventory')
            .set('Authorization', `Bearer ${adminToken}`)
            .send({ ...base, maxStock: 5, lowStockThreshold: 5, unitsPerSale: 1 });
        expect(maxNotAboveMin.status).toBe(400);
        expect(maxNotAboveMin.body.error).toMatch(/Max.*greater than.*Min/);

        const minBelowUnitsPerSale = await request(app)
            .post('/api/inventory')
            .set('Authorization', `Bearer ${adminToken}`)
            .send({ ...base, maxStock: 20, lowStockThreshold: 2, unitsPerSale: 3 });
        expect(minBelowUnitsPerSale.status).toBe(400);
        expect(minBelowUnitsPerSale.body.error).toMatch(/Min.*at least Units per Sale/);
    });

    test('inventory edits change capacity without replacing current Main stock', async () => {
        const created = await request(app)
            .post('/api/inventory')
            .set('Authorization', `Bearer ${adminToken}`)
            .send({
                productName: 'TestCapacityEdit',
                category: 'Test Supplies',
                price: 20,
                stock: 8,
                maxStock: 20,
                lowStockThreshold: 3,
                unitsPerSale: 2
            });
        expect(created.status).toBe(201);
        const updated = await request(app)
            .put(`/api/inventory/${created.body._id}`)
            .set('Authorization', `Bearer ${adminToken}`)
            .send({
                productName: created.body.productName,
                category: created.body.category,
                price: created.body.price,
                stock: 8,
                maxStock: 30,
                lowStockThreshold: 3,
                unitsPerSale: 2
            });
        expect(updated.status).toBe(200);
        expect(updated.body.stock).toBe(8);
        expect(updated.body.maxStock).toBe(30);
    });

    test('linked menu stock and status derive from supply servings and Min threshold', async () => {
        const product = await createProduct('TestDerivedMenuAvailability', 50, 20);
        const supply = await request(app)
            .post('/api/inventory')
            .set('Authorization', `Bearer ${adminToken}`)
            .send({
                productName: 'TestDerivedMenuSupply',
                category: 'Test Supplies',
                price: 20,
                stock: 8,
                maxStock: 20,
                lowStockThreshold: 4,
                unitsPerSale: 2,
                menuProductIds: [product._id]
            });
        expect(supply.status).toBe(201);
        let savedProduct = await getProductById(product._id);
        expect(savedProduct.stock).toBe(4);
        expect(savedProduct.status).toBe('Fresh / In Stock');

        const reduced = await request(app)
            .put(`/api/inventory/${supply.body._id}`)
            .set('Authorization', `Bearer ${adminToken}`)
            .send({
                productName: supply.body.productName,
                category: supply.body.category,
                price: supply.body.price,
                stock: 4,
                maxStock: 20,
                lowStockThreshold: 4,
                unitsPerSale: 2,
                menuProductIds: [product._id]
            });
        expect(reduced.status).toBe(200);
        savedProduct = await getProductById(product._id);
        expect(savedProduct.stock).toBe(2);
        expect(savedProduct.status).toBe('Low Stock');
    });

    test('receiving stock raises capacity only when total usable stock exceeds it', async () => {
        const created = await request(app)
            .post('/api/inventory')
            .set('Authorization', `Bearer ${adminToken}`)
            .send({
                productName: 'TestCapacityReceipt',
                category: 'Test Supplies',
                price: 20,
                stock: 3,
                maxStock: 5,
                lowStockThreshold: 1,
                unitsPerSale: 1
            });
        expect(created.status).toBe(201);

        const withinCapacity = await request(app)
            .post(`/api/inventory/${created.body._id}/restock`)
            .set('Authorization', `Bearer ${adminToken}`)
            .send({ goodQuantity: 2, expirationDate: '2099-12-31' });
        expect(withinCapacity.status).toBe(200);
        expect(withinCapacity.body.stock).toBe(5);
        expect(withinCapacity.body.maxStock).toBe(5);

        const aboveCapacity = await request(app)
            .post(`/api/inventory/${created.body._id}/restock`)
            .set('Authorization', `Bearer ${adminToken}`)
            .send({ goodQuantity: 2, expirationDate: '2099-12-31' });
        expect(aboveCapacity.status).toBe(200);
        expect(aboveCapacity.body.stock).toBe(7);
        expect(aboveCapacity.body.maxStock).toBe(7);
    });

    test('inventory loss quantities reject fractional units', async () => {
        const supply = await createSupply('TestWholeNumberLoss');
        const response = await request(app)
            .post(`/api/inventory/${supply._id}/loss`)
            .set('Authorization', `Bearer ${adminToken}`)
            .send({ quantity: 1.5, classification: 'Expired', stageDetected: 'In Storage' });
        expect(response.status).toBe(400);
        expect(response.body.error).toMatch(/whole number from 1 to 999/);
    });

    async function createSupply(name, stock = 0, menuProductIds = []) {
        const response = await request(app)
            .post('/api/inventory')
            .set('Authorization', `Bearer ${adminToken}`)
            .send({ productName: name, category: 'Test Supplies', price: 20, stock, menuProductIds });
        expect(response.status).toBe(201);
        return response.body;
    }

    async function receiveSupply(id, payload) {
        return request(app)
            .post(`/api/inventory/${id}/restock`)
            .set('Authorization', `Bearer ${adminToken}`)
            .send(payload);
    }

    test('receiving separates usable stock from delivery defects and logs supplier return', async () => {
        const supply = await createSupply('TestReceivingMilk');
        const received = await receiveSupply(supply._id, {
            goodQuantity: 8,
            defectiveQuantity: 2,
            expirationDate: '2099-12-31',
            unitCost: 15,
            remarks: 'Two cartons leaked'
        });

        expect(received.status).toBe(200);
        expect(received.body.stock).toBe(8);
        expect(received.body.batch.initialQuantity).toBe(8);
        expect(received.body.defective.classification).toBe('Defective / Damaged on Delivery');
        expect(received.body.defective.remainingQuantity).toBe(2);
        expect(received.body.defective.unitCost).toBe(15);
        const waste = await request(app)
            .get('/api/waste')
            .set('Authorization', `Bearer ${adminToken}`);
        expect(waste.body.some(entry => entry.productName === 'TestReceivingMilk')).toBe(false);
    });

    test('legacy quantity-only receiving defaults expiration and unit cost', async () => {
        const supply = await createSupply('TestLegacyReceipt');
        const received = await receiveSupply(supply._id, { quantity: 3 });

        expect(received.status).toBe(200);
        expect(received.body.stock).toBe(3);
        expect(received.body.batch.expirationDate).toBeNull();
        expect(received.body.batch.unitCost).toBe(20);
    });

    test('inventory creation defaults batch metadata but accepts explicit batch values', async () => {
        const legacy = await request(app)
            .post('/api/inventory')
            .set('Authorization', `Bearer ${adminToken}`)
            .send({ productName: 'TestLegacyInventory', category: 'Test Supplies', price: 18, stock: 2 });
        expect(legacy.status).toBe(201);
        expect(legacy.body.batch.expirationDate).toBeNull();
        expect(legacy.body.batch.unitCost).toBe(18);

        const tracked = await request(app)
            .post('/api/inventory')
            .set('Authorization', `Bearer ${adminToken}`)
            .send({
                productName: 'TestTrackedInventory',
                category: 'Test Supplies',
                price: 18,
                stock: 2,
                expirationDate: '2099-12-31',
                unitCost: 11.5
            });
        expect(tracked.status).toBe(201);
        expect(tracked.body.batch.expirationDate).toBe('2099-12-31T00:00:00.000Z');
        expect(tracked.body.batch.unitCost).toBe(11.5);
    });

    test('inventory creation converts package quantities and purchase price to inventory units', async () => {
        const created = await request(app)
            .post('/api/inventory')
            .set('Authorization', `Bearer ${adminToken}`)
            .send({
                productName: 'TestStrawberrySyrup',
                category: 'Test Supplies',
                unit: 'mL',
                purchaseUnitName: 'bottle',
                purchaseUnitSize: 1000,
                openingPackageQuantity: 2,
                purchasePrice: 200,
                maxStock: 3000,
                lowStockThreshold: 100,
                unitsPerSale: 1
            });

        expect(created.status).toBe(201);
        expect(created.body.stock).toBe(2000);
        expect(created.body.price).toBe(0.2);
        expect(created.body.purchaseUnitName).toBe('bottle');
        expect(created.body.purchaseUnitSize).toBe(1000);
        expect(created.body.batch.initialQuantity).toBe(2000);
        expect(created.body.batch.unitCost).toBe(0.2);
    });

    test('package restocking converts good and defective package counts', async () => {
        const supply = await createSupply('TestPackageRestock');
        const fractional = await receiveSupply(supply._id, {
            goodPackageQuantity: 1.5,
            purchaseUnitName: 'bottle',
            purchaseUnitSize: 1000,
            purchasePrice: 200
        });
        expect(fractional.status).toBe(400);

        const received = await receiveSupply(supply._id, {
            goodPackageQuantity: 2,
            defectivePackageQuantity: 1,
            purchaseUnitName: 'bottle',
            purchaseUnitSize: 1000,
            purchasePrice: 200,
            expirationDate: '2099-12-31'
        });

        expect(received.status).toBe(200);
        expect(received.body.stock).toBe(2000);
        expect(received.body.price).toBe(0.2);
        expect(received.body.purchaseUnitName).toBe('bottle');
        expect(received.body.purchaseUnitSize).toBe(1000);
        expect(received.body.batch.initialQuantity).toBe(2000);
        expect(received.body.batch.unitCost).toBe(0.2);
        expect(received.body.defective.initialQuantity).toBe(1000);
        expect(received.body.defective.unitCost).toBe(0.2);
    });

    test('orders consume the batch with the earliest expiration first', async () => {
        const product = await createProduct('TestBatchCoffee', 100, 10);
        const supply = await createSupply('TestBatchBeans', 0, [product._id]);
        await receiveSupply(supply._id, { goodQuantity: 2, expirationDate: '2099-12-10', unitCost: 10 });
        await receiveSupply(supply._id, { goodQuantity: 4, expirationDate: '2099-12-20', unitCost: 12 });

        const order = await request(app)
            .post('/api/orders')
            .set('Authorization', `Bearer ${cashierToken}`)
            .send({ items: [{ name: product.name, quantity: 3, price: product.price }], total: 300 });
        expect(order.status).toBe(201);

        const inventory = await request(app)
            .get('/api/inventory')
            .set('Authorization', `Bearer ${adminToken}`);
        const savedSupply = inventory.body.find(item => item._id === supply._id);
        expect(savedSupply.stock).toBe(3);
        expect(savedSupply.batches.map(batch => batch.remainingQuantity)).toEqual([0, 3]);
    });

    test('orders consume linked inventory stock and void restores the exact batch deduction', async () => {
        const product = await createProduct('TestKitchenFirst', 50, 10);
        const supply = await createSupply('TestLinkedInventorySupply', 4, [product._id]);

        const order = await request(app)
            .post('/api/orders')
            .set('Authorization', `Bearer ${cashierToken}`)
            .send({ items: [{ productId: product._id, name: product.name, quantity: 3, price: product.price }] });
        expect(order.status).toBe(201);
        expect(order.body.stockUsage[0].batchDeductions).toHaveLength(1);
        expect(order.body.stockUsage[0].batchDeductions[0].quantity).toBe(3);
        expect(order.body.stockUsage[0]).not.toHaveProperty('kitchenQuantity');

        const afterSale = await request(app)
            .get('/api/inventory')
            .set('Authorization', `Bearer ${adminToken}`);
        const depleted = afterSale.body.find(item => item._id === supply._id);
        expect(depleted.stock).toBe(1);

        const voided = await request(app)
            .patch(`/api/orders/${order.body._id}/void`)
            .set('Authorization', `Bearer ${cashierToken}`)
            .send({
                managerOverrideUsername: 'admin',
                managerOverridePassword: 'Cafe!Demo Table 2026'
            });
        expect(voided.status).toBe(200);

        const afterVoid = await request(app)
            .get('/api/inventory')
            .set('Authorization', `Bearer ${adminToken}`);
        const restored = afterVoid.body.find(item => item._id === supply._id);
        expect(restored.stock).toBe(4);
        expect(restored.batches[0].remainingQuantity).toBe(4);
    });

    test('legacy kitchen stock migrates into a usable main inventory batch', async () => {
        const id = new mongoose.Types.ObjectId();
        await mongoose.connection.db.collection('inventoryitems').insertOne({
            _id: id,
            productName: 'TestLegacyKitchenStock',
            category: 'Test Supplies',
            unit: 'pcs',
            price: 10,
            stock: 2,
            kitchenStock: 3,
            fallbackToInventory: false,
            maxStock: 5,
            itemType: 'Perishable',
            rotationRule: 'FEFO',
            storageLocation: 'Main Storage',
            minStock: 1,
            status: 'Available',
            menuProductIds: [],
            lowStockThreshold: 1,
            reorderThreshold: 1,
            unitsPerSale: 1,
            date: '12/11/2026'
        });

        await app._inventory.migrateLegacyInventoryData();

        const saved = await mongoose.connection.db.collection('inventoryitems').findOne({ _id: id });
        const batches = await mongoose.connection.db.collection('inventorybatches')
            .find({ itemId: String(id) }).toArray();
        expect(saved.stock).toBe(5);
        expect(saved).not.toHaveProperty('kitchenStock');
        expect(saved).not.toHaveProperty('fallbackToInventory');
        expect(batches.reduce((total, batch) => total + batch.remainingQuantity, 0)).toBe(5);
    });

    test('kitchen transfer endpoint is no longer available', async () => {
        const supply = await createSupply('TestRemovedTransferEndpoint');
        const response = await request(app)
            .post(`/api/inventory/${supply._id}/transfer-to-kitchen`)
            .set('Authorization', `Bearer ${adminToken}`)
            .send({ quantity: 1 });
        expect(response.status).toBe(404);
    });

    test('expired batches are not available to POS orders', async () => {
        const product = await createProduct('TestExpiredCoffee', 100, 10);
        const supply = await createSupply('TestExpiredBeans', 0, [product._id]);
        await receiveSupply(supply._id, { goodQuantity: 4, expirationDate: '2020-01-01', unitCost: 9 });

        const order = await request(app)
            .post('/api/orders')
            .set('Authorization', `Bearer ${cashierToken}`)
            .send({ items: [{ name: product.name, quantity: 1, price: product.price }], total: 100 });
        expect(order.status).toBe(409);

        const inventory = await request(app)
            .get('/api/inventory')
            .set('Authorization', `Bearer ${adminToken}`);
        const savedSupply = inventory.body.find(item => item._id === supply._id);
        expect(savedSupply.stock).toBe(0);
        expect(savedSupply.batches[0].remainingQuantity).toBe(4);
    });

    test('loss adjustment deducts batch quantity and records the classified cost', async () => {
        const supply = await createSupply('TestSpoiledCream');
        await receiveSupply(supply._id, { goodQuantity: 5, expirationDate: '2099-12-31', unitCost: 7.5 });

        const inventory = await request(app)
            .get('/api/inventory')
            .set('Authorization', `Bearer ${adminToken}`);
        const batchId = inventory.body.find(item => item._id === supply._id).batches[0]._id;
        const loss = await request(app)
            .post(`/api/inventory/${supply._id}/loss`)
            .set('Authorization', `Bearer ${adminToken}`)
            .send({
                batchId,
                quantity: 2,
                classification: 'Spoiled / Contaminated',
                stageDetected: 'In Storage',
                remarks: 'Curdled before printed date'
            });

        expect(loss.status).toBe(201);
        expect(loss.body.record.classification).toBe('Spoiled / Contaminated');
        expect(loss.body.record.stageDetected).toBe('In Storage');
        expect(loss.body.record.totalCost).toBe(15);
        expect(loss.body.item.stock).toBe(3);
    });

    test('expired loss without a selected batch consumes only expired lots', async () => {
        const supply = await createSupply('TestExpiredLoss');
        await receiveSupply(supply._id, { goodQuantity: 2, expirationDate: '2020-01-01', unitCost: 4 });
        await receiveSupply(supply._id, { goodQuantity: 3, expirationDate: '2099-12-31', unitCost: 6 });

        const loss = await request(app)
            .post(`/api/inventory/${supply._id}/loss`)
            .set('Authorization', `Bearer ${adminToken}`)
            .send({ quantity: 2, classification: 'Expired', stageDetected: 'In Storage' });
        expect(loss.status).toBe(201);
        expect(loss.body.record.totalCost).toBe(8);
        expect(loss.body.item.stock).toBe(3);
    });
});

describe('Returns', () => {
    test('supplier credits and customer wastage are recorded without exceeding returned quantities', async () => {
        const supply = await request(app)
            .post('/api/inventory')
            .set('Authorization', `Bearer ${adminToken}`)
            .send({ productName: 'TestReturnSupply', category: 'Test Supplies', price: 12, stock: 0 });
        expect(supply.status).toBe(201);
        const receipt = await request(app)
            .post(`/api/inventory/${supply.body._id}/restock`)
            .set('Authorization', `Bearer ${adminToken}`)
            .send({ goodQuantity: 0, defectiveQuantity: 2, unitCost: 12 });
        expect(receipt.status).toBe(200);

        const fractionalReturn = await request(app)
            .post('/api/returns/supplier')
            .set('Authorization', `Bearer ${adminToken}`)
            .send({
                inventoryBatchId: receipt.body.defective._id,
                supplierName: 'Test Supplier',
                quantity: 1.5
            });
        expect(fractionalReturn.status).toBe(400);

        const supplierReturn = await request(app)
            .post('/api/returns/supplier')
            .set('Authorization', `Bearer ${adminToken}`)
            .send({
                inventoryBatchId: receipt.body.defective._id,
                supplierName: 'Test Supplier',
                quantity: 1,
                creditAmount: 12,
                status: 'Returned'
            });
        expect(supplierReturn.status).toBe(201);
        expect(supplierReturn.body.status).toBe('Returned');
        expect(supplierReturn.body.inventoryBatchId).toBe(receipt.body.defective._id);
        const remainingBatch = await request(app)
            .get('/api/inventory')
            .set('Authorization', `Bearer ${adminToken}`);
        const defectiveBatch = remainingBatch.body
            .find(item => item._id === supply.body._id)
            .batches.find(batch => batch._id === receipt.body.defective._id);
        expect(defectiveBatch.remainingQuantity).toBe(1);
        const credited = await request(app)
            .put(`/api/returns/${supplierReturn.body._id}/status`)
            .set('Authorization', `Bearer ${adminToken}`)
            .send({ status: 'Credited', creditAmount: 12 });
        expect(credited.status).toBe(200);

        const product = await createProduct('TestCustomerReturn', 40, 4);
        const order = await request(app)
            .post('/api/orders')
            .set('Authorization', `Bearer ${cashierToken}`)
            .send({ items: [{ name: product.name, quantity: 2, price: product.price }] });
        expect(order.status).toBe(201);
        const customerReturn = await request(app)
            .post('/api/returns/customer')
            .set('Authorization', `Bearer ${adminToken}`)
            .send({
                orderId: order.body._id,
                orderItemIndex: 0,
                quantity: 1,
                disposition: 'Wastage',
                reason: 'Opened by customer'
            });
        expect(customerReturn.status).toBe(201);
        expect(customerReturn.body.record.status).toBe('Wasted');

        const duplicateQuantity = await request(app)
            .post('/api/returns/customer')
            .set('Authorization', `Bearer ${adminToken}`)
            .send({
                orderId: order.body._id,
                orderItemIndex: 0,
                quantity: 2,
                disposition: 'Restock'
            });
        expect(duplicateQuantity.status).toBe(409);
    });
});

describe('Order void', () => {
    test('cashier cannot void another cashier order even with manager authorization', async () => {
        const otherLogin = await login('othercashier', 'Cafe Crew!Table 27');
        expect(otherLogin.status).toBe(200);
        await createProduct('TestOwnershipDish', 85, 2);

        const created = await request(app)
            .post('/api/orders')
            .set('Authorization', `Bearer ${cashierToken}`)
            .send({ items: [{ name: 'TestOwnershipDish', quantity: 1, price: 85 }], total: 85 });
        expect(created.status).toBe(201);

        const voidRes = await request(app)
            .patch(`/api/orders/${created.body._id}/void`)
            .set('Authorization', `Bearer ${otherLogin.token}`)
            .send({ managerOverrideUsername: 'admin', managerOverridePassword: 'Cafe!Demo Table 2026' });
        expect(voidRes.status).toBe(403);
        expect(voidRes.body.error).toBe('Cashiers can void only their own orders.');
        expect((await getProduct('TestOwnershipDish')).stock).toBe(1);
    });

    test('voiding restores stock, rejects double-void, and requires manager credentials for cashier', async () => {
        await createProduct('TestHaloHalo', 95, 4);

        const created = await request(app)
            .post('/api/orders')
            .set('Authorization', `Bearer ${cashierToken}`)
            .send({
                cashier: 'tester',
                paymentMethod: 'Cash',
                items: [{ name: 'TestHaloHalo', quantity: 4, price: 95 }],
                total: 380
            });
        expect(created.status).toBe(201);
        const orderId = created.body._id;
        expect(Number((await getProduct('TestHaloHalo')).stock)).toBe(0);

        // Without manager credentials, cashier void is rejected.
        const noPinRes = await request(app)
            .patch(`/api/orders/${orderId}/void`)
            .set('Authorization', `Bearer ${cashierToken}`)
            .send({ reason: 'Customer changed mind' });
        expect(noPinRes.status).toBe(403);
        expect(noPinRes.body.error).toBe('Manager or Admin authorization is required for this action.');

        const voidRes = await request(app)
            .patch(`/api/orders/${orderId}/void`)
            .set('Authorization', `Bearer ${cashierToken}`)
            .send({
                reason: 'Customer changed mind',
                managerOverrideUsername: 'admin',
                managerOverridePassword: 'Cafe!Demo Table 2026'
            });
        expect(voidRes.status).toBe(200);
        expect(voidRes.body.status).toBe('Voided');
        expect(voidRes.body.voidReason).toBe('Customer changed mind');
        expect(Number((await getProduct('TestHaloHalo')).stock)).toBe(4);

        const doubleVoid = await request(app)
            .patch(`/api/orders/${orderId}/void`)
            .set('Authorization', `Bearer ${cashierToken}`)
            .send({ managerOverrideUsername: 'admin', managerOverridePassword: 'Cafe!Demo Table 2026' });
        expect(doubleVoid.status).toBe(409);

        const noAuth = await request(app)
            .patch(`/api/orders/${orderId}/void`)
            .send({ reason: 'no token' });
        expect(noAuth.status).toBe(401);
    });

    test('simultaneous void requests restore a sale exactly once', async () => {
        await createProduct('TestConcurrentVoid', 65, 3);
        const created = await request(app)
            .post('/api/orders')
            .set('Authorization', `Bearer ${cashierToken}`)
            .send({ items: [{ name: 'TestConcurrentVoid', quantity: 1, price: 65 }], total: 65 });
        expect(created.status).toBe(201);

        const voidOrder = () => request(app)
            .patch(`/api/orders/${created.body._id}/void`)
            .set('Authorization', `Bearer ${cashierToken}`)
            .send({
                reason: 'Concurrent test',
                managerOverrideUsername: 'admin',
                managerOverridePassword: 'Cafe!Demo Table 2026'
            });
        const results = await Promise.all([voidOrder(), voidOrder()]);
        expect(results.map(result => result.status).sort()).toEqual([200, 409]);
        expect(Number((await getProduct('TestConcurrentVoid')).stock)).toBe(3);
    });

    test('void audit records the selected manager when accounts share a password', async () => {
        const manager = await request(app)
            .post('/api/users')
            .set('Authorization', `Bearer ${adminToken}`)
            .send({ username: 'override-manager', password: 'Cafe!Demo Table 2026', role: 'Manager' });
        expect([201, 409]).toContain(manager.status);

        await createProduct('TestNamedAuthorizer', 65, 3);
        const created = await request(app)
            .post('/api/orders')
            .set('Authorization', `Bearer ${cashierToken}`)
            .send({ items: [{ name: 'TestNamedAuthorizer', quantity: 1, price: 65 }], total: 65 });
        expect(created.status).toBe(201);

        const voided = await request(app)
            .patch(`/api/orders/${created.body._id}/void`)
            .set('Authorization', `Bearer ${cashierToken}`)
            .send({
                managerOverrideUsername: 'override-manager',
                managerOverridePassword: 'Cafe!Demo Table 2026'
            });
        expect(voided.status).toBe(200);

        const audit = await request(app)
            .get('/api/audit?action=order.void&limit=20')
            .set('Authorization', `Bearer ${adminToken}`);
        expect(audit.body.some(entry =>
            entry.detail.includes(`Order #${voided.body.receiptId}`) &&
            entry.detail.includes('Authorized by override-manager')
        )).toBe(true);
    });
});

describe('Order delete guard', () => {
    test('admin cannot hard-delete a paid (non-voided) order → 409', async () => {
        await createProduct('TestDeleteGuard', 80, 3);

        const created = await request(app)
            .post('/api/orders')
            .set('Authorization', `Bearer ${cashierToken}`)
            .send({
                cashier: 'tester',
                items: [{ name: 'TestDeleteGuard', quantity: 1, price: 80 }],
                total: 80
            });
        expect(created.status).toBe(201);

        const del = await request(app)
            .delete(`/api/orders/${created.body._id}`)
            .set('Authorization', `Bearer ${adminToken}`);
        expect(del.status).toBe(409);

        const stillThere = await request(app)
            .get('/api/orders?limit=5000')
            .set('Authorization', `Bearer ${adminToken}`);
        expect((stillThere.body || []).some(o => String(o._id) === String(created.body._id))).toBe(true);
    });

    test('admin cannot hard-delete an already-voided order → 409 and record remains', async () => {
        await createProduct('TestDeleteVoided', 70, 3);

        const created = await request(app)
            .post('/api/orders')
            .set('Authorization', `Bearer ${cashierToken}`)
            .send({
                cashier: 'tester',
                items: [{ name: 'TestDeleteVoided', quantity: 1, price: 70 }],
                total: 70
            });
        expect(created.status).toBe(201);

        const voidRes = await request(app)
            .patch(`/api/orders/${created.body._id}/void`)
            .set('Authorization', `Bearer ${cashierToken}`)
            .send({ managerOverrideUsername: 'admin', managerOverridePassword: 'Cafe!Demo Table 2026' });
        expect(voidRes.status).toBe(200);

        const del = await request(app)
            .delete(`/api/orders/${created.body._id}`)
            .set('Authorization', `Bearer ${adminToken}`);
        expect(del.status).toBe(409);

        const stillThere = await request(app)
            .get('/api/orders?limit=5000')
            .set('Authorization', `Bearer ${adminToken}`);
        expect((stillThere.body || []).some(o => String(o._id) === String(created.body._id))).toBe(true);
    });

    test('refunded order cannot be voided again or restore stock twice', async () => {
        await createProduct('TestRefundThenVoid', 45, 3);

        const created = await request(app)
            .post('/api/orders')
            .set('Authorization', `Bearer ${cashierToken}`)
            .send({
                cashier: 'tester',
                items: [{ name: 'TestRefundThenVoid', quantity: 1, price: 45 }],
                total: 45
            });
        expect(created.status).toBe(201);
        expect(Number((await getProduct('TestRefundThenVoid')).stock)).toBe(2);

        const refund = await request(app)
            .post(`/api/orders/${created.body._id}/refund`)
            .set('Authorization', `Bearer ${adminToken}`)
            .send({
                reason: 'Duplicate payment',
                managerOverrideUsername: 'admin',
                managerOverridePassword: 'Cafe!Demo Table 2026'
            });
        expect(refund.status).toBe(200);
        expect(refund.body.refundReason).toBe('Duplicate payment');
        expect(Number((await getProduct('TestRefundThenVoid')).stock)).toBe(3);

        const refundAudit = await request(app)
            .get('/api/audit?action=order.refund&limit=5')
            .set('Authorization', `Bearer ${adminToken}`);
        expect(refundAudit.body.some(entry => entry.detail.includes('Duplicate payment'))).toBe(true);

        const voidRes = await request(app)
            .patch(`/api/orders/${created.body._id}/void`)
            .set('Authorization', `Bearer ${adminToken}`);
        expect(voidRes.status).toBe(409);
        expect(Number((await getProduct('TestRefundThenVoid')).stock)).toBe(3);
    });
});

describe('Orders fetch bounds', () => {
    test('?limit= caps the number of orders returned', async () => {
        await createProduct('TestCapper', 30, 20);
        for (let i = 0; i < 3; i++) {
            await request(app)
                .post('/api/orders')
                .set('Authorization', `Bearer ${cashierToken}`)
                .send({ cashier: 'tester', items: [{ name: 'TestCapper', quantity: 1, price: 30 }] });
        }

        const res = await request(app)
            .get('/api/orders?limit=2')
            .set('Authorization', `Bearer ${adminToken}`);
        expect(res.status).toBe(200);
        expect(Array.isArray(res.body)).toBe(true);
        expect(res.body.length).toBeLessThanOrEqual(2);
    });

    test('?skip returns the next page without repeating order IDs', async () => {
        await createProduct('TestOrderPaging', 30, 20);
        for (let i = 0; i < 3; i++) {
            await request(app)
                .post('/api/orders')
                .set('Authorization', `Bearer ${cashierToken}`)
                .send({ cashier: 'tester', items: [{ name: 'TestOrderPaging', quantity: 1, price: 30 }] });
        }

        const first = await request(app)
            .get('/api/orders?limit=2&skip=0')
            .set('Authorization', `Bearer ${adminToken}`);
        const second = await request(app)
            .get('/api/orders?limit=2&skip=2')
            .set('Authorization', `Bearer ${adminToken}`);
        expect(first.status).toBe(200);
        expect(second.status).toBe(200);
        expect(first.body).toHaveLength(2);
        expect(second.body).toHaveLength(2);
        expect(first.body.map(order => String(order._id))).not.toEqual(second.body.map(order => String(order._id)));
    });

    test('out-of-range params are ignored (no 500, no filtering)', async () => {
        const res = await request(app)
            .get('/api/orders?days=9999&limit=-5')
            .set('Authorization', `Bearer ${adminToken}`);
        expect(res.status).toBe(200);
        expect(Array.isArray(res.body)).toBe(true);
    });
});

describe('Security hardening', () => {
    test('password change rejects seven characters → 400', async () => {
        const res = await request(app)
            .put('/api/auth/password')
            .set('Authorization', `Bearer ${adminToken}`)
            .send({ currentPassword: 'Cafe!Demo Table 2026', newPassword: 'short!!' });
        expect(res.status).toBe(400);
    });

    describe('Role boundaries', () => {
        test('manager roles cannot manage users or audit logs', async () => {
            const created = await request(app)
                .post('/api/users')
                .set('Authorization', `Bearer ${adminToken}`)
                .send({ username: 'role-manager', password: 'Manager!Cafe Table 27', role: 'Manager' });
            expect(created.status).toBe(201);
            const manager = await login('role-manager', 'Manager!Cafe Table 27');
            expect(manager.status).toBe(200);

            const users = await request(app)
                .get('/api/users')
                .set('Authorization', `Bearer ${manager.token}`);
            const audit = await request(app)
                .get('/api/audit')
                .set('Authorization', `Bearer ${manager.token}`);
            expect(users.status).toBe(403);
            expect(audit.status).toBe(403);
        });
    });

    test('user create rejects seven-character passwords → 400', async () => {
        const res = await request(app)
            .post('/api/users')
            .set('Authorization', `Bearer ${adminToken}`)
            .send({ username: 'weakuser', password: 'abcdefg', role: 'Cashier' });
        expect(res.status).toBe(400);
    });

    test('user password reset rejects seven characters → 400', async () => {
        const created = await request(app)
            .post('/api/users')
            .set('Authorization', `Bearer ${adminToken}`)
            .send({ username: 'pwresetuser', password: 'Latte!Stock#2026', role: 'Cashier' });
        expect(created.status).toBe(201);

        const res = await request(app)
            .put(`/api/users/${created.body._id}`)
            .set('Authorization', `Bearer ${adminToken}`)
            .send({ password: 'abcdefg' });
        expect(res.status).toBe(400);

        const accepted = await request(app)
            .put(`/api/users/${created.body._id}`)
            .set('Authorization', `Bearer ${adminToken}`)
            .send({ password: 'new pass' });
        expect(accepted.status).toBe(200);
        expect((await login('pwresetuser', 'new pass')).status).toBe(200);
    });

    test('user creation accepts an eight-character passphrase with spaces', async () => {
        const res = await request(app)
            .post('/api/users')
            .set('Authorization', `Bearer ${adminToken}`)
            .send({ username: 'eight-char-user', password: 'ab cd ef', role: 'Cashier' });
        expect(res.status).toBe(201);
        expect((await login('eight-char-user', 'ab cd ef')).status).toBe(200);
    });

    test.each([
        ['a common password', 'Password123!'],
        ['the username', 'same-user'],
        ['a password over bcrypt’s byte limit', '😀'.repeat(19)],
        ['the cafe name', 'mySeason3CafePass']
    ])('user creation rejects %s', async (_description, password) => {
        const res = await request(app)
            .post('/api/users')
            .set('Authorization', `Bearer ${adminToken}`)
            .send({ username: 'same-user', password, role: 'Cashier' });
        expect(res.status).toBe(400);
    });

    test('self-service password change accepts an eight-character passphrase', async () => {
        const created = await request(app)
            .post('/api/users')
            .set('Authorization', `Bearer ${adminToken}`)
            .send({ username: 'password-change-user', password: 'Initial phrase 2026', role: 'Cashier' });
        expect(created.status).toBe(201);

        const userLogin = await login('password-change-user', 'Initial phrase 2026');
        expect(userLogin.status).toBe(200);
        const changed = await request(app)
            .put('/api/auth/password')
            .set('Authorization', `Bearer ${userLogin.token}`)
            .send({ currentPassword: 'Initial phrase 2026', newPassword: 'new pass' });
        expect(changed.status).toBe(200);
        expect((await login('password-change-user', 'new pass')).status).toBe(200);
    });

    test('self-service password change supports legacy users with string IDs', async () => {
        const userId = '6a7e9d3fe22cdf773b129de9';
        await mongoose.connection.db.collection('users').insertOne({
            _id: userId,
            username: 'legacy-id-user',
            password: await bcrypt.hash('Legacy pass 2026', 10),
            role: 'Cashier',
            status: 'Active',
            date: new Date().toLocaleDateString()
        });

        const userLogin = await login('legacy-id-user', 'Legacy pass 2026');
        expect(userLogin.status).toBe(200);
        const changed = await request(app)
            .put('/api/auth/password')
            .set('Authorization', `Bearer ${userLogin.token}`)
            .send({ currentPassword: 'Legacy pass 2026', newPassword: 'Legacy new 2026' });
        expect(changed.status).toBe(200);
        expect((await login('legacy-id-user', 'Legacy new 2026')).status).toBe(200);
        expect((await mongoose.connection.db.collection('users').findOne({ _id: userId })).password)
            .not.toBe('Legacy pass 2026');
    });

    test('oversized JSON body → 413', async () => {
        const res = await request(app)
            .post('/api/orders')
            .send({ padding: 'x'.repeat(300000) });
        expect(res.status).toBe(413);
    });

    test('product route still accepts a large image payload', async () => {
        const res = await request(app)
            .post('/api/products')
            .set('Authorization', `Bearer ${adminToken}`)
            .send({ name: 'BigImageDish', category: 'Test', price: 50, image: `data:image/png;base64,${'A'.repeat(200000)}` });
        expect(res.status).toBe(201);
    });

    test('CORS header follows the configured CORS_ORIGIN policy', async () => {
        const res = await request(app)
            .get('/api/health')
            .set('Origin', 'https://evil.example');
        expect(res.status).toBe(200);
        const allowed = (process.env.CORS_ORIGIN || '').split(',').map(s => s.trim()).filter(Boolean);
        const header = res.headers['access-control-allow-origin'];
        if (allowed.includes('*')) {
            expect(header).toBe('*'); // local dev opts into open CORS
        } else if (allowed.length === 0) {
            expect(header).toBeUndefined(); // no CORS by default (e.g. live deploy)
        } else {
            expect(allowed).toContain(header); // explicit origin list
        }
    });
});

// Regression suite for the string-_id bug (older data rebuilt from raw JSON
// backups stores _id as plain strings; mongoose's findById casts to ObjectId
// and silently misses them — every _id lookup must match both forms).
describe('Category management', () => {
    test('cashier category list includes active menu categories with no products', async () => {
        const categoryName = 'New Empty POS Category';
        const created = await request(app)
            .post('/api/categories')
            .set('Authorization', `Bearer ${adminToken}`)
            .send({ name: categoryName });
        expect(created.status).toBe(201);

        const categories = await request(app)
            .get('/api/products/categories')
            .set('Authorization', `Bearer ${cashierToken}`);
        expect(categories.status).toBe(200);
        expect(categories.body).toContain(categoryName);
    });

    test('creates a category, rejects duplicates', async () => {
        const created = await request(app)
            .post('/api/categories')
            .set('Authorization', `Bearer ${adminToken}`)
            .send({ name: 'Cat-Test-A' });
        expect(created.status).toBe(201);

        const dup = await request(app)
            .post('/api/categories')
            .set('Authorization', `Bearer ${adminToken}`)
            .send({ name: 'cat-test-a' }); // case-insensitive
        expect(dup.status).toBe(409);
    });

    test('cashier cannot create a category → 403', async () => {
        const res = await request(app)
            .post('/api/categories')
            .set('Authorization', `Bearer ${cashierToken}`)
            .send({ name: 'Nope' });
        expect(res.status).toBe(403);
    });

    test('renaming a category reassigns its products', async () => {
        const product = await createProduct('CatTestDrink', 40, 5);
        await request(app)
            .put(`/api/products/${product._id}`)
            .set('Authorization', `Bearer ${adminToken}`)
            .send({ category: 'Cat-Test-A' });

        const renamed = await request(app)
            .put('/api/categories/Cat-Test-A')
            .set('Authorization', `Bearer ${adminToken}`)
            .send({ name: 'Cat-Test-B' });
        expect(renamed.status).toBe(200);

        const updated = await getProduct('CatTestDrink');
        expect(updated.category).toBe('Cat-Test-B');
    });

    test('deleting a category with products is blocked with a count', async () => {
        const res = await request(app)
            .delete('/api/categories/Cat-Test-B')
            .set('Authorization', `Bearer ${adminToken}`);
        expect(res.status).toBe(409);
        expect(String(res.body.error)).toMatch(/1 product\(s\) still use it/);
    });

    test('deleting an empty category succeeds', async () => {
        const product = await getProduct('CatTestDrink');
        const res = await request(app)
            .delete('/api/categories/Cat-Test-B')
            .set('Authorization', `Bearer ${adminToken}`);
        // Still blocked — the product is still there; move it first.
        expect(res.status).toBe(409);
        await request(app)
            .put(`/api/products/${product._id}`)
            .set('Authorization', `Bearer ${adminToken}`)
            .send({ category: 'Test' });
        const gone = await request(app)
            .delete('/api/categories/Cat-Test-B')
            .set('Authorization', `Bearer ${adminToken}`);
        expect(gone.status).toBe(200);
    });
});

describe('Menu stock source', () => {
    test('menu item stock starts unavailable and only linked inventory supplies create servings', async () => {
        const created = await request(app)
            .post('/api/products')
            .set('Authorization', `Bearer ${adminToken}`)
            .send({ name: 'InventoryOnlyMenuItem', category: 'Test', price: 30 });
        expect(created.status).toBe(201);
        expect(created.body.stock).toBe(0);
        expect(created.body.status).toBe('Out of Stock');

        const orderBeforeLink = await request(app)
            .post('/api/orders')
            .set('Authorization', `Bearer ${cashierToken}`)
            .send({
                paymentMethod: 'G-Cash',
                referenceNo: '12345',
                items: [{ productId: created.body._id, quantity: 1 }],
                total: 30
            });
        expect(orderBeforeLink.status).toBe(409);

        const linkedSupply = await request(app)
            .post('/api/inventory')
            .set('Authorization', `Bearer ${adminToken}`)
            .send({
                productName: 'InventoryOnlyMenuItem Supply',
                category: 'Test Supplies',
                price: 1,
                stock: 6,
                maxStock: 20,
                lowStockThreshold: 2,
                menuProductId: created.body._id,
                unitsPerSale: 2
            });
        expect(linkedSupply.status).toBe(201);

        const updated = await getProductById(created.body._id);
        expect(updated.stock).toBe(3);
        expect(updated.status).toBe('Fresh / In Stock');

        const manualStock = await request(app)
            .put(`/api/products/${created.body._id}`)
            .set('Authorization', `Bearer ${adminToken}`)
            .send({ stock: 99 });
        expect(manualStock.status).toBe(400);

        const directRestock = await request(app)
            .post(`/api/products/${created.body._id}/restock`)
            .set('Authorization', `Bearer ${adminToken}`)
            .send({ quantity: 99 });
        expect(directRestock.status).toBe(409);
        expect((await getProductById(created.body._id)).stock).toBe(3);

        const unlinked = await request(app)
            .delete(`/api/inventory/${linkedSupply.body._id}`)
            .set('Authorization', `Bearer ${adminToken}`);
        expect(unlinked.status).toBe(200);
        const unavailable = await getProductById(created.body._id);
        expect(unavailable.stock).toBe(0);
        expect(unavailable.status).toBe('Out of Stock');
    });
});

describe('Senior discount', () => {
    test('empty active discount list restores usable Senior Citizen and PWD defaults', async () => {
        const collection = mongoose.connection.collection('discountreferences');
        await collection.deleteMany({});
        await collection.insertOne({
            discountName: 'Disabled test discount',
            discountType: 'percentage',
            discountValue: 10,
            isVatExempt: false,
            requiresIdAndName: false,
            applicableScope: 'all_items',
            status: 'Inactive'
        });
        const response = await request(app)
            .get('/api/reference/discounts')
            .set('Authorization', `Bearer ${adminToken}`);
        expect(response.status).toBe(200);
        expect(response.body.map(discount => discount.discountName)).toEqual(['PWD', 'Senior Citizen']);
        expect(response.body.every(discount => discount.status === 'Active')).toBe(true);
    });

    test('Senior order: one qualifying unit is VAT-exempt and totals are server-computed', async () => {
        await createProduct('TestSeniorDrink', 100, 3, 'Drinks');
        const res = await request(app)
            .post('/api/orders')
            .set('Authorization', `Bearer ${cashierToken}`)
            .send({
                cashier: 'tester',
                items: [{ name: 'TestSeniorDrink', quantity: 2, price: 100 }],
                total: 9999, // must be ignored — server recomputes
                discountType: 'Senior',
                discountId: 'SC-123456789',
                discountName: 'Lola Maria'
            });
        expect(res.status).toBe(201);
        expect(Number(res.body.subtotal)).toBe(200);
        expect(Number(res.body.discountAmount)).toBe(17.86);
        expect(Number(res.body.total)).toBe(171.43);
        expect(res.body.discountType).toBe('Senior Citizen');
        expect(res.body.discountId).toBe('SC-123456789');
        expect(Number(res.body.vatExemptSales)).toBe(89.29);
        expect(Number(res.body.vatableSales)).toBe(89.29);
    });

    test('Senior discount without SC/PWD ID or name → 400', async () => {
        const res = await request(app)
            .post('/api/orders')
            .set('Authorization', `Bearer ${cashierToken}`)
            .send({
                cashier: 'tester',
                items: [{ name: 'TestSeniorDrink', quantity: 1, price: 100 }],
                discountType: 'Senior',
                discountName: 'Lola Maria'
            });
        expect(res.status).toBe(400);
        expect(String(res.body.error)).toMatch(/ID number and customer name/);
    });

    test('unknown discount type → 400', async () => {
        const res = await request(app)
            .post('/api/orders')
            .set('Authorization', `Bearer ${cashierToken}`)
            .send({
                cashier: 'tester',
                items: [{ name: 'TestSeniorDrink', quantity: 1, price: 100 }],
                discountType: 'PWD'
            });
        expect(res.status).toBe(400);
    });

    test('category-scoped discounts do not apply to items outside the selected category', async () => {
        const categories = await request(app)
            .get('/api/reference/categories?scope=Menu')
            .set('Authorization', `Bearer ${adminToken}`);
        const drinks = categories.body.find(category => category.name === 'Drinks');
        expect(drinks).toBeDefined();
        const discount = await request(app)
            .post('/api/reference/discounts')
            .set('Authorization', `Bearer ${adminToken}`)
            .send({
                discountName: 'Drinks Only Test',
                discountType: 'percentage',
                discountValue: 20,
                isVatExempt: true,
                requiresIdAndName: true,
                applicableScope: 'specific_categories',
                categoryIds: [drinks._id]
            });
        expect(discount.status).toBe(201);
        const res = await request(app)
            .post('/api/orders')
            .set('Authorization', `Bearer ${cashierToken}`)
            .send({
                cashier: 'tester',
                items: [{ name: 'TestSeniorMeal', quantity: 1, price: 100 }],
                total: 123,
                discountReferenceId: discount.body._id,
                discountId: 'SC-MEAL',
                discountName: 'Lola Maria'
            });
        expect(res.status).toBe(201);
        expect(Number(res.body.total)).toBe(100);
        expect(Number(res.body.discountAmount)).toBe(0);
        expect(res.body.discountType).toBe('Drinks Only Test');
    });

    test('discounts cap units per ID and prioritize the highest-priced eligible units', async () => {
        const discount = await request(app)
            .post('/api/reference/discounts')
            .set('Authorization', `Bearer ${adminToken}`)
            .send({
                discountName: 'One Item Per ID Test',
                discountType: 'percentage',
                discountValue: 20,
                isVatExempt: false,
                requiresIdAndName: true,
                maxItemsPerId: 1
            });
        expect(discount.status).toBe(201);
        const highPrice = await createProduct('TestDiscountHighPrice', 200, 3, 'Discount Test');
        const lowPrice = await createProduct('TestDiscountLowPrice', 100, 3, 'Discount Test');

        const order = await request(app)
            .post('/api/orders')
            .set('Authorization', `Bearer ${cashierToken}`)
            .send({
                items: [
                    { name: lowPrice.name, quantity: 1, price: lowPrice.price },
                    { name: highPrice.name, quantity: 1, price: highPrice.price }
                ],
                discountReferenceId: discount.body._id,
                discountIds: ['TEST-ID'],
                discountCustomerNames: ['Test Customer']
            });
        expect(order.status).toBe(201);
        expect(Number(order.body.discountAmount)).toBe(40);
        expect(Number(order.body.total)).toBe(260);
    });
});

describe('Sales targets and daily report', () => {
    test('targets are unique by date and report exposes daily sales breakdowns', async () => {
        const targetDate = '2026-03-15';
        const targetRes = await request(app)
            .put('/api/sales-targets')
            .set('Authorization', `Bearer ${adminToken}`)
            .send({ targetDate, targetAmount: 1000 });
        expect(targetRes.status).toBe(200);
        expect(targetRes.body.targetDate).toBe(targetDate);
        expect(Number(targetRes.body.targetAmount)).toBe(1000);

        await createProduct('TargetReportProduct', 112, 3, 'Report Test');
        const orderRes = await request(app)
            .post('/api/orders')
            .set('Authorization', `Bearer ${cashierToken}`)
            .send({
                cashier: 'tester',
                date: `${targetDate}T12:00:00+08:00`,
                items: [{ name: 'TargetReportProduct', quantity: 1, price: 112 }]
            });
        expect(orderRes.status).toBe(201);

        const reportRes = await request(app)
            .get(`/api/sales-report?from=${targetDate}&to=${targetDate}`)
            .set('Authorization', `Bearer ${adminToken}`);
        expect(reportRes.status).toBe(200);
        expect(reportRes.body).toHaveLength(1);
        expect(reportRes.body[0]).toMatchObject({
            date: targetDate,
            targetSales: 1000,
            grossSales: 112,
            voidsAndRefunds: 0,
            netSales: 112,
            variance: -888,
            achievementPercent: 11.2
        });
    });

    test('reports order COGS plus waste and keeps inventory receipts separate', async () => {
        const reportDate = new Intl.DateTimeFormat('en-CA', {
            timeZone: 'Asia/Manila',
            year: 'numeric',
            month: '2-digit',
            day: '2-digit'
        }).format(new Date());
        const baselineResponse = await request(app)
            .get(`/api/sales-report?from=${reportDate}&to=${reportDate}`)
            .set('Authorization', `Bearer ${adminToken}`);
        expect(baselineResponse.status).toBe(200);
        const baseline = baselineResponse.body[0];
        const product = await createProduct('ExpenseReportMenuItem', 100, 10, 'Report Test', false);
        const supplyResponse = await request(app)
            .post('/api/inventory')
            .set('Authorization', `Bearer ${adminToken}`)
            .send({
                productName: 'ExpenseReportIngredient',
                category: 'Test Supplies',
                price: 20,
                stock: 0,
                menuProductIds: [product._id],
                unitsPerSale: 1
            });
        expect(supplyResponse.status).toBe(201);
        const supply = supplyResponse.body;
        const received = await request(app)
            .post(`/api/inventory/${supply._id}/restock`)
            .set('Authorization', `Bearer ${adminToken}`)
            .send({
                goodQuantity: 4,
                defectiveQuantity: 1,
                purchaseDate: `${reportDate}T12:00:00+08:00`,
                expirationDate: '2099-12-31',
                unitCost: 5
            });
        expect(received.status).toBe(200);
        expect(received.body.batch.origin).toBe('Receipt');
        expect(received.body.defective.origin).toBe('Receipt');

        const order = await request(app)
            .post('/api/orders')
            .set('Authorization', `Bearer ${cashierToken}`)
            .send({
                date: `${reportDate}T12:00:00+08:00`,
                items: [{ productId: product._id, name: product.name, quantity: 2, price: product.price }]
            });
        expect(order.status).toBe(201);
        expect(order.body.stockUsage[0].batchDeductions[0].unitCost).toBe(5);

        const waste = await request(app)
            .post(`/api/inventory/${supply._id}/loss`)
            .set('Authorization', `Bearer ${adminToken}`)
            .send({ quantity: 1, classification: 'Spoiled / Contaminated', stageDetected: 'In Storage' });
        expect(waste.status).toBe(201);

        const report = await request(app)
            .get(`/api/sales-report?from=${reportDate}&to=${reportDate}`)
            .set('Authorization', `Bearer ${adminToken}`);
        expect(report.status).toBe(200);
        const row = report.body[0];
        expect(row.orderCogs - baseline.orderCogs).toBe(10);
        expect(row.wastedFoodCost - baseline.wastedFoodCost).toBe(5);
        expect(row.totalExpenses - baseline.totalExpenses).toBe(15);
        expect(row.inventoryPurchases - baseline.inventoryPurchases).toBe(25);
        expect(row.uncostedCompletedOrders).toBe(baseline.uncostedCompletedOrders);
    });

    test('only admins may save targets and invalid dates are rejected', async () => {
        const forbidden = await request(app)
            .put('/api/sales-targets')
            .set('Authorization', `Bearer ${cashierToken}`)
            .send({ targetDate: '2026-03-16', targetAmount: 500 });
        expect(forbidden.status).toBe(403);

        const invalidDate = await request(app)
            .put('/api/sales-targets')
            .set('Authorization', `Bearer ${adminToken}`)
            .send({ targetDate: '2026-02-31', targetAmount: 500 });
        expect(invalidDate.status).toBe(400);
    });
});

describe('Tax and discount policy', () => {
    test('VAT-exclusive prices add configured VAT to the server-calculated order total', async () => {
        const policy = {
            vatRate: 12,
            pricesVatInclusive: false,
            maxEligibleItemsPerId: 3
        };
        const update = await request(app)
            .put('/api/settings/tax-discounts')
            .set('Authorization', `Bearer ${adminToken}`)
            .send(policy);
        expect(update.status).toBe(200);
        try {
            await createProduct('TaxExclusiveProduct', 100, 2, 'Tax Test');
            const order = await request(app)
                .post('/api/orders')
                .set('Authorization', `Bearer ${cashierToken}`)
                .send({
                    cashier: 'tester',
                    items: [{ name: 'TaxExclusiveProduct', quantity: 1, price: 100 }]
                });
            expect(order.status).toBe(201);
            expect(Number(order.body.total)).toBe(112);
            expect(Number(order.body.vatableSales)).toBe(100);
            expect(Number(order.body.vatAmount)).toBe(12);
        } finally {
            await request(app)
                .put('/api/settings/tax-discounts')
                .set('Authorization', `Bearer ${adminToken}`)
                .send({ vatRate: 12, pricesVatInclusive: true, maxEligibleItemsPerId: 1 });
        }
    });
});

describe('Admin reference and dashboard APIs', () => {
    test('reference and dashboard endpoints return JSON without missing-route responses', async () => {
        const [menu, inventory, units, categories, discounts, insights, waste] = await Promise.all([
            request(app).get('/api/reference/menu-items').set('Authorization', `Bearer ${adminToken}`),
            request(app).get('/api/reference/inventory-items').set('Authorization', `Bearer ${adminToken}`),
            request(app).get('/api/reference/units').set('Authorization', `Bearer ${adminToken}`),
            request(app).get('/api/reference/categories').set('Authorization', `Bearer ${adminToken}`),
            request(app).get('/api/reference/discounts').set('Authorization', `Bearer ${adminToken}`),
            request(app).get('/api/insights').set('Authorization', `Bearer ${adminToken}`),
            request(app).get('/api/waste').set('Authorization', `Bearer ${adminToken}`)
        ]);
        for (const response of [menu, inventory, units, categories, discounts, waste]) {
            expect(response.status).toBe(200);
            expect(response.headers['content-type']).toMatch(/application\/json/);
            expect(Array.isArray(response.body)).toBe(true);
        }
        expect(units.body).toEqual(expect.arrayContaining(['g', 'mL', 'pcs', 'packs']));
        expect(insights.status).toBe(200);
        expect(insights.headers['content-type']).toMatch(/application\/json/);
        expect(insights.body).toEqual(expect.any(Object));
    });

    test('custom inventory units can be added and used by supplies', async () => {
        const createdUnit = await request(app)
            .post('/api/reference/units')
            .set('Authorization', `Bearer ${adminToken}`)
            .send({ name: 'pump' });
        expect(createdUnit.status).toBe(201);
        expect(createdUnit.body.name).toBe('pump');

        const duplicateUnit = await request(app)
            .post('/api/reference/units')
            .set('Authorization', `Bearer ${adminToken}`)
            .send({ name: 'PUMP' });
        expect(duplicateUnit.status).toBe(409);

        const units = await request(app)
            .get('/api/reference/units')
            .set('Authorization', `Bearer ${adminToken}`);
        expect(units.status).toBe(200);
        expect(units.body).toContain('pump');

        const supply = await request(app)
            .post('/api/inventory')
            .set('Authorization', `Bearer ${adminToken}`)
            .send({
                productName: 'TestPumpUnitSupply',
                category: 'Test Supplies',
                unit: 'pump',
                price: 12,
                stock: 0,
                maxStock: 10,
                lowStockThreshold: 0,
                unitsPerSale: 0
            });
        expect(supply.status).toBe(201);
        expect(supply.body.unit).toBe('pump');
    });
});

describe('String _id compatibility', () => {
    const STRING_ID = '6a7b094a51820109b91dc302';

    async function insertRaw(collection, doc) {
        await mongoose.connection.db.collection(collection).insertOne(doc);
    }

    test('inventory with a string _id can be edited and restocked', async () => {
        await insertRaw('inventoryitems', {
            _id: STRING_ID,
            productName: 'String-Id Supply',
            category: 'Test Supplies',
            unit: 'pcs',
            price: 10,
            stock: 5,
            maxStock: 50,
            purchaseUnitName: 'unit',
            purchaseUnitSize: 1,
            itemType: 'Perishable',
            rotationRule: 'FEFO',
            storageLocation: 'Main Storage',
            supplierName: '',
            minStock: 1,
            lowStockThreshold: 1,
            reorderThreshold: 1,
            unitsPerSale: 1,
            status: 'Available'
        });

        const edited = await request(app)
            .put(`/api/inventory/${STRING_ID}`)
            .set('Authorization', `Bearer ${adminToken}`)
            .send({ price: 15 });
        expect(edited.status).toBe(200);
        expect(Number(edited.body.price)).toBe(15);

        const restocked = await request(app)
            .post(`/api/inventory/${STRING_ID}/restock`)
            .set('Authorization', `Bearer ${adminToken}`)
            .send({ goodQuantity: 2, unitCost: 6 });
        expect(restocked.status).toBe(200);
        expect(Number(restocked.body.stock)).toBe(7);

        const stored = await mongoose.connection.db.collection('inventoryitems').findOne({ _id: STRING_ID });
        expect(stored.price).toBe(15);
        expect(stored.stock).toBe(7);
    });

    test('product with a string _id is updated and deleted by id', async () => {
        await insertRaw('products', {
            _id: STRING_ID,
            name: 'String-Id Product',
            category: 'Test',
            price: 50,
            stock: 10,
            lowStockThreshold: 5,
            status: 'Available'
        });

        const listed = await request(app)
            .get('/api/products')
            .set('Authorization', `Bearer ${adminToken}`);
        expect(listed.status).toBe(200);
        expect(listed.body.some(p => String(p._id) === STRING_ID)).toBe(true);

        const updated = await request(app)
            .put(`/api/products/${STRING_ID}`)
            .set('Authorization', `Bearer ${adminToken}`)
            .send({ price: 75 });
        expect(updated.status).toBe(200);
        expect(Number(updated.body.price)).toBe(75);

        const deleted = await request(app)
            .delete(`/api/products/${STRING_ID}`)
            .set('Authorization', `Bearer ${adminToken}`);
        expect(deleted.status).toBe(200);
    });

    test('waste entry with a string _id is deleted by id (the original bug)', async () => {
        await insertRaw('wasteitems', {
            _id: STRING_ID,
            productName: 'String-Id Waste',
            category: 'Test',
            cashier: 'tester',
            quantity: 1,
            price: 10,
            totalCost: 10,
            reason: 'string-id regression',
            date: new Date()
        });

        const del = await request(app)
            .delete(`/api/waste/${STRING_ID}`)
            .set('Authorization', `Bearer ${adminToken}`);
        expect(del.status).toBe(200);

        const after = await request(app)
            .get('/api/waste')
            .set('Authorization', `Bearer ${adminToken}`);
        expect(after.body.some(w => String(w._id) === STRING_ID)).toBe(false);
    });

    test('order with a string _id is fetched and voided; deleting preserves it', async () => {
        await insertRaw('orders', {
            _id: STRING_ID,
            customer: 'String-Id Customer',
            cashier: 'tester',
            mode: 'Dine In',
            paymentMethod: 'Cash',
            status: 'Completed',
            date: new Date(),
            receiptId: 'STRIDTEST',
            items: [{ name: 'Anything', quantity: 1, price: 10 }],
            total: 10,
            tendered: 10,
            change: 0
        });

        const listed = await request(app)
            .get('/api/orders')
            .set('Authorization', `Bearer ${adminToken}`);
        expect(listed.status).toBe(200);
        expect(listed.body.some(o => String(o._id) === STRING_ID)).toBe(true);

        const voided = await request(app)
            .patch(`/api/orders/${STRING_ID}/void`)
            .set('Authorization', `Bearer ${adminToken}`);
        expect(voided.status).toBe(200);
        expect(voided.body.status).toBe('Voided');

        const deleted = await request(app)
            .delete(`/api/orders/${STRING_ID}`)
            .set('Authorization', `Bearer ${adminToken}`);
        expect(deleted.status).toBe(409);

        const afterDelete = await request(app)
            .get('/api/orders')
            .set('Authorization', `Bearer ${adminToken}`);
        expect(afterDelete.body.some(order => String(order._id) === STRING_ID)).toBe(true);
    });
});