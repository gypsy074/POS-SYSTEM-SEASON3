// The canteen runs on Philippine time. Render containers default to UTC, so
// without this the server-side "today" groupings (insights, forecast, anomaly
// days) drift 8 hours away from what the dashboard shows in Manila.
process.env.TZ = 'Asia/Manila';

const express = require('express');
const mongoose = require('mongoose');
const cors = require('cors');
const path = require('path');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const dns = require('dns');
const helmet = require('helmet');
const compression = require('compression');
const rateLimit = require('express-rate-limit');
const { validatePassword } = require('./password-policy');
const webpush = require('web-push');
require('dotenv').config({ path: path.join(__dirname, '.env') });

// Prefer IPv4 — Atlas `mongodb+srv` lookups can hang on Windows Node when
// an AAAA record is awaited first (getaddrinfo EAI_AGAIN / timeouts).
dns.setDefaultResultOrder('ipv4first');

const app = express();
const replenishmentClients = new Set();
const notificationStreamClients = new Set();
let inventoryStartupPromise = Promise.resolve();

// Render sits behind a proxy — express-rate-limit validates X-Forwarded-For
// and throws ERR_ERL_UNEXPECTED_X_FORWARDED_FOR (intermittent 500s) unless
// the app trusts the proxy hop.
app.set('trust proxy', 1);

// Do not allow a public fallback secret in any environment.
const JWT_SECRET = String(process.env.JWT_SECRET || '').trim();
if (!JWT_SECRET) {
    console.error('FATAL: JWT_SECRET must be configured before the POS server can start.');
    process.exit(1);
}
const IS_PRODUCTION_CONFIG = process.env.NODE_ENV === 'production' || Boolean(process.env.RENDER);
const JWT_EXPIRES_IN = process.env.JWT_EXPIRES_IN || '8h';
const VAPID_PUBLIC_KEY = String(process.env.VAPID_PUBLIC_KEY || '').trim();
const VAPID_PRIVATE_KEY = String(process.env.VAPID_PRIVATE_KEY || '').trim();
const VAPID_SUBJECT = String(process.env.VAPID_SUBJECT || 'mailto:admin@example.com').trim();
const WEB_PUSH_CONFIGURED = Boolean(VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY);
if (WEB_PUSH_CONFIGURED) {
    webpush.setVapidDetails(VAPID_SUBJECT, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);
}

// Middleware Engine Configuration
// The frontend is served same-origin by this Express app, so CORS is not
// needed at all — default to no cross-origin access. Override via the
// CORS_ORIGIN env var (comma-separated list) if a real client ever needs it.
const rawCorsOrigin = (process.env.CORS_ORIGIN || '').split(',').map(s => s.trim()).filter(Boolean);
// The cors package only treats a plain '*' as the wildcard — a '*' inside an
// array is compared literally and never matches. Normalize it up front.
const corsOrigin = rawCorsOrigin.length === 0
    ? false
    : (rawCorsOrigin.includes('*') ? '*' : rawCorsOrigin);

app.use(cors({ origin: corsOrigin }));
app.use(helmet({
    contentSecurityPolicy: false,
    crossOriginEmbedderPolicy: false
}));
// gzip all JSON + static responses — the orders payload alone is 5-10x
// smaller on the wire with it.
app.use(compression());
// Tight global body limit — product routes opt into a larger payload
// (image data-URLs) via a path-dispatched parser, everything else keeps
// the default ~100kb cap.
app.use((req, res, next) => {
    if (req.path.startsWith('/api/products')) {
        express.json({ limit: '10mb' })(req, res, next);
    } else {
        express.json()(req, res, next);
    }
});
app.use(express.urlencoded({ extended: true }));
app.use('/api', (req, res, next) => {
    inventoryStartupPromise.then(() => next()).catch(next);
});

// Realtime visit logging — prints who accesses the POS to the terminal
// (and streams to Render dashboard logs in production). Only meaningful
// traffic is logged: page loads, non-GET actions and 5xx errors — the
// frontend's 20-30s data polls, /api/health, static assets and bot 404s
// are skipped so the log stays readable.
app.use((req, res, next) => {
    res.on('finish', () => {
        if (process.env.NODE_ENV === 'test') return;
        const url = req.originalUrl;
        const isPageLoad = url === '/' || /\.html$/.test(url);
        const isAction = req.method !== 'GET';
        const isError = res.statusCode >= 500;
        if (!isPageLoad && !isAction && !isError) return;
        const ip = (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress;
        console.log(`${new Date().toLocaleTimeString()} ${res.statusCode} ${req.method} ${url} - ${ip} - ${(req.get('user-agent') || '').slice(0, 60)}`);
    });
    next();
});

app.use(express.static(path.join(__dirname, '..', 'frontend'), {
    // HTML must always revalidate so every device picks up new script versions.
    setHeaders(res, filePath) {
        if (filePath.endsWith('.html')) res.setHeader('Cache-Control', 'no-cache');
    }
}));

// Brute-force guard for the login endpoint — 10 failed attempts per 15 min
// per IP. Successful logins never consume the budget, so legitimate staff
// logging in often (or automated tests) can't lock everyone out.
const loginLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 10,
    skipSuccessfulRequests: true,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many login attempts. Please try again in 15 minutes.' }
});

const managerOverrideLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 10,
    skipSuccessfulRequests: true,
    skip: req => !req.user || req.user.role !== 'Cashier',
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many manager authorization attempts. Try again in 15 minutes.' }
});

// Valid bcrypt hash of a random throwaway string — burned once when a login
// hits an unknown username so timing doesn't leak account existence.
const DUMMY_BCRYPT_HASH = '$2b$10$ar11.Gs8ucHBPvwSbx/DIOCAxZ4jmsGIqh6Zi/oI0in4E9nLBeVs.';

// Strict Database Connection Token Processing
const mongoUri = process.env.MONGO_URI;

if (!mongoUri) {
    console.error('FATAL: MONGO_URI is not defined in .env file. Server cannot start.');
    process.exit(1);
}

mongoose.connection.on('connected', () => {
    const dbName = mongoose.connection.db?.databaseName || 'unknown';
    console.log(`[MongoDB] Connected to MongoDB Atlas - Database: "${dbName}"`);
});

mongoose.connection.on('error', err => {
    console.error(`[MongoDB] Database Connection Error:`, err.message);
});

mongoose.connection.on('disconnected', () => {
    console.warn(`[MongoDB] Disconnected. Attempting to reconnect...`);
});

mongoose.connect(mongoUri, {
    serverSelectionTimeoutMS: 10000,
    retryWrites: true
}).catch(err => {
    console.error(`[MongoDB] Initial Connection Failed:`, err.message);
    console.error('   → Check your MONGO_URI in .env and ensure your IP is whitelisted in Atlas.');
});

/* ==========================================================================
   1. DATABASE DATA MODELS & STRUCUTURAL SCHEMAS
   ========================================================================== */

// --- Order System Schema Configuration ---
const orderItemSchema = new mongoose.Schema({
    productId: { type: String, default: "", trim: true },
    name: { type: String, required: true, trim: true },
    category: { type: String, default: "", trim: true },
    quantity: { type: Number, required: true, min: 1, default: 1 },
    price: { type: Number, required: true, min: 0, default: 0 },
    preparationStation: { type: String, enum: ['Kitchen', 'Barista', 'Counter'], default: 'Kitchen' }
}, { _id: false });

const orderSchema = new mongoose.Schema({
    customer: { type: String, default: "Walk-in Customer", trim: true },
    cashier: { type: String, default: "Pranselen", trim: true },
    tableNo: { type: String, default: "" },
    mode: { type: String, enum: ["Dine In", "To Go", "Online Order"], default: "Dine In" },
    paymentMethod: { type: String, enum: ["Cash", "G-Cash"], default: "Cash" },
    status: { type: String, enum: ["Completed", "Voided", "Refunded"], default: "Completed" },
    voidedBy: { type: String, default: "" },
    voidedAt: { type: Date, default: null },
    voidReason: { type: String, default: "" },
    refundedBy: { type: String, default: "" },
    refundedAt: { type: Date, default: null },
    refundReason: { type: String, default: "", trim: true },
    referenceNo: { type: String, default: "", trim: true },
    date: { type: Date, default: Date.now },
    receiptId: { type: String, default: () => String(Date.now()).slice(-8) },
    items: { type: [orderItemSchema], default: [] },
    stockUsage: {
        type: [{
            inventoryItemId: { type: String, required: true },
            menuProductId: { type: String, default: '' },
            // Retained to restore deductions from orders created before stock locations were unified.
            kitchenQuantity: { type: Number, min: 0 },
            inventoryQuantity: { type: Number, default: 0, min: 0 },
            batchDeductions: {
                type: [{
                    batchId: { type: String, required: true },
                    quantity: { type: Number, required: true, min: 0 },
                    unitCost: { type: Number, min: 0 }
                }],
                default: []
            }
        }],
        default: []
    },
    total: { type: Number, default: 0, min: 0 },
    tendered: { type: Number, default: 0, min: 0 },
    change: { type: Number, default: 0, min: 0 },
    // Discount and tax amounts are recomputed by the server from the active
    // reference and tax policy; client-supplied totals are never authoritative.
    discountType: { type: String, default: "", trim: true },
    discountReferenceId: { type: String, default: "" },
    discountRate: { type: Number, default: 0, min: 0 },
    discountAmount: { type: Number, default: 0, min: 0 },
    discountId: { type: String, default: "", trim: true },
    discountName: { type: String, default: "", trim: true },
    discountIds: { type: [String], default: [] },
    discountCustomerNames: { type: [String], default: [] },
    isVatExempt: { type: Boolean, default: false },
    vatRate: { type: Number, default: 12, min: 0, max: 100 },
    vatableSales: { type: Number, default: 0, min: 0 },
    vatAmount: { type: Number, default: 0, min: 0 },
    vatExemptSales: { type: Number, default: 0, min: 0 },
    lessVat: { type: Number, default: 0, min: 0 },
    taxBreakdownVersion: { type: Number, default: 0 },
    subtotal: { type: Number, default: 0, min: 0 },
    // Idempotency key for offline sync retries — must be unique per order.
    clientOrderId: { type: String, trim: true }
});
orderSchema.index({ clientOrderId: 1 }, { unique: true, sparse: true });
// Insights queries orders by date range — keep the scan on an index.
orderSchema.index({ date: 1 });
const Order = mongoose.model('Order', orderSchema);

// --- Menu Management Schema Configuration ---
const productSchema = new mongoose.Schema({
    name: { type: String, required: true, trim: true },
    category: { type: String, required: true, trim: true },
    price: { type: Number, required: true, min: 0 },
    status: { type: String, default: "Available" },
    image: { type: String, default: "" },
    stock: { type: Number, default: 999, min: 0 },
    minStock: { type: Number, default: 10, min: 0 },
    maxStock: { type: Number, default: 50, min: 0 },
    lowStockThreshold: { type: Number, default: 10, min: 0 },
    preparationStation: { type: String, enum: ['Kitchen', 'Barista', 'Counter'], default: 'Kitchen' },
    date: { type: String, default: () => new Date().toLocaleDateString() }
});
productSchema.index({ stock: 1 });
const Product = mongoose.model('Product', productSchema);

// --- Crew User Account Schema Configuration ---
const userSchema = new mongoose.Schema({
    username: { type: String, required: true, unique: true, trim: true, lowercase: true },
    password: { type: String, required: true },
    role: { type: String, enum: ['Admin', 'Manager', 'Cashier'], default: 'Admin' },
    status: { type: String, default: 'Active' },
    lastActiveAt: { type: Date, default: null },
    date: { type: String, default: () => new Date().toLocaleDateString() }
});
const User = mongoose.model('User', userSchema);

// --- Active Session Schema Configuration ---
// One row per issued JWT — the `revoked` flag lets us kill a token instantly
// instead of waiting for its 8h expiry, and powers the "new sign-in" banner
// and "log out other sessions" feature. Expired rows auto-delete via TTL.
const sessionSchema = new mongoose.Schema({
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    jti: { type: String, required: true, unique: true, index: true },
    ip: { type: String, default: "" },
    userAgent: { type: String, default: "", trim: true },
    createdAt: { type: Date, default: Date.now },
    expiresAt: { type: Date, required: true },
    revoked: { type: Boolean, default: false }
});
sessionSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
const Session = mongoose.model('Session', sessionSchema);

// --- Stock Supply Inventory Schema Configuration ---
const STANDARD_INVENTORY_UNITS = ['g', 'mL', 'pcs', 'packs'];
const inventorySchema = new mongoose.Schema({
    productName: { type: String, required: true, trim: true },
    category: { type: String, required: true, trim: true },
    unit: { type: String, default: 'pcs', trim: true, maxlength: 32 },
    price: { type: Number, required: true, min: 0 },
    stock: { type: Number, required: true, min: 0 },
    maxStock: { type: Number, min: 0 },
    purchaseUnitName: { type: String, default: 'unit', trim: true, maxlength: 40 },
    purchaseUnitSize: { type: Number, default: 1, min: 0.001 },
    itemType: { type: String, enum: ['Perishable', 'Non-Perishable'], default: 'Perishable' },
    rotationRule: { type: String, enum: ['FEFO', 'FIFO'], default: 'FEFO' },
    storageLocation: { type: String, default: 'Main Storage', trim: true, maxlength: 100 },
    supplierName: { type: String, default: '', trim: true, maxlength: 120 },
    minStock: { type: Number, default: 10, min: 0 },
    status: { type: String, default: 'Available' },
    preparationStation: { type: String, enum: ['Kitchen', 'Barista', 'Counter'], default: 'Kitchen' },
    menuProductIds: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Product' }],
    lowStockThreshold: { type: Number, default: 10, min: 0 },
    reorderThreshold: { type: Number, default: 10, min: 0 },
    unitsPerSale: { type: Number, default: 1, min: 0 },
    lastUsedAt: { type: Date, default: null },
    date: { type: String, default: () => new Date().toLocaleDateString() }
});
const InventoryItem = mongoose.model('InventoryItem', inventorySchema);

const inventoryBatchSchema = new mongoose.Schema({
    itemId: { type: String, required: true, index: true },
    classification: {
        type: String,
        enum: ['Good / Usable Stock', 'Defective / Damaged on Delivery'],
        default: 'Good / Usable Stock'
    },
    batchNumber: { type: String, default: '', trim: true, maxlength: 80 },
    supplierName: { type: String, default: '', trim: true, maxlength: 120 },
    storageLocation: { type: String, default: '', trim: true, maxlength: 100 },
    purchaseDate: { type: Date, default: Date.now },
    expirationDate: { type: Date, default: null },
    initialQuantity: { type: Number, required: true, min: 0 },
    remainingQuantity: { type: Number, required: true, min: 0 },
    unitCost: { type: Number, default: 0, min: 0 },
    origin: {
        type: String,
        enum: ['Receipt', 'Opening Balance', 'Adjustment', 'Restoration', 'Legacy'],
        default: 'Legacy'
    },
    remarks: { type: String, default: '', trim: true }
});
inventoryBatchSchema.index({ itemId: 1, expirationDate: 1 });
inventoryBatchSchema.index({ origin: 1, purchaseDate: 1 });
const InventoryBatch = mongoose.model('InventoryBatch', inventoryBatchSchema);

const replenishmentAlertSchema = new mongoose.Schema({
    type: { type: String, enum: ['REPLENISH_ALERT'], default: 'REPLENISH_ALERT' },
    itemKind: { type: String, enum: ['Inventory', 'Menu'], default: 'Inventory' },
    itemId: { type: String, required: true, index: true },
    itemName: { type: String, required: true, trim: true },
    remainingStock: { type: Number, required: true, min: 0 },
    threshold: { type: Number, required: true, min: 0 },
    usableSupply: { type: Number, default: 0, min: 0 },
    maxSupply: { type: Number, default: 0, min: 0 },
    percentage: { type: Number, default: 0, min: 0, max: 100 },
    stockStatus: { type: String, enum: ['Out of Stock', 'Low Stock', 'Fresh / In Stock'], default: 'Low Stock' },
    status: { type: String, enum: ['LOW_STOCK', 'OUT_OF_STOCK'], required: true },
    timestamp: { type: Date, default: Date.now, index: true }
});
const ReplenishmentAlert = mongoose.model('ReplenishmentAlert', replenishmentAlertSchema);

const notificationReadSchema = new mongoose.Schema({
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    notificationKey: { type: String, required: true, maxlength: 200 },
    readAt: { type: Date, default: Date.now }
});
notificationReadSchema.index({ userId: 1, notificationKey: 1 }, { unique: true });
notificationReadSchema.index({ readAt: 1 }, { expireAfterSeconds: 180 * 24 * 60 * 60 });
const NotificationRead = mongoose.model('NotificationRead', notificationReadSchema);

// --- Food Waste Schema Configuration ---
const wasteSchema = new mongoose.Schema({
    productName: { type: String, required: true, trim: true },
    category: { type: String, default: "Uncategorized", trim: true },
    cashier: { type: String, default: "Pranselen", trim: true },
    quantity: {
        type: Number,
        required: true,
        min: 1,
        max: 999,
        validate: { validator: Number.isInteger, message: 'Waste quantity must be a whole number from 1 to 999.' }
    },
    price: { type: Number, default: 0, min: 0 },
    totalCost: { type: Number, default: 0, min: 0 },
    reason: { type: String, default: "Other", trim: true },
    note: { type: String, default: "", trim: true },
    classification: {
        type: String,
        enum: ['Good / Usable Stock', 'Defective / Damaged on Delivery', 'Expired', 'Spoiled / Contaminated', 'Spillage / Preparation Waste'],
        default: 'Spillage / Preparation Waste'
    },
    stageDetected: { type: String, enum: ['Upon Delivery', 'In Storage', 'During Preparation'], default: 'During Preparation' },
    batchId: { type: String, default: '' },
    inventoryItemId: { type: String, default: '' },
    supplierReturn: { type: Boolean, default: false },
    date: { type: Date, default: Date.now }
});
const WasteItem = mongoose.model('WasteItem', wasteSchema);

const returnRecordSchema = new mongoose.Schema({
    type: { type: String, enum: ['Supplier', 'Customer'], required: true },
    status: {
        type: String,
        enum: ['Pending', 'Returned', 'Credited', 'Rejected', 'Restocked', 'Wasted'],
        required: true
    },
    supplierName: { type: String, default: '', trim: true, maxlength: 120 },
    wasteItemId: { type: String, default: '' },
    inventoryBatchId: { type: String, default: '' },
    inventoryItemId: { type: String, default: '' },
    batchNumber: { type: String, default: '', trim: true, maxlength: 80 },
    orderId: { type: String, default: '' },
    orderItemIndex: { type: Number, default: null, min: 0 },
    receiptId: { type: String, default: '' },
    menuProductId: { type: String, default: '' },
    productName: { type: String, required: true, trim: true },
    category: { type: String, default: 'Uncategorized', trim: true },
    quantity: { type: Number, required: true, min: 0.001 },
    disposition: { type: String, enum: ['Restock', 'Wastage', ''], default: '' },
    reason: { type: String, default: '', trim: true, maxlength: 300 },
    creditAmount: { type: Number, default: 0, min: 0 },
    createdBy: { type: String, required: true, trim: true },
    updatedBy: { type: String, default: '', trim: true },
    date: { type: Date, default: Date.now },
    updatedAt: { type: Date, default: Date.now }
});
returnRecordSchema.index({ type: 1, date: -1 });
returnRecordSchema.index({ orderId: 1, orderItemIndex: 1 });
const ReturnRecord = mongoose.model('ReturnRecord', returnRecordSchema);

const pushSubscriptionSchema = new mongoose.Schema({
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    username: { type: String, required: true, trim: true, lowercase: true },
    role: { type: String, enum: ['Admin', 'Manager', 'Cashier'], required: true },
    endpointHash: { type: String, required: true, unique: true },
    subscription: {
        endpoint: { type: String, required: true },
        expirationTime: { type: Number, default: null },
        keys: {
            p256dh: { type: String, required: true },
            auth: { type: String, required: true }
        }
    },
    createdAt: { type: Date, default: Date.now }
});
const PushSubscription = mongoose.model('PushSubscription', pushSubscriptionSchema);

// --- Audit Log Schema Configuration ---
const logSchema = new mongoose.Schema({
    action: { type: String, required: true, trim: true },
    actor: { type: String, default: "", trim: true },
    targetId: { type: String, default: "", trim: true },
    detail: { type: String, default: "", trim: true },
    date: { type: Date, default: Date.now }
});
logSchema.index({ action: 1, date: -1 });
const AuditLog = mongoose.model('AuditLog', logSchema);

// Categories are first-class references. Legacy products and supplies are
// synchronized into their respective scopes when references are requested.
const categorySchema = new mongoose.Schema({
    name: { type: String, required: true, trim: true },
    scope: { type: String, enum: ['Menu', 'Inventory'], default: 'Menu' },
    status: { type: String, enum: ['Active', 'Inactive'], default: 'Active' }
});
categorySchema.index({ name: 1, scope: 1 });
const Category = mongoose.model('Category', categorySchema);

const inventoryUnitReferenceSchema = new mongoose.Schema({
    name: { type: String, required: true, trim: true, maxlength: 32 },
    normalizedName: { type: String, required: true, unique: true, lowercase: true, trim: true }
}, { timestamps: true });
const InventoryUnitReference = mongoose.model('InventoryUnitReference', inventoryUnitReferenceSchema);

const discountReferenceSchema = new mongoose.Schema({
    discountName: { type: String, required: true, trim: true, maxlength: 80 },
    discountType: { type: String, enum: ['percentage', 'fixed'], required: true },
    discountValue: { type: Number, required: true, min: 0, max: 1000000000 },
    isVatExempt: { type: Boolean, default: false },
    requiresIdAndName: { type: Boolean, default: false },
    maxItemsPerId: { type: Number, default: 1, min: 1 },
    applicableScope: { type: String, enum: ['all_items', 'specific_categories'], default: 'all_items' },
    categoryIds: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Category' }],
    status: { type: String, enum: ['Active', 'Inactive'], default: 'Active' }
}, { timestamps: true });
discountReferenceSchema.index({ discountName: 1 });
const DiscountReference = mongoose.model('DiscountReference', discountReferenceSchema);

const salesTargetSchema = new mongoose.Schema({
    targetDate: { type: String, required: true, unique: true },
    targetAmount: { type: Number, required: true, min: 0.01, max: 1000000000 },
    setBy: { type: String, required: true, trim: true },
    updatedAt: { type: Date, default: Date.now }
});
const SalesTarget = mongoose.model('SalesTarget', salesTargetSchema);

const taxDiscountSettingsSchema = new mongoose.Schema({
    _id: { type: String, default: 'tax-discount-policy' },
    vatRate: { type: Number, default: 12, min: 0, max: 100 },
    pricesVatInclusive: { type: Boolean, default: true },
    maxEligibleItemsPerId: { type: Number, default: 1, min: 1, max: 1000 }
});
const TaxDiscountSettings = mongoose.model('TaxDiscountSettings', taxDiscountSettingsSchema);

// Owner email alerts — a single document holding recipient emails, alert
// toggles, and the dedup state (per-item low-stock and per-day summary).
const ownerAlertSettingsSchema = new mongoose.Schema({
    _id: { type: String, default: 'owner-alerts' },
    dailySalesTarget: { type: Number, default: 0, min: 0 },
    recipients: { type: [String], default: [] },
    lowStockEnabled: { type: Boolean, default: true },
    dailySummaryEnabled: { type: Boolean, default: true },
    dailySummaryHour: { type: Number, default: 20, min: 0, max: 23 },
    lastDailySentDate: { type: String, default: '' },
    lowStockLastSent: { type: Map, of: String, default: {} }
});
const OwnerAlertSettings = mongoose.model('OwnerAlertSettings', ownerAlertSettingsSchema);

