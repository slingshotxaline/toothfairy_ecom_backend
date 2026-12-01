import { Router } from 'express';
import bcrypt from 'bcryptjs';
import multer from 'multer';
import { z } from 'zod';
import { prisma } from '../lib/prisma.js';
import { uploadBuffer } from '../lib/cloudinary.js';
import { wrap, signToken, shapeProduct, log } from '../lib/util.js';
import { auth } from '../middleware/auth.js';

const r = Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 8 * 1024 * 1024 } });
const publicUser = (u) => ({ id: u.id, name: u.name, email: u.email, phone: u.phone, role: u.role });

/* ---------- auth ---------- */
r.post('/auth/register', wrap(async (req, res) => {
  const b = z.object({ name: z.string().min(2), email: z.string().email(), phone: z.string().optional(), password: z.string().min(6) }).parse(req.body);
  if (await prisma.user.findUnique({ where: { email: b.email.toLowerCase() } }))
    return res.status(409).json({ message: 'An account with this email already exists.' });
  const user = await prisma.user.create({
    data: { name: b.name, email: b.email.toLowerCase(), phone: b.phone, passwordHash: await bcrypt.hash(b.password, 10) },
  });
  req.user = user; log(req, 'REGISTER', 'User', user.id);
  res.json({ token: signToken(user), user: publicUser(user) });
}));
r.post('/auth/login', wrap(async (req, res) => {
  const { email, password } = req.body;
  const user = await prisma.user.findUnique({ where: { email: String(email || '').toLowerCase() } });
  if (!user || !user.active || !(await bcrypt.compare(password || '', user.passwordHash)))
    return res.status(401).json({ message: 'Wrong email or password.' });
  req.user = user; log(req, 'LOGIN', 'User', user.id);
  res.json({ token: signToken(user), user: publicUser(user) });
}));
r.get('/auth/me', auth(), (req, res) => res.json({ user: publicUser(req.user) }));

/* ---------- catalog ---------- */
r.get('/categories', wrap(async (_q, res) =>
  res.json(await prisma.category.findMany({ where: { active: true }, orderBy: { sortOrder: 'asc' } }))));
r.get('/brands', wrap(async (_q, res) => res.json(await prisma.brand.findMany({ orderBy: { name: 'asc' } }))));

r.get('/products', wrap(async (req, res) => {
  const { category, age, style, q, sort = 'newest', featured, page = 1, limit = 24 } = req.query;
  const where = { status: 'ACTIVE' };
  if (category) where.category = { slug: category };
  if (age) where.ageGroup = age;
  if (style) where.style = style;
  if (featured) where.featured = true;
  if (q) where.title = { contains: String(q), mode: 'insensitive' };
  const orderBy = sort === 'price_asc' ? { basePrice: 'asc' } : sort === 'price_desc' ? { basePrice: 'desc' } : { createdAt: 'desc' };
  const take = Math.min(Number(limit) || 24, 60);
  const [items, total] = await Promise.all([
    prisma.product.findMany({ where, orderBy, take, skip: (Number(page) - 1) * take, include: { variants: true, category: true, brand: true } }),
    prisma.product.count({ where }),
  ]);
  res.json({ items: items.map(shapeProduct), total });
}));
r.get('/products/:slug', wrap(async (req, res) => {
  const p = await prisma.product.findFirst({
    where: { slug: req.params.slug, status: 'ACTIVE' }, include: { variants: true, category: true, brand: true },
  });
  if (!p) return res.status(404).json({ message: 'Product not found.' });
  res.json(shapeProduct(p));
}));

/* ---------- site settings (theme, home layout, size chart...) ---------- */
const PUBLIC_KEYS = ['theme', 'home.categories', 'sizeChart', 'site'];
r.get('/settings/public', wrap(async (_q, res) => {
  const rows = await prisma.setting.findMany({ where: { key: { in: PUBLIC_KEYS } } });
  res.json(Object.fromEntries(rows.map((x) => [x.key, x.value])));
}));

