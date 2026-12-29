/**
 * Coin-safety regression tests.
 *
 * The rule under test: **an ad that expires must never refund coins.**
 *
 * The coins bought a fixed window of visibility - 7 days premium, 4 golden,
 * 24 hours free - and that window was used. Expiry is the natural end of the
 * transaction, not a failure of it, so there is nothing to give back.
 *
 * This exists as a test rather than a comment because the invariant is easy to
 * break by accident. The expiry job sets `status: "expired"` and leaves
 * `coinsRefunded` false. Before the dedicated status existed it wrote
 * `rejected`, which looked exactly like a rejected ad awaiting its refund, and
 * the manual reject endpoint did in fact pay out on that state once, for 1,312
 * ads that were sitting in it.
 *
 * Run with `npm test`. No framework, no dependencies - it reads the source and
 * replays the decision logic, so it runs without a database.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (p) => readFileSync(join(root, p), "utf8");

let failures = 0;
function check(label, condition, detail = "") {
  if (condition) {
    console.log(`  PASS  ${label}`);
  } else {
    failures += 1;
    console.log(`  FAIL  ${label}${detail ? `\n        ${detail}` : ""}`);
  }
}

/* ------------------------------------------------------------------ *
 * 1. The expiry job must be incapable of moving coins
 * ------------------------------------------------------------------ */
console.log("\nExpiry job (utils/adExpiryChecker.js):");
const expiry = read("utils/adExpiryChecker.js");

const FORBIDDEN = [
  /\bcoins\b/i,
  /\brefund/i,
  /CoinTransaction/,
  /User\.findByIdAndUpdate/,
  /User\.updateOne/,
  /\$inc/,
];

/**
 * Only executable code can move a balance, so the scan runs against the source
 * with its comments removed. Without this the test also fails on prose - the
 * expiry job is exactly where a comment explaining *why* no refund happens
 * belongs, and silencing that comment to satisfy a grep loses the reasoning.
 *
 * Quote-aware, so a `//` inside a string literal (a URL, say) is not mistaken
 * for the start of a comment and the code after it is not silently dropped.
 */
const stripComments = (src) => {
  let out = "";
  let quote = null;

  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    const next = src[i + 1];

    if (quote) {
      out += ch;
      if (ch === "\\") {
        out += next ?? "";
        i += 1;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }

    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      out += ch;
      continue;
    }

    if (ch === "/" && next === "*") {
      const end = src.indexOf("*/", i + 2);
      i = end === -1 ? src.length : end + 1;
      out += " ";
      continue;
    }

    if (ch === "/" && next === "/") {
      const end = src.indexOf("\n", i);
      i = end === -1 ? src.length : end;
      out += " ";
      continue;
    }

    out += ch;
  }

  return out;
};

const expiryCode = stripComments(expiry);