/* ==========================================================================
   2. UTILITY INTERCEPTORS & VALIDATION ENGINES
   ========================================================================== */

function isValidObjectId(id) {
    return mongoose.Types.ObjectId.isValid(id);
}

// Matches a document by id whether the stored _id is a plain string (older
// data rebuilt from raw JSON backups) or a proper ObjectId (new writes).
// A $expr/$toString comparison is used because mongoose casts regular
// { _id: ... } filters to the schema's ObjectId type, silently missing the
// string form — while $expr values are never cast. So every _id lookup goes
// through this filter instead.
function idMatchFilter(rawId) {
    const str = String(rawId || '');
    return { $expr: { $eq: [{ $toString: '$_id' }, str] } };
}

function isBcryptHash(value) {
    return typeof value === 'string' && /^\$2[abxy]\$/.test(value);
}

function normalizePaymentMethod(value) {
    const normalized = String(value || '').trim().toLowerCase();
    if (normalized === 'gcash' || normalized === 'g-cash') return 'G-Cash';
    if (normalized === 'cash') return 'Cash';
    return 'Cash';
}

function normalizeWastePayload(input) {
    const quantity = Number(input.quantity);
    return {
        productName: String(input.productName || "").trim() || "Unknown Item",
        category: String(input.category || "Uncategorized").trim() || "Uncategorized",
        cashier: String(input.cashier || "").trim(),
        quantity,
        price: 0,
        totalCost: 0,
        reason: String(input.reason || "Other").trim() || "Other",
        note: String(input.note || "").trim().slice(0, 300),
        classification: input.classification || 'Spillage / Preparation Waste',
        stageDetected: input.stageDetected || 'During Preparation',
        batchId: String(input.batchId || ''),
        supplierReturn: Boolean(input.supplierReturn),
        date: input.date ? new Date(input.date) : new Date()
    };
}

function normalizeInventoryScore(stock, minStock, maxStock) {
    const safeMin = Math.max(0, Number(minStock) || 0);
    const safeMax = Math.max(safeMin, Number(maxStock) || safeMin);
    const safeStock = Math.max(0, Number(stock) || 0);
    if (safeMax <= safeMin) return 0;
    return Math.min(1, Math.max(0, (safeStock - safeMin) / (safeMax - safeMin)));
}

function isDrinkCategoryName(raw) {
    const value = String(raw || "").trim().toLowerCase();
    return ["drink", "beverage", "juice", "coffee", "tea", "cold", "milk", "frappe"].some(token => value.includes(token));
}

function isFoodCategoryName(raw) {
    const value = String(raw || "").trim().toLowerCase();
    return ["food", "meal", "rice", "pasta", "snack", "burger", "sandwich", "side"].some(token => value.includes(token));
}

function inferPreparationStation(raw, fallbackCategory = "") {
    const value = String(raw || "").trim();
    if (value === 'Kitchen' || value === 'Barista' || value === 'Counter') return value;
    const category = String(fallbackCategory || "").trim().toLowerCase();
    if (isDrinkCategoryName(category) || category.includes('coffee') || category.includes('frappe')) return 'Barista';
    return 'Kitchen';
}

function computeMenuStockStatus(mainStock, maxStock, unitsPerSale, lowStockThreshold) {
    const usableSupply = Number(mainStock || 0);
    const requestedPerSale = Number(unitsPerSale || 1);
    const perSale = Number(unitsPerSale) === 0
        ? 1
        : Math.max(1, Number.isFinite(requestedPerSale) ? requestedPerSale : 1);
    const effectiveMax = Math.max(usableSupply, Number(maxStock || 0), perSale);
    const saleableServings = Math.floor(usableSupply / perSale);
    const maxServings = Math.max(1, Math.floor(effectiveMax / perSale));
    const percentage = Math.min(100, Math.max(0, Math.round((saleableServings / maxServings) * 100)));
    const threshold = Number(lowStockThreshold || 0);
    const status = usableSupply <= 0 || saleableServings <= 0
        ? "Out of Stock"
        : usableSupply <= threshold
            ? "Low Stock"
            : "Fresh / In Stock";
    return { usableSupply, perSale, effectiveMax, saleableServings, maxServings, percentage, status };
}

function inventoryMaxStock(item) {
    const mainStock = Math.max(0, Number(item.stock) || 0);
    const threshold = Math.max(0, Number(item.lowStockThreshold ?? item.reorderThreshold ?? item.minStock) || 0);
    const storedMax = Number(item.maxStock);
    return Number.isFinite(storedMax) && storedMax > 0
        ? storedMax
        : Math.max(mainStock, threshold * 4, 1);
}

function validateInventoryCapacity(payload) {
    const threshold = Math.max(0, Number(payload.lowStockThreshold) || 0);
    const unitsPerSale = Math.max(0, Number(payload.unitsPerSale) || 0);
    if (Number(payload.maxStock) <= threshold) {
        return 'Main Inventory Stock (Max) must be greater than Low Stock Threshold (Min).';
    }
    if (unitsPerSale > 0 && threshold < unitsPerSale) {
        return 'Low Stock Threshold (Min) must be at least Units per Sale.';
    }
    return '';
}

function validateInventoryPurchaseInput(input) {
    if (input.purchaseUnitSize !== undefined
        && (!Number.isFinite(Number(input.purchaseUnitSize)) || Number(input.purchaseUnitSize) <= 0)) {
        return 'Contents per purchase unit must be greater than zero.';
    }
    if (input.purchasePrice !== undefined
        && (!Number.isFinite(Number(input.purchasePrice)) || Number(input.purchasePrice) < 0)) {
        return 'Price upon purchase must be zero or greater.';
    }
    if (input.purchaseUnitName !== undefined
        && !String(input.purchaseUnitName || '').trim()) {
        return 'Purchase unit is required.';
    }
    if (input.openingPackageQuantity !== undefined
        && (!Number.isInteger(Number(input.openingPackageQuantity))
            || Number(input.openingPackageQuantity) < 0
            || Number(input.openingPackageQuantity) > 999)) {
        return 'Opening quantity must be a whole number from 0 to 999 purchase units.';
    }
    if (input.purchasePrice !== undefined && input.purchaseUnitSize === undefined) {
        return 'Contents per purchase unit are required when entering a purchase price.';
    }
    return '';
}

// Inventory items may be linked to a menu product — the linked product's
// data (name, category, price, stock, threshold) is inherited on save
// unless the form explicitly overrides a field. `existing` backs up any
// field neither the form nor the product provides (partial PUTs).
function inventoryFromPayload(input, product, existing) {
    const src = product || existing || {};
    const linkedIds = Array.isArray(input.menuProductIds)
        ? [...new Set(input.menuProductIds.filter(isValidObjectId).map(String))]
        : input.menuProductId && isValidObjectId(input.menuProductId)
            ? [String(input.menuProductId)]
            : Array.isArray(src.menuProductIds)
                ? [...new Set(src.menuProductIds.map(String))]
                : src.menuProductId
                    ? [String(src.menuProductId)]
                    : [];
    const pickNum = function (field) {
        if (Number.isFinite(Number(input[field]))) return Math.max(0, Number(input[field]));
        if (Number.isFinite(Number(src[field]))) return Math.max(0, Number(src[field]));
        return undefined;
    };
    const minStock = Number.isFinite(Number(input.minStock)) ? Math.max(0, Number(input.minStock)) : (Number.isFinite(Number(src.minStock)) ? Math.max(0, Number(src.minStock)) : 10);
    const reorderThreshold = pickNum('lowStockThreshold')
        ?? pickNum('reorderThreshold')
        ?? pickNum('minStock')
        ?? Math.max(0, Number(src.reorderThreshold ?? src.lowStockThreshold ?? 10));
    const maxStock = Number.isFinite(Number(input.maxStock))
        ? Math.max(0, Number(input.maxStock))
        : existing && Number.isFinite(Number(existing.maxStock)) && Number(existing.maxStock) > 0
            ? Number(existing.maxStock)
            : Math.max(
                Number(input.stock ?? existing?.stock ?? 0),
                reorderThreshold * 4,
                1
            );
    const purchaseUnitSize = Number.isFinite(Number(input.purchaseUnitSize)) && Number(input.purchaseUnitSize) > 0
        ? Number(input.purchaseUnitSize)
        : Number.isFinite(Number(src.purchaseUnitSize)) && Number(src.purchaseUnitSize) > 0
            ? Number(src.purchaseUnitSize)
            : 1;
    const purchaseUnitName = String(input.purchaseUnitName ?? src.purchaseUnitName ?? 'unit').trim().slice(0, 40) || 'unit';
    const purchasePrice = input.purchasePrice === undefined || input.purchasePrice === null || input.purchasePrice === ''
        ? null
        : Number(input.purchasePrice);
    const normalizedPrice = purchasePrice === null
        ? pickNum('price')
        : Number((purchasePrice / purchaseUnitSize).toFixed(6));
    const openingPackageQuantity = input.openingPackageQuantity === undefined
        ? null
        : Number(input.openingPackageQuantity);
    const stock = openingPackageQuantity === null
        ? pickNum('stock')
        : openingPackageQuantity * purchaseUnitSize;
    const itemType = ['Perishable', 'Non-Perishable'].includes(input.itemType)
        ? input.itemType
        : (['Perishable', 'Non-Perishable'].includes(src.itemType) ? src.itemType : 'Perishable');
    return {
        productName: String(input.productName || src.productName || src.name || "").trim() || "Unknown Item",
        category: String(input.category || src.category || "").trim() || "Uncategorized",
        unit: String(input.unit ?? src.unit ?? 'pcs').trim().slice(0, 32) || 'pcs',
        price: normalizedPrice,
        stock,
        itemType,
        rotationRule: itemType === 'Perishable' ? 'FEFO' : 'FIFO',
        storageLocation: String(input.storageLocation ?? src.storageLocation ?? 'Main Storage').trim().slice(0, 100) || 'Main Storage',
        supplierName: String(input.supplierName ?? src.supplierName ?? '').trim().slice(0, 120),
        purchaseUnitName,
        purchaseUnitSize,
        minStock,
        maxStock,
        status: input.status || src.status || 'Available',
        preparationStation: inferPreparationStation(input.preparationStation || src.preparationStation || src.prepStation || "", String(input.category || src.category || "").trim()),
        lowStockThreshold: reorderThreshold,
        reorderThreshold,
        unitsPerSale: Number.isFinite(Number(input.unitsPerSale))
            ? Math.max(0, Number(input.unitsPerSale))
            : (Number.isFinite(Number(src.unitsPerSale)) ? Math.max(0, Number(src.unitsPerSale)) : 1),
        lastUsedAt: src.lastUsedAt || null,
        menuProductIds: linkedIds,
        menuProductId: linkedIds[0] || null
    };
}

async function syncProductsFromInventory(productIds) {
    const ids = [...new Set((productIds || []).filter(Boolean).map(String))];
    for (const productId of ids) {
        const supplies = await InventoryItem.find({
            $or: [{ menuProductIds: productId }, { menuProductId: productId }]
        });
        if (!supplies.length) continue;

        const supplyStatuses = await Promise.all(supplies.map(async supply => {
            const usableSupply = await usableInventoryQuantity(supply);
            const result = computeMenuStockStatus(
                usableSupply,
                inventoryMaxStock(supply),
                supply.unitsPerSale,
                supply.lowStockThreshold ?? supply.reorderThreshold ?? supply.minStock
            );
            return result;
        }));
        const availableStock = Math.max(0, Math.min(...supplyStatuses.map(result => result.saleableServings)));
        const status = supplyStatuses.some(result => result.status === "Out of Stock")
            ? "Out of Stock"
            : supplyStatuses.some(result => result.status === "Low Stock")
                ? "Low Stock"
                : "Fresh / In Stock";
        await Product.findOneAndUpdate(idMatchFilter(productId), {
            $set: {
                stock: availableStock,
                status
            }
        });
    }
    broadcastMenuStockUpdate(ids);
}

function broadcastMenuStockUpdate(productIds) {
    const ids = [...new Set((productIds || []).filter(Boolean).map(String))];
    if (!ids.length) return;

    const message = `event: MENU_STOCK_UPDATE\ndata: ${JSON.stringify({ productIds: ids })}\n\n`;
    for (const client of notificationStreamClients) {
        try {
            client.write(message);
            client.flush?.();
        } catch (err) {
            notificationStreamClients.delete(client);
        }
    }
}

function broadcastReplenishmentEvent(notification) {
    const message = `event: replenishment\ndata: ${JSON.stringify(notification)}\n\n`;
    for (const client of replenishmentClients) {
        try {
            client.write(message);
            client.flush?.();
        } catch (err) {
            replenishmentClients.delete(client);
        }
    }
}

async function persistAndBroadcastReplenishmentAlert({
    itemId,
    itemName,
    remainingStock,
    threshold,
    itemKind = 'Inventory',
    usableSupply = remainingStock,
    maxSupply = 0,
    percentage = 0,
    stockStatus = remainingStock <= 0 ? 'Out of Stock' : 'Low Stock'
}) {
    const status = stockStatus === 'Out of Stock' ? 'OUT_OF_STOCK' : 'LOW_STOCK';
    const record = await ReplenishmentAlert.create({
        itemKind,
        itemId: String(itemId),
        itemName: String(itemName),
        remainingStock,
        threshold,
        usableSupply,
        maxSupply,
        percentage,
        stockStatus,
        status
    });
    const alert = {
        type: 'REPLENISH_ALERT',
        itemKind,
        itemId: String(itemId),
        itemName: String(itemName),
        remainingStock,
        threshold,
        usableSupply,
        maxSupply,
        percentage,
        stockStatus,
        status,
        timestamp: record.timestamp.toISOString()
    };
    const message = `event: REPLENISH_ALERT\ndata: ${JSON.stringify(alert)}\n\n`;
    for (const client of notificationStreamClients) {
        try {
            client.write(message);
        } catch (err) {
            notificationStreamClients.delete(client);
        }
    }

    if (!WEB_PUSH_CONFIGURED) return alert;
    const subscriptions = await PushSubscription.find({ role: { $in: ['Admin', 'Manager'] } });
    const pushPayload = {
        ...alert,
        title: `Replenishment needed — ${alert.itemName}`,
        body: `${alert.remainingStock} servings · ${alert.usableSupply} raw units · ${alert.percentage}% capacity · low-stock point ${alert.threshold}`,
        url: itemKind === 'Menu'
            ? `/ADMIN/admin.html?focusMenu=${encodeURIComponent(alert.itemId)}`
            : `/ADMIN/admin.html?focusInventory=${encodeURIComponent(alert.itemId)}&receiveStock=1`
    };
    const outcomes = await Promise.allSettled(subscriptions.map(async subscription => {
        try {
            await webpush.sendNotification(subscription.subscription, JSON.stringify(pushPayload));
        } catch (err) {
            if (err.statusCode === 404 || err.statusCode === 410) {
                await PushSubscription.deleteOne({ _id: subscription._id });
                return;
            }
            throw err;
        }
    }));
    outcomes.forEach((outcome, index) => {
        if (outcome.status === 'rejected') {
            console.error(`Web Push delivery failed for subscription ${subscriptions[index]._id}:`, outcome.reason?.message || outcome.reason);
        }
    });
    return alert;
}

async function inventoryUsableTotal(item) {
    return await usableInventoryQuantity(item);
}

async function snapshotInventoryUsableStock(items) {
    const snapshot = new Map();
    for (const item of items || []) {
        if (item && item._id) {
            const usableSupply = await usableInventoryQuantity(item);
            const stockStatus = computeMenuStockStatus(
                usableSupply,
                inventoryMaxStock(item),
                item.unitsPerSale,
                item.lowStockThreshold ?? item.reorderThreshold ?? item.minStock
            );
            snapshot.set(String(item._id), stockStatus);
        }
    }
    return snapshot;
}

async function notifyInventoryThresholdCrossings(snapshot) {
    for (const [itemId, previousStock] of snapshot || []) {
        try {
            const item = await InventoryItem.findOne(idMatchFilter(itemId));
            if (!item) continue;
            const usableSupply = await usableInventoryQuantity(item);
            const currentStatus = computeMenuStockStatus(
                usableSupply,
                inventoryMaxStock(item),
                item.unitsPerSale,
                item.lowStockThreshold ?? item.reorderThreshold ?? item.minStock
            );
            const previousStatus = previousStock && typeof previousStock === 'object'
                ? previousStock.status
                : computeMenuStockStatus(
                    Number(previousStock) || 0,
                    inventoryMaxStock(item),
                    item.unitsPerSale,
                    item.lowStockThreshold ?? item.reorderThreshold ?? item.minStock
                ).status;
            if (previousStatus !== 'Fresh / In Stock' || currentStatus.status === 'Fresh / In Stock') continue;
            await persistAndBroadcastReplenishmentAlert({
                itemId: item._id,
                itemName: item.productName,
                remainingStock: currentStatus.saleableServings,
                threshold: Math.max(0, Number(item.lowStockThreshold ?? item.reorderThreshold ?? item.minStock) || 0),
                usableSupply: currentStatus.usableSupply,
                maxSupply: currentStatus.effectiveMax,
                percentage: currentStatus.percentage,
                stockStatus: currentStatus.status
            });
        } catch (err) {
            console.error(`Replenishment alert failed for inventory item ${itemId}:`, err.message);
        }
    }
}

async function notifyReplenishmentThresholdCrossing(productId, previousStock) {
    const product = await Product.findOne(idMatchFilter(productId))
        .select('_id name stock lowStockThreshold');
    if (!product) return;
    const supplies = await InventoryItem.find({
        $or: [{ menuProductIds: product._id }, { menuProductId: product._id }]
    }).select('_id').lean();
    if (supplies.length) return;
    const threshold = Math.max(0, Number(product.lowStockThreshold) || 0);
    const currentStatus = computeMenuStockStatus(
        Number(product.stock) || 0,
        product.maxStock,
        1,
        threshold
    );
    const previousStatus = computeMenuStockStatus(
        Number(previousStock) || 0,
        product.maxStock,
        1,
        threshold
    );
    if (previousStatus.status !== 'Fresh / In Stock' || currentStatus.status === 'Fresh / In Stock') return;
    await persistAndBroadcastReplenishmentAlert({
        itemId: product._id,
        itemName: product.name,
        remainingStock: currentStatus.saleableServings,
        threshold,
        usableSupply: currentStatus.usableSupply,
        maxSupply: currentStatus.effectiveMax,
        percentage: currentStatus.percentage,
        stockStatus: currentStatus.status,
        itemKind: 'Menu'
    });
}

async function snapshotMenuStock(productIds) {
    const ids = [...new Set((productIds || []).filter(isValidObjectId).map(String))];
    const products = await Product.find({ _id: { $in: ids } }).select('_id stock').lean();
    return new Map(products.map(product => [String(product._id), Number(product.stock) || 0]));
}

function notifySnapshotThresholdCrossings(snapshot) {
    for (const [productId, stock] of snapshot) {
        notifyReplenishmentThresholdCrossing(productId, stock)
            .catch(err => console.error('Replenishment notification failed:', err.message));
    }
}

function inventoryDayStart(value = new Date()) {
    const date = new Date(value);
    date.setHours(0, 0, 0, 0);
    return date;
}

function isBatchUsable(batch, today = inventoryDayStart()) {
    return !batch.expirationDate || new Date(batch.expirationDate) >= today;
}

function sortInventoryBatches(batches, item) {
    if (item?.rotationRule === 'FIFO' || item?.itemType === 'Non-Perishable') {
        return batches.sort((a, b) =>
            new Date(a.purchaseDate || 0) - new Date(b.purchaseDate || 0)
            || String(a._id).localeCompare(String(b._id))
        );
    }
    return batches.sort((a, b) => {
        if (!a.expirationDate && !b.expirationDate) return new Date(a.purchaseDate) - new Date(b.purchaseDate);
        if (!a.expirationDate) return 1;
        if (!b.expirationDate) return -1;
        return new Date(a.expirationDate) - new Date(b.expirationDate)
            || new Date(a.purchaseDate || 0) - new Date(b.purchaseDate || 0);
    });
}

async function ensureInventoryBatchCoverage(item) {
    let batches = await InventoryBatch.find({ itemId: String(item._id) });
    if (!batches.length && Number(item.stock) > 0) {
        await InventoryBatch.create({
            itemId: String(item._id),
            initialQuantity: Number(item.stock),
            remainingQuantity: Number(item.stock),
            unitCost: Number(item.price) || 0,
            origin: 'Opening Balance',
            expirationDate: null,
            batchNumber: '',
            supplierName: item.supplierName || '',
            storageLocation: item.storageLocation || 'Main Storage',
            remarks: 'Opening balance'
        });
        batches = await InventoryBatch.find({ itemId: String(item._id) });
    }
    return batches;
}

function usableQuantityFromBatches(item, batches) {
    if (!batches.length) return Math.max(0, Number(item.stock) || 0);
    return batches.reduce((total, batch) =>
        total + (batch.classification === 'Good / Usable Stock' && isBatchUsable(batch)
            ? Number(batch.remainingQuantity) || 0
            : 0), 0);
}

async function usableInventoryQuantity(item) {
    return usableQuantityFromBatches(item, await ensureInventoryBatchCoverage(item));
}

async function updateInventoryItemFields(item, fields) {
    const updated = await InventoryItem.findOneAndUpdate(
        idMatchFilter(item._id),
        { $set: fields },
        { new: true, runValidators: true }
    );
    if (!updated) throw new Error('Inventory item no longer exists.');
    item.set(fields);
    return item;
}

async function migrateLegacyKitchenStock() {
    const inventoryCollection = mongoose.connection.db.collection('inventoryitems');
    const legacyItems = await inventoryCollection.find({ kitchenStock: { $exists: true } }).toArray();
    for (const legacyItem of legacyItems) {
        const quantity = Math.max(0, Number(legacyItem.kitchenStock) || 0);
        const item = await InventoryItem.findById(legacyItem._id);
        if (quantity > 0 && item) {
            await ensureInventoryBatchCoverage(item);
            const batchNumber = `LEGACY-KITCHEN-${String(item._id)}`;
            const existingBatch = await InventoryBatch.exists({
                itemId: String(item._id),
                batchNumber
            });
            if (!existingBatch) {
                await InventoryBatch.create({
                    itemId: String(item._id),
                    batchNumber,
                    supplierName: item.supplierName || '',
                    storageLocation: 'Main Storage',
                    purchaseDate: new Date(),
                    expirationDate: null,
                    initialQuantity: quantity,
                    remainingQuantity: quantity,
                    unitCost: Number(item.price) || 0,
                    origin: 'Legacy',
                    remarks: 'Legacy stock moved to main inventory'
                });
            }
            const migrated = await inventoryCollection.updateOne(
                { _id: legacyItem._id, kitchenStock: legacyItem.kitchenStock },
                {
                    $inc: { stock: quantity },
                    $unset: { kitchenStock: '', fallbackToInventory: '' }
                }
            );
            if (migrated.modifiedCount) {
                const updated = await InventoryItem.findById(legacyItem._id);
                if (updated) {
                    await refreshInventoryStock(updated);
                    await syncProductsFromInventory([
                        ...(updated.menuProductIds || []),
                        updated.menuProductId
                    ]);
                }
            }
        } else {
            await inventoryCollection.updateOne(
                { _id: legacyItem._id },
                { $unset: { kitchenStock: '', fallbackToInventory: '' } }
            );
        }
    }
    await inventoryCollection.updateMany(
        { fallbackToInventory: { $exists: true } },
        { $unset: { fallbackToInventory: '' } }
    );
}

