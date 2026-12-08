import "dotenv/config";
import express from "express";
import cors from "cors";
import helmet from "helmet";
import morgan from "morgan";
import rateLimit from "express-rate-limit";
import { prisma } from "./lib/prisma.js";
import publicRoutes from "./routes/public.js";
import orderRoutes, { restock } from "./routes/orders.js";
import adminRoutes from "./routes/admin.js";

const app = express();
app.set("trust proxy", 1);
app.use(helmet({ crossOriginResourcePolicy: false }));
app.use(
  cors({
    origin: (process.env.CLIENT_URL || "").split(","),
    credentials: true,
  }),
);
app.use(morgan("dev"));
app.use(express.json({ limit: "2mb" }));
app.use(express.urlencoded({ extended: true })); // SSLCommerz posts form data back
app.use("/api/auth", rateLimit({ windowMs: 15 * 60 * 1000, limit: 50 }));

app.get("/api/health", (_q, res) => res.json({ ok: true }));
app.use("/api/orders", orderRoutes);
app.use("/api/admin", adminRoutes);
app.use("/api", publicRoutes);

app.use((req, res) => res.status(404).json({ message: "Not found." }));
app.use((err, _req, res, _next) => {
  if (err.name === "ZodError")
    return res
      .status(400)
      .json({
        message: err.issues
          .map((i) => `${i.path.join(".")}: ${i.message}`)
          .join(", "),
      });
  if (err.code === "P2002")
    return res
      .status(409)
      .json({
        message:
          "That value already exists (slug, code or email must be unique).",
      });
  if (err.code === "P2003")
    return res
      .status(409)
      .json({ message: "This record is still in use elsewhere." });
  console.error(err);
  res
    .status(err.status || 500)
    .json({
      message: err.status ? err.message : "Something went wrong on the server.",
    });
});

/* Cancel online orders that were never paid (customer closed the payment page)
   and put their stock back. Runs every 10 minutes. */
const cleanupUnpaidOrders = async () => {
  try {
    const stale = await prisma.order.findMany({
      where: {
        payMethod: { not: "COD" },
        payStatus: "UNPAID",
        status: "PENDING",
        createdAt: { lt: new Date(Date.now() - 30 * 60 * 1000) },
      },
    });
    for (const o of stale) {
      const { count } = await prisma.order.updateMany({
        where: { id: o.id, payStatus: "UNPAID" },
        data: { payStatus: "FAILED", status: "CANCELLED" },
      });
      if (count) await restock(o);
    }
  } catch (e) {
    console.error("Unpaid order cleanup failed:", e.message);
  }
};
setInterval(cleanupUnpaidOrders, 10 * 60 * 1000);

app.listen(process.env.PORT || 5000, () =>
  console.log(`API running on :${process.env.PORT || 5000}`),
);
