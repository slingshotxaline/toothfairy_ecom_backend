import "dotenv/config";
import bcrypt from "bcryptjs";
import { PrismaClient } from "@prisma/client";
const prisma = new PrismaClient();

const theme = {
  bg: "#17171c",
  surface: "#1f1e24",
  card: "#f7f2ef",
  fg: "#f0e9e2",
  muted: "#9a96a0",
  accent: "#e3b9a0",
  btn: "#f0e9e2",
  btnFg: "#17171c",
  line: "#2c2b33",
  heroBg: "#f0e7e2",
  heroFg: "#5b3a2e",
  primary: "#263055",
};

async function main() {
  await prisma.user.upsert({
    where: { email: process.env.SEED_ADMIN_EMAIL },
    update: {},
    create: {
      name: "Admin",
      email: process.env.SEED_ADMIN_EMAIL,
      role: "ADMIN",
      passwordHash: await bcrypt.hash(process.env.SEED_ADMIN_PASSWORD, 10),
    },
  });

  // Remove the old age-based starter data (only the original seeded rows).
  await prisma.product.deleteMany({
    where: { slug: { in: ["daisy-puff-frock", "petal-romper"] } },
  });
  for (const slug of ["new-born", "toddlers", "kids", "teenagers"])
    await prisma.category.delete({ where: { slug } }).catch(() => {}); // kept if it still has your own products

  const cats = [
    ["Boys", "boys", "0–16 years"],
    ["Girls", "girls", "0–16 years"],
    ["Men", "men", "Adult"],
    ["Women", "women", "Adult"],
  ];
  for (const [i, [name, slug, ageLabel]] of cats.entries())
    await prisma.category.upsert({
      where: { slug },
      update: {},
      create: { name, slug, ageLabel, sortOrder: i },
    });
  await prisma.brand.upsert({
    where: { slug: "tooth-fairy" },
    update: {},
    create: { name: "Tooth Fairy", slug: "tooth-fairy" },
  });

  const girls = await prisma.category.findUnique({ where: { slug: "girls" } });
  const boys = await prisma.category.findUnique({ where: { slug: "boys" } });
  const sample = [
    {
      title: "Daisy Puff Frock",
      slug: "daisy-puff-frock",
      categoryId: girls.id,
      ageGroup: "toddlers",
      style: "single",
      basePrice: 1350,
      sizes: ["1", "2", "3", "4"],
    },
    {
      title: "Navy Festive Panjabi",
      slug: "navy-festive-panjabi",
      categoryId: boys.id,
      ageGroup: "kids",
      style: "single",
      basePrice: 1950,
      sizes: ["5", "6", "7", "8"],
    },
  ];
  for (const s of sample) {
    const { sizes, ...p } = s;
    await prisma.product.upsert({
      where: { slug: p.slug },
      update: {},
      create: {
        ...p,
        customFields: [{ key: "Fabric", value: "Soft cotton" }],
        variants: { create: sizes.map((size) => ({ size, stock: 10 })) },
      },
    });
  }

  for (const r of [
    {
      name: "Inside Dhaka",
      zone: "Dhaka",
      baseCost: 70,
      perItemExtra: 0,
      freeAbove: 3000,
      etaDays: "1–2 days",
    },
    {
      name: "Outside Dhaka",
      zone: "Outside Dhaka",
      baseCost: 130,
      perItemExtra: 20,
      freeAbove: 5000,
      etaDays: "3–5 days",
    },
  ])
    if (!(await prisma.shippingRule.findFirst({ where: { zone: r.zone } })))
      await prisma.shippingRule.create({ data: r });

  await prisma.coupon.upsert({
    where: { code: "WELCOME10" },
    update: {},
    create: {
      code: "WELCOME10",
      type: "PERCENT",
      value: 10,
      minOrder: 1000,
      maxDiscount: 300,
    },
  });

  const set = (key, value) =>
    prisma.setting.upsert({
      where: { key },
      update: {},
      create: { key, value },
    });
  await set("theme", theme);
  await set("site", {
    name: "Tooth Fairy",
    tagline: "Children’s boutique · Est. 2013",
    facebook: "https://facebook.com",
    whatsapp: "",
  });
  await set("sizeChart", {
    image: "",
    note: "Size charts are built in (see src/lib/sizeCharts.js).",
  });
  await set("home.categories", {
    mode: "dynamic",
    title: "Shop by category",
    items: [],
  });
  console.log("Seeded. Admin:", process.env.SEED_ADMIN_EMAIL);
}
main().finally(() => prisma.$disconnect());