async function migrateLegacyInventoryBatchOrigins() {
    const batches = mongoose.connection.db.collection('inventorybatches');
    await batches.updateMany(
        { origin: { $exists: false }, remarks: /^opening balance$/i },
        { $set: { origin: 'Opening Balance' } }
    );
    await batches.updateMany(
        { origin: { $exists: false }, remarks: /manual stock adjustment/i },
        { $set: { origin: 'Adjustment' } }
    );
    await batches.updateMany(
        { origin: { $exists: false }, remarks: /legacy/i },
        { $set: { origin: 'Legacy' } }
    );
    await batches.updateMany(
        { origin: { $exists: false }, remarks: /stock restored/i },
        { $set: { origin: 'Restoration' } }
    );
    await batches.updateMany(
        { origin: { $exists: false } },
        { $set: { origin: 'Receipt' } }
    );
}

async function migrateLegacyInventoryData() {
    await migrateLegacyKitchenStock();
    await migrateLegacyInventoryBatchOrigins();
}

async function restoreInventoryBatchDeductions(deductions) {
    for (const deduction of deductions) {
        await InventoryBatch.updateOne(
            { _id: deduction.batchId },
            { $inc: { remainingQuantity: deduction.quantity } }
        );
    }
}

async function refreshInventoryStock(item) {
    const stock = await usableInventoryQuantity(item);
    return updateInventoryItemFields(item, {
        stock,
        status: stock > 0 ? 'Available' : 'Sold Out'
    });
}

async function createInventoryBatch(item, options = {}) {
    const quantity = Number(options.quantity);
    const rawUnitCost = options.unitCost;
    const unitCost = rawUnitCost === undefined || rawUnitCost === null || rawUnitCost === ''
        ? Math.max(0, Number(item.price) || 0)
        : Number(rawUnitCost);
    const expirationDate = options.expirationDate === undefined || options.expirationDate === null || options.expirationDate === ''
        ? null
        : new Date(options.expirationDate);
    const purchaseDate = options.purchaseDate ? new Date(options.purchaseDate) : new Date();
    if (!Number.isFinite(quantity) || quantity <= 0) throw new Error('Batch quantity must be above zero.');
    if (!Number.isFinite(unitCost) || unitCost < 0) throw new Error('Unit cost must be zero or greater.');
    if (Number.isNaN(purchaseDate.getTime())) throw new Error('Date received is invalid.');
    if (expirationDate && Number.isNaN(expirationDate.getTime())) throw new Error('Expiration date is invalid.');

    const batch = await InventoryBatch.create({
        itemId: String(item._id),
        classification: options.classification || 'Good / Usable Stock',
        batchNumber: String(options.batchNumber || '').trim().slice(0, 80),
        supplierName: String(options.supplierName || item.supplierName || '').trim().slice(0, 120),
        storageLocation: String(options.storageLocation || item.storageLocation || 'Main Storage').trim().slice(0, 100),
        purchaseDate,
        expirationDate,
        initialQuantity: quantity,
        remainingQuantity: quantity,
        unitCost,
        origin: options.origin || 'Adjustment',
        remarks: String(options.remarks || '').trim().slice(0, 300)
    });
    if (batch.classification === 'Good / Usable Stock') await refreshInventoryStock(item);
    return batch;
}

async function consumeInventoryBatches(item, quantity, options = {}) {
    let batches = await ensureInventoryBatchCoverage(item);
    const today = inventoryDayStart();
    batches = batches.filter(batch => batch.classification === 'Good / Usable Stock'
        && Number(batch.remainingQuantity) > 0 &&
        (options.batchId
            ? String(batch._id) === String(options.batchId)
            : options.expiredOnly
                ? Boolean(batch.expirationDate) && !isBatchUsable(batch, today)
                : options.includeExpired || isBatchUsable(batch, today)));
    sortInventoryBatches(batches, item);
    if (batches.reduce((sum, batch) => sum + Number(batch.remainingQuantity || 0), 0) < quantity) return null;

    let remaining = quantity;
    let lossValue = 0;
    const deductions = [];
    for (const batch of batches) {
        if (remaining <= 0) break;
        const taken = Math.min(remaining, Number(batch.remainingQuantity));
        const updated = await InventoryBatch.findOneAndUpdate(
            { _id: batch._id, remainingQuantity: { $gte: taken } },
            { $inc: { remainingQuantity: -taken } },
            { returnDocument: 'after' }
        );
        if (!updated) {
            await restoreInventoryBatchDeductions(deductions);
            return null;
        }
        remaining -= taken;
        lossValue += taken * Number(batch.unitCost || 0);
        deductions.push({
            batchId: String(batch._id),
            quantity: taken,
            unitCost: Math.max(0, Number(batch.unitCost) || 0)
        });
    }
    if (options.markUsed) item.lastUsedAt = new Date();
    if (!options.deferRefresh) await refreshInventoryStock(item);
    return { batches, deductions, lossValue: Number(lossValue.toFixed(2)) };
}

async function shiftLinkedSupplies(productName, quantity, sign) {
    const product = await Product.findOne({ name: productName }).select('_id');
    if (!product) return [];
    return shiftLinkedSuppliesByProductId(product._id, quantity, sign);
}

async function shiftLinkedSuppliesByProductId(productId, quantity, sign) {
    const supplies = await InventoryItem.find({
        $or: [{ menuProductIds: productId }, { menuProductId: productId }]
    });
    if (!supplies.length) return [];
    await Promise.all(supplies.map(async item => {
        const unitsPerSale = Number.isFinite(Number(item.unitsPerSale))
            ? Math.max(0, Number(item.unitsPerSale))
            : 1;
        const delta = quantity * unitsPerSale * sign;
        if (delta < 0) {
            const consumed = await consumeInventoryBatches(item, Math.abs(delta), { markUsed: true });
            if (!consumed) throw new Error(`Not enough unexpired stock for ${item.productName}.`);
        } else if (delta > 0) {
            await createInventoryBatch(item, {
                quantity: delta,
                unitCost: item.price,
                origin: 'Restoration',
                remarks: 'Stock restored'
            });
        }
    }));
    return supplies;
}

async function restoreOrderSupplyUsage(order, productId) {
    const usages = (order.stockUsage || []).filter(usage => String(usage.menuProductId) === String(productId));
    if (!usages.length) return false;
    const refreshedProductIds = [];
    for (const usage of usages) {
        const item = await InventoryItem.findById(usage.inventoryItemId);
        if (!item) continue;
        if (Number(usage.kitchenQuantity) > 0) {
            await createInventoryBatch(item, {
                quantity: Number(usage.kitchenQuantity),
                unitCost: item.price,
                origin: 'Restoration',
                remarks: 'Legacy stock restored to main inventory'
            });
        }
        for (const deduction of usage.batchDeductions || []) {
            await InventoryBatch.updateOne(
                { _id: deduction.batchId, itemId: String(item._id) },
                { $inc: { remainingQuantity: Number(deduction.quantity) } }
            );
        }
        await refreshInventoryStock(item);
        refreshedProductIds.push(...(item.menuProductIds || []), item.menuProductId);
    }
    await syncProductsFromInventory(refreshedProductIds);
    return true;
}

async function resolveOrderProducts(items) {
    const productIds = [...new Set(items.map(item => String(item.productId || "").trim()).filter(Boolean))];
    const productsById = new Map();
    await Promise.all(productIds.map(async productId => {
        const product = await Product.findOne(idMatchFilter(productId)).lean();
        if (!product) {
            const error = new Error(`The selected menu item "${items.find(item => String(item.productId).trim() === productId)?.name || "Item"}" no longer exists. Refresh the menu and try again.`);
            error.statusCode = 409;
            throw error;
        }
        productsById.set(productId, product);
    }));

    const legacyNames = [...new Set(items
        .filter(item => !String(item.productId || "").trim())
        .map(item => item.name)
        .filter(Boolean))];
    const legacyProducts = legacyNames.length
        ? await Product.find({ name: { $in: legacyNames } }).lean()
        : [];
    const productsByName = new Map();
    for (const product of legacyProducts) {
        const matches = productsByName.get(product.name) || [];
        matches.push(product);
        productsByName.set(product.name, matches);
    }

    const itemProducts = [];
    for (const item of items) {
        let product = productsById.get(String(item.productId || "").trim()) || null;
        if (!String(item.productId || "").trim()) {
            let candidates = productsByName.get(item.name) || [];
            if (candidates.length > 1 && item.category) {
                const categoryMatches = candidates.filter(candidate =>
                    String(candidate.category || "").toLowerCase() === String(item.category).toLowerCase()
                );
                if (categoryMatches.length) candidates = categoryMatches;
            }
            if (candidates.length > 1 && Number.isFinite(Number(item.price))) {
                const priceMatches = candidates.filter(candidate =>
                    Math.abs(Number(candidate.price) - Number(item.price)) < 0.005
                );
                if (priceMatches.length) candidates = priceMatches;
            }
            if (candidates.length > 1) {
                const error = new Error(`More than one menu item is named "${item.name}". This saved order needs a product ID; remove it from the offline queue and place it again.`);
                error.statusCode = 409;
                throw error;
            }
            product = candidates[0] || null;
        }

        if (product) {
            item.productId = String(product._id);
            item.name = product.name;
            item.category = String(product.category || item.category || "").trim();
        }
        itemProducts.push(product);
    }
    return itemProducts;
}

