/**
 * Backfill public URL slugs for existing ads.
 *
 * New ads get a slug in the create/update path. Rows that predate the `slug`
 * field need one before their detail links can use a readable URL. The script
 * is idempotent: existing valid slugs are kept, and only missing ones are
 * generated. Duplicate titles receive a -2, -3, ... suffix.
 *
 * Usage:
 *   node scripts/backfill-product-slugs.js
 *   node scripts/backfill-product-slugs.js --dry-run
 */
import "dotenv/config";
import mongoose from "mongoose";
import { Product } from "../models/productModel.js";
import { slugifyTitle } from "../utils/productSlug.js";

const dryRun = process.argv.includes("--dry-run");

await mongoose.connect(process.env.MONGO_URI);

const products = await Product.find({})
  .select("_id title slug createdAt")
  .sort({ createdAt: 1 })
  .lean();

const used = new Set();
for (const product of products) {
  if (product.slug) used.add(product.slug);
}

const operations = [];
let generated = 0;

for (const product of products) {
  if (product.slug) continue;

  const base = slugifyTitle(product.title);
  let candidate = base;
  let suffix = 2;
  while (used.has(candidate)) {
    candidate = `${base}-${suffix}`;
    suffix += 1;
  }

  used.add(candidate);
  generated += 1;
  operations.push({
    updateOne: {
      filter: { _id: product._id },
      update: { $set: { slug: candidate } },
    },
  });
}

console.log(
  `${dryRun ? "[dry-run] " : ""}${products.length} ads scanned, ${generated} slugs generated, ${operations.length} updates queued.`,
);

if (!dryRun && operations.length) {
  const result = await Product.bulkWrite(operations, { ordered: false });
  console.log(`Updated ${result.modifiedCount} ads.`);
}

await mongoose.disconnect();
