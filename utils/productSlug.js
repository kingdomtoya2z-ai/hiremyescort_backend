import { Product } from "../models/productModel.js";

const MAX_LENGTH = 80;

/**
 * URL-safe form of an ad title.
 *
 * Titles on this site are free text and often contain emoji, punctuation and
 * phone numbers. Keep letters and digits, turn runs of everything else into a
 * single hyphen, and cap the result so a long spam title cannot produce a
 * kilobyte-long URL. If nothing usable remains, fall back to "ad".
 */
export const slugifyTitle = (value) => {
  const slug = String(value || "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, MAX_LENGTH)
    .replace(/-+$/g, "");

  return slug || "ad";
};

/**
 * Pick a slug that is not already used by another ad.
 *
 * A title is not unique, and this catalogue has many duplicate titles. The
 * first ad keeps the plain slug, later ones get `-2`, `-3`, ... appended. The
 * suffix is a counter rather than the database id because the whole point of
 * the change is a readable URL.
 */
export const uniqueProductSlug = async (title, excludeId = null) => {
  const base = slugifyTitle(title);
  let candidate = base;
  let suffix = 2;

  for (;;) {
    const filter = { slug: candidate };
    if (excludeId) filter._id = { $ne: excludeId };
    const exists = await Product.exists(filter);
    if (!exists) return candidate;
    candidate = `${base}-${suffix}`;
    suffix += 1;
  }
};
