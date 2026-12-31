import { Product } from "../models/productModel.js";
import { escapeRegex } from "./sanitize.js";

/**
 * Featured placements are scoped overlays on an ad.
 *
 * An ad itself never changes status or content when it is featured. A placement
 * records:
 *   featuredScope     city | state | category | global
 *   featuredStartedAt when the placement began
 *   featuredExpiresAt when it automatically returns to the unfeatured state
 *
 * Each scope has its own five-ad quota, and public visibility is strict: a
 * city-scoped ad is only returned for an exact city search, a state-scoped ad
 * only for an exact state search, a category-scoped ad only for a category
 * search with no location narrowing, and a global ad only when no location is
 * selected. Nothing bleeds up or down the scope hierarchy.
 */
export const MAX_FEATURED_ADS = 5;
export const FEATURED_SCOPES = ["city", "state", "category", "global"];

/** Trim / lowercase place names and treat slug hyphens as spaces. */
export const normalizeFeaturedText = (value) =>
  String(value || "")
    .trim()
    .toLowerCase()
    .replace(/-/g, " ")
    .replace(/\s+/g, " ")
    .trim();

/** Map stored category labels and slugs onto one shared key. */
export const normalizeCategoryKey = (value) => {
  const v = normalizeFeaturedText(value);
  if (
    v === "call girls" ||
    v === "call girl" ||
    v === "callgirls" ||
    v === "escort" ||
    v === "escorts"
  ) {
    return "call-girls";
  }
  if (v === "couple friendly" || v === "couple-friendly") {
    return "couple-friendly";
  }
  if (v === "massage" || v === "massages") return "massage";
  return v.replace(/\s+/g, "-");
};

/** Mongo filter matching any stored label for a category key. */
export const categoryKeyFilter = (value) => {
  const key = normalizeCategoryKey(value);
  if (!key) return {};
  if (key === "call-girls") {
    return { $regex: "^(call[ -]?girls?|escorts?)$", $options: "i" };
  }
  if (key === "couple-friendly") {
    return { $regex: "^couple[ -]?friendly$", $options: "i" };
  }
  if (key === "massage") {
    return { $regex: "^massages?$", $options: "i" };
  }
  const words = key.replace(/-/g, " ");
  return {
    $regex: `^${escapeRegex(words).replace(/\s+/g, "[- ]?")}$`,
    $options: "i",
  };
};

/** Exact, slug- and case-tolerant match for city/state/location fields. */
const textFieldFilter = (field, value) => {
  const normalized = normalizeFeaturedText(value);
  if (!normalized) {
    return {
      $or: [
        { [field]: { $exists: false } },
        { [field]: null },
        { [field]: "" },
      ],
    };
  }
  return {
    [field]: { $regex: `^${escapeRegex(normalized)}$`, $options: "i" },
  };
};

/** Legacy featured rows had no scope and behaved as city placements. */
export const featuredScopeClause = (scope) => {
  if (scope === "city") {
    return {
      $or: [
        { featuredScope: "city" },
        { featuredScope: { $exists: false } },
        { featuredScope: null },
        { featuredScope: "" },
      ],
    };
  }
  return { featuredScope: scope };
};

/** Clause for placement still inside its paid/selected time window. */
export const featuredExpiryClauses = (now = new Date()) => [
  { featuredExpiresAt: { $exists: false } },
  { featuredExpiresAt: null },
  { featuredExpiresAt: { $gt: now } },
];

/** Clauses for every currently active placement (expired rows ignored). */
export const activeFeaturedClauses = (now = new Date()) => [
  { featured: true },
  { $or: featuredExpiryClauses(now) },
];

/** Effective scope of a row, honoring legacy `featured: true` city rows. */
export const effectiveFeaturedScope = (ad) => {
  if (!ad?.featured) return "";
  return FEATURED_SCOPES.includes(ad.featuredScope) ? ad.featuredScope : "city";
};

export const isFeaturedCurrentlyActive = (ad, now = new Date()) => {
  if (!ad?.featured) return false;
  if (!ad.featuredExpiresAt) return true;
  const expires = new Date(ad.featuredExpiresAt).getTime();
  return Number.isFinite(expires) && expires > now.getTime();
};

/** Human-readable scope target, used in API messages and admin labels. */
export const featuredScopeValue = (ad, scope) => {
  if (scope === "city") return String(ad?.city || "").trim();
  if (scope === "state") return String(ad?.state || "").trim();
  if (scope === "category") return String(ad?.category || "").trim();
  return "global";
};

