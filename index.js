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

// ---------- boot ----------
const db = await getDb();
await initIndexes(db);
console.log('Connected to MongoDB (singleton client), indexes ready');
app.listen(port, () => console.log(`PizzaHub API running on port ${port}`));
