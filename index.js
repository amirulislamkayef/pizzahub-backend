import express from 'express';
import cors from 'cors';
import multer from 'multer';
import { MongoClient, ObjectId } from 'mongodb';
import 'dotenv/config';


let mongoClient;
let connectPromise;
function getMongoClient() {
  if (!mongoClient) {
    mongoClient = new MongoClient(process.env.MONGODB_URI, { maxPoolSize: 10, minPoolSize: 0, serverSelectionTimeoutMS: 10000 });
  }
  if (!connectPromise) {
    connectPromise = mongoClient.connect().catch((err) => { connectPromise = null; throw err; });
  }
  return connectPromise;
}
async function getDb() {
  await getMongoClient();
  return mongoClient.db(process.env.MONGODB_DB || 'pizzahub');
}
async function initIndexes(db) {
  await Promise.all([
    db.collection('payments').createIndex({ stripeSessionId: 1 }, { unique: true }),
    db.collection('payments').createIndex({ userId: 1, createdAt: -1 }),
    db.collection('products').createIndex({ status: 1, category: 1, createdAt: -1 }),
    db.collection('products').createIndex({ vendorId: 1, createdAt: -1 }),
    db.collection('orders').createIndex({ customerId: 1, createdAt: -1 }),
    db.collection('orders').createIndex({ vendorId: 1, createdAt: -1 }),
    db.collection('orders').createIndex({ status: 1, createdAt: -1 }),
    db.collection('user').createIndex({ role: 1 }),
    db.collection('user').createIndex({ premium: 1 }),
  ]);
}

const app = express();
const port = process.env.PORT || 5000;
const CLIENT_URL = (process.env.CLIENT_URL || 'http://localhost:3000').replace(/\/$/, '');

app.use(cors({
  origin: [CLIENT_URL, 'http://localhost:3000'],
  credentials: true,
}));
app.use(express.json({ limit: '1mb' }));

// ---------- helpers ----------
const fail = (res, status, message) => res.status(status).json({ success: false, message });
const ok = (res, data, status = 200) => res.status(status).json({ success: true, data });


function sessionTokenFromCookie(req) {
  const header = req.headers.cookie || '';
  for (const part of header.split(';')) {
    const [rawName, ...rest] = part.split('=');
    const name = rawName.trim();
    if (name.endsWith('session_token') || name === 'better-auth-session_token') {
      const value = decodeURIComponent(rest.join('=').trim());
      return value.split('.')[0] || null; // cookie value is "<token>.<signature>"
    }
  }
  return null;
}
async function getSessionUser(req) {
  const token = sessionTokenFromCookie(req);
  if (!token) return null;
  const db = await getDb();
  const sess = await db.collection('session').findOne({ token });
  if (!sess || (sess.expiresAt && new Date(sess.expiresAt) < new Date())) return null;
  const fresh = await findUserByAnyId(db, sess.userId);
  return fresh ? toPublicUser(fresh) : null;
}
function toPublicUser(u) {
  return {
    id: String(u._id || u.id),
    name: u.name, email: u.email, image: u.image || null,
    role: u.role || 'customer', premium: u.premium === true,
    emailVerified: u.emailVerified, createdAt: u.createdAt, updatedAt: u.updatedAt,
  };
}
async function findUserByAnyId(db, id) {
  if (!id) return null;
  const col = db.collection('user');
  let doc = null;
  try { if (ObjectId.isValid(String(id))) doc = await col.findOne({ _id: new ObjectId(String(id)) }); } catch {}
  if (!doc) doc = await col.findOne({ _id: String(id) });
  if (!doc) doc = await col.findOne({ id: String(id) });
  return doc;
}
const requireAuth = async (req, res, next) => {
  try {
    req.user = await getSessionUser(req);
    if (!req.user) return fail(res, 401, 'Authentication required');
    next();
  } catch (e) { console.error(e); return fail(res, 401, 'Invalid or expired session'); }
};
const requireRole = (...roles) => (req, res, next) => {
  if (!roles.includes(req.user?.role)) return fail(res, 403, 'You do not have permission to perform this action');
  next();
};
const oid = (v) => { try { return ObjectId.isValid(String(v)) ? new ObjectId(String(v)) : String(v); } catch { return String(v); } };
const num = (v, d) => { const n = Number(v); return Number.isFinite(n) ? n : d; };
const CATEGORIES = ['Pizza', 'Pizza'];

async function paginate(res, docsPromise) { return docsPromise; }

