/**
 * One-time (and idempotent) migration for the split coin wallets.
 *
 * Legacy accounts only have `coins`. This backfills `bonusCoins: 0` and
 * `boughtCoins: <legacy total>` so every account has consistent wallet fields
 * without losing a single spendable coin.
 *
 * Usage: node scripts/migrate-coin-wallets.js
 */
import mongoose from "mongoose";
import "dotenv/config";

import { migrateAllWallets } from "../utils/coinLedger.js";

await mongoose.connect(process.env.MONGO_URI, {
  serverSelectionTimeoutMS: 15000,
});

const result = await migrateAllWallets();
console.log(
  `Wallet migration complete: scanned ${result.scanned} user(s), migrated ${result.migrated}.`,
);

await mongoose.disconnect();
