import mongoose from "mongoose";
import { Product } from "../models/productModel.js";
import { User } from "../models/userModel.js";
import { CoinTransaction } from "../models/coinTransactionModel.js";
import cloudinary from "../utils/cloudinary.js";
import getDataUri from "../utils/dataUri.js";
import {
  addCoinsToWallets,
  getBalance,
  insufficientCoinsMessage,
  spendCoinsDetailed,
  walletBalances,
  walletLabel,
} from "../utils/coinLedger.js";
import {
  FREE_AD_LIMIT,
  DUPLICATE_MESSAGE,
  INVALID_LOCATION_MESSAGE,
  allowsContact,
  countActiveFreeAds,
  findDuplicateAd,
  getMaxImagesForAdType,
  normalizeAdType,
  validateAdText,
  calculateExpiryDate,
  resolveLocation,
  getExpiryLabel,
  isExpiredAd,
  isRenewableAdType,
  stripExpiredAd,
  normalizeTelegram,
  validateTelegram,
} from "../utils/adValidation.js";

import {
  sendAdApprovalMail,
  sendAdRejectionMail,
} from "../emailVerify/sendAdStatusMail.js";
import { uniqueProductSlug } from "../utils/productSlug.js";
import { escapeRegex } from "../utils/sanitize.js";
import {
  MAX_FEATURED_ADS,
  FEATURED_SCOPES,
  activeFeaturedClauses,
  normalizeFeaturedText,
  normalizeCategoryKey,
  countActiveFeatured,
  expireFeaturedPlacements,
  effectiveFeaturedScope,
  featuredScopeValue,
  isFeaturedCurrentlyActive,
  featuredScopeClause,
  publicFeaturedMatchClauses,
  resolveFeaturedSearchLevel,
} from "../utils/featured.js";

export { MAX_FEATURED_ADS };

/**
 * Moving a featured ad to another city/state/category must respect the target
 * container's five-ad quota for the placement's own scope. Returns an error
 * message when the move would overflow, or null when it is allowed.
 */
const featuredMoveConflict = async (product, { nextCity, nextState, nextCategory }) => {
  if (!isFeaturedCurrentlyActive(product)) return null;
  const scope = effectiveFeaturedScope(product);

  if (scope === "city") {
    if (normalizeFeaturedText(nextCity) === normalizeFeaturedText(product.city)) {
      return null;
    }
    const count = await countActiveFeatured({
      scope: "city",
      value: nextCity,
      excludeId: product._id,
    });
    if (count >= MAX_FEATURED_ADS) {
      return `"${nextCity}" already has the maximum of ${MAX_FEATURED_ADS} city-featured ads. Remove a featured ad there before moving this featured ad.`;
    }
  }

  if (scope === "state") {
    if (normalizeFeaturedText(nextState) === normalizeFeaturedText(product.state)) {
      return null;
    }
    const count = await countActiveFeatured({
      scope: "state",
      value: nextState,
      excludeId: product._id,
    });
    if (count >= MAX_FEATURED_ADS) {
      return `"${nextState}" already has the maximum of ${MAX_FEATURED_ADS} state-featured ads. Remove a featured ad there before moving this featured ad.`;
    }
  }

  if (scope === "category") {
    if (
      normalizeCategoryKey(nextCategory) === normalizeCategoryKey(product.category)
    ) {
      return null;
    }
    const count = await countActiveFeatured({
      scope: "category",
      value: nextCategory,
      excludeId: product._id,
    });
    if (count >= MAX_FEATURED_ADS) {
      return `"${nextCategory}" already has the maximum of ${MAX_FEATURED_ADS} category-featured ads. Remove a featured ad there before moving this featured ad.`;
    }
  }

  return null;
};

/** Turn a spendCoinsDetailed result into the ad's persisted funding split. */
const fundingFromSpend = (spent) => ({
  bonus: spent?.bonusSpent || 0,
  bought: spent?.boughtSpent || 0,
  total: (spent?.bonusSpent || 0) + (spent?.boughtSpent || 0),
});

/** Ledger metadata describing which wallet(s) a movement touched. */
const walletMovementFields = (wallet, bonusAmount = 0, boughtAmount = 0) => ({
  wallet: walletLabel({ bonus: bonusAmount, bought: boughtAmount }) || "",
  bonusCoinsAmount: bonusAmount,
  boughtCoinsAmount: boughtAmount,
  bonusBalanceAfter: wallet?.bonusCoins ?? null,
  boughtBalanceAfter: wallet?.boughtCoins ?? null,
});