/* ---------- coupons & shipping ---------- */
export const applyCoupon = async (code, subtotal) => {
  const c = await prisma.coupon.findUnique({ where: { code: String(code || '').trim().toUpperCase() } });
  const now = new Date();
  if (!c || !c.active) throw new Error('This coupon code is not valid.');
  if (c.startsAt && c.startsAt > now) throw new Error('This coupon is not active yet.');
  if (c.expiresAt && c.expiresAt < now) throw new Error('This coupon has expired.');
  if (c.usageLimit != null && c.used >= c.usageLimit) throw new Error('This coupon has reached its usage limit.');
  if (subtotal < Number(c.minOrder)) throw new Error(`Spend at least ${Number(c.minOrder)}৳ to use this coupon.`);
  let d = c.type === 'PERCENT' ? (subtotal * Number(c.value)) / 100 : Number(c.value);
  if (c.maxDiscount != null) d = Math.min(d, Number(c.maxDiscount));
  return { coupon: c, discount: Math.min(Math.round(d * 100) / 100, subtotal) };
};
r.post('/coupons/validate', wrap(async (req, res) => {
  try {
    const { discount, coupon } = await applyCoupon(req.body.code, Number(req.body.subtotal));
    res.json({ code: coupon.code, discount });
  } catch (e) { res.status(400).json({ message: e.message }); }
}));

export const quoteShipping = async (zone, subtotal, qty) => {
  const rule = await prisma.shippingRule.findFirst({ where: { zone, active: true }, orderBy: { baseCost: 'asc' } });
  if (!rule) return { cost: 0, rule: null };
  if (rule.freeAbove != null && subtotal >= Number(rule.freeAbove)) return { cost: 0, rule };
  return { cost: Number(rule.baseCost) + Number(rule.perItemExtra) * Math.max(qty - 1, 0), rule };
};
r.get('/shipping/zones', wrap(async (_q, res) =>
  res.json(await prisma.shippingRule.findMany({ where: { active: true }, orderBy: { baseCost: 'asc' } }))));
r.post('/shipping/quote', wrap(async (req, res) => {
  const { zone, subtotal, qty } = req.body;
  const q = await quoteShipping(zone, Number(subtotal), Number(qty));
  res.json({ cost: q.cost, eta: q.rule?.etaDays || null });
}));

/* ---------- custom order (no colour; has communication option) ---------- */
r.post('/custom-orders', upload.single('referenceImage'), wrap(async (req, res) => {
  const b = z.object({
    ageGroup: z.string(), style: z.string(), size: z.string(), occasion: z.string(),
    neededBy: z.string(), notes: z.string().optional(), name: z.string().min(2), phone: z.string().min(6),
    contactMethod: z.enum(['WHATSAPP', 'PHONE', 'MESSENGER', 'EMAIL']), contactValue: z.string().min(3),
  }).parse(req.body);
  const needed = new Date(b.neededBy);
  const earliest = new Date(); earliest.setDate(earliest.getDate() + 3); earliest.setHours(0, 0, 0, 0);
  if (needed < earliest) return res.status(400).json({ message: 'The earliest date is 3 days from today.' });
  let referenceImage;
  if (req.file) referenceImage = (await uploadBuffer(req.file.buffer, 'tooth-fairy/custom')).secure_url;
  const row = await prisma.customOrder.create({ data: { ...b, neededBy: needed, referenceImage } });
  res.json({ id: row.id });
}));

/* ---------- newsletter + traffic ---------- */
r.post('/subscribe', wrap(async (req, res) => {
  const email = z.string().email().parse(req.body.email).toLowerCase();
  await prisma.subscriber.upsert({ where: { email }, update: {}, create: { email } });
  res.json({ ok: true });
}));
r.post('/track', wrap(async (req, res) => {
  const { path, sessionId, referrer } = req.body;
  if (!path || !sessionId) return res.json({ ok: false });
  const ua = req.headers['user-agent'] || '';
  const device = /tablet|ipad/i.test(ua) ? 'tablet' : /mobi|android|iphone/i.test(ua) ? 'mobile' : 'desktop';
  await prisma.visit.create({ data: { path: String(path).slice(0, 200), sessionId: String(sessionId).slice(0, 60), referrer: referrer?.slice(0, 200), device } });
  res.json({ ok: true });
}));

export default r;