// ---------- health / me ----------
app.get('/', (req, res) => res.send('Hello from PizzaHub API'));
app.get('/api/health', async (req, res) => ok(res, { status: 'ok', time: new Date().toISOString() }));
app.get('/api/me', requireAuth, (req, res) => ok(res, req.user));
app.get('/api/users/me', requireAuth, (req, res) => ok(res, req.user));

// ---------- ImgBB upload (key server-side only) ----------
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (['image/jpeg', 'image/png', 'image/webp', 'image/gif'].includes(file.mimetype)) cb(null, true);
    else cb(new Error('Only JPEG, PNG, WebP or GIF images are allowed'));
  },
});
// Public (used by the signup form before an account exists) but strictly
// validated: image MIME types only, 5 MB max, ImgBB key stays server-side.
app.post('/api/upload/image', upload.single('image'), async (req, res) => {
  try {
    if (!req.file) return fail(res, 400, 'No image file provided');
    if (!process.env.IMGBB_API_KEY) return fail(res, 500, 'Image upload is not configured on the server');
    const form = new FormData();
    form.append('image', new Blob([req.file.buffer], { type: req.file.mimetype }), req.file.originalname || 'image');
    const r = await fetch(`https://api.imgbb.com/1/upload?key=${process.env.IMGBB_API_KEY}`, { method: 'POST', body: form });
    const json = await r.json().catch(() => null);
    if (!r.ok || !json?.success) return fail(res, 502, json?.error?.message || 'ImgBB upload failed');
    return ok(res, { url: json.data.url, displayUrl: json.data.display_url, deleteUrl: json.data.delete_url }, 201);
  } catch (e) { return fail(res, 400, e.message || 'Image upload failed'); }
});