export const addProduct = async (req, res) => {
  try {
    console.log("📥 addProduct called");
    console.log("Body:", req.body);
    console.log("Files:", req.files ? `${req.files.length} files` : "no files");
    console.log("User ID:", req.id);

    let {
      title,
      whatsapp,
      contact,
      telegram,
      gender,
      services,
      category,
      state,
      city,
      location,
      age,
      about,
      terms,
      adType = "free",
    } = req.body;

    // Convert age to number
    age = parseInt(age);

    const userId = req.id;

    // Check if user has phone number set
    const user = await User.findById(userId);
    if (!user) {
      return res.status(404).json({
        success: false,
        message: "User not found",
      });
    }
    if (!user.phoneNo) {
      return res.status(400).json({
        success: false,
        message: "Please set your phone number in your profile before posting an ad",
        requiresPhoneSetup: true,
      });
    }

    /*
     * Publishing requires a verified email. The client replaces the form with a
     * verification panel; this is the enforcement that a direct API call cannot
     * skip. Editing or renewing an existing ad does not go through this handler.
     */
    if (!user.isVerified) {
      return res.status(403).json({
        success: false,
        message: "Verify your email address before posting an ad",
        requiresEmailVerification: true,
      });
    }

    // Normalize category: frontend sends slugs, convert to proper database format
    const categoryMap = {
      "call-girls": "Call Girls",
      massage: "Massage",
      "couple-friendly": "Couple Friendly",
    };

    if (categoryMap[category]) {
      category = categoryMap[category];
      console.log("📝 Normalized category to:", category);
    }

    console.log(
      "📋 Extracted fields - title:",
      title,
      "adType:",
      adType,
      "age:",
      age,
    );

    if (
      !title ||
      !whatsapp ||
      !contact ||
      !gender ||
      !services ||
      !category ||
      !state ||
      !city ||
      !age ||
      !about ||
      !terms
    ) {
      console.log("❌ Missing required fields");
      return res.status(400).json({
        success: false,
        message: "All fields are required",
      });
    }

    // Title/description rules: max length + no numbers allowed
    const textError = validateAdText({ title, about });
    if (textError) {
      return res.status(400).json({ success: false, message: textError });
    }

    // Telegram is optional: empty means "no Telegram button". A half-typed
    // handle is rejected here rather than becoming a dead link on the ad.
    const telegramError = validateTelegram(telegram);
    if (telegramError) {
      return res.status(400).json({ success: false, message: telegramError });
    }
    telegram = normalizeTelegram(telegram);

    // Only premium ads carry contact details. Free and golden drop them here so
    // the numbers are never written to the database, rather than being stored
    // and merely hidden in the UI.
    adType = normalizeAdType(adType);
    if (!allowsContact(adType)) {
      whatsapp = "";
      contact = "";
      telegram = "";
    }

    // The locality has to be one the admin configured for this city. A city with no
    // areas filed always falls back to the city itself, so a POST cannot invent
    // an area and give it its own thin page.
    const resolvedLocation = await resolveLocation(state, city, location);
    if (resolvedLocation === null) {
      return res.status(400).json({
        success: false,
        message: INVALID_LOCATION_MESSAGE,
      });
    }
    location = resolvedLocation;

    // One account cannot run the same ad twice.
    const duplicate = await findDuplicateAd(userId, { title, about });
    if (duplicate) {
      return res.status(400).json({
        success: false,
        message: DUPLICATE_MESSAGE,
        duplicateReason: duplicate.reason,
      });
    }

    // Coin costs for ad types
    const coinCosts = {
      free: 0,
      golden: 100,
      premium: 200,
    };

    const coinsNeeded = coinCosts[adType] || 0;

    // Free ads: a user can have at most FREE_AD_LIMIT at once
    if (adType === "free") {
      const freeCount = await countActiveFreeAds(userId);
      if (freeCount >= FREE_AD_LIMIT) {
        return res.status(400).json({
          success: false,
          message: `You can only have ${FREE_AD_LIMIT} free ad. Please delete or upgrade your existing free ad before posting another.`,
        });
      }
    }

    // Image limit by ad type (free=0, golden=2, premium=4)
    const maxImages = getMaxImagesForAdType(adType);
    if (req.files && req.files.length > maxImages) {
      return res.status(400).json({
        success: false,
        message:
          maxImages === 0
            ? `Free ads cannot include photos. Remove the image${req.files.length > 1 ? "s" : ""} and post again.`
            : `Maximum ${maxImages} image${maxImages > 1 ? "s" : ""} allowed for ${adType} ads.`,
      });
    }

    /*
     * Advisory pre-check only, for a fast, friendly error before any upload.
     * It is NOT the guard: between here and the deduction below sits the whole
     * Cloudinary round-trip, so this value is already stale by the time it
     * would matter. spendCoins is what actually prevents an overdraft.
     */
    const walletBefore = walletBalances(user);
    if (adType !== "free" && walletBefore.coins < coinsNeeded) {
      return res.status(400).json({
        success: false,
        message: `Insufficient coins. You need ${coinsNeeded} coins for a ${adType} ad. You have ${walletBefore.coins} coins.`,
      });
    }

    // Handle multiple image uploads FIRST (before deducting coins)
    console.log("📸 Processing", req.files?.length || 0, "images");

    let productImg = [];

    if (req.files && req.files.length > 0) {
      for (let file of req.files) {
        try {
          console.log("⬆️ Uploading file:", file.originalname);

          const fileUri = getDataUri(file);

          const result = await cloudinary.uploader.upload(fileUri, {
            folder: "mern_products",

            quality: "auto",
            fetch_format: "auto",

            transformation: [
              // BASE IMAGE SIZE
              {
                width: 500,
                height: 500,
                crop: "fill",
                gravity: "auto",
              },

              // ✅ CENTER BIG WATERMARK
              {
                overlay: "watermark",
                flags: "relative",
                width: "0.6", // 60% of image width (adjust if needed)
                crop: "scale",
                gravity: "center",
                opacity: 50, // adjust visibility
              },
            ],
          });

          console.log("✅ Uploaded:", result.secure_url);

          productImg.push({
            url: result.secure_url,
            public_id: result.public_id,
          });
        } catch (uploadError) {
          console.error("❌ Cloudinary upload error:", uploadError);
          throw uploadError;
        }
      }
    }
    /**
     * NOW deduct coins, after the images are safely uploaded.
     *
     * `spendCoins` performs the affordability check and the decrement in one
     * atomic update. The earlier check was advisory only — it cannot be the real
     * guard, because it runs before the upload above, so for the whole duration
     * of the Cloudinary round-trip another request can spend the same coins.
     * Two requests arriving together used to both pass that check and both
     * deduct, which is how an account ends up at a negative balance holding an
     * ad it never paid for.
     */
    let updatedUser = null;
    let spend = null;
    if (adType !== "free" && coinsNeeded > 0) {
      // Bonus-first atomic spend; the returned split is stored on the ad so a
      // later rejection refunds each wallet exactly what it paid.
      spend = await spendCoinsDetailed(userId, coinsNeeded);

      if (!spend) {
        // Lost the race (or the balance was never there). Do not create the ad,
        // and do not leave the images we just uploaded orphaned in Cloudinary.
        await Promise.all(
          productImg.map((img) =>
            cloudinary.uploader
              .destroy(img.public_id)
              .catch((err) =>
                console.error("Cloudinary cleanup error:", err.message),
              ),
          ),
        );

        const coins = await getBalance(userId);
        return res.status(400).json({
          success: false,
          message: insufficientCoinsMessage(coinsNeeded, coins, adType),
        });
      }

      updatedUser = spend.user;
    }

    // create a product in DB
    console.log("💾 Creating product in database");
    const newProduct = await Product.create({
      userId,
      title,
      slug: await uniqueProductSlug(title),
      whatsapp,
      contact,
      telegram,
      gender,
      services,
      category,
      state,
      city,
      location,
      age,
      about,
      terms,
      adType,
      productImg,
      coinFunding: fundingFromSpend(spend),
    });

    // Save coin transaction record if coins were deducted
    if (adType !== "free" && coinsNeeded > 0) {
      console.log("💳 Creating CoinTransaction record for new ad:");
      console.log("   - userId:", userId, "(type:", typeof userId, ")");
      console.log("   - coinsAmount:", coinsNeeded);
      console.log("   - adType:", adType);
      console.log("   - adId:", newProduct._id);

      try {
        const spendWallet = walletBalances(spend?.user);
        const transaction = await CoinTransaction.create({
          userId,
          transactionType: "deducted",
          coinsAmount: coinsNeeded,
          balanceAfter: spendWallet.coins,
          adId: newProduct._id,
          adType: adType,
          ...walletMovementFields(
            spendWallet,
            spend?.bonusSpent || 0,
            spend?.boughtSpent || 0,
          ),
          reason: `Coins deducted for ${adType} advertisement "${title}"`,
          status: "completed",
        });
        // Ensure record is persisted
        await transaction.save();
        console.log("✅ CoinTransaction saved successfully");
        console.log("   - Transaction ID:", transaction._id);
        console.log(
          "   - Stored userId:",
          transaction.userId,
          "(type:",
          typeof transaction.userId,
          ")",
        );
        console.log("   - Stored amount:", transaction.coinsAmount);
      } catch (txnError) {
        console.error("❌ Error creating coin transaction:", txnError.message);
        console.error("❌ Error details:", txnError);
        // Don't fail the entire process
      }
    }

    console.log("✅ Product created:", newProduct._id);

    // Fetch current wallet balances to return in response
    const userWithCoins = await User.findById(userId)
      .select("coins bonusCoins boughtCoins")
      .lean();
    const currentWallet = walletBalances(userWithCoins);

    return res.status(200).json({
      success: true,
      message: "Advertisement added successfully",
      product: newProduct,
      coins: currentWallet.coins,
      bonusCoins: currentWallet.bonusCoins,
      boughtCoins: currentWallet.boughtCoins,
    });
  } catch (error) {
    console.error("❌ addProduct error:", error.message);
    console.error("Error stack:", error.stack);
    console.error("Full error object:", JSON.stringify(error, null, 2));

    return res.status(500).json({
      success: false,
      message: error.message || "Failed to add advertisement",
      errorType: error.name,
      details:
        process.env.NODE_ENV === "development" ? error.message : undefined,
    });
  }
};

const PUBLIC_CATALOGUE_FILTER = {
  $or: [
    {
      status: "approved",
      isExpired: false,
      approvalDate: { $ne: null, $exists: true },
      expiryDate: { $ne: null, $exists: true },
    },
    { isExpired: true },
    { status: "expired" },
  ],
};

