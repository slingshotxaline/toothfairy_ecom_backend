import { Router } from "express";
import bcrypt from "bcryptjs";
import multer from "multer";
import { prisma } from "../lib/prisma.js";
import { uploadBuffer } from "../lib/cloudinary.js";
import { wrap, slugify, num, log, shapeProduct, cleanHtml } from "../lib/util.js";
import { auth, staff, adminOnly } from "../middleware/auth.js";
import { restock } from "./orders.js";

const r = Router();
r.use(auth(), staff);
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 8 * 1024 * 1024 },
});
const date = (v) => (v ? new Date(v) : null);

/* generic CRUD for simple resources */
const crud = (
  path,
  model,
  { clean, orderBy = { createdAt: "desc" }, entity, include } = {},
) => {
  r.get(
    `/${path}`,
    wrap(async (_q, res) =>
      res.json(await prisma[model].findMany({ orderBy, include })),
    ),
  );
  r.post(
    `/${path}`,
    wrap(async (req, res) => {
      const row = await prisma[model].create({ data: clean(req.body) });
      log(req, "CREATE", entity, row.id);
      res.json(row);
    }),
  );
  r.put(
    `/${path}/:id`,
    wrap(async (req, res) => {
      const row = await prisma[model].update({
        where: { id: req.params.id },
        data: clean(req.body),
      });
      log(req, "UPDATE", entity, row.id);
      res.json(row);
    }),
  );
  r.delete(
    `/${path}/:id`,
    wrap(async (req, res) => {
      await prisma[model].delete({ where: { id: req.params.id } });
      log(req, "DELETE", entity, req.params.id);
      res.json({ ok: true });
    }),
  );
};
crud("categories", "category", {
  orderBy: { sortOrder: "asc" },
  entity: "Category",
  clean: (b) => ({
    name: b.name,
    slug: slugify(b.slug || b.name),
    ageLabel: b.ageLabel || null,
    image: b.image || null,
    sortOrder: Number(b.sortOrder) || 0,
    active: b.active !== false,
  }),
});
crud("brands", "brand", {
  orderBy: { name: "asc" },
  entity: "Brand",
  clean: (b) => ({ name: b.name, slug: slugify(b.slug || b.name) }),
});
crud("coupons", "coupon", {
  entity: "Coupon",
  clean: (b) => ({
    code: String(b.code).trim().toUpperCase(),
    type: b.type || "PERCENT",
    value: Number(b.value),
    minOrder: Number(b.minOrder) || 0,
    maxDiscount: num(b.maxDiscount),
    usageLimit: b.usageLimit === "" ? null : num(b.usageLimit),
    startsAt: date(b.startsAt),
    expiresAt: date(b.expiresAt),
    active: b.active !== false,
  }),
});
crud("shipping", "shippingRule", {
  entity: "ShippingRule",
  clean: (b) => ({
    name: b.name,
    zone: b.zone,
    baseCost: Number(b.baseCost) || 0,
    perItemExtra: Number(b.perItemExtra) || 0,
    freeAbove: num(b.freeAbove),
    etaDays: b.etaDays || null,
    active: b.active !== false,
  }),
});

/* upload */
r.post(
  "/upload",
  upload.single("file"),
  wrap(async (req, res) => {
    if (!req.file)
      return res.status(400).json({ message: "No file received." });
    const out = await uploadBuffer(req.file.buffer);
    res.json({ url: out.secure_url });
  }),
);

/* products */
const productData = (b) => ({
  title: b.title,
  slug: slugify(b.slug || b.title),
  description: cleanHtml(b.description),
  brandId: b.brandId || null,
  categoryId: b.categoryId,
  ageGroup: b.ageGroup || null,
  style: b.style || null,
  basePrice: Number(b.basePrice),
  salePrice: num(b.salePrice),
  saleStartsAt: date(b.saleStartsAt),
  saleEndsAt: date(b.saleEndsAt),
  baseImage: b.baseImage || null,
  images: b.images || [],
  customFields: (b.customFields || []).filter((f) => f.key),
  trackStock: b.trackStock !== false,
  stock: Number(b.stock) || 0,
  featured: !!b.featured,
  status: b.status || "ACTIVE",
});
const variantData = (v) => ({
  sku: v.sku || null,
  size: v.size || null,
  color: v.color || null,
  price: num(v.price),
  stock: Number(v.stock) || 0,
});
r.get(
  "/products",
  wrap(async (_q, res) => {
    const rows = await prisma.product.findMany({
      orderBy: { createdAt: "desc" },
      include: { variants: true, category: true, brand: true },
    });
    res.json(rows.map(shapeProduct));
  }),
);
r.get(
  "/products/:id",
  wrap(async (req, res) =>
    res.json(
      shapeProduct(
        await prisma.product.findUnique({
          where: { id: req.params.id },
          include: { variants: true },
        }),
      ),
    ),
  ),
);
r.post(
  "/products",
  wrap(async (req, res) => {
    const p = await prisma.product.create({
      data: {
        ...productData(req.body),
        variants: { create: (req.body.variants || []).map(variantData) },
      },
    });
    log(req, "CREATE", "Product", p.id, { title: p.title });
    res.json(p);
  }),
);
r.put(
  "/products/:id",
  wrap(async (req, res) => {
    const [, p] = await prisma.$transaction([
      prisma.variant.deleteMany({ where: { productId: req.params.id } }),
      prisma.product.update({
        where: { id: req.params.id },
        data: {
          ...productData(req.body),
          variants: { create: (req.body.variants || []).map(variantData) },
        },
      }),
    ]);
    log(req, "UPDATE", "Product", p.id, { title: p.title });
    res.json(p);
  }),
);
r.delete(
  "/products/:id",
  wrap(async (req, res) => {
    await prisma.product
      .delete({ where: { id: req.params.id } })
      .catch(async () =>
        prisma.product.update({
          where: { id: req.params.id },
          data: { status: "ARCHIVED" },
        }),
      );
    log(req, "DELETE", "Product", req.params.id);
    res.json({ ok: true });
  }),
);

