import { Router } from "express";
import axios from "axios";
import { z } from "zod";
import { prisma } from "../lib/prisma.js";
import { wrap, unitPrice } from "../lib/util.js";
import { auth } from "../middleware/auth.js";
import { applyCoupon, quoteShipping } from "./public.js";

const r = Router();
const SSL = () =>
  process.env.SSL_IS_LIVE === "true"
    ? "https://securepay.sslcommerz.com"
    : "https://sandbox.sslcommerz.com";

r.post(
  "/",
  auth(false),
  wrap(async (req, res) => {
    const b = z
      .object({
        items: z
          .array(
            z.object({
              productId: z.string(),
              variantId: z.string().nullish(),
              qty: z.number().int().min(1).max(20),
            }),
          )
          .min(1),
        customer: z.object({
          name: z.string().min(2),
          phone: z.string().min(6),
          email: z.string().email().optional().or(z.literal("")),
          address: z.string().min(5),
          city: z.string().min(2),
          zone: z.string(),
        }),
        couponCode: z.string().optional(),
        payMethod: z.enum(["COD", "BKASH", "SSLCOMMERZ"]),
        note: z.string().optional(),
      })
      .parse(req.body);

    const products = await prisma.product.findMany({
      where: { id: { in: b.items.map((i) => i.productId) }, status: "ACTIVE" },
      include: { variants: true },
    });
    const lines = b.items.map((i) => {
      const p = products.find((x) => x.id === i.productId);
      if (!p)
        throw Object.assign(
          new Error("An item in your bag is no longer available."),
          { status: 400 },
        );
      const v = i.variantId
        ? p.variants.find((x) => x.id === i.variantId)
        : null;
      if (p.variants.length && !v)
        throw Object.assign(new Error(`Please choose a size for ${p.title}.`), {
          status: 400,
        });
      const available = v ? v.stock : p.trackStock ? p.stock : Infinity;
      if (available < i.qty)
        throw Object.assign(
          new Error(`${p.title} has only ${available} left.`),
          { status: 400 },
        );
      return { p, v, qty: i.qty, price: unitPrice(p, v) };
    });
    const subtotal = lines.reduce((s, l) => s + l.price * l.qty, 0);
    const qty = lines.reduce((s, l) => s + l.qty, 0);
    let discount = 0,
      coupon = null;
    if (b.couponCode) {
      try {
        ({ discount, coupon } = await applyCoupon(b.couponCode, subtotal));
      } catch (e) {
        return res.status(400).json({ message: e.message });
      }
    }
    const { cost: shipping } = await quoteShipping(
      b.customer.zone,
      subtotal - discount,
      qty,
    );
    const total = subtotal - discount + shipping;
    const number = "TF-" + Date.now().toString(36).toUpperCase();

    const order = await prisma.$transaction(async (tx) => {
      for (const l of lines) {
        if (l.v)
          await tx.variant.update({
            where: { id: l.v.id },
            data: { stock: { decrement: l.qty } },
          });
        else if (l.p.trackStock)
          await tx.product.update({
            where: { id: l.p.id },
            data: { stock: { decrement: l.qty } },
          });
        await tx.stockLog.create({
          data: {
            productId: l.p.id,
            variantId: l.v?.id,
            change: -l.qty,
            reason: `Order ${number}`,
          },
        });
      }
      if (coupon)
        await tx.coupon.update({
          where: { id: coupon.id },
          data: { used: { increment: 1 } },
        });
      return tx.order.create({
        data: {
          number,
          userId: req.user?.id,
          customerName: b.customer.name,
          phone: b.customer.phone,
          email: b.customer.email || null,
          address: b.customer.address,
          city: b.customer.city,
          zone: b.customer.zone,
          subtotal,
          discount,
          shipping,
          total,
          couponCode: coupon?.code,
          payMethod: b.payMethod,
          note: b.note,
          items: {
            create: lines.map((l) => ({
              productId: l.p.id,
              variantId: l.v?.id,
              title: l.p.title,
              image: l.p.baseImage,
              size: l.v?.size,
              color: l.v?.color,
              price: l.price,
              qty: l.qty,
            })),
          },
        },
      });
    });

    if (b.payMethod === 'COD') return res.json({ number: order.number });

    const tranId = `${order.number}-${Math.floor(Math.random() * 1e4)}`;
    await prisma.order.update({ where: { id: order.id }, data: { tranId } });
    const S = process.env.SERVER_URL;
    const params = {
      store_id: process.env.SSL_STORE_ID, store_passwd: process.env.SSL_STORE_PASSWORD,
      total_amount: Number(total).toFixed(2), currency: 'BDT', tran_id: tranId,
      success_url: `${S}/api/orders/pay/success`, fail_url: `${S}/api/orders/pay/fail`,
      cancel_url: `${S}/api/orders/pay/cancel`, ipn_url: `${S}/api/orders/pay/ipn`,
      cus_name: b.customer.name, cus_email: b.customer.email || 'noemail@toothfairy.com',
      cus_add1: b.customer.address, cus_city: b.customer.city, cus_postcode: '1000',
      cus_country: 'Bangladesh', cus_phone: b.customer.phone,
      shipping_method: 'Courier', ship_name: b.customer.name, ship_add1: b.customer.address,
      ship_city: b.customer.city, ship_postcode: '1000', ship_country: 'Bangladesh',
      num_of_item: String(qty), product_name: 'Tooth Fairy order', product_category: 'Clothing', product_profile: 'physical-goods',
    };
    // bKash opens straight on bKash; SSLCOMMERZ shows the full gateway list
    if (b.payMethod === 'BKASH') params.multi_card_name = 'bkash';
  
    let gw = null;
    try { gw = (await axios.post(`${SSL()}/gwprocess/v4/api.php`, new URLSearchParams(params))).data; }
    catch (e) { console.error('SSLCommerz init error:', e.message); }
  
    if (!gw?.GatewayPageURL) {
      console.error('SSLCommerz refused session:', gw?.failedreason);
      // release the stock we just reserved
      await prisma.order.update({ where: { id: order.id }, data: { payStatus: 'FAILED', status: 'CANCELLED' } });
      await restock(order);
      return res.status(502).json({ message: 'Could not start the online payment. Try Cash on Delivery or retry.' });
    }
    res.json({ number: order.number, paymentUrl: gw.GatewayPageURL });
  }));