async function normalizeOrderPayload(input) {
    const items = Array.isArray(input.items)
        ? input.items.map(item => ({
            productId: String(item.productId || "").trim(),
            name: String(item.name || "Item").trim(),
            category: String(item.category || "").trim(),
            quantity: Math.max(1, Number(item.quantity) || 1),
            price: Math.max(0, Number(item.price) || 0),
            preparationStation: inferPreparationStation(item.preparationStation || item.station, item.category || item.productCategory || "")
        }))
        : [];

    const round2 = n => Math.round(n * 100) / 100;
    const itemProducts = await resolveOrderProducts(items);
    for (const [index, item] of items.entries()) {
        const product = itemProducts[index];
        if (product) item.price = Math.max(0, Number(product.price) || 0);
    }

    for (const [index, item] of items.entries()) {
        const product = itemProducts[index];
        const category = String(product && product.category ? product.category : item.category).trim();
        item.category = category;
        const productStation = String(product && product.preparationStation ? product.preparationStation : "").trim();
        if (productStation) {
            item.preparationStation = inferPreparationStation(productStation, category);
        } else {
            item.preparationStation = inferPreparationStation(item.preparationStation, category);
        }
    }

    const taxPolicy = await TaxDiscountSettings.findById('tax-discount-policy').lean()
        || { vatRate: 12, pricesVatInclusive: true, maxEligibleItemsPerId: 1 };
    const vatRate = Number(taxPolicy.vatRate) || 0;
    const vatMultiplier = 1 + vatRate / 100;
    const computedSubtotal = items.reduce((sum, item) => sum + item.price * item.quantity, 0);
    const subtotal = round2(computedSubtotal);
    const rawDiscountRef = String(input.discountReferenceId || input.discountType || "").trim();
    let discountRef = null;
    if (rawDiscountRef) {
        await ensureDefaultDiscountReferences();
        discountRef = isValidObjectId(rawDiscountRef)
            ? await DiscountReference.findById(rawDiscountRef)
            : await DiscountReference.findOne({
                discountName: { $regex: `^${rawDiscountRef.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, $options: 'i' },
                status: 'Active'
            });
        if (!discountRef && rawDiscountRef.toLowerCase() === 'senior') {
            discountRef = await DiscountReference.findOne({ discountName: /^Senior Citizen$/i, status: 'Active' });
        }
        if (!discountRef || discountRef.status !== 'Active') {
            throw new Error('Selected discount is not active or no longer exists.');
        }
    }

    const discountIds = Array.isArray(input.discountIds)
        ? input.discountIds.map(value => String(value || '').trim()).filter(Boolean)
        : String(input.discountId || '').split(/[\n,;]+/).map(value => value.trim()).filter(Boolean);
    const discountCustomerNames = Array.isArray(input.discountCustomerNames)
        ? input.discountCustomerNames.map(value => String(value || '').trim())
        : String(input.discountName || '').split(/[\n,;]+/).map(value => value.trim()).filter(Boolean);
    if (discountRef?.requiresIdAndName) {
        if (!discountIds.length || discountIds.some(value => value.length > 40)
            || discountCustomerNames.length !== discountIds.length
            || discountCustomerNames.some(value => !value || value.length > 80)) {
            throw new Error('Enter a valid ID number and customer name for each ID.');
        }
        if (new Set(discountIds.map(value => value.toLowerCase())).size !== discountIds.length) {
            throw new Error('Each qualifying ID number must be unique.');
        }
    }

    const discountCategories = discountRef?.applicableScope === 'specific_categories'
        ? await Category.find({ _id: { $in: discountRef.categoryIds || [] }, scope: 'Menu' }).select('name').lean()
        : [];
    const eligibleCategories = new Set(discountCategories.map(category => category.name.toLowerCase()));
    const isEligible = item => !discountRef
        || discountRef.applicableScope === 'all_items'
        || eligibleCategories.has(String(item.category || '').toLowerCase());
    const maxItemsPerId = discountRef
        ? Number(discountRef.maxItemsPerId) || Number(taxPolicy.maxEligibleItemsPerId) || 1
        : 0;
    const idCount = discountRef?.requiresIdAndName ? discountIds.length : 1;
    let remainingEligibleUnits = discountRef
        ? Math.min(100000, maxItemsPerId * idCount)
        : 0;
    const discountedUnits = new Map();
    const eligibleItemLines = items
        .map((item, index) => ({ item, index }))
        .filter(({ item }) => isEligible(item))
        .sort((a, b) => b.item.price - a.item.price || a.index - b.index);
    for (const { item, index } of eligibleItemLines) {
        const count = discountRef
            ? Math.min(item.quantity, remainingEligibleUnits)
            : 0;
        discountedUnits.set(index, count);
        remainingEligibleUnits -= count;
        if (discountRef && remainingEligibleUnits <= 0) break;
    }
    const eligibleGross = items.reduce((sum, item, index) =>
        sum + item.price * (discountedUnits.get(index) || 0), 0);
    const discountType = discountRef ? discountRef.discountName : '';
    const discountRate = discountRef?.discountType === 'percentage' ? Number(discountRef.discountValue) / 100 : 0;
    let discountAmount = 0;
    let lessVat = 0;
    let vatExemptSales = 0;
    let vatableSales = 0;
    let vatAmount = 0;
    let total = 0;

    if (discountRef?.isVatExempt) {
        let eligibleBase = 0;
        for (const [index, item] of items.entries()) {
            const discountedCount = discountedUnits.get(index) || 0;
            const exemptGross = item.price * discountedCount;
            const remainingGross = item.price * (item.quantity - discountedCount);
            const exemptBase = taxPolicy.pricesVatInclusive && vatMultiplier > 0
                ? exemptGross / vatMultiplier
                : exemptGross;
            lessVat += exemptGross - exemptBase;
            vatExemptSales += exemptBase;
            eligibleBase += exemptBase;

            if (taxPolicy.pricesVatInclusive) {
                const regularBase = vatMultiplier > 0 ? remainingGross / vatMultiplier : remainingGross;
                vatableSales += regularBase;
                vatAmount += remainingGross - regularBase;
                total += remainingGross;
            } else {
                vatableSales += remainingGross;
                vatAmount += remainingGross * (vatRate / 100);
                total += remainingGross * vatMultiplier;
            }
        }
        discountAmount = discountRef.discountType === 'percentage'
            ? eligibleBase * discountRate
            : Math.min(eligibleBase, Number(discountRef.discountValue) || 0);
        total += eligibleBase - discountAmount;
    } else {
        const applicableDiscount = !discountRef ? 0
            : discountRef.discountType === 'percentage'
                ? eligibleGross * discountRate
                : Math.min(eligibleGross, Number(discountRef.discountValue) || 0);
        discountAmount = applicableDiscount;
        for (const [index, item] of items.entries()) {
            const itemGross = item.price * item.quantity;
            const discountedGross = item.price * (discountedUnits.get(index) || 0);
            const itemDiscount = discountedGross > 0 && eligibleGross > 0
                ? applicableDiscount * (discountedGross / eligibleGross)
                : 0;
            const remainingGross = Math.max(0, itemGross - itemDiscount);
            if (taxPolicy.pricesVatInclusive) {
                const itemBase = vatMultiplier > 0 ? remainingGross / vatMultiplier : remainingGross;
                vatableSales += itemBase;
                vatAmount += remainingGross - itemBase;
                total += remainingGross;
            } else {
                vatableSales += remainingGross;
                vatAmount += remainingGross * (vatRate / 100);
                total += remainingGross * vatMultiplier;
            }
        }
    }
    discountAmount = round2(discountAmount);
    lessVat = round2(lessVat);
    vatExemptSales = round2(vatExemptSales);
    vatableSales = round2(vatableSales);
    vatAmount = round2(vatAmount);
    total = round2(total);

    const discountId = discountIds.join(', ');
    const discountName = discountCustomerNames.join(', ');

    const paymentMethod = normalizePaymentMethod(input.paymentMethod);
    const rawReferenceNo = String(input.referenceNo || "").trim();
    if (paymentMethod === "G-Cash") {
        if (!/^\d+$/.test(rawReferenceNo)) {
            throw new Error('GCash reference number must contain numbers only.');
        }
    }
    const referenceNo = rawReferenceNo;

    const payload = {
        customer: String(input.customer || "Walk-in Customer").trim() || "Walk-in Customer",
        cashier: String(input.cashier || "").trim(),
        tableNo: String(input.tableNo || "").trim(),
        mode: ["Dine In", "To Go", "Online Order"].includes(input.mode) ? input.mode : "Dine In",
        paymentMethod,
        referenceNo,
        receiptId: String(input.receiptId || String(Date.now()).slice(-8)),
        date: input.date ? new Date(input.date) : new Date(),
        items,
        total,
        subtotal,
        discountType,
        discountReferenceId: discountRef ? String(discountRef._id) : '',
        discountRate,
        discountAmount,
        discountId,
        discountName,
        discountIds,
        discountCustomerNames,
        isVatExempt: Boolean(discountRef?.isVatExempt),
        vatRate,
        vatableSales,
        vatAmount,
        vatExemptSales,
        lessVat,
        taxBreakdownVersion: 1,
        tendered: Math.max(0, Number(input.tendered) || 0),
        change: Math.max(0, Number(input.change) || 0)
    };

    const clientOrderId = String(input.clientOrderId || "").trim().slice(0, 100);
    if (clientOrderId) {
        payload.clientOrderId = clientOrderId;
    }

    return payload;
}

function sanitizeUser(user) {
    const { password, ...safe } = user.toObject ? user.toObject() : user;
    return safe;
}

function writeLog(action, actor = "", targetId = "", detail = "") {
    return AuditLog.create({
        action,
        actor: String(actor || "").slice(0, 100),
        targetId: String(targetId || ""),
        detail: String(detail || "").slice(0, 500)
    }).catch(err => {
        console.error(`Audit log write failed (${action}):`, err.message);
        return null;
    });
}

// Throttled "last seen" tracker — at most one DB write per user per 60s,
// so background polling from open tabs never floods the database.
const activityThrottle = new Map();
function touchUserActivity(userId) {
    if (!userId) return;
    const key = String(userId);
    const now = Date.now();
    if (now - (activityThrottle.get(key) || 0) < 60 * 1000) return;
    activityThrottle.set(key, now);
    User.updateOne(idMatchFilter(userId), { $set: { lastActiveAt: new Date() } }).catch(() => { });
}

function signToken(user) {
    return jwt.sign(
        { id: user._id, username: user.username, role: user.role, jti: crypto.randomUUID() },
        JWT_SECRET,
        { expiresIn: JWT_EXPIRES_IN }
    );
}

// Session expiry in Date form — mirrors the JWT's expiresIn string (e.g. '8h')
// so the Session row dies at the same moment the token does.
function jwtExpiresAt() {
    const units = { s: 1, m: 60, h: 3600, d: 86400 };
    const match = String(JWT_EXPIRES_IN).trim().match(/^(\d+)([smhd])$/);
    const seconds = match ? Number(match[1]) * (units[match[2]] || 1) : 8 * 3600;
    return new Date(Date.now() + seconds * 1000);
}

/**
 * authRequired(roles) — protects endpoints.
 * - No token        → 401
 * - Invalid token   → 401
 * - Revoked session → 401 (token killed via "log out other devices")
 * - Wrong role      → 403
 * Attaches req.user = { id, username, role } from the verified token and
 * req.session = the matching Session row.
 */
function requireRoles(roles, { allowQueryToken = false } = {}) {
    const roleList = Array.isArray(roles) ? roles : (roles ? [roles] : []);
    const allowed = roleList.length ? new Set(roleList) : null;
    return async (req, res, next) => {
        const header = req.headers.authorization || "";
        const token = header.startsWith("Bearer ")
            ? header.slice(7).trim()
            : allowQueryToken ? String(req.query.token || "").trim() : null;
        if (!token) {
            return res.status(401).json({ error: 'Authentication required. Please log in.' });
        }
        let payload;
        try {
            payload = jwt.verify(token, JWT_SECRET);
        } catch (err) {
            return res.status(401).json({ error: 'Session expired or invalid. Please log in again.' });
        }
        try {
            if (!isValidObjectId(payload.id) || !payload.jti) {
                return res.status(401).json({ error: 'Session expired or invalid. Please log in again.' });
            }
            const session = await Session.findOne({ jti: payload.jti, userId: payload.id });
            if (!session || session.revoked) {
                return res.status(401).json({ error: 'Session expired or invalid. Please log in again.' });
            }
            const user = await User.findOne(idMatchFilter(payload.id)).select('username role status');
            if (!user || user.status !== 'Active' || user.role !== payload.role) {
                await Session.updateOne({ _id: session._id }, { $set: { revoked: true } });
                return res.status(401).json({ error: 'Account access changed. Please log in again.' });
            }
            if (allowed && !allowed.has(user.role)) {
                return res.status(403).json({ error: 'Access denied for your account role.' });
            }
            req.user = { ...payload, username: user.username, role: user.role };
            req.session = session;
            touchUserActivity(payload.id);
            next();
        } catch (err) {
            return res.status(500).json({ error: err.message });
        }
    };
}

// Backward-compatible name used by the existing route declarations.
function authRequired(roles, options) {
    return requireRoles(roles, options);
}

async function verifyManagerOverride(req) {
    if (req.user.role !== 'Cashier') return { authorizer: null };

    const username = String(req.body && req.body.managerOverrideUsername || '').trim().toLowerCase();
    const password = String(req.body && req.body.managerOverridePassword || '');
    if (!username || !password) {
        return { status: 403, error: 'Manager or Admin authorization is required for this action.' };
    }

    const authorizer = await User.findOne({
        username,
        role: { $in: ['Admin', 'Manager'] },
        status: 'Active'
    });
    if (!authorizer) {
        await bcrypt.compare(password, DUMMY_BCRYPT_HASH);
        return { status: 403, error: 'The Manager or Admin username/password is invalid.' };
    }

    const matches = isBcryptHash(authorizer.password)
        ? await bcrypt.compare(password, authorizer.password)
        : authorizer.password === password;
    if (matches) return { authorizer };

    return { status: 403, error: 'The Manager or Admin username/password is invalid.' };
}

// One-time migration: strip legacy wrong-order fields from stored orders.
// Uses the raw driver collection — Mongoose strict mode strips $unset paths
// that no longer exist in the schema, which would make this a silent no-op.
async function cleanupLegacyOrderFields() {
    try {
        const result = await Order.collection.updateMany({}, {
            $unset: { flagged: "", flaggedAt: "", flaggedReason: "", resolved: "", resolvedAt: "" }
        });
        if (result.modifiedCount > 0) {
            console.log(`Cleaned legacy wrong-order fields from ${result.modifiedCount} order(s).`);
        }
    } catch (err) {
        console.error('❌ Legacy order field cleanup failed:', err.message);
    }
}

// One-time migration: give legacy menu products real stock/threshold values.
// Products created before the stock feature have no stored stock field —
// mongoose only shows the schema default on read, so raw $inc would create
// a stock of -1. Store explicit defaults, then clamp any negatives to 0.
async function cleanupLegacyProductStock() {
    try {
        const missing = await Product.updateMany(
            { stock: { $exists: false } },
            { $set: { stock: 999, lowStockThreshold: 10 } }
        );
        if (missing.modifiedCount > 0) {
            console.log(`Backfilled stock/threshold for ${missing.modifiedCount} legacy product(s).`);
        }
        const clamped = await Product.updateMany(
            { stock: { $lt: 0 } },
            { $set: { stock: 0, status: "Out of Stock" } }
        );
        if (clamped.modifiedCount > 0) {
            console.log(`Clamped ${clamped.modifiedCount} product(s) with negative stock to 0.`);
        }
    } catch (err) {
        console.error('Legacy product stock cleanup failed:', err.message);
    }
}

/* ==========================================================================
   3. REST API ENDPOINT NETWORKS
   ========================================================================== */
app.get('/', (req, res) => { res.redirect('/login.html'); });
app.get('/CASHIER', (req, res) => { res.redirect('/CASHIER/pos.html'); });
app.get('/CASHIER/', (req, res) => { res.redirect('/CASHIER/pos.html'); });
app.get('/ADMIN', (req, res) => { res.redirect('/ADMIN/admin.html'); });
app.get('/ADMIN/', (req, res) => { res.redirect('/ADMIN/admin.html'); });

// ---------------------- AUTHENTICATION LOGIN ENDPOINT ----------------------
app.post('/api/login', loginLimiter, async (req, res) => {
    try {
        const { username, password } = req.body;
        if (!username || !password) {
            return res.status(400).json({ error: 'Username and password are required.' });
        }

        const user = await User.findOne({ username: String(username).trim().toLowerCase() });
        if (!user) {
            // Burn a bcrypt round so unknown usernames answer in the same
            // time as a real password check — otherwise the response time
            // reveals which usernames exist.
            await bcrypt.compare(String(password), DUMMY_BCRYPT_HASH);
            return res.status(401).json({ error: 'Invalid username or password.' });
        }

        // Backward-compatible check: hashed (bcrypt) or legacy plain text.
        let passwordMatches;
        if (isBcryptHash(user.password)) {
            passwordMatches = await bcrypt.compare(password, user.password);
        } else {
            passwordMatches = user.password === password;
            // Upgrade legacy plain-text password to a bcrypt hash on successful login.
            if (passwordMatches) {
                user.password = await bcrypt.hash(password, 10);
                await user.save();
            }
        }

        if (!passwordMatches) {
            return res.status(401).json({ error: 'Invalid username or password.' });
        }

        if (user.status !== 'Active') {
            return res.status(403).json({ error: 'Your account is inactive. Please contact an administrator.' });
        }

        // Record the login + first activity (fire-and-forget, never blocks the response)
        writeLog('user.login', user.username, '', 'Successful login');
        touchUserActivity(user._id);

        // Register this login as an active session so it can be listed and revoked.
        const token = signToken(user);
        const payload = jwt.decode(token);
        await Session.create({
            userId: user._id,
            jti: payload.jti,
            ip: (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || '',
            userAgent: (req.get('user-agent') || '').slice(0, 200),
            expiresAt: jwtExpiresAt()
        });

        res.json({
            success: true,
            role: user.role,
            username: user.username,
            token
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Who am I? — used by the frontend to validate a stored session on page load.
app.get('/api/auth/me', authRequired(), (req, res) => {
    res.json({
        success: true,
        id: String(req.user.id),
        username: req.user.username,
        role: req.user.role,
        session: { jti: req.session.jti, createdAt: req.session.createdAt }
    });
});

// Log out — kills the current session server-side so the token dies instantly.
app.post('/api/logout', authRequired(), async (req, res) => {
    try {
        await Session.updateOne({ jti: req.session.jti }, { $set: { revoked: true } });
        writeLog('user.logout', req.user.username, '', 'Logged out');
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Active sessions for the current user — powers "my devices" + new-sign-in banner.
app.get('/api/auth/sessions', authRequired(), async (req, res) => {
    try {
        res.set('Cache-Control', 'no-store');
        const sessions = await Session.find({ userId: req.user.id, revoked: false }).sort({ createdAt: -1 }).limit(20);
        res.json({
            success: true,
            sessions: sessions.map(s => ({
                jti: s.jti,
                ip: s.ip,
                userAgent: s.userAgent,
                createdAt: s.createdAt,
                isCurrent: s.jti === req.session.jti
            }))
        });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// Kill every other session (e.g. after noticing a suspicious sign-in).
app.post('/api/auth/sessions/revoke-others', authRequired(), async (req, res) => {
    try {
        const result = await Session.updateMany(
            { userId: req.user.id, jti: { $ne: req.session.jti }, revoked: false },
            { $set: { revoked: true } }
        );
        if (result.modifiedCount > 0) {
            writeLog('session.revoke', req.user.username, '', `Logged out ${result.modifiedCount} other session(s)`);
        }
        res.json({ success: true, revoked: result.modifiedCount });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// Kill one specific session (the current one is protected from this route).
app.delete('/api/auth/sessions/:jti', authRequired(), async (req, res) => {
    try {
        if (!req.params.jti || req.params.jti === req.session.jti) {
            return res.status(400).json({ error: 'Cannot log out the current session this way.' });
        }
        const result = await Session.updateOne(
            { userId: req.user.id, jti: req.params.jti },
            { $set: { revoked: true } }
        );
        writeLog('session.revoke', req.user.username, String(req.params.jti).slice(0, 24), 'Logged out one session');
        res.json({ success: true, matched: result.matchedCount });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// Self-service password change — verifies the current password, then revokes
// every other session so a stolen-account intruder is kicked out instantly.
app.put('/api/auth/password', authRequired(), async (req, res) => {
    try {
        const { currentPassword, newPassword } = req.body || {};
        if (!currentPassword || !newPassword) {
            return res.status(400).json({ error: 'Current and new password are required.' });
        }
        const passwordError = validatePassword(newPassword, req.user.username);
        if (passwordError) return res.status(400).json({ error: passwordError });
        const user = await User.findOne(idMatchFilter(req.user.id));
        if (!user) return res.status(404).json({ error: 'User not found' });

        let passwordMatches;
        if (isBcryptHash(user.password)) {
            passwordMatches = await bcrypt.compare(String(currentPassword), user.password);
        } else {
            passwordMatches = user.password === String(currentPassword);
        }
        if (!passwordMatches) {
            return res.status(401).json({ error: 'Current password is incorrect.' });
        }

        const updatedUser = await User.findOneAndUpdate(
            { $and: [idMatchFilter(req.user.id), { password: user.password }] },
            { $set: { password: await bcrypt.hash(String(newPassword), 10) } },
            { new: true }
        ).select('_id');
        if (!updatedUser) {
            const stillExists = await User.exists(idMatchFilter(req.user.id));
            return stillExists
                ? res.status(409).json({ error: 'Password changed before this request completed. Please try again.' })
                : res.status(404).json({ error: 'Account no longer exists. Please contact an administrator.' });
        }

        const revoked = await Session.updateMany(
            { userId: req.user.id, jti: { $ne: req.session.jti }, revoked: false },
            { $set: { revoked: true } }
        );
        writeLog('user.password', req.user.username, String(req.user.id),
            `Password changed — ${revoked.modifiedCount} other session(s) logged out`);
        res.json({ success: true, revoked: revoked.modifiedCount });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/api/health', (req, res) => {
    const mongoConnected = mongoose.connection.readyState === 1;
    const emailConfigured = isEmailConfigured();
    res.status(mongoConnected ? 200 : 503).json({
        ok: mongoConnected,
        mongo: mongoConnected ? 'connected' : 'disconnected',
        database: mongoConnected ? (mongoose.connection.db?.databaseName || 'unknown') : null,
        email: emailConfigured ? 'configured' : 'not-configured'
    });
});

app.get('/api/push/public-key', authRequired(), (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({ configured: WEB_PUSH_CONFIGURED, publicKey: VAPID_PUBLIC_KEY || '' });
});

app.post('/api/push/subscriptions', authRequired(), async (req, res) => {
    try {
        if (!WEB_PUSH_CONFIGURED) {
            return res.status(503).json({ error: 'Web Push is not configured. Set VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, and VAPID_SUBJECT on the server.' });
        }
        const subscription = req.body?.subscription || {};
        const endpoint = String(subscription.endpoint || '').trim();
        const p256dh = String(subscription.keys?.p256dh || '').trim();
        const auth = String(subscription.keys?.auth || '').trim();
        let endpointUrl;
        try { endpointUrl = new URL(endpoint); } catch { endpointUrl = null; }
        if (!endpointUrl || endpointUrl.protocol !== 'https:' || endpoint.length > 2048
            || !p256dh || p256dh.length > 256 || !auth || auth.length > 256) {
            return res.status(400).json({ error: 'A valid HTTPS push subscription with encryption keys is required.' });
        }
        const endpointHash = crypto.createHash('sha256').update(endpoint).digest('hex');
        await PushSubscription.findOneAndUpdate(
            { endpointHash },
            {
                $set: {
                    userId: req.user.id,
                    username: req.user.username,
                    role: req.user.role,
                    subscription: {
                        endpoint,
                        expirationTime: Number.isFinite(Number(subscription.expirationTime))
                            ? Number(subscription.expirationTime)
                            : null,
                        keys: { p256dh, auth }
                    }
                },
                $setOnInsert: { endpointHash, createdAt: new Date() }
            },
            { upsert: true, new: true, runValidators: true }
        );
        res.status(201).json({ success: true });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.delete('/api/push/subscriptions', authRequired(), async (req, res) => {
    try {
        const endpoint = String(req.body?.endpoint || '').trim();
        if (!endpoint) return res.status(400).json({ error: 'Push subscription endpoint is required.' });
        const endpointHash = crypto.createHash('sha256').update(endpoint).digest('hex');
        const result = await PushSubscription.deleteOne({ endpointHash, userId: req.user.id });
        res.json({ success: true, deleted: result.deletedCount });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/api/notifications', authRequired(), async (req, res) => {
    try {
        const requestedLimit = Number.parseInt(req.query.limit, 10);
        const limit = Number.isInteger(requestedLimit) ? Math.min(100, Math.max(1, requestedLimit)) : 25;
        const alerts = await ReplenishmentAlert.find({}).sort({ timestamp: -1 }).limit(limit).lean();
        res.set('Cache-Control', 'no-store');
        res.json(Array.isArray(alerts) ? alerts : []);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/notifications/read-state', authRequired(), async (req, res) => {
    try {
        const reads = await NotificationRead.find({ userId: req.user.id })
            .select('notificationKey -_id')
            .lean();
        res.set('Cache-Control', 'no-store');
        res.json(reads.map(read => read.notificationKey));
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/notifications/read-state', authRequired(), async (req, res) => {
    try {
        if (!Array.isArray(req.body?.keys) || req.body.keys.length > 100) {
            return res.status(400).json({ error: 'Provide up to 100 notification keys.' });
        }
        if (req.body.keys.some(key => typeof key !== 'string')) {
            return res.status(400).json({ error: 'Notification keys must be strings.' });
        }
        const keys = [...new Set(req.body.keys.map(key => key.trim()))];
        if (keys.some(key => !key || key.length > 200)) {
            return res.status(400).json({ error: 'Notification keys must be 1 to 200 characters.' });
        }
        if (keys.length) {
            await NotificationRead.bulkWrite(keys.map(notificationKey => ({
                updateOne: {
                    filter: { userId: req.user.id, notificationKey },
                    update: { $set: { readAt: new Date() } },
                    upsert: true
                }
            })), { ordered: false });
        }
        res.json({ success: true, read: keys.length });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/notifications/stream', authRequired(null, { allowQueryToken: true }), (req, res) => {
    res.status(200).set({
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        'Connection': 'keep-alive',
        'X-Accel-Buffering': 'no'
    });
    res.flushHeaders();
    res.write(': connected\n\n');
    notificationStreamClients.add(res);
    const heartbeat = setInterval(() => {
        if (!res.writableEnded) {
            res.write(': heartbeat\n\n');
            res.flush?.();
        }
    }, 25000);
    req.on('close', () => {
        clearInterval(heartbeat);
        notificationStreamClients.delete(res);
    });
});

app.get('/api/events/replenishment', authRequired(), (req, res) => {
    res.status(200).set({
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        'Connection': 'keep-alive',
        'X-Accel-Buffering': 'no'
    });
    res.flushHeaders();
    res.write(': connected\n\n');
    replenishmentClients.add(res);
    const heartbeat = setInterval(() => {
        if (!res.writableEnded) res.write(': keep-alive\n\n');
    }, 25000);
    req.on('close', () => {
        clearInterval(heartbeat);
        replenishmentClients.delete(res);
    });
});

// ---------------------- ORDER ENDPOINTS (CASHIER / ADMIN) ----------------------
app.get('/api/orders', authRequired(), async (req, res) => {
    try {
        res.set('Cache-Control', 'no-store, no-cache, must-revalidate');
        // Optional bounded fetch: ?days=3650&limit=5000 supports multi-year analytics
        // as the canteen grows; omitted params keep the original full-fetch
        // behavior for any other caller.
        const query = {};
        if (req.user.role === 'Cashier') {
            query.cashier = req.user.username;
        }
        const days = parseInt(req.query.days, 10);
        if (Number.isInteger(days) && days > 0 && days <= 3650) {
            query.date = { $gte: new Date(Date.now() - days * 86400000) };
        }
        let find = Order.find(query).sort({ _id: -1 });
        const limit = parseInt(req.query.limit, 10);
        if (Number.isInteger(limit) && limit > 0 && limit <= 5000) {
            find = find.limit(limit);
        }
        const skip = parseInt(req.query.skip, 10);
        if (Number.isInteger(skip) && skip >= 0 && skip <= 2147483647) {
            find = find.skip(skip);
        }
        res.json(await find);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/api/dashboard/metrics', authRequired(['Admin', 'Manager']), async (req, res) => {
    try {
        const [summary] = await Order.aggregate([
            { $match: { status: 'Completed' } },
            {
                $group: {
                    _id: null,
                    totalRevenue: { $sum: { $ifNull: ['$total', 0] } },
                    completedOrders: { $sum: 1 },
                    averageOrderValue: { $avg: { $ifNull: ['$total', 0] } }
                }
            }
        ]);
        res.set('Cache-Control', 'no-store');
        res.json({
            totalRevenue: Number(summary?.totalRevenue || 0),
            completedOrders: Number(summary?.completedOrders || 0),
            averageOrderValue: Number(summary?.averageOrderValue || 0)
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Place an order. Validates and deducts menu stock atomically per item —
// the whole order is rejected if any item exceeds the available stock.
// Idempotent: a clientOrderId that was already saved returns the existing
// order instead of creating a duplicate (offline-queue retries).
app.post('/api/orders', authRequired(), async (req, res) => {
    try {
        // Return a saved order before resolving item names; a retry may be an
        // older queued payload without IDs, or the menu may have changed.
        const clientOrderId = String(req.body && req.body.clientOrderId || "").trim().slice(0, 100);
        if (clientOrderId) {
            const existing = await Order.findOne({ clientOrderId });
            if (existing) {
                return res.json(existing);
            }
        }
        const payload = await normalizeOrderPayload(req.body);
        if (!Array.isArray(payload.items) || !payload.items.length) {
            return res.status(400).json({ error: 'Order must include at least one item.' });
        }
        // Cashier identity is always taken from the authenticated session.
        // Admin-created orders may retain an explicit cashier attribution.
        if (req.user.role === 'Cashier') {
            payload.cashier = req.user.username;
        } else if (!payload.cashier) {
            payload.cashier = req.user.username;
        }

        // Reserve stock with conditional atomic decrements. A read-then-write
        // check allows two cashiers to both sell the same final unit.
        const quantities = new Map();
        for (const item of payload.items) {
            if (!item.productId) continue;
            quantities.set(item.productId, (quantities.get(item.productId) || 0) + item.quantity);
        }
        const reservations = [];
        const shortages = [];
        let linkedInventoryShortage = false;
        const stockBeforeOrder = new Map();
        const inventoryStockBeforeOrder = new Map();
        const restoreReservations = async () => {
            for (const reservation of reservations.reverse()) {
                if (reservation.kind === 'product') {
                    const restored = await Product.findOneAndUpdate(
                        idMatchFilter(reservation.id),
                        { $inc: { stock: reservation.quantity } },
                        { returnDocument: 'after' }
                    );
                    if (restored && restored.stock > 0) {
                        await Product.updateOne(
                            { $and: [idMatchFilter(reservation.id), { stock: { $gt: 0 } }] },
                            { $set: { status: 'Available' } }
                        );
                    }
                } else {
                    for (const deduction of reservation.batchDeductions || []) {
                        await InventoryBatch.updateOne(
                            { _id: deduction.batchId, itemId: String(reservation.id) },
                            { $inc: { remainingQuantity: deduction.quantity } }
                        );
                    }
                    const item = await InventoryItem.findById(reservation.id);
                    if (item) await refreshInventoryStock(item);
                }
            }
        };

        try {
            for (const [productId, quantity] of quantities) {
                const product = await Product.findOne(idMatchFilter(productId)).select('_id name stock status lowStockThreshold');
                if (!product) {
                    const error = new Error('A selected menu item no longer exists. Refresh the menu and try again.');
                    error.statusCode = 409;
                    throw error;
                }
                stockBeforeOrder.set(String(product._id), Number(product.stock) || 0);
                const name = product.name;
                if (['out of stock', 'sold out'].includes(String(product.status || '').toLowerCase())) {
                    shortages.push({ name, available: Number(product.stock) || 0, requested: quantity });
                    break;
                }

                const supplies = await InventoryItem.find({
                    $or: [{ menuProductIds: product._id }, { menuProductId: product._id }]
                });
                if (!supplies.length) {
                    const reserved = await Product.updateOne(
                        {
                            $and: [
                                idMatchFilter(productId),
                                { stock: { $gte: quantity } },
                                { status: { $nin: ['Out of Stock', 'Sold Out'] } }
                            ]
                        },
                        { $inc: { stock: -quantity } }
                    );
                    if (!reserved.modifiedCount) {
                        const current = await Product.findOne(idMatchFilter(productId)).select('stock');
                        shortages.push({
                            name,
                            available: Number(current && current.stock) || 0,
                            requested: quantity
                        });
                        break;
                    }
                    reservations.push({ kind: 'product', id: product._id, quantity });
                    continue;
                }

                for (const supply of supplies) {
                    const unitsPerSale = Number.isFinite(Number(supply.unitsPerSale))
                        ? Math.max(0, Number(supply.unitsPerSale))
                        : 1;
                    const needed = quantity * unitsPerSale;
                    if (needed <= 0) continue;
                    if (!inventoryStockBeforeOrder.has(String(supply._id))) {
                        inventoryStockBeforeOrder.set(String(supply._id), await inventoryUsableTotal(supply));
                    }
                    await refreshInventoryStock(supply);
                    const available = Math.max(0, Number(supply.stock) || 0);
                    if (available < needed) {
                        linkedInventoryShortage = true;
                        shortages.push({
                            name: `${name} (needs ${supply.productName})`,
                            available,
                            requested: needed
                        });
                        break;
                    }
                    const reserved = await InventoryItem.updateOne(
                        {
                            _id: supply._id,
                            stock: { $gte: needed }
                        },
                        {
                            $inc: { stock: -needed },
                            $set: { lastUsedAt: new Date() }
                        }
                    );
                    if (!reserved.modifiedCount) {
                        linkedInventoryShortage = true;
                        const current = await InventoryItem.findById(supply._id).select('stock');
                        shortages.push({
                            name: `${name} (needs ${supply.productName})`,
                            available: Math.min(available, Number(current && current.stock || 0)),
                            requested: needed
                        });
                        break;
                    }
                    const consumed = await consumeInventoryBatches(supply, needed);
                    if (!consumed) {
                        linkedInventoryShortage = true;
                        await InventoryItem.updateOne(
                            { _id: supply._id },
                            { $inc: { stock: needed } }
                        );
                        shortages.push({
                            name: `${name} (needs ${supply.productName})`,
                            available: 0,
                            requested: needed
                        });
                        break;
                    }
                    reservations.push({
                        kind: 'inventory',
                        id: supply._id,
                        menuProductId: String(product._id),
                        inventoryQuantity: needed,
                        batchDeductions: consumed.deductions
                    });
                }
                if (shortages.length) break;
            }

            if (shortages.length) {
                await restoreReservations();
                reservations.length = 0;
                const affectedProductIds = [...quantities.keys()];
                if (linkedInventoryShortage) {
                    await syncProductsFromInventory(affectedProductIds);
                } else {
                    broadcastMenuStockUpdate(affectedProductIds);
                }
                const detail = shortages
                    .map(s => `• ${s.name} — only ${s.available} left (needed ${s.requested})`)
                    .join('\n');
                return res.status(409).json({ error: `Not enough stock to complete this order:\n${detail}` });
            }
        } catch (err) {
            await restoreReservations();
            throw err;
        }

        // Stock is reserved before the order insert. If an offline retry wins
        // the unique-key race, release this request's reservation.
        payload.stockUsage = reservations
            .filter(reservation => reservation.kind === 'inventory')
            .map(reservation => ({
                inventoryItemId: String(reservation.id),
                menuProductId: reservation.menuProductId || '',
                inventoryQuantity: reservation.inventoryQuantity || 0,
                batchDeductions: reservation.batchDeductions || []
            }));
        let newOrder = new Order(payload);
        try {
            newOrder = await newOrder.save();
        } catch (err) {
            if (payload.clientOrderId && err.code === 11000) {
                await restoreReservations();
                reservations.length = 0;
                const existing = await Order.findOne({ clientOrderId: payload.clientOrderId });
                if (existing) {
                    return res.json(existing);
                }
            } else {
                await restoreReservations();
            }
            throw err;
        }

        // Synchronize menu availability after reserving any linked supplies.
        const linkedProductIds = [...quantities.keys()];
        await syncProductsFromInventory(linkedProductIds);
        notifyInventoryThresholdCrossings(inventoryStockBeforeOrder)
            .catch(err => console.error('Inventory replenishment alert failed after checkout:', err.message));
        for (const productId of linkedProductIds) {
            await Product.updateOne(
                { $and: [idMatchFilter(productId), { stock: { $lte: 0 } }] },
                { $set: { status: "Out of Stock" } }
            );
            notifyReplenishmentThresholdCrossing(productId, stockBeforeOrder.get(String(productId)))
                .catch(err => console.error('Replenishment notification failed:', err.message));
        }

        console.log(`Order persisted: receipt ${payload.receiptId}, id ${newOrder._id}, database ${mongoose.connection.db?.databaseName || 'unknown'}`);

        // 4) Fire-and-forget owner alert when an item drops below its
        //    threshold (deduped to one email per item per day).
        for (const item of payload.items) {
            if (!item.productId) continue;
            const product = await Product.findOne(idMatchFilter(item.productId)).select('name stock lowStockThreshold');
            if (product && Number(product.stock) <= Number(product.lowStockThreshold)) {
                trySendLowStockAlert(product).catch(err => console.error('Low-stock email failed:', err.message));
            }
        }

        res.status(201).json(newOrder);
    } catch (err) { res.status(err.statusCode || 400).json({ error: err.message }); }
});

app.delete('/api/orders/:id', authRequired(['Admin']), async (req, res) => {
    try {
        if (!isValidObjectId(req.params.id)) return res.status(400).json({ error: 'Invalid order id' });

        const order = await Order.findOne(idMatchFilter(req.params.id));
        if (!order) return res.status(404).json({ error: 'Order not found' });

        return res.status(409).json({ error: 'Orders cannot be deleted. Void or refund the order to preserve sales history.' });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// Soft-void an order (Cashier, Manager, or Admin). The order stays in history for
// transparency, is excluded from revenue, and menu stock is restored.
const voidOrderHandler = async (req, res) => {
    try {
        if (!isValidObjectId(req.params.id)) return res.status(400).json({ error: 'Invalid order id' });

        const order = await Order.findOne(idMatchFilter(req.params.id));
        if (!order) return res.status(404).json({ error: 'Order not found' });
        const override = await verifyManagerOverride(req);
        if (override.error) return res.status(override.status).json({ error: override.error });
        if (req.user.role === 'Cashier' && String(order.cashier || '').toLowerCase() !== String(req.user.username || '').toLowerCase()) {
            return res.status(403).json({ error: 'Cashiers can void only their own orders.' });
        }
        if (order.status !== 'Completed') {
            return res.status(409).json({ error: 'Only completed orders can be voided.' });
        }
        const itemProducts = await resolveOrderProducts(order.items || []);
        const voidedAt = new Date();
        const voidReason = String((req.body && req.body.reason) || "").trim().slice(0, 300);
        const voidedOrder = await Order.findOneAndUpdate(
            { $and: [idMatchFilter(order._id), { status: 'Completed' }] },
            { $set: { status: 'Voided', voidedBy: req.user.username || '', voidedAt, voidReason } },
            { returnDocument: 'after' }
        );
        if (!voidedOrder) return res.status(409).json({ error: 'Order was already changed by another request.' });

        // Claim the state transition before restoring stock so concurrent
        // void/refund requests cannot return the same inventory twice.
        const restoredUsageProducts = new Set();
        for (const [index, item] of (voidedOrder.items || []).entries()) {
            const product = itemProducts[index];
            if (!product) continue;
            await Product.updateOne(idMatchFilter(product._id), { $inc: { stock: item.quantity } });
            // Ingredient tracking — voiding returns the linked supplies too.
            const productId = String(product._id);
            const restored = restoredUsageProducts.has(productId)
                ? true
                : await restoreOrderSupplyUsage(voidedOrder, productId);
            if (restored) restoredUsageProducts.add(productId);
            if (!restored) {
                const shifted = await shiftLinkedSuppliesByProductId(product._id, item.quantity, 1);
                await syncProductsFromInventory(shifted.flatMap(supply =>
                    Array.isArray(supply.menuProductIds) ? supply.menuProductIds : [supply.menuProductId]
                ));
            }
        }
        await writeLog('order.void', req.user.username, String(voidedOrder._id),
            `Order #${voidedOrder.receiptId} voided by ${req.user.username}` +
            `${override.authorizer ? ` - Authorized by ${override.authorizer.username}` : ''}` +
            ` (₱${voidedOrder.total.toFixed(2)})${voidReason ? ' — ' + voidReason : ''}`);

        res.json(voidedOrder);
    } catch (err) { res.status(err.statusCode || 500).json({ error: err.message }); }
};
app.patch('/api/orders/:id/void', authRequired(), managerOverrideLimiter, voidOrderHandler);
// Accept POST as well for clients that model state-changing actions uniformly.
app.post('/api/orders/:id/void', authRequired(), managerOverrideLimiter, voidOrderHandler);

// Refund a completed order and return its menu/raw-material stock.
app.post('/api/orders/:id/refund', authRequired(), managerOverrideLimiter, async (req, res) => {
    try {
        if (!isValidObjectId(req.params.id)) return res.status(400).json({ error: 'Invalid order id' });

        const order = await Order.findOne(idMatchFilter(req.params.id));
        if (!order) return res.status(404).json({ error: 'Order not found' });
        const override = await verifyManagerOverride(req);
        if (override.error) return res.status(override.status).json({ error: override.error });
        if (req.user.role === 'Cashier' && String(order.cashier || '').toLowerCase() !== String(req.user.username || '').toLowerCase()) {
            return res.status(403).json({ error: 'Cashiers can refund only their own orders.' });
        }
        if (order.status !== 'Completed') {
            return res.status(409).json({ error: 'Only completed orders can be refunded.' });
        }
        const itemProducts = await resolveOrderProducts(order.items || []);

        const refundedAt = new Date();
        const refundReason = String(req.body && req.body.reason || '').trim().slice(0, 300) || 'Reason not provided';
        const refundedOrder = await Order.findOneAndUpdate(
            { $and: [idMatchFilter(order._id), { status: 'Completed' }] },
            { $set: { status: 'Refunded', refundedBy: req.user.username || '', refundedAt, refundReason } },
            { returnDocument: 'after' }
        );
        if (!refundedOrder) return res.status(409).json({ error: 'Order was already changed by another request.' });

        const restoredUsageProducts = new Set();
        for (const [index, item] of (refundedOrder.items || []).entries()) {
            const product = itemProducts[index];
            if (!product) continue;
            await Product.updateOne(idMatchFilter(product._id), { $inc: { stock: item.quantity } });
            const productId = String(product._id);
            const restored = restoredUsageProducts.has(productId)
                ? true
                : await restoreOrderSupplyUsage(refundedOrder, productId);
            if (restored) restoredUsageProducts.add(productId);
            if (!restored) {
                const shifted = await shiftLinkedSuppliesByProductId(product._id, item.quantity, 1);
                await syncProductsFromInventory(shifted.flatMap(supply =>
                    Array.isArray(supply.menuProductIds) ? supply.menuProductIds : [supply.menuProductId]
                ));
            }
        }
        await writeLog(
            'order.refund',
            req.user.username,
            String(refundedOrder._id),
            `Order #${refundedOrder.receiptId} refunded by ${req.user.username} (₱${refundedOrder.total.toFixed(2)})` +
            `${override.authorizer ? ` - Authorized by ${override.authorizer.username}` : ''} — ${refundReason}`
        );

        res.json(refundedOrder);
    } catch (err) {
        res.status(err.statusCode || 500).json({ error: err.message });
    }
});

// ---------------------- MENU PRODUCT ENDPOINTS (CRUD) ----------------------
app.get('/api/products', authRequired(), async (req, res) => {
    try { res.json(await Product.find({})); } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/api/products/categories', authRequired(), async (req, res) => {
    try { res.json(await Product.distinct('category')); } catch (err) { res.status(500).json({ error: err.message }); }
});

// ---------------------- CATEGORY MANAGEMENT (CRUD) ----------------------
// Categories are managed as reserved names (Category collection) and stay
// linked to the products that use them. Renaming reassigns every product;
// deleting is blocked while products still use the category.

function normalizeCategoryName(raw) {
    return String(raw || "").trim().replace(/\s+/g, " ").slice(0, 40);
}

function categoryExistsFilter(name) {
    return { $regex: `^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, $options: 'i' };
}

app.get('/api/categories', authRequired(['Admin', 'Manager']), async (req, res) => {
    try {
        const reserved = await Category.find({}).sort({ name: 1 }).lean();
        const used = await Product.distinct('category');
        const names = new Set(reserved.map(c => c.name));
        used.forEach(name => { if (name) names.add(name); });
        res.json([...names].sort((a, b) => a.localeCompare(b)));
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/categories', authRequired(['Admin', 'Manager']), async (req, res) => {
    try {
        const name = normalizeCategoryName(req.body && req.body.name);
        if (!name) return res.status(400).json({ error: 'Category name is required.' });
        const clash = await Category.findOne({ name: categoryExistsFilter(name) });
        if (clash) return res.status(409).json({ error: `Category "${name}" already exists.` });
        const productClash = await Product.findOne({ category: categoryExistsFilter(name) }).select('category');
        if (productClash) return res.status(409).json({ error: `Category "${name}" already exists.` });
        await Category.create({ name });
        writeLog('category.create', req.user.username, name, `Created category "${name}"`);
        res.status(201).json({ name });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.put('/api/categories/:name', authRequired(['Admin', 'Manager']), async (req, res) => {
    try {
        const oldName = decodeURIComponent(req.params.name);
        const newName = normalizeCategoryName(req.body && req.body.name);
        if (!newName) return res.status(400).json({ error: 'New category name is required.' });
        if (oldName === newName) {
            return res.json({ name: newName, count: await Product.countDocuments({ category: oldName }) });
        }
        const clash = await Category.findOne({ name: categoryExistsFilter(newName) });
        if (clash && clash.name.toLowerCase() !== oldName.toLowerCase()) {
            return res.status(409).json({ error: `Category "${newName}" already exists.` });
        }
        const productClash = await Product.findOne({ category: categoryExistsFilter(newName) }).select('category');
        if (productClash && productClash.category.toLowerCase() !== oldName.toLowerCase()) {
            return res.status(409).json({ error: `Category "${newName}" already exists.` });
        }
        await Category.updateMany({ name: categoryExistsFilter(oldName) }, { $set: { name: newName } });
        const result = await Product.updateMany({ category: oldName }, { $set: { category: newName } });
        writeLog('category.rename', req.user.username, oldName, `Renamed category "${oldName}" → "${newName}" (${result.modifiedCount} product(s))`);
        res.json({ name: newName, count: result.modifiedCount });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.delete('/api/categories/:name', authRequired(['Admin', 'Manager']), async (req, res) => {
    try {
        const name = decodeURIComponent(req.params.name);
        const inUse = await Product.countDocuments({ category: name });
        if (inUse > 0) {
            return res.status(409).json({ error: `Cannot delete "${name}" — ${inUse} product(s) still use it. Move them to another category first.` });
        }
        await Category.deleteMany({ name });
        writeLog('category.delete', req.user.username, name, `Deleted empty category "${name}"`);
        res.json({ message: `Category "${name}" deleted` });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

async function syncLegacyCategoryReferences(scope) {
    const source = scope === 'Inventory' ? InventoryItem : Product;
    const field = scope === 'Inventory' ? 'category' : 'category';
    const names = await source.distinct(field);
    for (const rawName of names) {
        const name = normalizeCategoryName(rawName);
        if (!name) continue;
        const existing = await Category.findOne({
            scope,
            name: categoryExistsFilter(name)
        }).select('_id');
        if (!existing) await Category.create({ name, scope, status: 'Active' });
    }
}

app.get('/api/reference/categories', authRequired(['Admin', 'Manager']), async (req, res) => {
    try {
        const scope = ['Menu', 'Inventory'].includes(req.query.scope) ? req.query.scope : null;
        const scopes = scope ? [scope] : ['Menu', 'Inventory'];
        for (const currentScope of scopes) await syncLegacyCategoryReferences(currentScope);
        const query = scope ? { scope } : {};
        if (req.query.includeInactive !== 'true') query.status = 'Active';
        const categories = await Category.find(query).sort({ scope: 1, name: 1 }).lean();
        res.json(Array.isArray(categories) ? categories : []);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/api/reference/menu-items', authRequired(['Admin', 'Manager']), async (req, res) => {
    try {
        const items = await Product.find({}).select('name category status').sort({ name: 1 }).lean();
        res.json(Array.isArray(items) ? items : []);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/api/reference/inventory-items', authRequired(['Admin', 'Manager']), async (req, res) => {
    try {
        const items = await InventoryItem.find({}).select('productName category unit status').sort({ productName: 1 }).lean();
        res.json(Array.isArray(items) ? items : []);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/api/reference/units', authRequired(['Admin', 'Manager']), async (req, res) => {
    try {
        const customUnits = await InventoryUnitReference.find({})
            .select('name normalizedName')
            .sort({ name: 1 })
            .lean();
        const standardKeys = new Set(STANDARD_INVENTORY_UNITS.map(unit => unit.toLowerCase()));
        const units = customUnits
            .filter(unit => !standardKeys.has(unit.normalizedName))
            .map(unit => unit.name);
        res.json([...STANDARD_INVENTORY_UNITS, ...units]);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/reference/units', authRequired(['Admin', 'Manager']), async (req, res) => {
    const name = String(req.body && req.body.name || '').trim();
    if (!name || name.length > 32) {
        return res.status(400).json({ error: 'Enter an inventory unit name up to 32 characters long.' });
    }
    const normalizedName = name.toLowerCase();
    if (STANDARD_INVENTORY_UNITS.some(unit => unit.toLowerCase() === normalizedName)) {
        return res.status(409).json({ error: `The inventory unit "${name}" is already available.` });
    }
    try {
        const existing = await InventoryUnitReference.findOne({ normalizedName }).select('_id');
        if (existing) return res.status(409).json({ error: `The inventory unit "${name}" already exists.` });
        const unit = await InventoryUnitReference.create({ name, normalizedName });
        writeLog('reference.unit.create', req.user.username, String(unit._id), `Added inventory unit "${name}"`);
        res.status(201).json(unit);
    } catch (err) {
        if (err.code === 11000) return res.status(409).json({ error: `The inventory unit "${name}" already exists.` });
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/reference/categories', authRequired(['Admin', 'Manager']), async (req, res) => {
    try {
        const name = normalizeCategoryName(req.body && req.body.name);
        const scope = String(req.body && req.body.scope || '');
        if (!name || !['Menu', 'Inventory'].includes(scope)) {
            return res.status(400).json({ error: 'A category name and valid scope (Menu or Inventory) are required.' });
        }
        const clash = await Category.findOne({ scope, name: categoryExistsFilter(name) });
        const source = scope === 'Inventory' ? InventoryItem : Product;
        const usedClash = await source.findOne({ category: categoryExistsFilter(name) }).select('_id');
        if (clash || usedClash) {
            return res.status(409).json({ error: `The ${scope.toLowerCase()} category "${name}" already exists.` });
        }
        const category = await Category.create({ name, scope, status: 'Active' });
        writeLog('category.create', req.user.username, String(category._id), `Created ${scope.toLowerCase()} category "${name}"`);
        res.status(201).json(category);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.put('/api/reference/categories/:id', authRequired(['Admin', 'Manager']), async (req, res) => {
    try {
        if (!isValidObjectId(req.params.id)) return res.status(400).json({ error: 'Invalid category reference id.' });
        const category = await Category.findById(req.params.id);
        if (!category) return res.status(404).json({ error: 'Category reference not found.' });
        const name = req.body && req.body.name !== undefined
            ? normalizeCategoryName(req.body.name)
            : category.name;
        const status = req.body && req.body.status !== undefined ? String(req.body.status) : category.status;
        if (!name || !['Active', 'Inactive'].includes(status)) {
            return res.status(400).json({ error: 'Category name and status are invalid.' });
        }
        const clash = await Category.findOne({
            _id: { $ne: category._id },
            scope: category.scope,
            name: categoryExistsFilter(name)
        });
        if (clash) return res.status(409).json({ error: `The ${category.scope.toLowerCase()} category "${name}" already exists.` });
        if (name !== category.name) {
            const source = category.scope === 'Inventory' ? InventoryItem : Product;
            const oldName = category.name;
            await source.updateMany({ category: oldName }, { $set: { category: name } });
        }
        category.name = name;
        category.status = status;
        await category.save();
        writeLog('category.update', req.user.username, String(category._id), `Updated ${category.scope.toLowerCase()} category "${name}" (${status})`);
        res.json(category);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

async function validateDiscountCategoryIds(scope, categoryIds) {
    const ids = [...new Set((Array.isArray(categoryIds) ? categoryIds : []).map(String))];
    if (scope === 'all_items') return [];
    if (!ids.length || ids.some(id => !isValidObjectId(id))) {
        throw new Error('Choose at least one valid menu category for this discount scope.');
    }
    const count = await Category.countDocuments({ _id: { $in: ids }, scope: 'Menu' });
    if (count !== ids.length) throw new Error('One or more selected menu categories no longer exist.');
    return ids;
}

async function ensureDefaultDiscountReferences() {
    if (await DiscountReference.countDocuments({ status: 'Active' })) return;
    const defaults = [
        {
            discountName: 'Senior Citizen',
            discountType: 'percentage',
            discountValue: 20,
            isVatExempt: true,
            requiresIdAndName: true,
            applicableScope: 'all_items',
            status: 'Active'
        },
        {
            discountName: 'PWD',
            discountType: 'percentage',
            discountValue: 20,
            isVatExempt: true,
            requiresIdAndName: true,
            applicableScope: 'all_items',
            status: 'Active'
        }
    ];
    for (const fallback of defaults) {
        const existing = await DiscountReference.findOne({ discountName: fallback.discountName });
        if (existing) {
            Object.assign(existing, fallback);
            await existing.save();
        } else {
            await DiscountReference.create(fallback);
        }
    }
}

app.get('/api/reference/discounts', authRequired(), async (req, res) => {
    try {
        await ensureDefaultDiscountReferences();
        const query = req.query.includeInactive === 'true' ? {} : { status: 'Active' };
        const result = await DiscountReference.find(query).sort({ discountName: 1 }).lean();
        const discounts = Array.isArray(result) ? result : [];
        const categoryIds = [...new Set(discounts.flatMap(discount => (discount.categoryIds || []).map(String)))];
        const categories = await Category.find({ _id: { $in: categoryIds } }).select('_id name').lean();
        const categoryNames = new Map(categories.map(category => [String(category._id), category.name]));
        res.json(discounts.map(discount => ({
            ...discount,
            categoryNames: (discount.categoryIds || []).map(id => categoryNames.get(String(id))).filter(Boolean)
        })));
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/reference/discounts', authRequired(['Admin']), async (req, res) => {
    try {
        const input = req.body || {};
        const discountName = String(input.discountName || '').trim().replace(/\s+/g, ' ');
        const discountType = String(input.discountType || '');
        const discountValue = Number(input.discountValue);
        const applicableScope = String(input.applicableScope || 'all_items');
        if (!discountName || discountName.length > 80 || !['percentage', 'fixed'].includes(discountType)
            || !Number.isFinite(discountValue) || discountValue <= 0
            || (discountType === 'percentage' && discountValue > 100)
            || typeof input.isVatExempt !== 'boolean'
            || typeof input.requiresIdAndName !== 'boolean'
            || !['all_items', 'specific_categories'].includes(applicableScope)) {
            return res.status(400).json({ error: 'Discount name, type, positive value, policy flags, and scope are required.' });
        }
        const duplicate = await DiscountReference.findOne({ discountName: { $regex: `^${discountName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, $options: 'i' } });
        if (duplicate) return res.status(409).json({ error: `Discount "${discountName}" already exists.` });
        const maxItemsPerId = input.maxItemsPerId === undefined || input.maxItemsPerId === null || input.maxItemsPerId === ''
            ? 1
            : Number(input.maxItemsPerId);
        if (!Number.isInteger(maxItemsPerId) || maxItemsPerId < 1 || maxItemsPerId > 1000) {
            return res.status(400).json({ error: 'Max discounted items per ID must be an integer from 1 to 1000.' });
        }
        const categoryIds = await validateDiscountCategoryIds(applicableScope, input.categoryIds);
        const discount = await DiscountReference.create({
            discountName,
            discountType,
            discountValue,
            isVatExempt: input.isVatExempt,
            requiresIdAndName: input.requiresIdAndName,
            maxItemsPerId,
            applicableScope,
            categoryIds,
            status: 'Active'
        });
        writeLog('discount.create', req.user.username, String(discount._id), `Created discount reference "${discountName}"`);
        res.status(201).json(discount);
    } catch (err) { res.status(400).json({ error: err.message }); }
});