/* inventory */
r.get(
  "/inventory",
  wrap(async (_q, res) => {
    const products = await prisma.product.findMany({
      include: { variants: true },
      orderBy: { title: "asc" },
    });
    const rows = products.flatMap((p) =>
      p.variants.length
        ? p.variants.map((v) => ({
            productId: p.id,
            variantId: v.id,
            title: p.title,
            label: [v.size, v.color].filter(Boolean).join(" / ") || "Variant",
            sku: v.sku,
            stock: v.stock,
          }))
        : [
            {
              productId: p.id,
              variantId: null,
              title: p.title,
              label: "Default",
              sku: null,
              stock: p.stock,
            },
          ],
    );
    res.json(rows);
  }),
);
r.post(
  "/inventory/adjust",
  wrap(async (req, res) => {
    const { productId, variantId, change, reason } = req.body;
    const c = Number(change);
    if (!c)
      return res.status(400).json({ message: "Enter a non-zero quantity." });
    if (variantId)
      await prisma.variant.update({
        where: { id: variantId },
        data: { stock: { increment: c } },
      });
    else
      await prisma.product.update({
        where: { id: productId },
        data: { stock: { increment: c } },
      });
    await prisma.stockLog.create({
      data: {
        productId,
        variantId,
        change: c,
        reason: reason || "Manual adjustment",
      },
    });
    log(req, "STOCK_ADJUST", "Product", productId, { change: c, reason });
    res.json({ ok: true });
  }),
);
r.get(
  "/inventory/logs",
  wrap(async (_q, res) =>
    res.json(
      await prisma.stockLog.findMany({
        orderBy: { createdAt: "desc" },
        take: 100,
      }),
    ),
  ),
);

/* orders */
r.get(
  "/orders",
  wrap(async (req, res) => {
    const { status, q } = req.query;
    const where = {};
    if (status) where.status = status;
    if (q)
      where.OR = [
        { number: { contains: q, mode: "insensitive" } },
        { customerName: { contains: q, mode: "insensitive" } },
        { phone: { contains: q } },
      ];
    res.json(
      await prisma.order.findMany({
        where,
        include: { items: true },
        orderBy: { createdAt: "desc" },
        take: 200,
      }),
    );
  }),
);
r.put(
  "/orders/:id",
  wrap(async (req, res) => {
    const prev = await prisma.order.findUnique({
      where: { id: req.params.id },
    });
    const { status, payStatus } = req.body;
    const o = await prisma.order.update({
      where: { id: req.params.id },
      data: { ...(status && { status }), ...(payStatus && { payStatus }) },
    });
    if (
      status &&
      ["CANCELLED", "RETURNED"].includes(status) &&
      !["CANCELLED", "RETURNED"].includes(prev.status)
    )
      await restock(o);
    log(req, "ORDER_UPDATE", "Order", o.id, { status, payStatus });
    res.json(o);
  }),
);

/* customers & staff */
r.get(
  "/users",
  wrap(async (_q, res) => {
    const users = await prisma.user.findMany({
      orderBy: { createdAt: "desc" },
      include: { orders: { select: { total: true, status: true } } },
    });
    res.json(
      users.map(({ passwordHash, orders, ...u }) => ({
        ...u,
        orderCount: orders.length,
        spent: orders
          .filter((o) => o.status !== "CANCELLED")
          .reduce((s, o) => s + Number(o.total), 0),
      })),
    );
  }),
);
r.post(
  "/users",
  adminOnly,
  wrap(async (req, res) => {
    const { name, email, password, role } = req.body;
    const u = await prisma.user.create({
      data: {
        name,
        email: email.toLowerCase(),
        role: role || "STAFF",
        passwordHash: await bcrypt.hash(password, 10),
      },
    });
    log(req, "CREATE", "User", u.id);
    res.json({ id: u.id });
  }),
);
r.put(
  "/users/:id",
  adminOnly,
  wrap(async (req, res) => {
    const { role, active } = req.body;
    if (req.params.id === req.user.id)
      return res
        .status(400)
        .json({ message: "You can't change your own role or status." });
    await prisma.user.update({
      where: { id: req.params.id },
      data: { ...(role && { role }), ...(active !== undefined && { active }) },
    });
    log(req, "USER_UPDATE", "User", req.params.id, { role, active });
    res.json({ ok: true });
  }),
);