// ---------- Products ----------
app.get('/api/public/products', async (req, res) => {
  try {
    const db = await getDb();
    const { search = '', category = '', minPrice = '', maxPrice = '', sort = 'newest', page = 1, limit = 12 } = req.query;
    const filter = { status: 'approved' };
    if (CATEGORIES.includes(category)) filter.category = category;
    if (search) filter.$or = [{ name: new RegExp(search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i') }];
    if (minPrice !== '' || maxPrice !== '') {
      filter.price = {};
      if (minPrice !== '') filter.price.$gte = num(minPrice, 0);
      if (maxPrice !== '') filter.price.$lte = num(maxPrice, Number.MAX_SAFE_INTEGER);
    }
    const sortMap = { newest: { createdAt: -1 }, 'price-asc': { price: 1 }, 'price-desc': { price: -1 } };
    const lim = Math.min(50, Math.max(1, parseInt(limit) || 12));
    const pg = Math.max(1, parseInt(page) || 1);
    const [items, total] = await Promise.all([
      db.collection('products').find(filter).sort(sortMap[sort] || sortMap.newest).skip((pg - 1) * lim).limit(lim).toArray(),
      db.collection('products').countDocuments(filter),
    ]);
    return ok(res, { items, total, page: pg, limit: lim, totalPages: Math.ceil(total / lim) });
  } catch (e) { console.error(e); return fail(res, 500, 'Failed to load products'); }
});

app.get('/api/public/products/:id', async (req, res) => {
  const db = await getDb();
  const p = await db.collection('products').findOne({ _id: oid(req.params.id), status: 'approved' });
  if (!p) return fail(res, 404, 'Product not found');
  return ok(res, p);
});

const cleanProduct = (b = {}) => ({
  name: String(b.name || '').trim(),
  description: String(b.description || '').trim(),
  price: num(b.price, NaN),
  category: CATEGORIES.includes(b.category) ? b.category : 'Pizza',
  image: String(b.image || '').trim(),
});

app.post('/api/products', requireAuth, requireRole('vendor'), async (req, res) => {
  if (!req.user.premium) return fail(res, 403, 'Premium membership is required to add products');
  const p = cleanProduct(req.body);
  if (!p.name || !Number.isFinite(p.price) || p.price <= 0) return fail(res, 400, 'Valid name and a positive price are required');
  const db = await getDb();
  const now = new Date();
  const doc = { ...p, vendorId: req.user.id, vendorName: req.user.name, vendorEmail: req.user.email, status: 'pending', createdAt: now, updatedAt: now };
  const r = await db.collection('products').insertOne(doc);
  return ok(res, { ...doc, _id: r.insertedId }, 201);
});

app.get('/api/products/vendor/mine', requireAuth, requireRole('vendor'), async (req, res) => {
  const db = await getDb();
  const items = await db.collection('products').find({ vendorId: req.user.id }).sort({ createdAt: -1 }).toArray();
  return ok(res, items);
});

app.put('/api/products/:id', requireAuth, requireRole('vendor'), async (req, res) => {
  const db = await getDb();
  const existing = await db.collection('products').findOne({ _id: oid(req.params.id) });
  if (!existing || existing.vendorId !== req.user.id) return fail(res, 404, 'Product not found');
  const p = cleanProduct({ ...existing, ...req.body });
  if (!p.name || !Number.isFinite(p.price) || p.price <= 0) return fail(res, 400, 'Valid name and a positive price are required');
  const needsReapproval = existing.status === 'approved' && ['name', 'description', 'price', 'category', 'image'].some((k) => String(existing[k]) !== String(p[k]));
  const updated = { ...p, status: needsReapproval ? 'pending' : existing.status, updatedAt: new Date() };
  delete updated._id; delete updated.vendorId; delete updated.vendorName; delete updated.vendorEmail; delete updated.createdAt;
  await db.collection('products').updateOne({ _id: existing._id }, { $set: updated });
  return ok(res, { ...existing, ...updated });
});

app.delete('/api/products/:id', requireAuth, requireRole('vendor'), async (req, res) => {
  const db = await getDb();
  const existing = await db.collection('products').findOne({ _id: oid(req.params.id) });
  if (!existing || existing.vendorId !== req.user.id) return fail(res, 404, 'Product not found');
  await db.collection('products').deleteOne({ _id: existing._id });
  return ok(res, { deleted: true });
});

// ---------- Orders ----------
app.post('/api/orders', requireAuth, async (req, res) => {
  const db = await getDb();
  const quantity = Math.max(1, Math.min(100, parseInt(req.body.quantity) || 1));
  const product = await db.collection('products').findOne({ _id: oid(req.body.productId), status: 'approved' });
  if (!product) return fail(res, 404, 'Approved product not found');
  const now = new Date();
  const doc = {
    customerId: req.user.id, customerName: req.user.name, customerEmail: req.user.email,
    productId: String(product._id), vendorId: product.vendorId, vendorName: product.vendorName,
    productName: product.name, productImage: product.image, category: product.category,
    price: product.price, quantity, totalAmount: +(product.price * quantity).toFixed(2),
    status: 'pending', paymentNote: 'Demo Payment â€” no real online payment was taken',
    createdAt: now, updatedAt: now,
  };
  const r = await db.collection('orders').insertOne(doc);
  return ok(res, { ...doc, _id: r.insertedId }, 201);
});

app.get('/api/orders/me', requireAuth, async (req, res) => {
  const db = await getDb();
  return ok(res, await db.collection('orders').find({ customerId: req.user.id }).sort({ createdAt: -1 }).toArray());
});

app.patch('/api/orders/:id/cancel', requireAuth, async (req, res) => {
  const db = await getDb();
  const order = await db.collection('orders').findOne({ _id: oid(req.params.id) });
  if (!order || order.customerId !== req.user.id) return fail(res, 404, 'Order not found');
  if (!['pending', 'accepted'].includes(order.status)) return fail(res, 400, `A ${order.status} order cannot be cancelled`);
  await db.collection('orders').updateOne({ _id: order._id }, { $set: { status: 'cancelled', updatedAt: new Date() } });
  return ok(res, { ...order, status: 'cancelled' });
});

app.get('/api/vendor/orders', requireAuth, requireRole('vendor'), async (req, res) => {
  const db = await getDb();
  return ok(res, await db.collection('orders').find({ vendorId: req.user.id }).sort({ createdAt: -1 }).toArray());
});

const ORDER_FLOW = { pending: ['accepted', 'cancelled'], accepted: ['completed', 'cancelled'], cancelled: [], completed: [] };
app.patch('/api/vendor/orders/:id/status', requireAuth, requireRole('vendor'), async (req, res) => {
  const db = await getDb();
  const order = await db.collection('orders').findOne({ _id: oid(req.params.id) });
  if (!order || order.vendorId !== req.user.id) return fail(res, 404, 'Order not found');
  const nextStatus = String(req.body.status || '');
  if (!(ORDER_FLOW[order.status] || []).includes(nextStatus)) return fail(res, 400, `Cannot move order from ${order.status} to ${nextStatus}`);
  await db.collection('orders').updateOne({ _id: order._id }, { $set: { status: nextStatus, updatedAt: new Date() } });
  return ok(res, { ...order, status: nextStatus });
});

app.get('/api/stripe/payment-status', requireAuth, async (req, res) => {
  const db = await getDb();
  const payments = await db.collection('payments').find({ userId: req.user.id }).sort({ createdAt: -1 }).toArray();
  return ok(res, { premium: req.user.premium === true, payments });
});
app.get('/api/payments/mine', requireAuth, async (req, res) => {
  const db = await getDb();
  return ok(res, await db.collection('payments').find({ userId: req.user.id }).sort({ createdAt: -1 }).toArray());
});

// ---------- Admin ----------
const admin = [requireAuth, requireRole('admin')];
app.get('/api/admin/stats', ...admin, async (req, res) => {
  const db = await getDb();
  const [users, vendors, customers, premiumVendors, products, pendingProducts, orders, pendingOrders, completedOrders] = await Promise.all([
    db.collection('user').countDocuments(), db.collection('user').countDocuments({ role: 'vendor' }),
    db.collection('user').countDocuments({ role: 'customer' }), db.collection('user').countDocuments({ role: 'vendor', premium: true }),
    db.collection('products').countDocuments(), db.collection('products').countDocuments({ status: 'pending' }),
    db.collection('orders').countDocuments(), db.collection('orders').countDocuments({ status: 'pending' }),
    db.collection('orders').countDocuments({ status: 'completed' }),
  ]);
  return ok(res, { totalUsers: users, totalVendors: vendors, totalCustomers: customers, totalPremiumVendors: premiumVendors, totalProducts: products, pendingProducts, totalOrders: orders, pendingOrders, completedOrders });
});
app.get('/api/admin/users', ...admin, async (req, res) => {
  const db = await getDb();
  const { search = '', role = '', premium = '' } = req.query;
  const filter = {};
  if (role) filter.role = role;
  if (premium === 'premium') filter.premium = true;
  if (premium === 'normal') filter.premium = { $ne: true };
  if (search) filter.$or = [{ name: new RegExp(search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i') }, { email: new RegExp(search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i') }];
  const docs = await db.collection('user').find(filter).sort({ createdAt: -1 }).limit(500).toArray();
  // Safe projection only â€” never expose tokens/passwords.
  return ok(res, docs.map(toPublicUser));
});
app.get('/api/admin/users/:id', ...admin, async (req, res) => {
  const db = await getDb();
  const u = await findUserByAnyId(db, req.params.id);
  if (!u) return fail(res, 404, 'User not found');
  const [products, orders] = await Promise.all([
    db.collection('products').countDocuments({ vendorId: String(u._id) }),
    db.collection('orders').countDocuments({ $or: [{ customerId: String(u._id) }, { vendorId: String(u._id) }] }),
  ]);
  return ok(res, { ...toPublicUser(u), productCount: products, orderCount: orders });
});
app.get('/api/admin/products', ...admin, async (req, res) => {
  const db = await getDb();
  const filter = req.query.status ? { status: req.query.status } : {};
  return ok(res, await db.collection('products').find(filter).sort({ createdAt: -1 }).limit(500).toArray());
});
app.patch('/api/admin/products/:id/status', ...admin, async (req, res) => {
  const status = String(req.body.status || '');
  if (!['approved', 'rejected', 'pending'].includes(status)) return fail(res, 400, 'Invalid product status');
  const db = await getDb();
  const r = await db.collection('products').updateOne({ _id: oid(req.params.id) }, { $set: { status, reviewedAt: new Date(), updatedAt: new Date() } });
  if (!r.matchedCount) return fail(res, 404, 'Product not found');
  return ok(res, { _id: req.params.id, status });
});
app.get('/api/admin/orders', ...admin, async (req, res) => {
  const db = await getDb();
  const filter = {};
  if (req.query.status) filter.status = req.query.status;
  if (req.query.search) filter.$or = [{ productName: new RegExp(req.query.search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i') }, { customerEmail: new RegExp(req.query.search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i') }];
  return ok(res, await db.collection('orders').find(filter).sort({ createdAt: -1 }).limit(500).toArray());
});
app.get('/api/admin/payments', ...admin, async (req, res) => {
  const db = await getDb();
  return ok(res, await db.collection('payments').find({}).sort({ createdAt: -1 }).limit(500).toArray());
});

// Fallback 404 for unknown API routes
app.use('/api', (req, res) => fail(res, 404, 'API endpoint not found'));

// ---------- boot ----------
const db = await getDb();
await initIndexes(db);
console.log('Connected to MongoDB (singleton client), indexes ready');
app.listen(port, () => console.log(`PizzaHub API running on port ${port}`));

export default app