/** Filter matching one scope container, e.g. city "Delhi" or global. */
const scopeTargetClause = (scope, value) => {
  if (scope === "city") {
    const clauses = [featuredScopeClause("city")];
    if (value !== undefined && value !== null) {
      clauses.push(textFieldFilter("city", value));
    }
    return clauses.length === 1 ? clauses[0] : { $and: clauses };
  }
  if (scope === "state") {
    const clauses = [{ featuredScope: "state" }];
    if (value !== undefined && value !== null) {
      clauses.push(textFieldFilter("state", value));
    }
    return clauses.length === 1 ? clauses[0] : { $and: clauses };
  }
  if (scope === "category") {
    const clauses = [{ featuredScope: "category" }];
    if (value !== undefined && value !== null) {
      clauses.push({ category: categoryKeyFilter(value) });
    }
    return clauses.length === 1 ? clauses[0] : { $and: clauses };
  }
  return { featuredScope: "global" };
};

/**
 * Count currently active placements in a scope container, optionally excluding
 * one ad. `value` omitted counts every container of that scope.
 */
export const countActiveFeatured = async ({
  scope = null,
  value,
  excludeId = null,
  now = new Date(),
} = {}) => {
  const and = activeFeaturedClauses(now);
  if (scope) and.push(scopeTargetClause(scope, value));
  if (excludeId) and.push({ _id: { $ne: excludeId } });
  return Product.countDocuments({ $and: and });
};

/**
 * Clear placements whose timer has elapsed. The ad's original status, photos,
 * contact details and expiry dates are untouched; only the featured overlay is
 * removed so it returns to its original state.
 */
export const expireFeaturedPlacements = async (now = new Date()) => {
  const result = await Product.updateMany(
    {
      featured: true,
      featuredExpiresAt: { $type: "date", $lte: now },
    },
    {
      $set: {
        featured: false,
        featuredScope: "",
        featuredStartedAt: null,
        featuredExpiresAt: null,
      },
    },
  );
  if (result.modifiedCount > 0) {
    console.log(
      `⏳ Expired ${result.modifiedCount} featured placement(s) and restored their ads`,
    );
  }
  return result.modifiedCount;
};

/**
 * Decide which public search surface a query targets.
 *
 * location filters narrow a city search; a state without city is a state-level
 * search; category with neither is category-level; nothing is global.
 */
export const resolveFeaturedSearchLevel = ({
  category,
  city,
  state,
} = {}) => {
  if (String(city || "").trim()) return "city";
  if (String(state || "").trim()) return "state";
  if (String(category || "").trim()) return "category";
  return "global";
};

/**
 * Mongo clauses for exactly the ads that should be featured for this search.
 *
 * On a category page (no location selected) both category-scoped ads for that
 * category and global ads are featured; global placements are hidden as soon
 * as a state, city or location narrows the search. State and city searches only
 * ever show their own scope.
 */
export const publicFeaturedMatchClauses = (query = {}, now = new Date()) => {
  const { category, city, location, state } = query;
  const level = resolveFeaturedSearchLevel(query);
  const and = activeFeaturedClauses(now);

  if (level === "city") {
    and.push(featuredScopeClause("city"));
    and.push(textFieldFilter("city", city));
    if (String(location || "").trim()) {
      and.push(textFieldFilter("location", location));
    }
    if (String(category || "").trim()) {
      and.push({ category: categoryKeyFilter(category) });
    }
  } else if (level === "state") {
    and.push({ featuredScope: "state" });
    and.push(textFieldFilter("state", state));
    if (String(category || "").trim()) {
      and.push({ category: categoryKeyFilter(category) });
    }
  } else if (level === "category") {
    and.push({
      $or: [
        {
          $and: [
            { featuredScope: "category" },
            { category: categoryKeyFilter(category) },
          ],
        },
        { featuredScope: "global" },
      ],
    });
  } else {
    and.push({ featuredScope: "global" });
  }

  return and;
};

/** Pre-query the ids that are featured for this exact search context. */
export const getPublicFeaturedIdsForSearch = async (
  query = {},
  now = new Date(),
) => {
  const ids = await Product.distinct("_id", {
    $and: [
      ...publicFeaturedMatchClauses(query, now),
      { status: "approved" },
      { isExpired: { $ne: true } },
    ],
  });
  return {
    ids,
    idSet: new Set(ids.map((id) => String(id))),
  };
};