app.put('/api/reference/discounts/:id', authRequired(['Admin']), async (req, res) => {
    try {
        if (!isValidObjectId(req.params.id)) return res.status(400).json({ error: 'Invalid discount reference id.' });
        const discount = await DiscountReference.findById(req.params.id);
        if (!discount) return res.status(404).json({ error: 'Discount reference not found.' });
        const input = req.body || {};
        const discountName = input.discountName === undefined
            ? discount.discountName
            : String(input.discountName || '').trim().replace(/\s+/g, ' ');
        const discountType = input.discountType === undefined ? discount.discountType : String(input.discountType);
        const discountValue = input.discountValue === undefined ? Number(discount.discountValue) : Number(input.discountValue);
        const applicableScope = input.applicableScope === undefined ? discount.applicableScope : String(input.applicableScope);
        const isVatExempt = input.isVatExempt === undefined ? discount.isVatExempt : input.isVatExempt;
        const requiresIdAndName = input.requiresIdAndName === undefined ? discount.requiresIdAndName : input.requiresIdAndName;
        const status = input.status === undefined ? discount.status : String(input.status);
        const maxItemsPerId = input.maxItemsPerId === undefined
            ? (Number(discount.maxItemsPerId) || 1)
            : input.maxItemsPerId === null || input.maxItemsPerId === '' ? 1 : Number(input.maxItemsPerId);
        if (!discountName || discountName.length > 80 || !['percentage', 'fixed'].includes(discountType)
            || !Number.isFinite(discountValue) || discountValue <= 0
            || (discountType === 'percentage' && discountValue > 100)
            || typeof isVatExempt !== 'boolean' || typeof requiresIdAndName !== 'boolean'
            || !['all_items', 'specific_categories'].includes(applicableScope)
            || !['Active', 'Inactive'].includes(status)
            || !Number.isInteger(maxItemsPerId) || maxItemsPerId < 1 || maxItemsPerId > 1000) {
            return res.status(400).json({ error: 'Discount reference fields are invalid.' });
        }
        const duplicate = await DiscountReference.findOne({
            _id: { $ne: discount._id },
            discountName: { $regex: `^${discountName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, $options: 'i' }
        });
        if (duplicate) return res.status(409).json({ error: `Discount "${discountName}" already exists.` });
        const categoryIds = await validateDiscountCategoryIds(applicableScope, input.categoryIds ?? discount.categoryIds);
        Object.assign(discount, {
            discountName,
            discountType,
            discountValue,
            isVatExempt,
            requiresIdAndName,
            maxItemsPerId,
            applicableScope,
            categoryIds,
            status
        });
        await discount.save();
        writeLog('discount.update', req.user.username, String(discount._id), `Updated discount reference "${discountName}" (${status})`);
        res.json(discount);
    } catch (err) { res.status(400).json({ error: err.message }); }
});

app.post('/api/products', authRequired(['Admin', 'Manager']), async (req, res) => {
    try {
        const { name, category, price, status, image, stock, minStock, maxStock, lowStockThreshold, preparationStation } = req.body || {};
        if (!name || !category || !Number.isFinite(Number(price))) {
            return res.status(400).json({ error: 'Product name, category, and a valid price are required.' });
        }
        const hasStatus = typeof status === "string" && String(status).trim().length > 0;
        const stockNum = Number.isFinite(Number(stock)) ? Math.max(0, Number(stock)) : 999;
        const nextMinStock = Number.isFinite(Number(minStock)) ? Math.max(0, Number(minStock)) : 10;
        const nextMaxStock = Number.isFinite(Number(maxStock)) ? Math.max(nextMinStock, Number(maxStock)) : 50;
        const newProduct = new Product({
            name: String(name).trim(),
            category: String(category).trim(),
            price: Number(price),
            status: hasStatus ? status : (stockNum > 0 ? 'Available' : 'Out of Stock'),
            image: image || '',
            stock: stockNum,
            minStock: nextMinStock,
            maxStock: nextMaxStock,
            lowStockThreshold: Number.isFinite(Number(lowStockThreshold)) ? Math.max(0, Number(lowStockThreshold)) : 10,
            preparationStation: inferPreparationStation(preparationStation, category)
        });
        const savedProduct = await newProduct.save();
        writeLog('product.create', req.user.username, String(savedProduct._id),
            `Added product "${savedProduct.name}" — ₱${savedProduct.price.toFixed(2)}, stock ${savedProduct.stock}, threshold ${savedProduct.lowStockThreshold}`);
        res.status(201).json(savedProduct);
    } catch (err) { res.status(400).json({ error: err.message }); }
});

app.put('/api/products/:id', authRequired(['Admin', 'Manager']), async (req, res) => {
    try {
        if (!isValidObjectId(req.params.id)) return res.status(400).json({ error: 'Invalid product id' });
        const update = { ...req.body };
        if (update.price !== undefined) {
            if (!Number.isFinite(Number(update.price))) {
                return res.status(400).json({ error: 'Price must be a valid number.' });
            }
            update.price = Number(update.price);
        }
        if (update.stock !== undefined) {
            if (!Number.isFinite(Number(update.stock))) {
                return res.status(400).json({ error: 'Stock must be a valid number.' });
            }
            update.stock = Math.max(0, Number(update.stock));
        }
        if (update.minStock !== undefined) {
            if (!Number.isFinite(Number(update.minStock))) {
                return res.status(400).json({ error: 'Minimum stock must be a valid number.' });
            }
            update.minStock = Math.max(0, Number(update.minStock));
        }
        if (update.maxStock !== undefined) {
            if (!Number.isFinite(Number(update.maxStock))) {
                return res.status(400).json({ error: 'Maximum stock must be a valid number.' });
            }
            update.maxStock = Math.max(Number(update.minStock ?? 0), Number(update.maxStock));
        }
        if (update.lowStockThreshold !== undefined) {
            if (!Number.isFinite(Number(update.lowStockThreshold))) {
                return res.status(400).json({ error: 'Low stock threshold must be a valid number.' });
            }
            update.lowStockThreshold = Math.max(0, Number(update.lowStockThreshold));
        }
        if (update.preparationStation !== undefined) {
            update.preparationStation = inferPreparationStation(update.preparationStation, update.category || (await Product.findOne(idMatchFilter(req.params.id))?.category) || '');
        }

        const existing = await Product.findOne(idMatchFilter(req.params.id));
        const previousStock = Number(existing?.stock) || 0;
        if (update.stock !== undefined) {
            if (update.stock <= 0) {
                update.status = 'Out of Stock';
            } else if (update.status === undefined) {
                update.status = 'Available';
            }
        }
        const updated = await Product.findOneAndUpdate(idMatchFilter(req.params.id), update, { new: true });
        if (!updated) return res.status(404).json({ error: 'Product not found' });
        if (update.stock !== undefined) {
            notifyReplenishmentThresholdCrossing(updated._id, previousStock)
                .catch(err => console.error('Replenishment notification failed:', err.message));
        }

        if (existing) {
            const bits = [];
            if (update.stock !== undefined) bits.push('stock ' + existing.stock + ' → ' + update.stock);
            if (update.lowStockThreshold !== undefined) bits.push('threshold ' + existing.lowStockThreshold + ' → ' + update.lowStockThreshold);
            if (update.price !== undefined) bits.push('price ₱' + existing.price.toFixed(2) + ' → ₱' + Number(update.price).toFixed(2));
            if (update.status !== undefined && update.status !== existing.status) bits.push('status ' + existing.status + ' → ' + update.status);
            writeLog('product.update', req.user.username, req.params.id,
                'Updated "' + updated.name + '"' + (bits.length ? ' — ' + bits.join(', ') : ''));
        }
        res.json(updated);
    } catch (err) { res.status(400).json({ error: err.message }); }
});

app.delete('/api/products/:id', authRequired(['Admin', 'Manager']), async (req, res) => {
    try {
        if (!isValidObjectId(req.params.id)) return res.status(400).json({ error: 'Invalid product id' });
        const deleted = await Product.findOneAndDelete(idMatchFilter(req.params.id));
        writeLog('product.delete', req.user.username, req.params.id,
            deleted ? `Deleted product "${deleted.name}"` : `Delete attempt on missing product ${req.params.id}`);
        res.json({ message: 'Product successfully scrubbed from database' });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// Restock a menu product — bumps the stock count, revives a sold-out item,
// and leaves an audit trail. Used by the admin menu table and the AI
// insights restock suggestions.
app.post('/api/products/:id/restock', authRequired(['Admin', 'Manager']), async (req, res) => {
    try {
        if (!isValidObjectId(req.params.id)) return res.status(400).json({ error: 'Invalid product id' });
        const quantity = Number(req.body && req.body.quantity);
        if (!Number.isFinite(quantity) || quantity <= 0) {
            return res.status(400).json({ error: 'Restock quantity must be a number above zero.' });
        }
        const reason = String((req.body && req.body.reason) || "").trim().slice(0, 100) || "Manual restock";
        const product = await Product.findOne(idMatchFilter(req.params.id));
        if (!product) return res.status(404).json({ error: 'Product not found' });
        const updated = await Product.findOneAndUpdate(
            idMatchFilter(req.params.id),
            { $inc: { stock: quantity }, status: "Available" },
            { new: true }
        );
        writeLog('product.restock', req.user.username, req.params.id,
            `Restocked "${updated.name}" +${quantity} (${reason}) — now ${updated.stock}`);
        res.json(updated);
    } catch (err) { res.status(400).json({ error: err.message }); }
});

// ---------------------- USER ACCOUNTS MANAGEMENT (CRUD) ----------------------
app.get('/api/users', authRequired(['Admin']), async (req, res) => {
    try {
        const users = await User.find({});
        res.json(users.map(sanitizeUser));
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/users', authRequired(['Admin']), async (req, res) => {
    try {
        const { username, password, role, status } = req.body || {};
        if (!username || !password) {
            return res.status(400).json({ error: 'Username and password are required.' });
        }
        const passwordError = validatePassword(password, username);
        if (passwordError) return res.status(400).json({ error: passwordError });
        if (!['Admin', 'Manager', 'Cashier'].includes(role)) {
            return res.status(400).json({ error: 'Role must be Admin, Manager, or Cashier.' });
        }

        const exists = await User.findOne({ username: String(username).trim().toLowerCase() });
        if (exists) {
            return res.status(409).json({ error: 'Username already exists.' });
        }

        const hashedPassword = await bcrypt.hash(String(password), 10);
        const newUser = new User({
            username: String(username).trim().toLowerCase(),
            password: hashedPassword,
            role,
            status: status || 'Active'
        });
        const saved = await newUser.save();
        writeLog('user.create', req.user.username, String(saved._id), `Created ${role} account "${saved.username}"`);
        res.status(201).json(sanitizeUser(saved));
    } catch (err) { res.status(400).json({ error: err.message }); }
});

app.put('/api/users/:id', authRequired(['Admin']), async (req, res) => {
    try {
        if (!isValidObjectId(req.params.id)) return res.status(400).json({ error: 'Invalid user id' });

        const existing = await User.findOne(idMatchFilter(req.params.id));
        if (!existing) return res.status(404).json({ error: 'User profile not found' });

        const update = { ...req.body };
        if (update.username) update.username = String(update.username).trim().toLowerCase();

        if (update.role && !['Admin', 'Manager', 'Cashier'].includes(update.role)) {
            return res.status(400).json({ error: 'Role must be Admin, Manager, or Cashier.' });
        }

        // Only re-hash when the password actually changed.
        if (update.password && update.password !== existing.password) {
            const passwordError = validatePassword(update.password, update.username || existing.username);
            if (passwordError) return res.status(400).json({ error: passwordError });
            update.password = await bcrypt.hash(String(update.password), 10);
        } else {
            delete update.password;
        }

        const updated = await User.findOneAndUpdate(idMatchFilter(req.params.id), update, { new: true });

        const accessChanged = Boolean(update.password)
            || (Object.prototype.hasOwnProperty.call(update, 'role') && update.role !== existing.role)
            || (Object.prototype.hasOwnProperty.call(update, 'status') && update.status !== existing.status);
        const changes = [];
        for (const field of ['username', 'role', 'status']) {
            if (Object.prototype.hasOwnProperty.call(update, field) && update[field] !== existing[field]) {
                changes.push(`${field} "${existing[field]}" → "${updated[field]}"`);
            }
        }
        if (update.password) changes.push('password changed');
        if (accessChanged) {
            const revoked = await Session.updateMany(
                { userId: updated._id, revoked: false },
                { $set: { revoked: true } }
            );
            writeLog('user.update', req.user.username, String(updated._id),
                `Access changed for "${updated.username}"` +
                (changes.length ? ` — ${changes.join(', ')}` : '') +
                ` — ${revoked.modifiedCount} session(s) revoked`);
        } else {
            writeLog('user.update', req.user.username, String(updated._id),
                `Updated account "${updated.username}"` + (changes.length ? ` — ${changes.join(', ')}` : ''));
        }
        res.json(sanitizeUser(updated));
    } catch (err) { res.status(400).json({ error: err.message }); }
});

app.delete('/api/users/:id', authRequired(['Admin']), async (req, res) => {
    try {
        if (!isValidObjectId(req.params.id)) return res.status(400).json({ error: 'Invalid user id' });
        const target = await User.findOne(idMatchFilter(req.params.id)).select('_id username');
        if (!target) return res.status(404).json({ error: 'User account not found.' });
        const deletingSelf = String(target._id) === String(req.user.id)
            || String(target.username).trim().toLowerCase() === String(req.user.username).trim().toLowerCase();
        if (deletingSelf) {
            return res.status(409).json({ error: 'You cannot delete your own Admin account.' });
        }
        const deleted = await User.findOneAndDelete({
            $and: [
                idMatchFilter(req.params.id),
                { username: target.username }
            ]
        });
        if (deleted) {
            await Session.updateMany(
                { userId: deleted._id, revoked: false },
                { $set: { revoked: true } }
            );
        }
        writeLog('user.delete', req.user.username, req.params.id,
            deleted ? `Deleted account "${deleted.username}"` : `Delete attempt on missing account ${req.params.id}`);
        res.json({ message: 'User account deactivated and erased' });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// ---------------------- INVENTORY SUBSYSTEM ENDPOINTS (CRUD) ----------------------
// Cashiers need the read-only supply ledger to compute menu availability;
// writes remain restricted to admins below.
app.get('/api/inventory', authRequired(), async (req, res) => {
    try {
        const items = await InventoryItem.find({});
        const result = await Promise.all(items.map(async item => {
            const batches = sortInventoryBatches(await InventoryBatch.find({ itemId: String(item._id) }), item);
            const stock = usableQuantityFromBatches(item, batches);
            const itemData = item.toObject();
            return {
                ...itemData,
                stock,
                maxStock: inventoryMaxStock({ ...itemData, stock }),
                status: stock > 0 ? 'Available' : 'Sold Out',
                batches
            };
        }));
        res.json(result);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/inventory', authRequired(['Admin', 'Manager']), async (req, res) => {
    try {
        const input = { ...req.body };
        const purchaseInputError = validateInventoryPurchaseInput(input);
        if (purchaseInputError) return res.status(400).json({ error: purchaseInputError });
        let product = null;
        const firstMenuProductId = Array.isArray(input.menuProductIds)
            ? input.menuProductIds[0]
            : input.menuProductId;
        if (firstMenuProductId && isValidObjectId(firstMenuProductId)) {
            product = await Product.findOne(idMatchFilter(firstMenuProductId));
        }
        const payload = inventoryFromPayload(input, product, {});
        if (!payload.productName || !Number.isFinite(payload.price) || !Number.isFinite(payload.stock)) {
            return res.status(400).json({ error: 'Product name, category, price, and stock are required.' });
        }
        const capacityError = validateInventoryCapacity(payload);
        if (capacityError) return res.status(400).json({ error: capacityError });
        if (input.openingPackageQuantity !== undefined && payload.stock > payload.maxStock) {
            return res.status(400).json({ error: 'Main Inventory Stock (Max) must be at least the converted opening stock.' });
        }
        const expirationDate = input.expirationDate === undefined || input.expirationDate === null || input.expirationDate === ''
            ? null
            : new Date(input.expirationDate);
        const rawUnitCost = input.unitCost;
        const unitCost = rawUnitCost === undefined || rawUnitCost === null || rawUnitCost === ''
            ? payload.price
            : Number(rawUnitCost);
        if (expirationDate && Number.isNaN(expirationDate.getTime())) {
            return res.status(400).json({ error: 'Expiration date is invalid.' });
        }
        if (!Number.isFinite(unitCost) || unitCost < 0) {
            return res.status(400).json({ error: 'Unit cost must be zero or greater.' });
        }
        if (input.status === undefined) {
            payload.status = payload.stock > 0 ? 'Available' : 'Sold Out';
        }
        const saved = await new InventoryItem(payload).save();
        let batch = null;
        if (saved.stock > 0) {
            batch = await createInventoryBatch(saved, {
                quantity: saved.stock,
                unitCost,
                origin: 'Opening Balance',
                purchaseDate: input.purchaseDate || input.dateReceived,
                expirationDate,
                batchNumber: input.batchNumber,
                supplierName: input.supplierName,
                storageLocation: input.storageLocation,
                remarks: 'Opening balance'
            });
        }
        await syncProductsFromInventory(saved.menuProductIds);
        writeLog('inventory.create', req.user.username, String(saved._id),
            `Added inventory "${saved.productName}" × ${saved.stock}` +
            (saved.menuProductId ? ' (linked to menu product)' : ''));
        res.status(201).json({ ...saved.toObject(), maxStock: inventoryMaxStock(saved), batch });
    } catch (err) { res.status(400).json({ error: err.message }); }
});

app.put('/api/inventory/:id', authRequired(['Admin', 'Manager']), async (req, res) => {
    try {
        if (!isValidObjectId(req.params.id)) return res.status(400).json({ error: 'Invalid inventory token id' });
        const existing = await InventoryItem.findOne(idMatchFilter(req.params.id));
        if (!existing) return res.status(404).json({ error: 'Inventory stock line item not found' });
        const input = { ...req.body };
        const purchaseInputError = validateInventoryPurchaseInput(input);
        if (purchaseInputError) return res.status(400).json({ error: purchaseInputError });
        let product = null;
        const firstMenuProductId = Array.isArray(input.menuProductIds)
            ? input.menuProductIds[0]
            : input.menuProductId;
        if (firstMenuProductId && isValidObjectId(firstMenuProductId)) {
            product = await Product.findOne(idMatchFilter(firstMenuProductId));
        }
        const update = inventoryFromPayload(input, product, existing);
        const capacityError = validateInventoryCapacity(update);
        if (capacityError) return res.status(400).json({ error: capacityError });
        // Auto-sync status from stock unless the form chose one explicitly.
        if (input.status === undefined) {
            update.status = update.stock > 0 ? 'Available' : 'Sold Out';
        }
        const affectedProductIds = [
            ...(Array.isArray(existing.menuProductIds) ? existing.menuProductIds : []),
            ...(Array.isArray(update.menuProductIds) ? update.menuProductIds : []),
            existing.menuProductId,
            update.menuProductId
        ];
        if (input.batchId && (input.batchNumber !== undefined || input.purchaseDate !== undefined
            || input.expirationDate !== undefined || input.supplierName !== undefined
            || input.storageLocation !== undefined)) {
            const batchUpdate = {};
            if (input.batchNumber !== undefined) batchUpdate.batchNumber = String(input.batchNumber || '').trim().slice(0, 80);
            if (input.supplierName !== undefined) batchUpdate.supplierName = String(input.supplierName || '').trim().slice(0, 120);
            if (input.storageLocation !== undefined) batchUpdate.storageLocation = String(input.storageLocation || 'Main Storage').trim().slice(0, 100);
            if (input.purchaseDate !== undefined) {
                const received = input.purchaseDate ? new Date(input.purchaseDate) : null;
                if (received && Number.isNaN(received.getTime())) return res.status(400).json({ error: 'Date received is invalid.' });
                batchUpdate.purchaseDate = received;
            }
            if (input.expirationDate !== undefined) {
                const expiry = input.expirationDate ? new Date(input.expirationDate) : null;
                if (expiry && Number.isNaN(expiry.getTime())) return res.status(400).json({ error: 'Expiration date is invalid.' });
                batchUpdate.expirationDate = expiry;
            }
            const batch = await InventoryBatch.findOneAndUpdate(
                { _id: input.batchId, itemId: String(existing._id) },
                { $set: batchUpdate },
                { new: true, runValidators: true }
            );
            if (!batch) return res.status(404).json({ error: 'Inventory batch not found.' });
        }
        const productStockBefore = await snapshotMenuStock(affectedProductIds);
        const inventoryStockBefore = await snapshotInventoryUsableStock([existing]);
        const updated = await InventoryItem.findOneAndUpdate(idMatchFilter(req.params.id), { $set: update }, { new: true });
        if (!updated) return res.status(404).json({ error: 'Inventory item no longer exists.' });
        const trackedStock = await usableInventoryQuantity(existing);
        if (update.stock > trackedStock) {
            await createInventoryBatch(updated, {
                quantity: update.stock - trackedStock,
                unitCost: updated.price,
                origin: 'Adjustment',
                remarks: 'Manual stock adjustment'
            });
        } else if (update.stock < trackedStock) {
            const adjustment = await consumeInventoryBatches(updated, trackedStock - update.stock);
            if (!adjustment) return res.status(400).json({ error: 'Stock adjustment exceeds available unexpired batches.' });
        }
        await refreshInventoryStock(updated);
        await syncProductsFromInventory(affectedProductIds);
        notifySnapshotThresholdCrossings(productStockBefore);
        notifyInventoryThresholdCrossings(inventoryStockBefore)
            .catch(err => console.error('Inventory replenishment alert failed after stock adjustment:', err.message));
        const bits = [];
        if (existing.stock !== updated.stock) bits.push('stock ' + existing.stock + ' → ' + updated.stock);
        if (Number(existing.lowStockThreshold || 0) !== Number(updated.lowStockThreshold || 0)) bits.push('threshold ' + existing.lowStockThreshold + ' → ' + updated.lowStockThreshold);
        if (existing.status !== updated.status) bits.push('status ' + existing.status + ' → ' + updated.status);
        writeLog('inventory.update', req.user.username, String(updated._id),
            `Updated inventory "${updated.productName}"` + (bits.length ? ' — ' + bits.join(', ') : ''));
        res.json(updated);
    } catch (err) { res.status(400).json({ error: err.message }); }
});

app.delete('/api/inventory/:id', authRequired(['Admin', 'Manager']), async (req, res) => {
    try {
        if (!isValidObjectId(req.params.id)) return res.status(400).json({ error: 'Invalid inventory id' });
        const deleted = await InventoryItem.findOneAndDelete(idMatchFilter(req.params.id));
        if (deleted) await InventoryBatch.deleteMany({ itemId: deleted._id });
        writeLog('inventory.delete', req.user.username, req.params.id,
            deleted ? `Deleted inventory "${deleted.productName}"` : `Delete attempt on missing inventory ${req.params.id}`);
        res.json({ message: 'Inventory asset profile cleared from active system records' });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// Restock a standalone supply item — accepts { amount } or { quantity } for
// backward compatibility. Clamps stock to 0 and auto-revives sold-out status.
app.post('/api/inventory/:id/restock', authRequired(['Admin', 'Manager']), async (req, res) => {
    try {
        if (!isValidObjectId(req.params.id)) return res.status(400).json({ error: 'Invalid inventory id' });
        let item = await InventoryItem.findOne(idMatchFilter(req.params.id));
        if (!item) return res.status(404).json({ error: 'Inventory item not found' });
        const body = req.body || {};
        const capacityBefore = inventoryMaxStock(item);
        item.maxStock = capacityBefore;
        const packageQuantitiesProvided = body.goodPackageQuantity !== undefined
            || body.defectivePackageQuantity !== undefined;
        let goodQuantity;
        let defectiveQuantity;
        let unitCost;
        if (packageQuantitiesProvided) {
            const goodPackages = Number(body.goodPackageQuantity || 0);
            const defectivePackages = Number(body.defectivePackageQuantity || 0);
            const purchaseUnitSize = Number(body.purchaseUnitSize);
            const purchasePrice = Number(body.purchasePrice);
            const purchaseUnitName = String(body.purchaseUnitName || '').trim().slice(0, 40);
            if (![goodPackages, defectivePackages].every(value => Number.isInteger(value) && value >= 0 && value <= 999)) {
                return res.status(400).json({ error: 'Package quantities must be whole numbers from 0 to 999.' });
            }
            if (!Number.isFinite(purchaseUnitSize) || purchaseUnitSize <= 0) {
                return res.status(400).json({ error: 'Contents per purchase unit must be greater than zero.' });
            }
            if (!Number.isFinite(purchasePrice) || purchasePrice < 0) {
                return res.status(400).json({ error: 'Price upon purchase must be zero or greater.' });
            }
            if (!purchaseUnitName) {
                return res.status(400).json({ error: 'Purchase unit is required.' });
            }
            goodQuantity = goodPackages * purchaseUnitSize;
            defectiveQuantity = defectivePackages * purchaseUnitSize;
            unitCost = Number((purchasePrice / purchaseUnitSize).toFixed(6));
            item.purchaseUnitName = purchaseUnitName;
            item.purchaseUnitSize = purchaseUnitSize;
            item.price = unitCost;
        } else {
            const legacyAmount = Number(body.amount ?? body.quantity);
            goodQuantity = Number(body.goodQuantity ?? legacyAmount);
            defectiveQuantity = Number(body.defectiveQuantity || 0);
            const rawUnitCost = body.unitCost;
            unitCost = rawUnitCost === undefined || rawUnitCost === null || rawUnitCost === ''
                ? Math.max(0, Number(item.price) || 0)
                : Number(rawUnitCost);
        }
        if (![goodQuantity, defectiveQuantity].every(value => Number.isFinite(value) && value >= 0) || goodQuantity + defectiveQuantity <= 0) {
            return res.status(400).json({ error: 'Enter a good or defective quantity above zero.' });
        }
        if (body.expirationDate && Number.isNaN(new Date(body.expirationDate).getTime())) {
            return res.status(400).json({ error: 'Expiration date is invalid.' });
        }
        if (!Number.isFinite(unitCost) || unitCost < 0) {
            return res.status(400).json({ error: 'Unit cost must be zero or greater.' });
        }
        const remarks = String(body.remarks || body.reason || '').trim().slice(0, 300);
        const receivedDate = body.dateReceived || body.purchaseDate;
        if (receivedDate && Number.isNaN(new Date(receivedDate).getTime())) {
            return res.status(400).json({ error: 'Date received is invalid.' });
        }
        const itemType = ['Perishable', 'Non-Perishable'].includes(body.itemType)
            ? body.itemType
            : item.itemType;
        item.itemType = itemType;
        item.rotationRule = itemType === 'Perishable' ? 'FEFO' : 'FIFO';
        if (body.storageLocation !== undefined) {
            item.storageLocation = String(body.storageLocation || 'Main Storage').trim().slice(0, 100) || 'Main Storage';
        }
        if (body.supplierName !== undefined) {
            item.supplierName = String(body.supplierName || '').trim().slice(0, 120);
        }
        item = await updateInventoryItemFields(item, {
            purchaseUnitName: item.purchaseUnitName,
            purchaseUnitSize: item.purchaseUnitSize,
            price: item.price,
            itemType: item.itemType,
            rotationRule: item.rotationRule,
            storageLocation: item.storageLocation,
            supplierName: item.supplierName
        });
        let batch = null;
        if (goodQuantity > 0) {
            batch = await createInventoryBatch(item, {
                quantity: goodQuantity,
                purchaseDate: receivedDate,
                expirationDate: body.expirationDate,
                unitCost,
                origin: 'Receipt',
                remarks,
                batchNumber: body.batchNumber,
                supplierName: body.supplierName,
                storageLocation: body.storageLocation
            });
        }
        let defective = null;
        if (defectiveQuantity > 0) {
            defective = await InventoryBatch.create({
                itemId: String(item._id),
                classification: 'Defective / Damaged on Delivery',
                batchNumber: String(body.batchNumber || '').trim().slice(0, 80),
                supplierName: String(body.supplierName || item.supplierName || '').trim().slice(0, 120),
                storageLocation: String(body.storageLocation || item.storageLocation || 'Main Storage').trim().slice(0, 100),
                purchaseDate: receivedDate ? new Date(receivedDate) : new Date(),
                expirationDate: body.expirationDate ? new Date(body.expirationDate) : null,
                initialQuantity: defectiveQuantity,
                remainingQuantity: defectiveQuantity,
                unitCost,
                origin: 'Receipt',
                remarks
            });
        }
        const updated = await refreshInventoryStock(item);
        const usableSupply = Number(updated.stock || 0);
        if (usableSupply > capacityBefore) {
            await updateInventoryItemFields(updated, { maxStock: usableSupply });
        }
        const received = goodQuantity + defectiveQuantity;
        writeLog('inventory.receive', req.user.username, req.params.id,
            `Received "${updated.productName}": ${goodQuantity} good, ${defectiveQuantity} defective` +
            (remarks ? ` — ${remarks}` : ''));
        await syncProductsFromInventory([
            ...(Array.isArray(updated.menuProductIds) ? updated.menuProductIds : []),
            updated.menuProductId
        ]);
        res.json({ ...updated.toObject(), batch, defectiveBatch: defective, defective, received });
    } catch (err) { res.status(400).json({ error: err.message }); }
});

app.post('/api/inventory/:id/loss', authRequired(['Admin', 'Manager']), async (req, res) => {
    try {
        if (!isValidObjectId(req.params.id)) return res.status(400).json({ error: 'Invalid inventory id' });
        const item = await InventoryItem.findOne(idMatchFilter(req.params.id));
        if (!item) return res.status(404).json({ error: 'Inventory item not found' });
        const body = req.body || {};
        const quantity = Number(body.quantity);
        const classification = String(body.classification || '').trim();
        const stageDetected = String(body.stageDetected || 'In Storage').trim();
        const allowedClassifications = [
            'Expired',
            'Spoiled / Contaminated',
            'Defective / Damaged on Delivery',
            'Spillage / Preparation Waste'
        ];
        if (!Number.isInteger(quantity) || quantity < 1 || quantity > 999) {
            return res.status(400).json({ error: 'Quantity affected must be a whole number from 1 to 999.' });
        }
        if (!allowedClassifications.includes(classification)) {
            return res.status(400).json({ error: 'Select a valid stock condition.' });
        }
        if (!['Upon Delivery', 'In Storage'].includes(stageDetected)) {
            return res.status(400).json({ error: 'Select when the condition was detected.' });
        }
        if (body.batchId && !isValidObjectId(body.batchId)) {
            return res.status(400).json({ error: 'Invalid batch id.' });
        }
        const selectedBatch = body.batchId
            ? await InventoryBatch.findOne({ _id: body.batchId, itemId: String(item._id) })
            : null;
        if (body.batchId && !selectedBatch) {
            return res.status(404).json({ error: 'Batch not found for this item.' });
        }
        if (classification === 'Expired' && selectedBatch && (!selectedBatch.expirationDate || isBatchUsable(selectedBatch))) {
            return res.status(400).json({ error: 'Select a batch that is past its expiration date.' });
        }
        const linkedProductIds = [
            ...(Array.isArray(item.menuProductIds) ? item.menuProductIds : []),
            item.menuProductId
        ];
        const productStockBefore = await snapshotMenuStock(linkedProductIds);
        const inventoryStockBefore = await snapshotInventoryUsableStock([item]);
        const consumed = await consumeInventoryBatches(item, quantity, {
            batchId: body.batchId,
            expiredOnly: classification === 'Expired' && !body.batchId,
            markUsed: true
        });
        if (!consumed) return res.status(409).json({ error: 'Quantity exceeds the selected batch stock.' });
        const unitCost = Number((consumed.lossValue / quantity).toFixed(2));
        const record = await WasteItem.create({
            productName: item.productName,
            category: item.category,
            cashier: req.user.username,
            quantity,
            price: unitCost,
            totalCost: consumed.lossValue,
            reason: classification,
            note: String(body.remarks || '').trim().slice(0, 300),
            classification,
            stageDetected,
            batchId: String(body.batchId || (consumed.batches[0] && consumed.batches[0]._id) || ''),
            supplierReturn: false,
            date: new Date()
        });
        writeLog('inventory.loss', req.user.username, String(record._id),
            `Adjusted "${item.productName}" -${quantity} (${classification}, ${stageDetected}; loss ₱${consumed.lossValue.toFixed(2)})`);
        await syncProductsFromInventory(linkedProductIds);
        notifySnapshotThresholdCrossings(productStockBefore);
        notifyInventoryThresholdCrossings(inventoryStockBefore)
            .catch(err => console.error('Inventory replenishment alert failed after wastage:', err.message));
        res.status(201).json({ record, item: await InventoryItem.findOne(idMatchFilter(req.params.id)) });
    } catch (err) { res.status(400).json({ error: err.message }); }
});

// ---------------------- FOOD WASTE ENDPOINTS (CRUD) ----------------------
app.get('/api/waste', authRequired(['Admin', 'Manager']), async (req, res) => {
    try {
        const items = await WasteItem.find({ supplierReturn: { $ne: true } }).sort({ _id: -1 });
        res.json(Array.isArray(items) ? items : []);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/waste', authRequired(), async (req, res) => {
    try {
        const input = req.body || {};
        const payload = normalizeWastePayload(input);
        if (!payload.productName || !Number.isInteger(payload.quantity) || payload.quantity < 1 || payload.quantity > 999) {
            return res.status(400).json({ error: 'Product name and a whole-number quantity from 1 to 999 are required.' });
        }
        const override = await verifyManagerOverride(req);
        if (override.error) return res.status(override.status).json({ error: override.error });
        const inventoryItemId = String(input.inventoryItemId || '').trim();
        const menuProductId = String(input.menuProductId || '').trim();
        let inventoryItem = null;
        let product = null;
        let recipeSupplies = [];
        let costUnitPrice = 0;
        let sourceBatch = null;
        if (inventoryItemId) {
            if (!isValidObjectId(inventoryItemId)) return res.status(400).json({ error: 'Invalid inventory item.' });
            inventoryItem = await InventoryItem.findOne(idMatchFilter(inventoryItemId));
            if (!inventoryItem) return res.status(404).json({ error: 'Inventory supply not found.' });
            if (input.batchId) {
                sourceBatch = await InventoryBatch.findOne({ _id: input.batchId, itemId: String(inventoryItem._id) });
                if (!sourceBatch) return res.status(404).json({ error: 'Inventory batch not found.' });
            }
            costUnitPrice = Number(sourceBatch?.unitCost ?? inventoryItem.price) || 0;
            payload.productName = inventoryItem.productName;
            payload.category = inventoryItem.category;
        } else {
            product = menuProductId && isValidObjectId(menuProductId)
                ? await Product.findOne(idMatchFilter(menuProductId))
                : await Product.findOne({ name: payload.productName });
            if (!product) return res.status(404).json({ error: 'Select a current inventory supply or menu product.' });
            payload.productName = product.name;
            payload.category = product.category;
            recipeSupplies = await InventoryItem.find({
                $or: [{ menuProductIds: product._id }, { menuProductId: product._id }]
            });
            costUnitPrice = recipeSupplies.length
                ? recipeSupplies.reduce((sum, supply) =>
                    sum + (Number(supply.price) || 0) * (Number(supply.unitsPerSale) || 0), 0)
                : Number(product.price) || 0;
        }

        payload.price = Number(costUnitPrice.toFixed(2));
        payload.totalCost = Number((payload.quantity * payload.price).toFixed(2));
        payload.inventoryItemId = inventoryItem ? String(inventoryItem._id) : '';
        payload.batchId = sourceBatch ? String(sourceBatch._id) : String(input.batchId || '');
        payload.supplierReturn = false;
        payload.cashier = req.user.username;

        if (inventoryItem) {
            const inventoryStockBefore = await snapshotInventoryUsableStock([inventoryItem]);
            const consumed = await consumeInventoryBatches(inventoryItem, payload.quantity, {
                batchId: sourceBatch ? String(sourceBatch._id) : undefined,
                markUsed: true
            });
            if (!consumed) return res.status(409).json({ error: 'Waste quantity exceeds available supply in the selected batch.' });
            payload.price = Number((consumed.lossValue / payload.quantity).toFixed(2));
            payload.totalCost = Number(consumed.lossValue.toFixed(2));
            payload.batchId = String((consumed.batches[0] && consumed.batches[0]._id) || payload.batchId);
            await syncProductsFromInventory([
                ...(Array.isArray(inventoryItem.menuProductIds) ? inventoryItem.menuProductIds : []),
                inventoryItem.menuProductId
            ]);
            notifyInventoryThresholdCrossings(inventoryStockBefore)
                .catch(err => console.error('Inventory replenishment alert failed after waste submission:', err.message));
        } else if (product) {
            const productStockBefore = await snapshotMenuStock([product._id]);
            const inventoryStockBefore = await snapshotInventoryUsableStock(recipeSupplies);
            await Product.updateOne(idMatchFilter(product._id), { $inc: { stock: -payload.quantity } });
            const shifted = await shiftLinkedSuppliesByProductId(product._id, payload.quantity, -1);
            await syncProductsFromInventory(shifted.flatMap(supply =>
                Array.isArray(supply.menuProductIds) ? supply.menuProductIds : [supply.menuProductId]
            ));
            notifySnapshotThresholdCrossings(productStockBefore);
            notifyInventoryThresholdCrossings(inventoryStockBefore)
                .catch(err => console.error('Inventory replenishment alert failed after menu waste:', err.message));
            await Product.updateMany(
                { _id: product._id, stock: { $lte: 0 } },
                { status: "Out of Stock" }
            );
        }
        const newWaste = new WasteItem(payload);
        const savedWaste = await newWaste.save();
        writeLog('waste.create', req.user.username, String(savedWaste._id),
            `Logged waste "${savedWaste.productName}" × ${savedWaste.quantity} by ${req.user.username}` +
            `${override.authorizer ? ` - Authorized by ${override.authorizer.username}` : ''}` +
            ` (₱${savedWaste.totalCost.toFixed(2)})`);
        res.status(201).json(savedWaste);
    } catch (err) { res.status(400).json({ error: err.message }); }
});

app.delete('/api/waste/:id', authRequired(['Admin']), async (req, res) => {
    try {
        if (!isValidObjectId(req.params.id)) return res.status(400).json({ error: 'Invalid waste id' });
        const deleted = await WasteItem.findOneAndDelete(idMatchFilter(req.params.id));
        writeLog('waste.delete', req.user.username, req.params.id,
            deleted
                ? `Removed waste entry "${deleted.productName}" × ${deleted.quantity} (₱${Number(deleted.totalCost || 0).toFixed(2)})`
                : `DELETE matched nothing (id: ${req.params.id})`);
        if (!deleted) return res.status(404).json({ error: 'Waste entry not found' });
        res.json({ message: 'Waste entry removed' });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// ---------------------- INVENTORY AND CUSTOMER RETURNS ----------------------
app.get('/api/returns', authRequired(['Admin', 'Manager']), async (req, res) => {
    try {
        const records = await ReturnRecord.find({}).sort({ date: -1 }).limit(500).lean();
        res.set('Cache-Control', 'no-store');
        res.json(Array.isArray(records) ? records : []);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/returns/supplier', authRequired(['Admin', 'Manager']), async (req, res) => {
    try {
        const inventoryBatchId = String(req.body?.inventoryBatchId || '');
        const quantity = Number(req.body?.quantity);
        const creditAmount = Number(req.body?.creditAmount || 0);
        const status = String(req.body?.status || 'Pending');
        if (!isValidObjectId(inventoryBatchId) || !Number.isInteger(quantity) || quantity < 1 || quantity > 999
            || !Number.isFinite(creditAmount) || creditAmount < 0) {
            return res.status(400).json({ error: 'Select an eligible batch, a whole-number quantity from 1 to 999, and non-negative credit.' });
        }
        if (!['Pending', 'Returned', 'Credited', 'Rejected'].includes(status)
            || (status === 'Credited' && creditAmount <= 0)) {
            return res.status(400).json({ error: 'Choose a valid supplier return status and enter credit above zero when credited.' });
        }
        const batch = await InventoryBatch.findById(inventoryBatchId);
        if (!batch || Number(batch.remainingQuantity) <= 0) {
            return res.status(404).json({ error: 'Inventory batch is no longer available for return.' });
        }
        const expired = batch.expirationDate && !isBatchUsable(batch);
        if (batch.classification !== 'Defective / Damaged on Delivery' && !expired) {
            return res.status(409).json({ error: 'Only defective or expired batches can be returned to a supplier.' });
        }
        const item = await InventoryItem.findOne(idMatchFilter(batch.itemId));
        if (!item) return res.status(404).json({ error: 'Inventory supply for this batch was not found.' });
        if (quantity > Number(batch.remainingQuantity) + 0.000001) {
            return res.status(409).json({ error: `Only ${Math.max(0, Number(batch.remainingQuantity))} of this batch remains available to return.` });
        }
        const supplierName = String(req.body?.supplierName || batch.supplierName || item.supplierName || '').trim().slice(0, 120);
        if (!supplierName) return res.status(400).json({ error: 'A supplier name is required.' });
        const deducted = await InventoryBatch.findOneAndUpdate(
            { _id: batch._id, remainingQuantity: { $gte: quantity } },
            { $inc: { remainingQuantity: -quantity } },
            { new: true, runValidators: true }
        );
        if (!deducted) return res.status(409).json({ error: 'The available batch quantity changed. Refresh and try again.' });
        await refreshInventoryStock(item);
        const linkedProductIds = [
            ...(Array.isArray(item.menuProductIds) ? item.menuProductIds : []),
            item.menuProductId
        ];
        await syncProductsFromInventory(linkedProductIds);
        let record;
        try {
            record = await ReturnRecord.create({
                type: 'Supplier',
                status,
                supplierName,
                inventoryBatchId: String(batch._id),
                inventoryItemId: String(item._id),
                batchNumber: batch.batchNumber || '',
                productName: item.productName,
                category: item.category,
                quantity,
                reason: String(req.body?.reason || '').trim().slice(0, 300),
                creditAmount, createdBy: req.user.username
            });
        } catch (err) {
            await InventoryBatch.updateOne({ _id: batch._id }, { $inc: { remainingQuantity: quantity } });
            await refreshInventoryStock(item);
            await syncProductsFromInventory(linkedProductIds);
            throw err;
        }
        writeLog('return.supplier.create', req.user.username, String(record._id),
            `Logged supplier return of ${quantity} "${item.productName}" from batch ${batch.batchNumber || batch._id} to ${supplierName}`);
        res.status(201).json(record);
    } catch (err) { res.status(400).json({ error: err.message }); }
});

app.post('/api/returns/customer', authRequired(['Admin', 'Manager']), async (req, res) => {
    try {
        const orderId = String(req.body?.orderId || '');
        const orderItemIndex = Number(req.body?.orderItemIndex);
        const quantity = Number(req.body?.quantity);
        const disposition = String(req.body?.disposition || '');
        const reason = String(req.body?.reason || '').trim().slice(0, 300);
        if (!isValidObjectId(orderId) || !Number.isInteger(orderItemIndex) || orderItemIndex < 0
            || !Number.isFinite(quantity) || quantity <= 0 || !['Restock', 'Wastage'].includes(disposition)) {
            return res.status(400).json({ error: 'Select a completed order item, valid quantity, and Restock or Wastage disposition.' });
        }
        const order = await Order.findOne(idMatchFilter(orderId));
        if (!order) return res.status(404).json({ error: 'Order not found.' });
        if (order.status !== 'Completed') return res.status(409).json({ error: 'Items can only be returned from completed orders.' });
        const orderItem = order.items[orderItemIndex];
        if (!orderItem) return res.status(404).json({ error: 'Order item not found.' });
        const previousReturns = await ReturnRecord.aggregate([
            { $match: { type: 'Customer', orderId, orderItemIndex, status: { $in: ['Restocked', 'Wasted'] } } },
            { $group: { _id: null, quantity: { $sum: '$quantity' } } }
        ]);
        const remaining = Number(orderItem.quantity) - Number(previousReturns[0]?.quantity || 0);
        if (quantity > remaining + 0.000001) {
            return res.status(409).json({ error: `Only ${Math.max(0, remaining)} of this order item remains available to return.` });
        }
        const product = orderItem.productId
            ? await Product.findOne(idMatchFilter(orderItem.productId))
            : await Product.findOne({ name: orderItem.name, category: orderItem.category });
        if (!product) return res.status(409).json({ error: 'The menu item no longer exists, so its return cannot be processed safely.' });
        const supplies = await InventoryItem.find({
            $or: [{ menuProductIds: product._id }, { menuProductId: product._id }]
        });
        const unitCost = supplies.length
            ? supplies.reduce((sum, supply) => sum + (Number(supply.price) || 0) * (Number(supply.unitsPerSale) || 0), 0)
            : Number(product.price) || 0;
        let waste = null;
        if (disposition === 'Restock') {
            if (supplies.length) {
                await shiftLinkedSuppliesByProductId(product._id, quantity, 1);
                await syncProductsFromInventory(supplies.flatMap(supply =>
                    Array.isArray(supply.menuProductIds) ? supply.menuProductIds : [supply.menuProductId]
                ));
            } else {
                await Product.updateOne(idMatchFilter(product._id), {
                    $inc: { stock: quantity }, $set: { status: 'Available' }
                });
            }
        } else {
            waste = await WasteItem.create({
                productName: orderItem.name,
                category: orderItem.category || product.category,
                cashier: req.user.username,
                quantity,
                price: unitCost,
                totalCost: Number((quantity * unitCost).toFixed(2)),
                reason: reason || 'Customer return — opened item',
                note: `Customer return from order ${order.receiptId}`,
                classification: 'Spillage / Preparation Waste',
                stageDetected: 'During Preparation'
            });
        }
        const record = await ReturnRecord.create({
            type: 'Customer',
            status: disposition === 'Restock' ? 'Restocked' : 'Wasted',
            orderId, orderItemIndex, receiptId: order.receiptId,
            menuProductId: String(product._id), productName: orderItem.name,
            category: orderItem.category || product.category,
            quantity, disposition, reason, createdBy: req.user.username
        });
        writeLog('return.customer.create', req.user.username, String(record._id),
            `Recorded customer return of ${quantity} "${orderItem.name}" from order ${order.receiptId} as ${disposition}`);
        res.status(201).json({ record, waste });
    } catch (err) { res.status(400).json({ error: err.message }); }
});

app.put('/api/returns/:id/status', authRequired(['Admin', 'Manager']), async (req, res) => {
    try {
        if (!isValidObjectId(req.params.id)) return res.status(400).json({ error: 'Invalid return record id.' });
        const record = await ReturnRecord.findById(req.params.id);
        if (!record) return res.status(404).json({ error: 'Return record not found.' });
        if (record.type !== 'Supplier') return res.status(400).json({ error: 'Customer return disposition cannot be changed.' });
        const status = String(req.body?.status || '');
        const creditAmount = req.body?.creditAmount === undefined ? Number(record.creditAmount) || 0 : Number(req.body.creditAmount);
        if (!['Pending', 'Returned', 'Credited', 'Rejected'].includes(status)
            || !Number.isFinite(creditAmount) || creditAmount < 0
            || (status === 'Credited' && creditAmount <= 0)) {
            return res.status(400).json({ error: 'Select a valid supplier return status and credit amount.' });
        }
        record.status = status;
        record.creditAmount = creditAmount;
        record.updatedBy = req.user.username;
        record.updatedAt = new Date();
        await record.save();
        writeLog('return.supplier.update', req.user.username, String(record._id),
            `Updated supplier return status to ${status}`);
        res.json(record);
    } catch (err) { res.status(400).json({ error: err.message }); }
});

// ---------------------- AUDIT LOG ENDPOINT ----------------------
app.get('/api/audit', authRequired(['Admin']), async (req, res) => {
    try {
        const filter = {};
        const { from, to, date, limit, action } = req.query;
        const parseBoundary = (value, endOfDay = false) => {
            const raw = String(value || '').trim();
            const dayOnly = /^\d{4}-\d{2}-\d{2}$/.test(raw);
            const dateValue = new Date(dayOnly
                ? `${raw}T${endOfDay ? '23:59:59.999' : '00:00:00'}`
                : raw);
            return Number.isNaN(dateValue.getTime()) ? null : dateValue;
        };
        // ?date=YYYY-MM-DD — single-day shorthand (overrides from/to)
        if (date) {
            const dayStart = parseBoundary(date);
            const dayEnd = parseBoundary(date, true);
            if (dayStart && dayEnd) {
                filter.date = { $gte: dayStart, $lte: dayEnd };
            }
        } else {
            if (from) {
                const fromDate = parseBoundary(from);
                if (fromDate) filter.date = { ...(filter.date || {}), $gte: fromDate };
            }
            if (to) {
                const toDate = parseBoundary(to, true);
                if (toDate) filter.date = { ...(filter.date || {}), $lte: toDate };
            }
        }
        if (action) filter.action = action;
        const max = Math.min(Math.max(Number(limit) || 500, 1), 5000);
        let logsQuery = AuditLog.find(filter).sort(req.query.sort === 'asc' ? { date: 1, _id: 1 } : { date: -1, _id: -1 }).limit(max);
        const skip = parseInt(req.query.skip, 10);
        if (Number.isInteger(skip) && skip >= 0 && skip <= 2147483647) {
            logsQuery = logsQuery.skip(skip);
        }
        const logs = await logsQuery;
        res.json(logs);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// ---------------------- AI INSIGHTS ENDPOINT (ADMIN) ----------------------
// In-house statistical forecasts & alerts — computed from the last 30 days of
// orders/products/inventory/waste. Result is cached for 5 minutes.
const { computeInsights } = require('./ai-insights');
let insightsCache = { data: null, at: 0 };
const INSIGHTS_TTL_MS = 5 * 60 * 1000;

async function getInsights() {
    if (insightsCache.data && Date.now() - insightsCache.at < INSIGHTS_TTL_MS) {
        return insightsCache.data;
    }
    const since = new Date(Date.now() - 30 * 86400000);
    const [orders, products, inventory, waste] = await Promise.all([
        Order.find({ date: { $gte: since } }).lean(),
        Product.find().lean(),
        InventoryItem.find().lean(),
        WasteItem.find({ date: { $gte: since }, supplierReturn: { $ne: true } }).lean()
    ]);
    const data = computeInsights({ orders, products, inventory, waste });
    insightsCache = { data, at: Date.now() };
    return data;
}

app.get('/api/insights', authRequired(['Admin', 'Manager']), async (req, res) => {
    try {
        res.json(await getInsights());
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// ---------------------- OWNER EMAIL ALERTS ----------------------
// Real-time low-stock emails (on order placement) and a daily sales
// summary. Sending uses nodemailer + SMTP env vars (backend/email.js).
const { isEmailConfigured, sendAlertMail } = require('./email');

function manilaDateStr(d = new Date()) {
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

async function getOwnerAlertSettings() {
    let doc = await OwnerAlertSettings.findById('owner-alerts');
    if (!doc) {
        doc = new OwnerAlertSettings({ _id: 'owner-alerts' });
        await doc.save();
    }
    return doc;
}

function escapeHtmlEmail(value) {
    return String(value ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

// Fire-and-forget low-stock email, deduped to one email per item per day.
async function trySendLowStockAlert(product) {
    if (!isEmailConfigured()) return;
    const settings = await getOwnerAlertSettings();
    if (!settings.lowStockEnabled || !settings.recipients.length) return;
    const today = manilaDateStr();
    if (settings.lowStockLastSent.get(product.name) === today) return;

    const stock = Number(product.stock) || 0;
    const threshold = Number(product.lowStockThreshold) || 0;
    const html = `
        <div style="font-family:Arial,sans-serif;max-width:480px;margin:auto">
            <h2 style="color:#8b5e3c">Low Stock Alert</h2>
            <p><strong>${escapeHtmlEmail(product.name)}</strong> is down to
            <strong style="color:#c0392b">${stock}</strong> (threshold ${threshold}).</p>
            <p>Restock soon or it will run out of the menu.</p>
        </div>`;
    const result = await sendAlertMail({
        to: settings.recipients.join(', '),
        subject: `Low stock: ${product.name} (${stock} left)`,
        html
    });
    if (result.ok) {
        settings.lowStockLastSent.set(product.name, today);
        await settings.save();
    }
}

// Builds the daily summary email from today's orders (Manila time).
async function buildDailySummaryEmail() {
    const startOfDay = new Date();
    startOfDay.setHours(0, 0, 0, 0);
    const [orders, products] = await Promise.all([
        Order.find({ date: { $gte: startOfDay } }).lean(),
        Product.find().lean()
    ]);
    const completed = orders.filter(o => o.status !== 'Voided' && o.status !== 'Refunded');
    const total = completed.reduce((sum, o) => sum + (Number(o.total) || 0), 0);
    const paymentSplit = {};
    completed.forEach(o => {
        const key = o.paymentMethod || 'Cash';
        paymentSplit[key] = (paymentSplit[key] || 0) + 1;
    });
    const itemCounts = {};
    completed.forEach(o => (o.items || []).forEach(i => {
        itemCounts[i.name] = (itemCounts[i.name] || 0) + (Number(i.quantity) || 0);
    }));
    const topItems = Object.entries(itemCounts).sort((a, b) => b[1] - a[1]).slice(0, 5);
    const lowStock = products
        .filter(p => Number(p.stock) < Number(p.lowStockThreshold))
        .sort((a, b) => Number(a.stock) - Number(b.stock));

    const rows = (list) => list.length
        ? list.map(([name, qty]) => `<tr><td>${escapeHtmlEmail(name)}</td><td>${qty}</td></tr>`).join('')
        : '<tr><td colspan="2" style="color:#888">No sales today.</td></tr>';
    const lowRows = lowStock.length
        ? lowStock.map(p => `<tr><td>${escapeHtmlEmail(p.name)}</td><td style="color:#c0392b">${Number(p.stock) || 0} / ${Number(p.lowStockThreshold) || 0}</td></tr>`).join('')
        : '<tr><td colspan="2" style="color:#888">All items healthy.</td></tr>';

    return {
        subject: `Daily Sales Summary — ${manilaDateStr()}`,
        html: `
        <div style="font-family:Arial,sans-serif;max-width:520px;margin:auto">
            <h2 style="color:#8b5e3c">☕ Daily Sales Summary</h2>
            <p style="color:#888">${manilaDateStr()} · Season 3 POS</p>
            <table style="width:100%;border-collapse:collapse;font-size:14px">
                <tr><td style="padding:6px 0;color:#666">Orders today</td><td style="text-align:right;font-weight:bold">${completed.length}</td></tr>
                <tr><td style="padding:6px 0;color:#666">Total revenue</td><td style="text-align:right;font-weight:bold">₱${total.toFixed(2)}</td></tr>
                <tr><td style="padding:6px 0;color:#666">Payment split</td><td style="text-align:right">${Object.entries(paymentSplit).map(([k, v]) => `${escapeHtmlEmail(k)}: ${v}`).join(' · ')}</td></tr>
            </table>
            <h3 style="color:#8b5e3c;margin-top:20px">Top items</h3>
            <table style="width:100%;border-collapse:collapse;font-size:14px">
                <tr style="border-bottom:1px solid #eee"><th align="left">Item</th><th align="right">Qty</th></tr>
                ${rows(topItems)}
            </table>
            <h3 style="color:#8b5e3c;margin-top:20px">Low stock</h3>
            <table style="width:100%;border-collapse:collapse;font-size:14px">
                <tr style="border-bottom:1px solid #eee"><th align="left">Item</th><th align="right">Stock / Threshold</th></tr>
                ${lowRows}
            </table>
        </div>`
    };
}

// One daily email per day; safe to call repeatedly (idempotent). Runs the
// catch-up at startup too, so a sleeping Render instance still delivers.
async function trySendDailySummary() {
    if (!isEmailConfigured()) return;
    const settings = await getOwnerAlertSettings();
    if (!settings.dailySummaryEnabled || !settings.recipients.length) return;
    const today = manilaDateStr();
    if (settings.lastDailySentDate === today) return;

    const email = await buildDailySummaryEmail();
    const result = await sendAlertMail({ to: settings.recipients.join(', '), ...email });
    if (result.ok) {
        settings.lastDailySentDate = today;
        await settings.save();
    }
}

app.get('/api/settings/owner-alerts', authRequired(['Admin']), async (req, res) => {
    try {
        const s = await getOwnerAlertSettings();
        res.json({
            recipients: s.recipients,
            lowStockEnabled: s.lowStockEnabled,
            dailySummaryEnabled: s.dailySummaryEnabled,
            dailySummaryHour: s.dailySummaryHour,
            smtpConfigured: isEmailConfigured()
        });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/api/settings/sales-target', authRequired(['Admin']), async (req, res) => {
    try {
        const settings = await getOwnerAlertSettings();
        res.json({ dailySalesTarget: Number(settings.dailySalesTarget) || 0 });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.put('/api/settings/sales-target', authRequired(['Admin']), async (req, res) => {
    try {
        const target = Number(req.body?.dailySalesTarget);
        if (!Number.isFinite(target) || target < 0 || target > 1000000000) {
            return res.status(400).json({ error: 'Daily sales target must be between 0 and 1,000,000,000.' });
        }
        const settings = await getOwnerAlertSettings();
        settings.dailySalesTarget = target;
        await settings.save();
        res.json({ dailySalesTarget: settings.dailySalesTarget });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

function isValidDateStamp(value) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(value || ''))) return false;
    const date = new Date(`${value}T00:00:00.000Z`);
    return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function manilaDateStamp(date) {
    const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Manila',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
    }).formatToParts(date);
    const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
    return `${values.year}-${values.month}-${values.day}`;
}

function manilaDayStart(dateStamp) {
    return new Date(`${dateStamp}T00:00:00.000+08:00`);
}

app.get('/api/sales-targets', authRequired(['Admin', 'Manager']), async (req, res) => {
    try {
        const targetDate = String(req.query.date || '');
        if (!isValidDateStamp(targetDate)) return res.status(400).json({ error: 'Date must use YYYY-MM-DD format.' });
        const target = await SalesTarget.findOne({ targetDate }).lean();
        res.json(target || { targetDate, targetAmount: null });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.put('/api/sales-targets', authRequired(['Admin']), async (req, res) => {
    try {
        const targetDate = String(req.body && req.body.targetDate || '');
        const targetAmount = Number(req.body && req.body.targetAmount);
        if (!isValidDateStamp(targetDate)) return res.status(400).json({ error: 'Target date must use YYYY-MM-DD format.' });
        if (!Number.isFinite(targetAmount) || targetAmount <= 0 || targetAmount > 1000000000) {
            return res.status(400).json({ error: 'Target amount must be greater than zero and at most 1,000,000,000.' });
        }
        const target = await SalesTarget.findOneAndUpdate(
            { targetDate },
            { $set: { targetAmount, setBy: req.user.username, updatedAt: new Date() } },
            { upsert: true, new: true, runValidators: true, setDefaultsOnInsert: true }
        );
        writeLog('sales-target.update', req.user.username, targetDate, `Set sales target for ${targetDate} to ₱${targetAmount.toFixed(2)}`);
        res.json(target);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/api/sales-report', authRequired(['Admin', 'Manager']), async (req, res) => {
    try {
        const today = manilaDateStamp(new Date());
        const from = String(req.query.from || `${today.slice(0, 8)}01`);
        const to = String(req.query.to || today);
        if (!isValidDateStamp(from) || !isValidDateStamp(to) || from > to) {
            return res.status(400).json({ error: 'Report dates must be valid YYYY-MM-DD dates with start on or before end.' });
        }
        const fromDate = manilaDayStart(from);
        const throughDate = new Date(manilaDayStart(to).getTime() + 86400000);
        if (throughDate.getTime() - fromDate.getTime() > 366 * 86400000) {
            return res.status(400).json({ error: 'Sales reports are limited to 366 days at a time.' });
        }
        const [orders, waste, targets, receipts] = await Promise.all([
            Order.find({ date: { $gte: fromDate, $lt: throughDate } }).select('date total status stockUsage').lean(),
            WasteItem.find({ date: { $gte: fromDate, $lt: throughDate }, supplierReturn: { $ne: true } }).select('date totalCost').lean(),
            SalesTarget.find({ targetDate: { $gte: from, $lte: to } }).select('targetDate targetAmount').lean(),
            InventoryBatch.find({
                origin: 'Receipt',
                purchaseDate: { $gte: fromDate, $lt: throughDate }
            }).select('purchaseDate initialQuantity unitCost').lean()
        ]);
        const legacyBatchIds = [...new Set(orders
            .flatMap(order => (order.stockUsage || []).flatMap(usage => usage.batchDeductions || []))
            .filter(deduction => deduction.unitCost === undefined || deduction.unitCost === null)
            .map(deduction => String(deduction.batchId || ''))
            .filter(id => isValidObjectId(id)))];
        const legacyBatches = legacyBatchIds.length
            ? await InventoryBatch.find({ _id: { $in: legacyBatchIds } }).select('_id unitCost').lean()
            : [];
        const unitCostByBatchId = new Map(legacyBatches.map(batch => [String(batch._id), Number(batch.unitCost) || 0]));
        const targetByDate = new Map(targets.map(target => [target.targetDate, Number(target.targetAmount) || 0]));
        const orderTotalsByDate = new Map();
        const orderCogsByDate = new Map();
        const uncostedOrdersByDate = new Map();
        for (const order of orders) {
            const date = manilaDateStamp(order.date);
            const totals = orderTotalsByDate.get(date) || { grossSales: 0, voidsAndRefunds: 0 };
            const amount = Number(order.total) || 0;
            totals.grossSales += amount;
            if (order.status === 'Voided' || order.status === 'Refunded') totals.voidsAndRefunds += amount;
            orderTotalsByDate.set(date, totals);

            if (order.status !== 'Completed') continue;
            let orderCogs = 0;
            let deductionCount = 0;
            let hasCompleteCostData = true;
            for (const usage of order.stockUsage || []) {
                for (const deduction of usage.batchDeductions || []) {
                    deductionCount += 1;
                    const snapshotCost = deduction.unitCost;
                    const unitCost = snapshotCost === undefined || snapshotCost === null
                        ? unitCostByBatchId.get(String(deduction.batchId || ''))
                        : Number(snapshotCost);
                    if (!Number.isFinite(unitCost)) {
                        hasCompleteCostData = false;
                        continue;
                    }
                    orderCogs += (Number(deduction.quantity) || 0) * unitCost;
                }
            }
            if (!deductionCount) hasCompleteCostData = false;
            orderCogsByDate.set(date, (orderCogsByDate.get(date) || 0) + orderCogs);
            if (!hasCompleteCostData) {
                uncostedOrdersByDate.set(date, (uncostedOrdersByDate.get(date) || 0) + 1);
            }
        }
        const wasteByDate = new Map();
        for (const entry of waste) {
            const date = manilaDateStamp(entry.date);
            wasteByDate.set(date, (wasteByDate.get(date) || 0) + (Number(entry.totalCost) || 0));
        }
        const purchasesByDate = new Map();
        for (const receipt of receipts) {
            const date = manilaDateStamp(receipt.purchaseDate);
            const purchaseCost = (Number(receipt.initialQuantity) || 0) * (Number(receipt.unitCost) || 0);
            purchasesByDate.set(date, (purchasesByDate.get(date) || 0) + purchaseCost);
        }
        const rows = [];
        for (let cursor = fromDate; cursor < throughDate; cursor = new Date(cursor.getTime() + 86400000)) {
            const date = manilaDateStamp(cursor);
            const dailyOrders = orderTotalsByDate.get(date) || { grossSales: 0, voidsAndRefunds: 0 };
            const grossSales = dailyOrders.grossSales;
            const voidsAndRefunds = dailyOrders.voidsAndRefunds;
            const orderCogs = orderCogsByDate.get(date) || 0;
            const wastedFoodCost = wasteByDate.get(date) || 0;
            const totalExpenses = orderCogs + wastedFoodCost;
            const inventoryPurchases = purchasesByDate.get(date) || 0;
            const targetSales = targetByDate.get(date) || 0;
            const netSales = grossSales - voidsAndRefunds;
            rows.push({
                date,
                targetSales,
                grossSales: Number(grossSales.toFixed(2)),
                voidsAndRefunds: Number(voidsAndRefunds.toFixed(2)),
                netSales: Number(netSales.toFixed(2)),
                orderCogs: Number(orderCogs.toFixed(2)),
                wastedFoodCost: Number(wastedFoodCost.toFixed(2)),
                totalExpenses: Number(totalExpenses.toFixed(2)),
                inventoryPurchases: Number(inventoryPurchases.toFixed(2)),
                uncostedCompletedOrders: uncostedOrdersByDate.get(date) || 0,
                variance: Number((netSales - targetSales).toFixed(2)),
                achievementPercent: targetSales > 0 ? Number((netSales / targetSales * 100).toFixed(2)) : null
            });
        }
        res.set('Cache-Control', 'no-store');
        res.json(rows);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/api/settings/tax-discounts', authRequired(), async (req, res) => {
    try {
        const settings = await TaxDiscountSettings.findById('tax-discount-policy').lean()
            || { _id: 'tax-discount-policy', vatRate: 12, pricesVatInclusive: true, maxEligibleItemsPerId: 1 };
        res.json(settings);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.put('/api/settings/tax-discounts', authRequired(['Admin']), async (req, res) => {
    try {
        const input = req.body || {};
        const vatRate = Number(input.vatRate);
        const maxEligibleItemsPerId = Number(input.maxEligibleItemsPerId);
        if (!Number.isFinite(vatRate) || vatRate < 0 || vatRate > 100
            || typeof input.pricesVatInclusive !== 'boolean'
            || !Number.isInteger(maxEligibleItemsPerId) || maxEligibleItemsPerId < 1 || maxEligibleItemsPerId > 1000) {
            return res.status(400).json({ error: 'VAT rate, VAT-inclusive setting, or max eligible items per ID is invalid.' });
        }
        const settings = await TaxDiscountSettings.findByIdAndUpdate(
            'tax-discount-policy',
            { $set: { vatRate, pricesVatInclusive: input.pricesVatInclusive, maxEligibleItemsPerId } },
            { upsert: true, new: true, runValidators: true, setDefaultsOnInsert: true }
        );
        writeLog('tax-discount-policy.update', req.user.username, 'tax-discount-policy', 'Updated VAT and discount policy settings');
        res.json(settings);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
app.put('/api/settings/owner-alerts', authRequired(['Admin']), async (req, res) => {
    try {
        const { recipients, lowStockEnabled, dailySummaryEnabled, dailySummaryHour } = req.body || {};
        if (!Array.isArray(recipients) || !recipients.length) {
            return res.status(400).json({ error: 'Add at least one recipient email address.' });
        }
        if (recipients.length > 5) {
            return res.status(400).json({ error: 'Maximum of 5 recipient emails.' });
        }
        const cleaned = recipients.map(e => String(e).trim()).filter(Boolean);
        if (cleaned.some(e => !EMAIL_RE.test(e))) {
            return res.status(400).json({ error: 'One or more recipient emails are invalid.' });
        }
        const hour = dailySummaryHour === undefined ? 20 : Number(dailySummaryHour);
        if (!Number.isInteger(hour) || hour < 0 || hour > 23) {
            return res.status(400).json({ error: 'Daily summary hour must be an integer from 0 to 23.' });
        }
        const s = await getOwnerAlertSettings();
        s.recipients = [...new Set(cleaned)];
        s.lowStockEnabled = lowStockEnabled === undefined ? true : Boolean(lowStockEnabled);
        s.dailySummaryEnabled = dailySummaryEnabled === undefined ? true : Boolean(dailySummaryEnabled);
        s.dailySummaryHour = hour;
        await s.save();
        res.json({
            recipients: s.recipients,
            lowStockEnabled: s.lowStockEnabled,
            dailySummaryEnabled: s.dailySummaryEnabled,
            dailySummaryHour: s.dailySummaryHour,
            smtpConfigured: isEmailConfigured()
        });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

const testEmailLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 5,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many test emails. Try again in a minute.' }
});
app.post('/api/settings/owner-alerts/test', testEmailLimiter, authRequired(['Admin']), async (req, res) => {
    try {
        const s = await getOwnerAlertSettings();
        if (!s.recipients.length) {
            return res.status(400).json({ error: 'Save a recipient email first.' });
        }
        if (!isEmailConfigured()) {
            return res.status(400).json({ error: 'Email sending is not configured. Add SMTP_HOST/SMTP_USER/SMTP_PASS (or RESEND_API_KEY + EMAIL_FROM) to the server environment.' });
        }
        const summary = await buildDailySummaryEmail();
        const result = await sendAlertMail({
            to: s.recipients[0],
            subject: `[TEST] ${summary.subject}`,
            html: `<p style="font-family:Arial,sans-serif;color:#888">Test preview generated on demand. This does not send or change the scheduled daily summary.</p>${summary.html}`
        });
        if (result.ok) return res.json({ ok: true });
        res.status(502).json({ error: `Email failed: ${result.error}` });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// ---------------------- SEED DEFAULT ADMIN ----------------------
// Creates a default admin account on first boot when no users exist.
// Override credentials with SEED_ADMIN_USERNAME / SEED_ADMIN_PASSWORD in .env
async function seedDefaultAdmin() {
    try {
        const count = await User.countDocuments();
        if (count === 0) {
            const username = (process.env.SEED_ADMIN_USERNAME || 'admin').trim().toLowerCase();
            const password = String(process.env.SEED_ADMIN_PASSWORD || '');
            if (!password) {
                throw new Error('SEED_ADMIN_PASSWORD is required before creating the first Admin account.');
            }
            const passwordError = validatePassword(password, username);
            if (passwordError) throw new Error(`SEED_ADMIN_PASSWORD is invalid: ${passwordError}`);
            if (IS_PRODUCTION_CONFIG && Array.from(password).length < 16) {
                throw new Error('SEED_ADMIN_PASSWORD must be at least 16 characters in production.');
            }
            const hashed = await bcrypt.hash(password, 10);
            await User.create({ username, password: hashed, role: 'Admin', status: 'Active' });
            console.log(`Seeded default Admin account - username: "${username}".`);
        }
    } catch (err) {
        console.error('Default admin seeding failed:', err.message);
        process.exit(1);
    }
}

// ---------------------- 404 & ERROR HANDLERS ----------------------
app.use((req, res) => {
    res.status(404).json({ error: 'Endpoint not found.' });
});

app.use((err, req, res, next) => {
    // Body-parser caps payloads with a typed error — answer 413, not 500.
    if (err.type === 'entity.too.large' || err.status === 413) {
        return res.status(413).json({ error: 'Request body too large.' });
    }
    console.error('Unhandled server error:', err);
    res.status(500).json({ error: 'Internal server error.' });
});

// Initialise Service Execution Host Thread Loop
// Guarded so tests can import the app without binding a port.
if (require.main === module) {
    const PORT = process.env.PORT || 3000;
    app.listen(PORT, () => {
        console.log(`Master Back-End Live and Running Cleanly on Port ${PORT}`);
        checkRenderStatus();
        // Owner-alert daily summary: immediate catch-up (covers a sleeping
        // free-tier instance) + a 60s tick that fires when the hour hits.
        trySendDailySummary().catch(() => { });
        setInterval(() => { trySendDailySummary().catch(() => { }); }, 60000);
    });
}

// Quick smoke check of the production deployment — non-blocking, never crashes.
function checkRenderStatus() {
    const renderUrl = process.env.RENDER_URL || "https://season3-pos.onrender.com";
    const started = Date.now();
    fetch(`${renderUrl}/api/health`, { signal: AbortSignal.timeout(10000) })
        .then(res => {
            console.log(`[Render] POS link ${renderUrl} is ${res.ok ? "ONLINE" : "OFFLINE"} (HTTP ${res.status}, ${Date.now() - started}ms)`);
        })
        .catch(err => {
            console.log(`[Render] POS link ${renderUrl} is OFFLINE (${err.code || "timeout"}) - free tier may be waking (30-60s)`);
        });
}

inventoryStartupPromise = mongoose.connection.asPromise()
    .then(migrateLegacyInventoryData)
    .then(async () => {
        await seedDefaultAdmin();
        cleanupLegacyOrderFields();
        console.log('Startup inventory migration, cleanup + admin seeding check complete.');
    });
inventoryStartupPromise.catch(err => console.error('[Startup] Inventory migration failed:', err.message));

module.exports = app;
// Test hooks — expose the alert pipeline so jest can drive it with a fake
// mailer and a memory DB (see tests/owner-alerts.test.js).
app._ownerAlerts = { trySendDailySummary, trySendLowStockAlert, getOwnerAlertSettings, buildDailySummaryEmail };
app._inventory = { migrateLegacyInventoryData, migrateLegacyKitchenStock };