for (const pattern of FORBIDDEN) {
  check(
    `contains no ${pattern}`,
    !pattern.test(expiryCode),
    `matched ${pattern} - the expiry job must never touch a coin balance`,
  );
}
check(
  "sets isExpired: true",
  /isExpired:\s*true/.test(expiry),
  "an expired ad must be marked expired, or the reject guard cannot see it",
);
check(
  "uses the dedicated expired status",
  /status:\s*"expired"/.test(expiry),
  "expiry must not write rejected, or the ad lands in the owner's Rejected section",
);
check(
  "migrates legacy rejected/approved expired rows",
  /migrateLegacyExpiredAds/.test(expiry) &&
    /status:\s*\{\s*\$in:\s*\[\s*"rejected",\s*"approved"\s*\]/.test(expiry),
  "old rows written before the status existed must be moved to expired",
);

/* ------------------------------------------------------------------ *
 * 2. The manual reject endpoint must refuse to refund an expired ad
 * ------------------------------------------------------------------ */
console.log("\nrejectAd (controllers/productController.js):");
const product = read("controllers/productController.js");

const rejectBody = product.slice(
  product.indexOf("export const rejectAd"),
  product.indexOf("export const", product.indexOf("export const rejectAd") + 10),
);

check(
  "guards on isExpiredAd(ad) before refunding",
  /if\s*\(\s*isExpiredAd\(\s*ad\s*\)\s*\)/.test(rejectBody),
  "without this guard an expired ad pays out, because the expiry job leaves coinsRefunded false",
);
check(
  "guard appears BEFORE the refund",
  rejectBody.indexOf("isExpiredAd(ad)") < rejectBody.indexOf("addCoinsToWallets("),
  "a guard placed after the refund does nothing",
);
check(
  "expired reject keeps the dedicated status",
  /status:\s*"expired"/.test(rejectBody),
  "rejecting an expired ad must not move it into the Rejected section",
);
check(
  "still refunds a live paid ad to the wallets that funded it",
  /addCoinsToWallets\(\s*ad\.userId\s*,\s*\{\s*bonus:\s*refundBonus\s*,\s*bought:\s*refundBought\s*,?\s*\}\s*\)/.test(
    rejectBody,
  ),
  "manual rejection of a genuinely live paid ad must refund bonus/bought by source",
);
check(
  "refund reads the ad's recorded funding breakdown",
  /ad\.coinFunding/.test(rejectBody) &&
    /recordedBonus/.test(rejectBody) &&
    /recordedBought/.test(rejectBody),
  "without the funding breakdown a bonus-funded ad would refund into the wrong wallet",
);
check(
  "legacy ads without a breakdown fall back to ad-type cost",
  /hasRecordedFunding\s*\?\s*recordedBought\s*:\s*coinCosts\[ad\.adType\]\s*\|\|\s*0/.test(
    rejectBody,
  ),
  "pre-split ads still need a sensible bought-wallet refund",
);
check(
  "admin top-up lands in bought coins only",
  /addCoinsToWallets\(\s*userId\s*,\s*\{\s*bought:\s*coins\s*\}\s*\)/.test(
    read("controllers/userController.js"),
  ) &&
    /addCoinsToWallets\(\s*userId\s*,\s*\{\s*bought:\s*coins\s*\}\s*\)/.test(
      read("controllers/paymentController.js"),
    ),
  "both admin top-ups and gateway purchases must credit only bought coins",
);
check(
  "signup welcome bonus lands in bonus coins only",
  /bonusCoins:\s*welcomeCoins/.test(read("controllers/userController.js")) &&
    /boughtCoins:\s*0/.test(read("controllers/userController.js")),
  "registration must credit the bonus wallet, not bought coins",
);

/* ------------------------------------------------------------------ *
 * 3. The decision itself, replayed across every ad state
 * ------------------------------------------------------------------ */
console.log("\nRefund decision table:");

const COSTS = { free: 0, golden: 100, premium: 200 };

/** Mirrors the guard order and source split in rejectAd. */
function refundSplitFor(ad) {
  if (ad.status === "rejected" && ad.coinsRefunded) return { bonus: 0, bought: 0 };
  if (ad.status === "expired" || ad.isExpired) return { bonus: 0, bought: 0 };
  const bonus = Math.max(0, Number(ad.coinFunding?.bonus) || 0);
  const bought = Math.max(0, Number(ad.coinFunding?.bought) || 0);
  if (bonus > 0 || bought > 0) return { bonus, bought };
  return { bonus: 0, bought: COSTS[ad.adType] || 0 };
}
const refundFor = (ad) => {
  const s = refundSplitFor(ad);
  return s.bonus + s.bought;
};

const cases = [
  ["expired premium -> nothing back", { adType: "premium", status: "expired", isExpired: true, coinsRefunded: false }, 0],
  ["expired golden -> nothing back", { adType: "golden", status: "expired", isExpired: true, coinsRefunded: false }, 0],
  ["expired free -> nothing back", { adType: "free", status: "expired", isExpired: true, coinsRefunded: false }, 0],
  ["legacy rejected + isExpired -> nothing back", { adType: "premium", status: "rejected", isExpired: true, coinsRefunded: false }, 0],
  ["expired premium, repeated reject -> nothing back", { adType: "premium", status: "expired", isExpired: true, coinsRefunded: false }, 0],
  ["already refunded -> no double refund", { adType: "premium", status: "rejected", isExpired: false, coinsRefunded: true }, 0],
  ["live premium rejected -> 200 back", { adType: "premium", status: "approved", isExpired: false }, 200],
  ["live golden rejected -> 100 back", { adType: "golden", status: "pending", isExpired: false }, 100],
  ["live free rejected -> 0", { adType: "free", status: "pending", isExpired: false }, 0],
];

for (const [label, ad, expected] of cases) {
  const got = refundFor(ad);
  check(label, got === expected, `expected ${expected}, got ${got}`);
}

const splitCases = [
  [
    "bonus-funded golden refunds only to bonus",
    { adType: "golden", status: "pending", coinFunding: { bonus: 100, bought: 0, total: 100 } },
    { bonus: 100, bought: 0 },
  ],
  [
    "bought-funded premium refunds only to bought",
    { adType: "premium", status: "approved", coinFunding: { bonus: 0, bought: 200, total: 200 } },
    { bonus: 0, bought: 200 },
  ],
  [
    "mixed-funded premium refunds each source exactly",
    { adType: "premium", status: "pending", coinFunding: { bonus: 60, bought: 140, total: 200 } },
    { bonus: 60, bought: 140 },
  ],
  [
    "legacy premium without breakdown falls back to bought 200",
    { adType: "premium", status: "approved" },
    { bonus: 0, bought: 200 },
  ],
  [
    "expired bonus-funded ad still refunds nothing",
    { adType: "premium", status: "expired", isExpired: true, coinFunding: { bonus: 200, bought: 0, total: 200 } },
    { bonus: 0, bought: 0 },
  ],
];
for (const [label, ad, expected] of splitCases) {
  const got = refundSplitFor(ad);
  check(
    label,
    got.bonus === expected.bonus && got.bought === expected.bought,
    `expected ${JSON.stringify(expected)}, got ${JSON.stringify(got)}`,
  );
}

/* ------------------------------------------------------------------ *
 * 4. No other automatic path can refund
 * ------------------------------------------------------------------ */
console.log("\nOther balance-increasing sites:");
/*
 * utils/coinLedger.js is included because the rejection refund now goes through
 * addCoins() there rather than spelling out its own $inc. That move is the point
 * of the file - one audited place to write a balance - so it has to stay inside
 * this audit rather than escaping it.
 */
const files = [
  "controllers/productController.js",
  "controllers/paymentController.js",
  "controllers/userController.js",
  "utils/coinLedger.js",
];
const all = files.map(read).join("\n");
/*
 * Each site is recorded with the file it lives in. An audit that only knows the
 * expression text cannot tell a refund from a top-up when both read `value`, and
 * "somebody added a fifth write" is only actionable if the report says where.
 */
const sites = files.flatMap((file) =>
  [
    ...read(file).matchAll(
      /\$inc:\s*\{\s*coins:\s*([^,}\n]+)|user\.coins\s*\+=/g,
    ),
  ].map((m) => ({ file, expr: m[1]?.trim() || "manual top-up" })),
);
/*
 * Every write to a coin balance, in either direction, is one of a known set.
 *
 * Both writes live in utils/coinLedger.js:
 *   - spendCoinsDetailed atomically decrements coins + bonusCoins + boughtCoins
 *   - addCoinsToWallets atomically increments coins + bonusCoins + boughtCoins
 *
 * No controller writes a balance directly any more; that is what makes the
 * split-wallet refund (bonus back to bonus, bought back to bought) auditable
 * in one place. None of these writes is reachable from the expiry job.
 */
const KNOWN = new Map([
  [
    "utils/coinLedger.js:-value",
    "decrease: every spend (bonus-first) via spendCoinsDetailed",
  ],
  [
    "utils/coinLedger.js:bonusAdd + boughtAdd",
    "increase: refunds / admin top-ups / gateway purchases via addCoinsToWallets",
  ],
]);

const label = (s) => KNOWN.get(`${s.file}:${s.expr.replace(/;$/, "")}`);
const increases = sites.filter((s) => label(s)?.startsWith("increase"));
const decreases = sites.filter((s) => label(s)?.startsWith("decrease"));
const unknown = sites.filter((s) => !label(s));

check(
  `exactly 1 place increases a balance (found ${increases.length})`,
  increases.length === 1,
  `an unrecognised balance increase is a refund path nobody has audited`,
);
check(
  `exactly 1 place decreases a balance (found ${decreases.length})`,
  decreases.length === 1,
  `an unrecognised balance decrease is a spend path nobody has audited`,
);
check(
  `every balance write is a known site (${sites.length} total)`,
  unknown.length === 0,
  `unrecognised: ${unknown.map((s) => `${s.file} -> ${s.expr}`).join(", ")}`,
);
check(
  "all coin writes live in coinLedger.js",
  sites.every((s) => s.file === "utils/coinLedger.js"),
  "a controller writing a balance directly can overwrite a concurrent one",
);
check(
  "the manual rejection refund goes through the audited split-wallet helper",
  read("controllers/productController.js").includes(
    "addCoinsToWallets(ad.userId, {",
  ),
);
check(
  "admin top-ups go through the audited addCoinsToWallets helper (bought wallet)",
  /await addCoinsToWallets\(userId,\s*\{\s*bought:\s*coins\s*\}\)/.test(
    read("controllers/userController.js"),
  ),
  "a read-modify-write here can silently lose one of two concurrent top-ups",
);
check(
  "gateway purchases credit the bought wallet through the audited helper",
  /await addCoinsToWallets\(userId,\s*\{\s*bought:\s*coins\s*\}\)/.test(
    read("controllers/paymentController.js"),
  ),
  "the payment controller must not write the balance itself",
);
check(
  "ad funding split is persisted at creation time",
  /coinFunding:\s*fundingFromSpend\(spend\)/.test(
    read("controllers/productController.js"),
  ),
  "an ad must remember which wallets paid so rejection can refund by source",
);
check(
  "expiry never appears in a coin increase",
  !/isExpired[\s\S]{0,400}?\$inc:\s*\{\s*coins:\s*\+/.test(all),
  "an expiry check must never lead into a refund",
);

console.log(
  failures === 0
    ? "\nAll coin-safety checks passed.\n"
    : `\n${failures} check(s) FAILED.\n`,
);
process.exit(failures === 0 ? 0 : 1);