const restock = async (order) => {
  const items = await prisma.orderItem.findMany({
    where: { orderId: order.id },
  });
  for (const i of items) {
    if (i.variantId)
      await prisma.variant.updateMany({
        where: { id: i.variantId },
        data: { stock: { increment: i.qty } },
      });
    else
      await prisma.product.updateMany({
        where: { id: i.productId, trackStock: true },
        data: { stock: { increment: i.qty } },
      });
    await prisma.stockLog.create({
      data: {
        productId: i.productId,
        variantId: i.variantId,
        change: i.qty,
        reason: `Restock ${order.number}`,
      },
    });
  }
};
export { restock };

const validate = async (valId, tranId) => {
  if (!valId || !tranId) return null;
  const { data } = await axios.get(`${SSL()}/validator/api/validationserverAPI.php`, {
    params: { val_id: valId, store_id: process.env.SSL_STORE_ID, store_passwd: process.env.SSL_STORE_PASSWORD, format: 'json' },
  });
  const order = await prisma.order.findFirst({ where: { tranId } });
  if (!order) return null;
  const ok = ['VALID', 'VALIDATED'].includes(data.status)
    && data.tran_id === tranId
    && Math.abs(Number(data.amount) - Number(order.total)) < 1;
  if (ok && order.payStatus === 'UNPAID') {
    await prisma.order.update({ where: { id: order.id }, data: { payStatus: 'PAID', status: 'CONFIRMED' } });
  } else if (ok && order.payStatus === 'FAILED') {
    console.warn(`Payment received for cancelled order ${order.number}: refund or reinstate manually.`);
  }
  return { order, ok };
};


r.post(
  "/pay/success",
  wrap(async (req, res) => {
    const out = await validate(req.body.val_id, req.body.tran_id);
    const C = process.env.CLIENT_URL;
    if (out?.ok)
      return res.redirect(`${C}/order/success?n=${out.order.number}`);
    res.redirect(`${C}/order/success?n=${out?.order?.number || ""}&failed=1`);
  }),
);
r.post(
  "/pay/ipn",
  wrap(async (req, res) => {
    if (req.body.val_id) await validate(req.body.val_id, req.body.tran_id);
    res.json({ ok: true });
  }),
);


const failed = (status) => wrap(async (req, res) => {
  const order = await prisma.order.findFirst({ where: { tranId: req.body.tran_id } });
  if (order && order.payStatus === 'UNPAID') {
    await prisma.order.update({ where: { id: order.id }, data: { payStatus: 'FAILED', status } });
    await restock(order);
  }
  res.redirect(`${process.env.CLIENT_URL}/order/success?n=${order?.number || ''}&failed=1`);
});


r.post("/pay/fail", failed("CANCELLED"));
r.post("/pay/cancel", failed("CANCELLED"));

r.get(
  "/mine",
  auth(),
  wrap(async (req, res) =>
    res.json(
      await prisma.order.findMany({
        where: { userId: req.user.id },
        include: { items: true },
        orderBy: { createdAt: "desc" },
      }),
    ),
  ),
);
r.get(
  "/track/:number",
  wrap(async (req, res) => {
    const o = await prisma.order.findUnique({
      where: { number: req.params.number },
      include: { items: true },
    });
    if (!o) return res.status(404).json({ message: "Order not found." });
    res.json({
      number: o.number,
      status: o.status,
      payStatus: o.payStatus,
      payMethod: o.payMethod,
      total: Number(o.total),
      items: o.items,
    });
  }),
);
export default r;
