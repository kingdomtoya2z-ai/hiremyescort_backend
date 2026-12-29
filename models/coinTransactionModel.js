import mongoose from "mongoose";

const coinTransactionSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    transactionType: {
      type: String,
      // credited = an admin manually added coins, purchased = paid through the
      // payment gateway, deducted = spent on an ad, refunded = returned after a
      // rejected ad.
      enum: ["deducted", "refunded", "purchased", "credited"],
      required: true,
    },
    coinsAmount: {
      type: Number,
      required: true,
    },
    /**
     * Balance after this transaction was applied. Optional so records written
     * before the ledger existed still render; new records always set it.
     */
    balanceAfter: {
      type: Number,
      default: null,
    },
    /**
     * Which wallet(s) this movement touched:
     *   bonus  - the free welcome wallet
     *   bought - the admin top-up / payment wallet
     *   mixed  - a spend or refund that drew on / returned to both wallets
     * Empty for legacy records written before the split.
     */
    wallet: {
      type: String,
      enum: ["bonus", "bought", "mixed", ""],
      default: "",
    },
    /** Split of `coinsAmount` that belongs to each wallet. */
    bonusCoinsAmount: {
      type: Number,
      default: 0,
    },
    boughtCoinsAmount: {
      type: Number,
      default: 0,
    },
    /** Per-wallet balances after the movement, for exact ledger auditing. */
    bonusBalanceAfter: {
      type: Number,
      default: null,
    },
    boughtBalanceAfter: {
      type: Number,
      default: null,
    },
    /**
     * Who performed the action. Stored as a string rather than a User ref
     * because the environment admin (`ADMIN_EMAIL`/`ADMIN_PASSWORD`) is not a
     * database user - its id is the literal string "admin".
     */
    performedBy: {
      type: String,
      default: "",
    },
    performedByName: {
      type: String,
      default: "",
    },
    paymentId: {
      type: String,
      default: "",
    },
    adId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Product",
      default: null,
    },
    adType: {
      type: String,
      enum: ["free", "golden", "premium"],
      default: "free",
    },
    reason: {
      type: String,
      default: "",
    },
    status: {
      type: String,
      enum: ["completed", "pending", "failed"],
      default: "completed",
    },
  },
  { timestamps: true },
);

// Index for faster queries
coinTransactionSchema.index({ userId: 1, createdAt: -1 });
coinTransactionSchema.index({ transactionType: 1 });
coinTransactionSchema.index({ createdAt: -1 });

export const CoinTransaction = mongoose.model(
  "CoinTransaction",
  coinTransactionSchema,
);