export const getAllProduct = async (req, res) => {
  try {
    /*
     * Cheap sitemap index mode: instead of streaming the full ~10 MB catalogue
     * (all descriptions/photos/contact fields) to compute the handful of
     * category+city pages that exist, group in Mongo and return one tiny row
     * per city/category with its latest update stamp.
     */
    if (String(req?.query?.view || "").toLowerCase() === "index") {
      const rows = await Product.aggregate([
        { $match: PUBLIC_CATALOGUE_FILTER },
        {
          $group: {
            _id: { category: "$category", city: "$city" },
            updatedAt: { $max: { $ifNull: ["$updatedAt", "$createdAt"] } },
          },
        },
      ]).allowDiskUse(true);

      res.setHeader("Cache-Control", "public, max-age=60, s-maxage=300");
      return res.status(200).json({
        success: true,
        products: rows
          .filter((row) => row?._id?.category && row?._id?.city)
          .map((row) => ({
            _id: `${row._id.category}/${row._id.city}`,
            category: row._id.category,
            city: row._id.city,
            location: "",
            createdAt: row.updatedAt,
            updatedAt: row.updatedAt,
          })),
      });
    }

    /*
     * The public catalogue contains live ads and expired ones.
     *
     * Expired ads stay in the list so their city/category page still has
     * inventory and their detail URL resolves, but `stripExpiredAd` removes the
     * photos and contact fields below. A pending or rejected ad (that has not
     * expired) is still absent.
     *
     * `isExpired: true` also catches the legacy `rejected + isExpired` rows
     * before the migration has run, so a deployment does not briefly 404 every
     * expired profile.
     */
    const products = await Product.find(PUBLIC_CATALOGUE_FILTER)
      .lean()
      .exec();

    if (!products || products.length === 0) {
      return res.status(404).json({
        success: false,
        message: "No advertisement available",
        products: [],
      });
    }

    // Sort products by type (premium -> golden -> free) then by creation date,
    // with every expired ad after all live ads, including live free ones.
    const typeOrder = { premium: 0, golden: 1, free: 2 };
    products.sort((a, b) => {
      const expiredA = isExpiredAd(a) ? 1 : 0;
      const expiredB = isExpiredAd(b) ? 1 : 0;
      if (expiredA !== expiredB) return expiredA - expiredB;

      const typeA = typeOrder[a.adType] !== undefined ? typeOrder[a.adType] : 2;
      const typeB = typeOrder[b.adType] !== undefined ? typeOrder[b.adType] : 2;

      if (typeA !== typeB) {
        return typeA - typeB;
      }
      // If same type, sort by newest first
      return new Date(b.createdAt) - new Date(a.createdAt);
    });

    return res.status(200).json({
      success: true,
      products: products.map(stripExpiredAd),
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

/**
 * GET /api/v1/product/:productId
 *
 * Public single-ad lookup, used by the Next.js detail page. The path segment
 * may be the legacy database id or the current title slug.
 *
 * Why this exists: the frontend used to resolve a profile by downloading the
 * entire catalogue from /getallproducts and indexing it by id. That payload has
 * grown past 4.6 MB, which is over Next.js's 2 MB limit for a single
 * `unstable_cache` entry, so the cache write failed and the index could be
 * missing an ad that was already approved - the ad then 404'd on its own page.
 * One id in, one ad out, with a response small enough to cache.
 *
 * Visibility is deliberately identical to getAllProduct: live approved ads and
 * expired ads (stripped of photos/contact) are public. Pending and rejected ads
 * are not, so this endpoint answers 404 for them just as the catalogue omits
 * them. Keeping the two filters in step is what stops this endpoint becoming a
 * way to read an unapproved ad by guessing its id.
 */
export const getPublicProductById = async (req, res) => {
  try {
    const { productId: identifier } = req.params;

    /*
     * Accept either the old database id or the new title slug.
     *
     * Existing links and admin screens still use `_id`; public detail URLs use
     * `slug`. Supporting both here means an old link keeps working while the
     * frontend 308s it to the readable URL, and the slug lookup never needs a
     * second endpoint or a full catalogue download.
     */
    const lookup = mongoose.isValidObjectId(identifier)
      ? { _id: identifier }
      : { slug: String(identifier || "").toLowerCase() };

    const product = await Product.findOne({
      ...lookup,
      $or: [
        {
          status: "approved",
          isExpired: false,
          approvalDate: { $ne: null, $exists: true },
          expiryDate: { $ne: null, $exists: true },
        },
        { isExpired: true },
        { status: "expired" },
      ],
    })
      .lean()
      .exec();

    if (!product) {
      return res.status(404).json({
        success: false,
        message: "Advertisement not found",
      });
    }

    return res.status(200).json({
      success: true,
      product: stripExpiredAd(product),
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

export const deleteProduct = async (req, res) => {
  try {
    const { productId } = req.params;
    const userId = req.id;
    const userRole = req.user?.role;

    const product = await Product.findById(productId);
    if (!product) {
      return res.status(404).json({
        success: false,
        message: "Product not found",
      });
    }

    // Check ownership - only owner or admin can delete
    const isOwner = product.userId.toString() === userId.toString();
    const isAdmin = userRole === "admin";

    if (!isOwner && !isAdmin) {
      return res.status(403).json({
        success: false,
        message: "You are not authorized to delete this product",
      });
    }

    // Delete images from cloudinary
    if (product.productImg && product.productImg.length > 0) {
      for (let img of product.productImg) {
        const result = await cloudinary.uploader.destroy(img.public_id);
      }
    }

    // Delete product from MongoDB
    await Product.findByIdAndDelete(productId);
    return res.status(200).json({
      success: true,
      message: "Product deleted successfully",
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

export const updateProduct = async (req, res) => {
  try {
    const { productId } = req.params;

    const {
      title,
      whatsapp,
      contact,
      telegram,
      gender,
      services,
      category,
      state,
      city,
      location,
      age,
      about,
      terms,
      adType,
      existingImages,
      renew,
    } = req.body;

    const userId = req.id;
    const userRole = req.user?.role;
    const wantsRenew = String(renew) === "1" || String(renew) === "true";

    // Check if user has phone number set
    const userForPhone = await User.findById(userId);
    if (!userForPhone) {
      return res.status(404).json({
        success: false,
        message: "User not found",
      });
    }
    if (!userForPhone.phoneNo) {
      return res.status(400).json({
        success: false,
        message: "Please set your phone number in your profile before updating an ad",
        requiresPhoneSetup: true,
      });
    }

    const product = await Product.findById(productId);

    if (!product) {
      return res.status(404).json({
        success: false,
        message: "Product not found",
      });
    }

    // ---------------------------
    // AUTH CHECK
    // ---------------------------
    const isOwner = product.userId.toString() === userId.toString();
    const isAdmin = userRole === "admin";

    if (!isOwner && !isAdmin) {
      return res.status(403).json({
        success: false,
        message: "You are not authorized to update this product",
      });
    }

    /*
     * Renewal is a purchase made by the ad's owner from their own coin
     * balance. An admin correcting someone else's ad uses the admin edit
     * endpoint, which does not charge coins or change status.
     */
    if (wantsRenew && !isOwner) {
      return res.status(403).json({
        success: false,
        message: "Only the owner can renew this advertisement.",
      });
    }

    /*
     * An expired ad is not edited through the normal edit path. That path puts
     * the ad back to `pending` (and charges for a paid plan), which would let an
     * expired ad be resubmitted as Free and bypass the Renew flow. Expired ads
     * have to go through `renew=1`, which is restricted to Golden/Premium and
     * makes the ad live immediately.
     */
    if (isExpiredAd(product) && !wantsRenew) {
      return res.status(400).json({
        success: false,
        message:
          "This ad has expired. Renew it as Golden or Premium to make it live again.",
        requiresRenewal: true,
      });
    }

    if (wantsRenew && !isExpiredAd(product)) {
      return res.status(400).json({
        success: false,
        message: "Only expired ads can be renewed.",
      });
    }

    // Title/description rules: max length + no numbers allowed
    const textError = validateAdText({ title, about });
    if (textError) {
      return res.status(400).json({ success: false, message: textError });
    }

    // Target ad type (final type after this update)
    const newAdType = normalizeAdType(adType ?? product.adType);

    if (wantsRenew && !isRenewableAdType(newAdType)) {
      return res.status(400).json({
        success: false,
        message: "Expired ads can only be renewed as Golden or Premium.",
      });
    }

    // Only premium ads keep contact details, so downgrading a premium ad to
    // free or golden clears the numbers rather than leaving them stored on a
    // page that no longer renders them.
    const keepsContact = allowsContact(newAdType);
    const nextWhatsapp = keepsContact ? (whatsapp ?? product.whatsapp) : "";
    const nextContact = keepsContact ? (contact ?? product.contact) : "";

    // Telegram stays optional, and an omitted field on an API edit means "keep
    // the current one". The form always sends it (empty to clear it), which is
    // why `??` rather than `||` is used here.
    const telegramError = validateTelegram(telegram ?? product.telegram);
    if (telegramError) {
      return res.status(400).json({ success: false, message: telegramError });
    }
    const nextTelegram = keepsContact
      ? normalizeTelegram(telegram ?? product.telegram)
      : "";

    // The locality has to be one the admin configured for the city this edit is
    // saving, which may be a different city from the one it was posted in.
    const nextState = state ?? product.state;
    const nextCity = city ?? product.city;
    const resolvedLocation = await resolveLocation(
      nextState,
      nextCity,
      location ?? product.location,
    );
    if (resolvedLocation === null) {
      return res.status(400).json({
        success: false,
        message: INVALID_LOCATION_MESSAGE,
      });
    }

    // A featured ad moving to another city/state/category must respect the
    // target scope container's quota too.
    const featuredMoveError = await featuredMoveConflict(product, {
      nextCity,
      nextState,
      nextCategory: category ?? product.category,
    });
    if (featuredMoveError) {
      return res.status(400).json({
        success: false,
        message: featuredMoveError,
      });
    }

    // The same duplicate rule as posting, ignoring this ad's own row.
    const duplicate = await findDuplicateAd(
      product.userId,
      { title: title ?? product.title, about: about ?? product.about },
      productId,
    );
    if (duplicate) {
      return res.status(400).json({
        success: false,
        message: DUPLICATE_MESSAGE,
        duplicateReason: duplicate.reason,
      });
    }

    // Free ads: a user can have at most FREE_AD_LIMIT at once (excluding this ad)
    if (newAdType === "free") {
      const freeCount = await countActiveFreeAds(userId, productId);
      if (freeCount >= FREE_AD_LIMIT) {
        return res.status(400).json({
          success: false,
          message: `You can only have ${FREE_AD_LIMIT} free ad. Please delete or upgrade one of your existing free ads before switching this ad to free.`,
        });
      }
    }

    // Image limit by target ad type (free=0, golden=2, premium=4)
    const maxImages = getMaxImagesForAdType(newAdType);
    const imageLimitMessage = (kept, adding) =>
      maxImages === 0
        ? `${newAdType === "free" ? "Free" : newAdType} ads cannot include photos. Remove the photo${kept + adding > 1 ? "s" : ""} and save again.`
        : `Maximum ${maxImages} image${maxImages > 1 ? "s" : ""} allowed for ${newAdType} ads${kept + adding > 0 ? ` (you have ${kept} saved and are adding ${adding})` : ""}.`;

    const incomingFiles = req.files?.length || 0;
    if (incomingFiles > maxImages) {
      return res.status(400).json({
        success: false,
        message: imageLimitMessage(0, incomingFiles),
      });
    }

    // ---------------------------
    // SAFE IMAGE ARRAY
    // ---------------------------
    let updatedImages = Array.isArray(product.productImg)
      ? [...product.productImg]
      : [];

    // Parse which existing images to keep BEFORE deleting anything, so the
    // total image count can be validated without destroying cloudinary files.
    let keepIds = [];
    if (existingImages) {
      try {
        keepIds = JSON.parse(existingImages);
        if (!Array.isArray(keepIds)) keepIds = [];
      } catch (err) {
        console.error("❌ existingImages parse error:", err.message);
        keepIds = [];
      }
    }

    // A free ad carries no photos, so downgrading one drops whatever it had
    // instead of failing the save with "free ads cannot include photos" on the
    // user's own earlier images.
    if (maxImages === 0) {
      keepIds = [];
    }

    const keptImages = updatedImages.filter((img) =>
      keepIds.includes(img.public_id),
    );

    if (keptImages.length + incomingFiles > maxImages) {
      return res.status(400).json({
        success: false,
        message: imageLimitMessage(keptImages.length, incomingFiles),
      });
    }

    /*
     * Images the owner dropped are remembered here but NOT destroyed yet.
     *
     * The coin check below can still fail, and a failed renewal/update must not
     * leave the ad with its old photos already deleted. Removal happens only
     * after the spend succeeds, and uploads made during this request are
     * destroyed if it does not.
     */
    const removeImages = updatedImages.filter(
      (img) => !keepIds.includes(img.public_id),
    );
    updatedImages = keptImages;
    const newlyUploaded = [];

    // ---------------------------
    // UPLOAD NEW IMAGES (WITH IMAGE WATERMARK)
    // ---------------------------
    if (req.files && req.files.length > 0) {
      for (let file of req.files) {
        try {
          const fileUri = getDataUri(file);

          const result = await cloudinary.uploader.upload(fileUri, {
            folder: "mern_products",
            quality: "auto",
            fetch_format: "auto",

            transformation: [
              // BASE IMAGE
              {
                width: 500,
                height: 500,
                crop: "fill",
                gravity: "auto",
              },

              // ---------------------------
              // IMAGE WATERMARK (CENTER)
              // ---------------------------
              {
                overlay: "watermark", // MUST EXIST in Cloudinary
                flags: "relative",
                width: "0.6", // 60% width watermark
                crop: "scale",
                gravity: "center",
                opacity: 40,
              },
            ],
          });

          const uploaded = {
            url: result.secure_url,
            public_id: result.public_id,
          };
          updatedImages.push(uploaded);
          newlyUploaded.push(uploaded);
        } catch (err) {
          console.error("❌ Cloudinary upload failed:", err.message);
        }
      }
    }

    const discardNewUploads = async () => {
      await Promise.all(
        newlyUploaded.map((img) =>
          cloudinary.uploader
            .destroy(img.public_id)
            .catch((err) =>
              console.error("Cloudinary cleanup error:", err.message),
            ),
        ),
      );
    };

    // Coin costs for ad types
    const coinCosts = {
      free: 0,
      golden: 100,
      premium: 200,
    };

    // newAdType is computed earlier (used for image/quota validation)
    const coinsNeeded = coinCosts[newAdType] || 0;

    // Check if user has enough coins for paid ads when resubmitting
    let updatedUser = null;
    let spend = null;
    if (newAdType !== "free" && coinsNeeded > 0) {
      const user = await User.findById(userId);

      if (!user) {
        await discardNewUploads();
        return res.status(404).json({
          success: false,
          message: "User not found",
        });
      }

      const walletBefore = walletBalances(user);
      if (walletBefore.coins < coinsNeeded) {
        await discardNewUploads();
        return res.status(400).json({
          success: false,
          message: `Insufficient coins. You need ${coinsNeeded} coins for a ${newAdType} ad. You have ${walletBefore.coins} coins.`,
        });
      }

      // Deduct coins for resubmission/renewal. Atomic split-wallet spend:
      // bonus-first, then bought (so the ad records exactly which wallet paid).
      spend = await spendCoinsDetailed(userId, coinsNeeded);

      if (!spend) {
        await discardNewUploads();
        return res.status(400).json({
          success: false,
          message: insufficientCoinsMessage(
            coinsNeeded,
            await getBalance(userId),
            newAdType,
          ),
        });
      }

      updatedUser = spend.user;
      console.log(
        `💳 Deducted ${coinsNeeded} coins for ${newAdType} ad ${wantsRenew ? "renewal" : "resubmission"} (bonus ${spend.bonusSpent}, bought ${spend.boughtSpent}). New balance: ${walletBalances(updatedUser).coins}`,
      );

      // Create coin transaction record
      try {
        const afterWallet = walletBalances(updatedUser);
        await CoinTransaction.create({
          userId,
          transactionType: "deducted",
          coinsAmount: coinsNeeded,
          balanceAfter: afterWallet.coins,
          adId: productId,
          adType: newAdType,
          ...walletMovementFields(
            afterWallet,
            spend.bonusSpent,
            spend.boughtSpent,
          ),
          reason: `Coins deducted for ${newAdType} advertisement ${wantsRenew ? "renewal" : "resubmission"} "${title ?? product.title}"`,
          status: "completed",
        });
        console.log(
          `✅ CoinTransaction created for ${wantsRenew ? "renewal" : "resubmission"}`,
        );
      } catch (txnError) {
        console.error("❌ Error creating coin transaction:", txnError.message);
        // Don't fail the update if transaction logging fails
      }
    }

    // The spend succeeded (or the ad is free), so the dropped images can now be
    // removed safely.
    for (let img of removeImages) {
      try {
        await cloudinary.uploader.destroy(img.public_id);
      } catch (err) {
        console.error("❌ Cloudinary delete error:", err.message);
      }
    }

    // ---------------------------
    // UPDATE FIELDS
    // ---------------------------
    const nextTitle = title ?? product.title;
    if (nextTitle !== product.title || !product.slug) {
      product.slug = await uniqueProductSlug(nextTitle, product._id);
    }
    product.title = nextTitle;
    product.whatsapp = nextWhatsapp;
    product.contact = nextContact;
    product.telegram = nextTelegram;
    product.gender = gender ?? product.gender;
    product.services = services ?? product.services;

    // Normalize category before saving
    let normalizedCategory = category;
    if (category) {
      const categoryMap = {
        "call-girls": "Call Girls",
        massage: "Massage",
        "couple-friendly": "Couple Friendly",
      };
      if (categoryMap[category]) {
        normalizedCategory = categoryMap[category];
      }
    }
    product.category = normalizedCategory ?? product.category;

    product.state = state ?? product.state;
    product.city = city ?? product.city;
    // The already-validated locality, not the raw submitted value: an edit that
    // leaves the area blank on a city that has areas clears it to the city.
    product.location = resolvedLocation;
    product.age = age ?? product.age;
    product.about = about ?? product.about;
    product.terms = terms ?? product.terms;
    product.adType = newAdType;
    product.productImg = updatedImages;

    /*
     * The refund breakdown always describes the coin charge currently attached
     * to this ad. Paid edits/renewals just replaced it with the new spend;
     * downgrading to Free clears any earlier paid funding so rejecting the free
     * ad can never refund the old plan's coins.
     */
    if (spend) {
      product.coinFunding = fundingFromSpend(spend);
    } else if (newAdType === "free") {
      product.coinFunding = { bonus: 0, bought: 0, total: 0 };
    }

    if (wantsRenew) {
      /*
       * Renewal is a purchase, not a moderation event: the ad goes live as soon
       * as the coins are spent, with a fresh window measured from now. This is
       * the same expiry helper approval uses, so a renewed Golden gets exactly
       * the four days an approved Golden gets.
       */
      const approvalDate = new Date();
      product.status = "approved";
      product.isExpired = false;
      product.rejectReason = "";
      product.approvalDate = approvalDate;
      product.expiryDate = calculateExpiryDate(newAdType, approvalDate);
      product.coinsRefunded = false;
    } else {
      // A normal edit is re-moderated. A fresh paid charge is not refunded yet,
      // even if an earlier version of this ad was.
      product.status = "pending";
      if (spend) product.coinsRefunded = false;
    }

    await product.save();

    // ---------------------------
    // USER COINS
    // ---------------------------
    if (!updatedUser) {
      updatedUser = await User.findById(userId)
        .select("coins bonusCoins boughtCoins")
        .lean();
    }
    const walletAfter = walletBalances(updatedUser);

    return res.status(200).json({
      success: true,
      message: wantsRenew
        ? `Advertisement renewed as ${newAdType} and live for ${getExpiryLabel(newAdType)}${coinsNeeded > 0 ? `. ${coinsNeeded} coins deducted` : ""}.`
        : coinsNeeded > 0
          ? `Product updated successfully and ${coinsNeeded} coins deducted for resubmission`
          : "Product updated successfully",
      product,
      coins: walletAfter.coins,
      bonusCoins: walletAfter.bonusCoins,
      boughtCoins: walletAfter.boughtCoins,
      coinsDeducted: coinsNeeded,
      renewed: wantsRenew,
      status: product.status,
    });
  } catch (error) {
    console.error("🔥 UPDATE ERROR:", error);

    return res.status(500).json({
      success: false,
      message: error.message || "Internal Server Error",
    });
  }
};

/**
 * Admin edit for any ad.
 *
 * This is deliberately separate from `updateProduct`: an admin is correcting an
 * existing listing, not resubmitting it. There is no owner phone requirement,
 * no coin charge and no change to status, approval date or expiry date. A live
 * ad stays live, a pending ad stays pending, and an expired ad stays expired
 * (its public media/contact remain hidden until the owner renews it).
 */
export const adminUpdateProduct = async (req, res) => {
  try {
    const { adId } = req.params;
    const {
      title,
      whatsapp,
      contact,
      telegram,
      gender,
      services,
      category,
      state,
      city,
      location,
      age,
      about,
      terms,
      adType,
      existingImages,
    } = req.body;

    const product = await Product.findById(adId);
    if (!product) {
      return res.status(404).json({
        success: false,
        message: "Advertisement not found",
      });
    }

    const textError = validateAdText({
      title: title ?? product.title,
      about: about ?? product.about,
    });
    if (textError) {
      return res.status(400).json({ success: false, message: textError });
    }

    const newAdType = normalizeAdType(adType ?? product.adType);
    const keepsContact = allowsContact(newAdType);
    const nextWhatsapp = keepsContact ? (whatsapp ?? product.whatsapp) : "";
    const nextContact = keepsContact ? (contact ?? product.contact) : "";

    const telegramError = validateTelegram(telegram ?? product.telegram);
    if (telegramError) {
      return res.status(400).json({ success: false, message: telegramError });
    }
    const nextTelegram = keepsContact
      ? normalizeTelegram(telegram ?? product.telegram)
      : "";

    const nextState = state ?? product.state;
    const nextCity = city ?? product.city;
    const resolvedLocation = await resolveLocation(
      nextState,
      nextCity,
      location ?? product.location,
    );
    if (resolvedLocation === null) {
      return res.status(400).json({
        success: false,
        message: INVALID_LOCATION_MESSAGE,
      });
    }

    // A featured ad moving to another city/state/category must respect the
    // target scope container's quota too.
    const featuredMoveError = await featuredMoveConflict(product, {
      nextCity,
      nextState,
      nextCategory: category ?? product.category,
    });
    if (featuredMoveError) {
      return res.status(400).json({
        success: false,
        message: featuredMoveError,
      });
    }

    const duplicate = await findDuplicateAd(
      product.userId,
      { title: title ?? product.title, about: about ?? product.about },
      adId,
    );
    if (duplicate) {
      return res.status(400).json({
        success: false,
        message: DUPLICATE_MESSAGE,
        duplicateReason: duplicate.reason,
      });
    }

    const maxImages = getMaxImagesForAdType(newAdType);
    const imageLimitMessage = (kept, adding) =>
      maxImages === 0
        ? `${newAdType === "free" ? "Free" : newAdType} ads cannot include photos. Remove the photo${kept + adding > 1 ? "s" : ""} and save again.`
        : `Maximum ${maxImages} image${maxImages > 1 ? "s" : ""} allowed for ${newAdType} ads${kept + adding > 0 ? ` (you have ${kept} saved and are adding ${adding})` : ""}.`;

    const incomingFiles = req.files?.length || 0;
    if (incomingFiles > maxImages) {
      return res.status(400).json({
        success: false,
        message: imageLimitMessage(0, incomingFiles),
      });
    }

    let updatedImages = Array.isArray(product.productImg)
      ? [...product.productImg]
      : [];

    /*
     * If `existingImages` is omitted entirely, keep every saved image. That is
     * the safe default for an API caller correcting one field; an explicit
     * array is how the form says which images it removed.
     */
    let keepIds;
    if (existingImages === undefined) {
      keepIds = updatedImages.map((img) => img.public_id);
    } else {
      keepIds = [];
      try {
        const parsed = JSON.parse(existingImages);
        if (Array.isArray(parsed)) keepIds = parsed;
      } catch (err) {
        console.error("❌ existingImages parse error:", err.message);
        keepIds = [];
      }
    }

    if (maxImages === 0) keepIds = [];

    const keptImages = updatedImages.filter((img) =>
      keepIds.includes(img.public_id),
    );

    if (keptImages.length + incomingFiles > maxImages) {
      return res.status(400).json({
        success: false,
        message: imageLimitMessage(keptImages.length, incomingFiles),
      });
    }

    const removeImages = updatedImages.filter(
      (img) => !keepIds.includes(img.public_id),
    );
    updatedImages = keptImages;

    if (req.files && req.files.length > 0) {
      for (let file of req.files) {
        try {
          const fileUri = getDataUri(file);
          const result = await cloudinary.uploader.upload(fileUri, {
            folder: "mern_products",
            quality: "auto",
            fetch_format: "auto",
            transformation: [
              {
                width: 500,
                height: 500,
                crop: "fill",
                gravity: "auto",
              },
              {
                overlay: "watermark",
                flags: "relative",
                width: "0.6",
                crop: "scale",
                gravity: "center",
                opacity: 40,
              },
            ],
          });

          updatedImages.push({
            url: result.secure_url,
            public_id: result.public_id,
          });
        } catch (err) {
          console.error("❌ Cloudinary upload failed:", err.message);
        }
      }
    }

    for (let img of removeImages) {
      try {
        await cloudinary.uploader.destroy(img.public_id);
      } catch (err) {
        console.error("❌ Cloudinary delete error:", err.message);
      }
    }

    const nextTitle = title ?? product.title;
    if (nextTitle !== product.title || !product.slug) {
      product.slug = await uniqueProductSlug(nextTitle, product._id);
    }
    product.title = nextTitle;
    product.whatsapp = nextWhatsapp;
    product.contact = nextContact;
    product.telegram = nextTelegram;
    product.gender = gender ?? product.gender;
    product.services = services ?? product.services;

    let normalizedCategory = category;
    if (category) {
      const categoryMap = {
        "call-girls": "Call Girls",
        massage: "Massage",
        "couple-friendly": "Couple Friendly",
      };
      if (categoryMap[category]) normalizedCategory = categoryMap[category];
    }
    product.category = normalizedCategory ?? product.category;

    product.state = state ?? product.state;
    product.city = city ?? product.city;
    product.location = resolvedLocation;
    product.age = age ?? product.age;
    product.about = about ?? product.about;
    product.terms = terms ?? product.terms;
    product.adType = newAdType;
    product.productImg = updatedImages;

    // Status, approvalDate, expiryDate, isExpired and coinsRefunded are
    // intentionally untouched.
    await product.save();

    return res.status(200).json({
      success: true,
      message: "Advertisement updated successfully",
      product,
    });
  } catch (error) {
    console.error("🔥 ADMIN UPDATE ERROR:", error);
    return res.status(500).json({
      success: false,
      message: error.message || "Internal Server Error",
    });
  }
};

/**
 * PUT /api/v1/product/admin/featured/:adId
 *
 * Admin-only featured placement control.
 *   { featured: true, scope: "city"|"state"|"category"|"global", durationDays }
 *   { featured: false }
 *
 * Each exact scope container (one city, one state, one category, or the single
 * global list) allows MAX_FEATURED_ADS active placements. A placement expires
 * automatically after durationDays and its overlay fields are cleared.
 */
export const setFeaturedAd = async (req, res) => {
  try {
    const { adId } = req.params;
    const now = new Date();
    await expireFeaturedPlacements(now);
    const ad = await Product.findById(adId);
    if (!ad) {
      return res.status(404).json({
        success: false,
        message: "Advertisement not found",
      });
    }

    let desired;
    if (typeof req.body?.featured === "boolean") {
      desired = req.body.featured;
    } else if (req.body?.featured === "true" || req.body?.featured === "false") {
      desired = req.body.featured === "true";
    } else if (req.body?.featured === 1 || req.body?.featured === 0) {
      desired = Boolean(Number(req.body.featured));
    } else if (typeof req.body?.featured === "string" && req.body.featured !== "") {
      desired = Boolean(req.body.featured) && req.body.featured !== "false";
    } else {
      desired = !isFeaturedCurrentlyActive(ad, now);
    }

    if (!desired) {
      const updatedAd = await Product.findByIdAndUpdate(
        adId,
        {
          $set: {
            featured: false,
            featuredScope: "",
            featuredStartedAt: null,
            featuredExpiresAt: null,
          },
        },
        { new: true },
      );
      const featuredCount = await countActiveFeatured({ now });
      return res.status(200).json({
        success: true,
        message: `Advertisement removed from featured${ad.city ? ` (${ad.city})` : ""}`,
        ad: updatedAd,
        featured: false,
        featuredScope: "",
        featuredExpiresAt: null,
        featuredCount,
        scopeFeaturedCount: 0,
        featuredLimit: MAX_FEATURED_ADS,
        featuredPerCityLimit: MAX_FEATURED_ADS,
        featuredPerScopeLimit: MAX_FEATURED_ADS,
      });
    }

    const scope = String(
      req.body?.scope || req.body?.featuredScope || "",
    )
      .trim()
      .toLowerCase();
    if (!FEATURED_SCOPES.includes(scope)) {
      return res.status(400).json({
        success: false,
        message:
          "Choose where the ad is featured: city only, state-wide, category-wide or global.",
      });
    }

    const rawDays = req.body?.durationDays ?? req.body?.duration ?? req.body?.days;
    const durationDays = Number(rawDays);
    if (
      !Number.isInteger(durationDays) ||
      durationDays < 1 ||
      durationDays > 365
    ) {
      return res.status(400).json({
        success: false,
        message:
          "Choose how long the ad stays featured: enter a whole number of days from 1 to 365.",
      });
    }

    const scopeValue = featuredScopeValue(ad, scope);
    if (
      scope !== "global" &&
      !String(scopeValue || "").trim()
    ) {
      return res.status(400).json({
        success: false,
        message: `This ad has no ${scope} set, so it cannot be featured at ${scope} scope.`,
      });
    }

    const alreadyFeatured = isFeaturedCurrentlyActive(ad, now);
    const existingScope = effectiveFeaturedScope(ad);
    const keepsExistingSlot = alreadyFeatured && existingScope === scope;

    if (!keepsExistingSlot) {
      const scopeFeaturedCount = await countActiveFeatured({
        scope,
        value: scope === "global" ? undefined : scopeValue,
        excludeId: ad._id,
        now,
      });
      if (scopeFeaturedCount >= MAX_FEATURED_ADS) {
        const scopeLabel =
          scope === "global"
            ? "the global list"
            : `${scope} "${scopeValue}"`;
        return res.status(400).json({
          success: false,
          message: `Up to ${MAX_FEATURED_ADS} ads can be featured in each ${scope === "global" ? "global list" : scope}. ${scopeLabel} is full — remove a featured ad there first.`,
          scope,
          featuredScope: scope,
          scopeValue: scope === "global" ? "global" : scopeValue,
          scopeFeaturedCount,
          featuredLimit: MAX_FEATURED_ADS,
          featuredPerCityLimit: MAX_FEATURED_ADS,
          featuredPerScopeLimit: MAX_FEATURED_ADS,
        });
      }
    }

    const featuredStartedAt = now;
    const featuredExpiresAt = new Date(
      now.getTime() + durationDays * 24 * 60 * 60 * 1000,
    );

    // Targeted update rather than ad.save(): legacy ads may not satisfy every
    // current schema validator, and this only changes the placement overlay.
    const updatedAd = await Product.findByIdAndUpdate(
      adId,
      {
        $set: {
          featured: true,
          featuredScope: scope,
          featuredStartedAt,
          featuredExpiresAt,
        },
      },
      { new: true },
    );

    const [featuredCount, scopeFeaturedCount] = await Promise.all([
      countActiveFeatured({ now }),
      countActiveFeatured({
        scope,
        value: scope === "global" ? undefined : scopeValue,
        now,
      }),
    ]);

    return res.status(200).json({
      success: true,
      message: `Advertisement featured (${scope === "global" ? "global" : `${scope}: ${scopeValue}`}) for ${durationDays} day${durationDays === 1 ? "" : "s"}`,
      ad: updatedAd,
      featured: true,
      featuredScope: scope,
      featuredScopeValue: scope === "global" ? "global" : scopeValue,
      featuredStartedAt,
      featuredExpiresAt,
      durationDays,
      featuredCount,
      scopeFeaturedCount,
      cityFeaturedCount:
        scope === "city" ? scopeFeaturedCount : undefined,
      featuredCity: ad.city || "",
      featuredLimit: MAX_FEATURED_ADS,
      featuredPerCityLimit: MAX_FEATURED_ADS,
      featuredPerScopeLimit: MAX_FEATURED_ADS,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

/**
 * GET /api/v1/product/featured?category=&city=&location=&state=
 *
 * Public live featured ads for the pinned section, strictly matching the
 * selected search level:
 *   - city search      -> city-scoped placements for that exact city
 *   - state search     -> state-scoped placements for that exact state
 *   - category search  -> category-scoped placements for that category plus
 *                         global placements (no location selected)
 *   - no filters       -> global placements only
 * Scoped placements never bleed into parent or child searches.
 */
export const getFeaturedAds = async (req, res) => {
  try {
    const { category, city, location, state } = req.query;
    const limit = Math.min(
      Math.max(Number(req.query.limit) || MAX_FEATURED_ADS * 2, 1),
      20,
    );
    const now = new Date();
    await expireFeaturedPlacements(now);

    const clauses = publicFeaturedMatchClauses(
      { category, city, location, state },
      now,
    );
    clauses.push({ status: "approved" }, { isExpired: { $ne: true } });

    const products = await Product.find({ $and: clauses }).lean();
    const typeOrder = { premium: 0, golden: 1, free: 2 };
    products.sort((a, b) => {
      const typeA = typeOrder[a.adType] ?? 2;
      const typeB = typeOrder[b.adType] ?? 2;
      if (typeA !== typeB) return typeA - typeB;
      return new Date(b.createdAt) - new Date(a.createdAt);
    });

    const limited = products.slice(0, limit).map(stripExpiredAd);

    return res.status(200).json({
      success: true,
      products: limited,
      count: limited.length,
      total: products.length,
      searchLevel: resolveFeaturedSearchLevel({ category, city, state }),
      featuredLimit: MAX_FEATURED_ADS,
      featuredPerCityLimit: MAX_FEATURED_ADS,
      featuredPerScopeLimit: MAX_FEATURED_ADS,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

/**
 * GET /api/v1/product/admin/featured-ads?state=&city=&scope=
 *
 * Admin page for currently active (approved and non-expired) placements.
 * State/city filter by the ad's own location; scope optionally limits to one
 * placement scope. `quota` reports the exact container selected (city, state,
 * or global when no location filter is chosen) and `scopeCounts` reports totals
 * by scope across all containers.
 */
export const getAdminFeaturedAds = async (req, res) => {
  try {
    const state = String(req.query.state || "").trim();
    const city = String(req.query.city || "").trim();
    const requestedScope = String(req.query.scope || "").trim().toLowerCase();
    const now = new Date();
    await expireFeaturedPlacements(now);

    const and = activeFeaturedClauses(now);
    if (state) {
      and.push({
        state: {
          $regex: `^${escapeRegex(normalizeFeaturedText(state))}$`,
          $options: "i",
        },
      });
    }
    if (city) {
      and.push({
        city: {
          $regex: `^${escapeRegex(normalizeFeaturedText(city))}$`,
          $options: "i",
        },
      });
    }
    if (FEATURED_SCOPES.includes(requestedScope)) {
      and.push(
        requestedScope === "city"
          ? featuredScopeClause("city")
          : { featuredScope: requestedScope },
      );
    }

    const activeFilter = {
      $and: [
        ...and,
        { status: "approved" },
        { isExpired: { $ne: true } },
      ],
    };

    const [ads, featuredCount, scopeCountsEntries, quota] = await Promise.all([
      Product.find(activeFilter)
        .populate({
          path: "userId",
          select: "firstName lastName email phoneNo city state",
        })
        .sort({ state: 1, city: 1, createdAt: -1 })
        .lean(),
      Product.countDocuments({ $and: and }),
      Promise.all(
        FEATURED_SCOPES.map(async (scopeName) => [
          scopeName,
          await countActiveFeatured({ scope: scopeName, now }),
        ]),
      ),
      // The quota badge only makes sense for a single exact container. With a
      // city or state selected that container is known; with no location filter
      // it is only "one container" for the global list or unfiltered views.
      city
        ? countActiveFeatured({ scope: "city", value: city, now }).then(
            (count) => ({ scope: "city", value: city, count, limit: MAX_FEATURED_ADS }),
          )
        : state
          ? countActiveFeatured({ scope: "state", value: state, now }).then(
              (count) => ({ scope: "state", value: state, count, limit: MAX_FEATURED_ADS }),
            )
          : !requestedScope || requestedScope === "global"
            ? countActiveFeatured({ scope: "global", now }).then((count) => ({
                scope: "global",
                value: "global",
                count,
                limit: MAX_FEATURED_ADS,
              }))
            : Promise.resolve(null),
    ]);

    return res.status(200).json({
      success: true,
      ads,
      total: ads.length,
      activeFeaturedCount: ads.length,
      featuredCount,
      scopeCounts: Object.fromEntries(scopeCountsEntries),
      quota,
      featuredLimit: MAX_FEATURED_ADS,
      featuredPerCityLimit: MAX_FEATURED_ADS,
      featuredPerScopeLimit: MAX_FEATURED_ADS,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

// Admin functions
export const getAllAdsForAdmin = async (req, res) => {
  try {
    const now = new Date();
    await expireFeaturedPlacements(now);
    const { status, search, page, limit, featured } = req.query;

    // Build a filter so the admin can request only what they need
    // (e.g. ?status=pending) instead of always downloading every ad.
    const filter = {};
    if (status) {
      filter.status = status;
    }
    const featuredFilter = String(featured ?? "").trim().toLowerCase();
    if (featuredFilter === "true" || featuredFilter === "1") {
      filter.featured = true;
      filter.$and = [{ $or: [ { featuredExpiresAt: { $exists: false } }, { featuredExpiresAt: null }, { featuredExpiresAt: { $gt: now } } ] }];
    } else if (featuredFilter === "false" || featuredFilter === "0") {
      filter.featured = { $ne: true };
    }
    if (search) {
      const safeSearch = String(search).trim();
      if (safeSearch) {
        filter.$or = [
          { title: { $regex: safeSearch, $options: "i" } },
          { city: { $regex: safeSearch, $options: "i" } },
          { state: { $regex: safeSearch, $options: "i" } },
          { location: { $regex: safeSearch, $options: "i" } },
          { category: { $regex: safeSearch, $options: "i" } },
        ];
      }
    }

    let query = Product.find(filter).populate({
      path: "userId",
      select: "firstName lastName email phoneNo city state",
    });

    // Optional pagination (used by the dashboard's live-updating sections)
    const parsedPage = Math.max(Number(page) || 1, 1);
    const parsedLimit = Math.min(Math.max(Number(limit) || 50, 1), 100);
    const hasPagination = page !== undefined || limit !== undefined;

    if (hasPagination) {
      const skip = (parsedPage - 1) * parsedLimit;
      const [totalCount, ads, featuredCount] = await Promise.all([
        Product.countDocuments(filter),
        query.sort({ createdAt: -1 }).skip(skip).limit(parsedLimit).lean(),
        Product.countDocuments({ $and: activeFeaturedClauses(now) }),
      ]);
      return res.status(200).json({
        success: true,
        message: "Advertisements fetched",
        ads,
        total: totalCount,
        page: parsedPage,
        limit: parsedLimit,
        featuredCount,
        featuredLimit: MAX_FEATURED_ADS,
        featuredPerCityLimit: MAX_FEATURED_ADS,
        featuredPerScopeLimit: MAX_FEATURED_ADS,
      });
    }

    const [ads, featuredCount] = await Promise.all([
      query.sort({ createdAt: -1 }),
      Product.countDocuments({ $and: activeFeaturedClauses(now) }),
    ]);
    return res.status(200).json({
      success: true,
      message: "All advertisements fetched",
      ads,
      featuredCount,
      featuredLimit: MAX_FEATURED_ADS,
      featuredPerCityLimit: MAX_FEATURED_ADS,
      featuredPerScopeLimit: MAX_FEATURED_ADS,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

export const getAdsByUser = async (req, res) => {
  try {
    const { userId } = req.params;
    await expireFeaturedPlacements();

    const userAds = await Product.find({ userId }).sort({ createdAt: -1 });

    return res.status(200).json({
      success: true,
      message: "User advertisements fetched",
      ads: userAds,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

export const approveAd = async (req, res) => {
  try {
    const { adId } = req.params;

    // Fetch the ad to check its current status and type
    const ad = await Product.findById(adId);
    if (!ad) {
      return res.status(404).json({
        success: false,
        message: "Advertisement not found",
      });
    }

    /*
     * Expired ads do not go live through approval. Their owner has to renew
     * them as Golden or Premium, which is what charges coins and gives them a
     * fresh window. Letting an admin approve one here would reactivate it for
     * free and bypass the Renew flow entirely.
     */
    if (isExpiredAd(ad)) {
      return res.status(400).json({
        success: false,
        message:
          "This advertisement has expired. The owner must renew it as Golden or Premium before it can go live again.",
        requiresRenewal: true,
      });
    }

    // Coin costs for ad types
    const coinCosts = {
      free: 0,
      golden: 100,
      premium: 200,
    };

    // If re-approving a rejected ad, deduct coins
    const isReApproval = ad.status === "rejected";
    const requiredCoins = isReApproval ? coinCosts[ad.adType] || 0 : 0;
    let chargedSpend = null;

    if (isReApproval && requiredCoins > 0) {
      // Fetch user to check coin balance
      const user = await User.findById(ad.userId);
      if (!user) {
        return res.status(404).json({
          success: false,
          message: "User not found",
        });
      }

      const walletBefore = walletBalances(user);

      // Check if user has enough coins across both wallets
      if (walletBefore.coins < requiredCoins) {
        return res.status(400).json({
          success: false,
          message: `Insufficient coins. User has ${walletBefore.coins} coins but ${requiredCoins} required to re-approve this ${ad.adType} ad`,
          userCoins: walletBefore.coins,
          requiredCoins: requiredCoins,
        });
      }

      // Deduct coins from user.
      //
      // This used to be `user.coins -= requiredCoins; await user.save()`, which
      // is worse than a plain race: save() writes the WHOLE document as it was
      // read, so a concurrent $inc from a new ad can be silently overwritten and
      // the deduction lost — which then lets the user keep spending coins they no
      // longer have. The atomic conditional update cannot lose an update.
      chargedSpend = await spendCoinsDetailed(ad.userId, requiredCoins);

      if (!chargedSpend) {
        return res.status(400).json({
          success: false,
          message: `Insufficient coins. User has ${await getBalance(ad.userId)} coins but ${requiredCoins} required to re-approve this ${ad.adType} ad`,
          userCoins: await getBalance(ad.userId),
          requiredCoins: requiredCoins,
        });
      }

      const afterWallet = walletBalances(chargedSpend.user);
      console.log(
        `✅ Deducted ${requiredCoins} coins from user ${ad.userId} on re-approval (bonus ${chargedSpend.bonusSpent}, bought ${chargedSpend.boughtSpent}). New balance: ${afterWallet.coins}`,
      );

      // Keep the admin ledger in step with the balance change.
      try {
        await CoinTransaction.create({
          userId: ad.userId,
          transactionType: "deducted",
          coinsAmount: requiredCoins,
          balanceAfter: afterWallet.coins,
          adId: ad._id,
          adType: ad.adType,
          ...walletMovementFields(
            afterWallet,
            chargedSpend.bonusSpent,
            chargedSpend.boughtSpent,
          ),
          reason: `Coins deducted for re-approving ${ad.adType} advertisement "${ad.title}"`,
          status: "completed",
        });
      } catch (txnError) {
        console.error(
          "❌ Could not record re-approval coin transaction:",
          txnError.message,
        );
      }
    }

    // Expiry is measured from approval, using the shared per-type window
    // (free 24 hours, golden 4 days, premium 1 week) rather than a local copy
    // that could drift from the expiry checker's.
    const approvalDate = new Date();
    const expiryDate = calculateExpiryDate(ad.adType, approvalDate);

    // Update ad status. A re-approval's fresh charge replaces the funding
    // breakdown, so any later rejection refunds this charge's exact wallets.
    const updatedAd = await Product.findByIdAndUpdate(
      adId,
      {
        status: "approved",
        rejectReason: "",
        approvalDate: approvalDate,
        expiryDate: expiryDate,
        isExpired: false,
        coinsRefunded: false,
        ...(chargedSpend ? { coinFunding: fundingFromSpend(chargedSpend) } : {}),
      },
      { new: true },
    );

    // Fetch user details to get email
    const user = await User.findById(ad.userId);
    if (user && user.email) {
      try {
        const message = isReApproval
          ? `Your advertisement "${ad.title}" has been re-approved after rejection.`
          : `Your advertisement "${ad.title}" has been approved.`;
        await sendAdApprovalMail(user.email, ad.title, ad._id.toString());
      } catch (emailError) {
        console.error("Failed to send approval email:", emailError);
        // Continue anyway - don't fail the approval if email fails
      }
    }

    return res.status(200).json({
      success: true,
      message: isReApproval
        ? `Advertisement re-approved successfully and ${requiredCoins} coins deducted`
        : "Advertisement approved successfully",
      ad: updatedAd,
      coinsDeducted: requiredCoins,
    });
  } catch (error) {
    console.error("Error in approveAd:", error);
    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

export const rejectAd = async (req, res) => {
  try {
    const { adId } = req.params;
    const { reason } = req.body;

    // Fetch the ad first to check if it's a paid ad
    const ad = await Product.findById(adId);
    if (!ad) {
      return res.status(404).json({
        success: false,
        message: "Advertisement not found",
      });
    }

    // Check if this ad has already been rejected with refund
    if (ad.status === "rejected" && ad.coinsRefunded) {
      // Ad already rejected and coins already refunded, no need to refund again
      return res.status(200).json({
        success: true,
        message:
          "Advertisement already rejected. Coins were previously refunded.",
        ad: ad,
        refundedCoins: 0,
      });
    }

    /*
     * An ad that ran out its validity period is NEVER refundable.
     *
     * The expiry job moves ads to `expired` but deliberately does not refund -
     * the coins were spent on a window of visibility that was used. It leaves
     * `coinsRefunded` false, because nothing was refunded.
     *
     * That made the guard above a hole: it only short-circuits when
     * `coinsRefunded` is true, so calling this endpoint on an expired ad fell
     * straight through and paid out. There are 1,312 such ads in the database
     * right now, so any of them could be refunded - by an admin clicking reject
     * on an ad they thought was still live, or by anyone who can reach this
     * endpoint.
     *
     * Rejecting an expired ad is still allowed - an admin may want to record a
     * reason - it just cannot move coins.
     */
    if (isExpiredAd(ad)) {
      /*
       * Keep the dedicated `expired` status. Rejecting here is only recording a
       * reason; it must not move the ad into the owner's Rejected section, where
       * it would look like a moderation decision and lose the Renew action.
       */
      const updatedExpiredAd = await Product.findByIdAndUpdate(
        adId,
        {
          status: "expired",
          isExpired: true,
          coinsRefunded: false,
          ...(reason ? { rejectReason: reason } : {}),
        },
        { new: true },
      );

      return res.status(200).json({
        success: true,
        message:
          "Advertisement has expired and stays in the owner's Renew Ads section. No coins were refunded - expiry is not a refundable event.",
        ad: updatedExpiredAd,
        refundedCoins: 0,
      });
    }

    // Refund coins if ad is paid (golden or premium)
    const coinCosts = {
      free: 0,
      golden: 100,
      premium: 200,
    };

    /*
     * Source-correct refund: each wallet gets back exactly what funded this ad.
     *
     * Ads charged after the split-wallet change carry `coinFunding` recording
     * how many bonus and bought coins were spent. Legacy ads have no breakdown;
     * they refund the published ad-type cost once, into the bought wallet
     * (matching how legacy single balances are classified on migration).
     */
    const recordedBonus = Math.max(
      0,
      Number(ad.coinFunding?.bonus) || 0,
    );
    const recordedBought = Math.max(
      0,
      Number(ad.coinFunding?.bought) || 0,
    );
    const hasRecordedFunding = recordedBonus > 0 || recordedBought > 0;
    const refundBonus = hasRecordedFunding ? recordedBonus : 0;
    const refundBought = hasRecordedFunding
      ? recordedBought
      : coinCosts[ad.adType] || 0;

    let updatedUser = null;
    let refundedAmount = 0;
    let refundedBonus = 0;
    let refundedBought = 0;

    if (refundBonus + refundBought > 0) {
      // Refund to the exact wallets. Atomic increment so a concurrent spend is
      // not clobbered by a whole-document write.
      updatedUser = await addCoinsToWallets(ad.userId, {
        bonus: refundBonus,
        bought: refundBought,
      });
      if (updatedUser) {
        refundedBonus = refundBonus;
        refundedBought = refundBought;
        refundedAmount = refundBonus + refundBought;
      }
    }

    // Get user for email (and to report the remaining total)
    if (!updatedUser) {
      updatedUser = await User.findById(ad.userId);
    }
    const updatedWallet = walletBalances(updatedUser);

    // Reject the ad and mark coins as refunded (once). If the user record was
    // gone nothing moved, so the ad is not marked as refunded.
    const updatedAd = await Product.findByIdAndUpdate(
      adId,
      {
        status: "rejected",
        rejectReason: reason || "",
        coinsRefunded: refundedAmount > 0,
      },
      { new: true },
    );

    // Save coin refund transaction record
    if (refundedAmount > 0) {
      await CoinTransaction.create({
        userId: ad.userId,
        transactionType: "refunded",
        coinsAmount: refundedAmount,
        balanceAfter: updatedWallet.coins,
        adId: adId,
        adType: ad.adType,
        ...walletMovementFields(
          updatedWallet,
          refundedBonus,
          refundedBought,
        ),
        reason: `Coins refunded for rejected advertisement "${ad.title}"`,
        status: "completed",
      });
    }

    // Send rejection email to user with refund information
    const user = await User.findById(ad.userId);
    if (user && user.email) {
      try {
        const remainingCoins = updatedWallet.coins;
        await sendAdRejectionMail(
          user.email,
          ad.title,
          ad._id.toString(),
          reason || "",
          refundedAmount,
          remainingCoins,
        );
      } catch (emailError) {
        console.error("Failed to send rejection email:", emailError);
        // Continue anyway - don't fail the rejection if email fails
      }
    }

    return res.status(200).json({
      success: true,
      message: `Advertisement rejected successfully${refundedAmount > 0 ? ` and ${refundedAmount} coins refunded to user` : ""}`,
      ad: updatedAd,
      refundedCoins: refundedAmount,
      refundedBonusCoins: refundedBonus,
      refundedBoughtCoins: refundedBought,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

export const getUserAdsForDashboard = async (req, res) => {
  try {
    const userId = req.id;

    const userAds = await Product.find({ userId }).sort({ createdAt: -1 });

    return res.status(200).json({
      success: true,
      message: "User advertisements fetched",
      ads: userAds,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};
