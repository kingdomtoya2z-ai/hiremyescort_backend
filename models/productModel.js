import mongoose from "mongoose";

const productSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
    },
    title: { type: String, required: true },
    /**
     * Public URL key, derived from `title`. Separate from `_id` so detail
     * links read as `/call-girls/bangalore/details/college-girl-available`
     * instead of a database id. Sparse because rows created before this field
     * existed are backfilled by scripts/backfill-product-slugs.js.
     */
    slug: { type: String, unique: true, sparse: true, index: true },
    whatsapp: { type: String, required: true },
    contact: { type: String, required: true },
    /**
     * Optional Telegram contact. Stored as the user typed it (an @username or
     * a phone number). Free ads carry no contact at all.
     */
    telegram: { type: String, default: "" },
    gender: { type: String, required: true },
    services: { type: String, required: true },

    productImg: [
      {
        url: { type: String, required: true },
        public_id: { type: String, required: true },
      },
    ],
    category: { type: String, required: true },
    state: { type: String, required: true },
    city: { type: String, required: true },
    location: { type: String, default: "" },
    age: { type: Number, required: true },
    about: { type: String, required: true },
    terms: { type: String, required: true },
    status: {
      type: String,
      // `expired` is deliberately separate from `rejected`: an expired ad is
      // still publicly searchable (without photos/contact) and belongs in the
      // owner's Renew section, not their Rejected section.
      enum: ["pending", "approved", "rejected", "expired"],
      default: "pending",
    },
    adType: {
      type: String,
      enum: ["free", "golden", "premium"],
      default: "free",
    },
    rejectReason: { type: String, default: "" },
    coinsRefunded: { type: Boolean, default: false },
    /**
     * Which wallets funded the coin charge currently attached to this ad
     * (bonus-first spending). A rejection refunds each wallet exactly what it
     * contributed. Ads created before split wallets have no breakdown; the
     * rejection handler falls back to the published ad-type cost in bought
     * coins (legacy balances migrate to the bought wallet).
     */
    coinFunding: {
      bonus: { type: Number, default: 0 },
      bought: { type: Number, default: 0 },
      total: { type: Number, default: 0 },
    },
    /**
     * Admin-picked featured placement overlay. At most MAX_FEATURED_ADS active
     * placements exist per exact scope container (city, state, category or
     * global). Expiry clears only these overlay fields, restoring the ad to its
     * original state without changing status or content.
     */
    featured: { type: Boolean, default: false },
    featuredScope: {
      type: String,
      enum: ["", "city", "state", "category", "global"],
      default: "",
    },
    featuredStartedAt: { type: Date, default: null },
    featuredExpiresAt: { type: Date, default: null },
    approvalDate: { type: Date, default: null },
    expiryDate: { type: Date, default: null },
    isExpired: { type: Boolean, default: false },
  },
  { timestamps: true },
);

// Compound index for the public search filter + ordering:
// status/isExpired/category narrow the scan, city matches next,
// adType+createdAt give the premium→golden→free sort without a sort stage scan.
productSchema.index({
  status: 1,
  isExpired: 1,
  category: 1,
  city: 1,
  adType: 1,
  createdAt: -1,
});

// Featured ads are looked up on their own for the public listing section.
productSchema.index({
  featured: 1,
  featuredScope: 1,
  featuredExpiresAt: 1,
  status: 1,
  isExpired: 1,
  category: 1,
  city: 1,
  state: 1,
});

// Expiry sweep: only rows carrying a placement with a past date.
productSchema.index({ featured: 1, featuredExpiresAt: 1 });

export const Product = mongoose.model("Product", productSchema);