/* custom orders */
r.get(
  "/custom-orders",
  wrap(async (_q, res) =>
    res.json(
      await prisma.customOrder.findMany({ orderBy: { createdAt: "desc" } }),
    ),
  ),
);
r.put(
  "/custom-orders/:id",
  wrap(async (req, res) => {
    res.json(
      await prisma.customOrder.update({
        where: { id: req.params.id },
        data: { status: req.body.status },
      }),
    );
  }),
);

/* settings (theme, home category layout, size chart, site info) */
r.get(
  "/settings/:key",
  wrap(async (req, res) =>
    res.json(
      (await prisma.setting.findUnique({ where: { key: req.params.key } }))
        ?.value ?? null,
    ),
  ),
);
r.put(
  "/settings/:key",
  adminOnly,
  wrap(async (req, res) => {
    const value = req.body.value;
    await prisma.setting.upsert({
      where: { key: req.params.key },
      update: { value },
      create: { key: req.params.key, value },
    });
    log(req, "SETTINGS_UPDATE", "Setting", req.params.key);
    res.json({ ok: true });
  }),
);

/* logs, subscribers */
r.get(
  "/logs",
  wrap(async (req, res) =>
    res.json(
      await prisma.activityLog.findMany({
        orderBy: { createdAt: "desc" },
        take: Number(req.query.limit) || 200,
      }),
    ),
  ),
);
r.get(
  "/subscribers",
  wrap(async (_q, res) =>
    res.json(
      await prisma.subscriber.findMany({ orderBy: { createdAt: "desc" } }),
    ),
  ),
);

/* analytics */
const day = (d) => d.toISOString().slice(0, 10);
r.get(
  "/analytics/summary",
  wrap(async (_q, res) => {
    const since = new Date(Date.now() - 30 * 864e5);
    const [
      revenue,
      orders,
      customers,
      products,
      pending,
      recent,
      byStatus,
      recentOrders,
    ] = await Promise.all([
      prisma.order.aggregate({
        _sum: { total: true },
        where: { status: { notIn: ["CANCELLED", "RETURNED"] } },
      }),
      prisma.order.count(),
      prisma.user.count({ where: { role: "CUSTOMER" } }),
      prisma.product.count(),
      prisma.order.count({ where: { status: "PENDING" } }),
      prisma.order.findMany({ orderBy: { createdAt: "desc" }, take: 6 }),
      prisma.order.groupBy({ by: ["status"], _count: true }),
      prisma.order.findMany({
        where: {
          createdAt: { gte: since },
          status: { notIn: ["CANCELLED", "RETURNED"] },
        },
        select: { createdAt: true, total: true },
      }),
    ]);
    const sales = {};
    for (let i = 29; i >= 0; i--)
      sales[day(new Date(Date.now() - i * 864e5))] = 0;
    recentOrders.forEach((o) => {
      const k = day(o.createdAt);
      if (k in sales) sales[k] += Number(o.total);
    });
    const lowVar = await prisma.variant.count({ where: { stock: { lte: 3 } } });
    res.json({
      revenue: Number(revenue._sum.total || 0),
      orders,
      customers,
      products,
      pending,
      lowStock: lowVar,
      byStatus: Object.fromEntries(byStatus.map((s) => [s.status, s._count])),
      sales: Object.entries(sales).map(([date, total]) => ({ date, total })),
      recent: recent.map((o) => ({ ...o, total: Number(o.total) })),
    });
  }),
);
r.get(
  "/analytics/traffic",
  wrap(async (req, res) => {
    const days = Number(req.query.days) || 30;
    const visits = await prisma.visit.findMany({
      where: { createdAt: { gte: new Date(Date.now() - days * 864e5) } },
    });
    const perDay = {},
      paths = {},
      devices = {},
      refs = {};
    for (let i = days - 1; i >= 0; i--)
      perDay[day(new Date(Date.now() - i * 864e5))] = {
        views: 0,
        sessions: new Set(),
      };
    for (const v of visits) {
      const k = day(v.createdAt);
      if (perDay[k]) {
        perDay[k].views++;
        perDay[k].sessions.add(v.sessionId);
      }
      paths[v.path] = (paths[v.path] || 0) + 1;
      devices[v.device || "unknown"] =
        (devices[v.device || "unknown"] || 0) + 1;
      if (v.referrer) {
        try {
          const h = new URL(v.referrer).hostname;
          refs[h] = (refs[h] || 0) + 1;
        } catch {}
      }
    }
    const top = (o) =>
      Object.entries(o)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 8)
        .map(([name, count]) => ({ name, count }));
    res.json({
      totalViews: visits.length,
      uniqueVisitors: new Set(visits.map((v) => v.sessionId)).size,
      daily: Object.entries(perDay).map(([date, d]) => ({
        date,
        views: d.views,
        visitors: d.sessions.size,
      })),
      topPages: top(paths),
      devices: top(devices),
      referrers: top(refs),
    });
  }),
);

export default r;
