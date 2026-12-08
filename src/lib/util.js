import jwt from "jsonwebtoken";
import sanitizeHtml from "sanitize-html";
import { prisma } from "./prisma.js";

export const wrap = (fn) => (req, res, next) =>
  Promise.resolve(fn(req, res, next)).catch(next);
export const slugify = (s) =>
  String(s)
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
export const signToken = (u) =>
  jwt.sign({ id: u.id }, process.env.JWT_SECRET, { expiresIn: "14d" });
export const num = (v) =>
  v === null || v === undefined || v === "" ? null : Number(v);

// Product descriptions are rich text (HTML). Only safe formatting tags are kept.
export const cleanHtml = (html) => {
  if (!html || !String(html).trim()) return null;
  return (
    sanitizeHtml(String(html), {
      allowedTags: [
        "p",
        "div",
        "br",
        "strong",
        "b",
        "em",
        "i",
        "u",
        "h2",
        "h3",
        "ul",
        "ol",
        "li",
        "blockquote",
        "a",
        "hr",
      ],
      allowedAttributes: { a: ["href", "target", "rel"] },
      allowedSchemes: ["http", "https", "mailto", "tel"],
      transformTags: {
        b: "strong",
        i: "em",
        a: sanitizeHtml.simpleTransform("a", {
          target: "_blank",
          rel: "noopener noreferrer",
        }),
      },
    }).trim() || null
  );
};

export const log = (req, action, entity, entityId, meta) =>
  prisma.activityLog
    .create({
      data: {
        userId: req.user?.id,
        userName: req.user?.name,
        action,
        entity,
        entityId,
        meta: meta ?? undefined,
        ip: req.ip,
      },
    })
    .catch(() => {});

// A sale price only applies inside its optional date window.
export const unitPrice = (product, variant) => {
  if (variant?.price != null) return Number(variant.price);
  const now = new Date();
  const saleOn =
    product.salePrice != null &&
    (!product.saleStartsAt || product.saleStartsAt <= now) &&
    (!product.saleEndsAt || product.saleEndsAt >= now);
  return Number(saleOn ? product.salePrice : product.basePrice);
};

export const shapeProduct = (p) => {
  const price = unitPrice(p);
  const totalStock = p.variants?.length
    ? p.variants.reduce((s, v) => s + v.stock, 0)
    : p.trackStock
      ? p.stock
      : 999;
  return {
    ...p,
    basePrice: Number(p.basePrice),
    salePrice: p.salePrice != null ? Number(p.salePrice) : null,
    price,
    onSale: price < Number(p.basePrice),
    soldOut: totalStock <= 0,
    variants: (p.variants || []).map((v) => ({
      ...v,
      price: v.price != null ? Number(v.price) : null,
    })),
  };
};
