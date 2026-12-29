import { User } from "../models/userModel.js";

/**
 * Coin wallets.
 *
 * A user has two balances:
 *   - bonusCoins:  free coins granted once at registration (welcome bonus)
 *   - boughtCoins: coins added by an admin (top-ups) or bought through the
 *                  payment gateway
 *
 * `coins` is kept as the total (bonusCoins + boughtCoins) so older clients and
 * scripts that only know about the single balance keep working.
 *
 * Spending is bonus-first: free coins are consumed before bought coins. The
 * exact split of every spend is returned to the caller so the ad records which
 * wallet funded it, and a rejected ad can refund each wallet with exactly what
 * it took.
 *
 * Every balance write still has to be atomic. `spendCoinsDetailed` makes the
 * affordability check and the decrements a single conditional document update
 * (a compare-and-swap on the three balance fields), so two concurrent spends
 * can never overdraw an account. `addCoinsToWallets` uses a single `$inc` on
 * all three fields for the same reason.
 */

export const WALLET_BONUS = "bonus";
export const WALLET_BOUGHT = "bought";
export const WALLET_MIXED = "mixed";

/**
 * Normalize any user shape (legacy single balance or new split wallets) into
 * { coins, bonusCoins, boughtCoins }.
 *
 * Legacy documents only carry `coins`. Their full balance is treated as bought
 * coins: it is spendable immediately and is the conservative classification
 * (we cannot prove which part of an old mixed balance was the signup gift).
 */
export const walletBalances = (user) => {
  const bonusRaw = Number(user?.bonusCoins);
  const boughtRaw = Number(user?.boughtCoins);
  const totalRaw = Number(user?.coins);

  const hasSplit =
    user?.bonusCoins !== undefined &&
    user?.boughtCoins !== undefined &&
    Number.isFinite(bonusRaw) &&
    bonusRaw >= 0 &&
    Number.isFinite(boughtRaw) &&
    boughtRaw >= 0;

  if (hasSplit) {
    const splitTotal = bonusRaw + boughtRaw;
    if (!Number.isFinite(totalRaw) || totalRaw === splitTotal) {
      return {
        coins: splitTotal,
        bonusCoins: bonusRaw,
        boughtCoins: boughtRaw,
      };
    }
  }

  const legacyTotal =
    Number.isFinite(totalRaw) && totalRaw > 0 ? totalRaw : 0;
  return {
    coins: legacyTotal,
    bonusCoins: 0,
    boughtCoins: legacyTotal,
  };
};

const isStoredSplitConsistent = (user) => {
  const bonus = Number(user?.bonusCoins);
  const bought = Number(user?.boughtCoins);
  const total = Number(user?.coins);
  return (
    user?.bonusCoins !== undefined &&
    user?.boughtCoins !== undefined &&
    user?.coins !== undefined &&
    Number.isFinite(bonus) &&
    bonus >= 0 &&
    Number.isFinite(bought) &&
    bought >= 0 &&
    Number.isFinite(total) &&
    total === bonus + bought
  );
};

/** Attach normalized wallet fields to a user object for API responses. */
export const withWalletFields = (user) => {
  if (!user) return user;
  const plain =
    typeof user.toObject === "function" ? user.toObject() : { ...user };
  return { ...plain, ...walletBalances(plain) };
};

/** Label a coin movement by the wallet(s) involved. */
export const walletLabel = ({ bonus = 0, bought = 0 } = {}) => {
  const hasBonus = Number(bonus) > 0;
  const hasBought = Number(bought) > 0;
  if (hasBonus && hasBought) return WALLET_MIXED;
  if (hasBonus) return WALLET_BONUS;
  if (hasBought) return WALLET_BOUGHT;
  return null;
};

/**
 * Make sure a user document has consistent split-wallet fields.
 *
 * Runs the legacy migration lazily for one account when a write path touches
 * it. The conditional filter means it can never overwrite a concurrent spend
 * or top-up: if the document changed under us the update simply misses and the
 * loop re-reads the fresh state.
 *
 * Returns a lean object with normalized balances, or null if the user is gone.
 */
export const ensureWallet = async (userId) => {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const user = await User.findById(userId)
      .select("coins bonusCoins boughtCoins")
      .lean();
    if (!user) return null;

    const normalized = walletBalances(user);
    if (
      isStoredSplitConsistent(user) &&
      Number(user.bonusCoins) === normalized.bonusCoins &&
      Number(user.boughtCoins) === normalized.boughtCoins
    ) {
      return { ...user, ...normalized };
    }

    const filter = { _id: user._id };
    filter.coins =
      user.coins === undefined || user.coins === null ? null : user.coins;
    filter.bonusCoins =
      user.bonusCoins === undefined || user.bonusCoins === null
        ? null
        : user.bonusCoins;
    filter.boughtCoins =
      user.boughtCoins === undefined || user.boughtCoins === null
        ? null
        : user.boughtCoins;

    await User.updateOne(filter, {
      $set: {
        coins: normalized.coins,
        bonusCoins: normalized.bonusCoins,
        boughtCoins: normalized.boughtCoins,
      },
    });
  }

  const user = await User.findById(userId)
    .select("coins bonusCoins boughtCoins")
    .lean();
  return user ? { ...user, ...walletBalances(user) } : null;
};

/** Read both wallets without any write path. */
export const getWallet = async (userId) => {
  const user = await User.findById(userId)
    .select("coins bonusCoins boughtCoins")
    .lean();
  return walletBalances(user);
};

/** Total spendable coins (both wallets). */
export const getBalance = async (userId) => {
  const wallet = await getWallet(userId);
  return wallet.coins;
};

/**
 * Spend `amount` coins, bonus wallet first, then bought wallet.
 *
 * Returns `{ user, bonusSpent, boughtSpent, totalSpent }` or `null` when the
 * combined balance was insufficient (or the user does not exist). Callers must
 * treat `null` as "not charged" and must not create the ad.
 */
export const spendCoinsDetailed = async (userId, amount) => {
  const value = Number(amount);

  if (!Number.isFinite(value) || value <= 0) {
    const user = await ensureWallet(userId);
    if (!user) return null;
    return { user, bonusSpent: 0, boughtSpent: 0, totalSpent: 0 };
  }

  const ensured = await ensureWallet(userId);
  if (!ensured || ensured.coins < value) return null;

  for (let attempt = 0; attempt < 25; attempt += 1) {
    const user = await User.findById(userId)
      .select("coins bonusCoins boughtCoins")
      .lean();
    if (!user) return null;

    const wallet = walletBalances(user);
    if (wallet.coins < value) return null;

    const bonusSpent = Math.min(wallet.bonusCoins, value);
    const boughtSpent = value - bonusSpent;

    const updated = await User.findOneAndUpdate(
      {
        _id: userId,
        coins: wallet.coins,
        bonusCoins: wallet.bonusCoins,
        boughtCoins: wallet.boughtCoins,
      },
      {
        $inc: {
          coins: -value,
          bonusCoins: -bonusSpent,
          boughtCoins: -boughtSpent,
        },
      },
      { new: true },
    );

    if (updated) {
      return { user: updated, bonusSpent, boughtSpent, totalSpent: value };
    }
    // A concurrent write changed the balance between our read and update.
    // Re-read and try again; the retry re-checks affordability.
  }

  return null;
};

/**
 * Backwards-compatible wrapper around spendCoinsDetailed. Returns the updated
 * user document (with bonusCoins/boughtCoins/coins) or null.
 */
export const spendCoins = async (userId, amount) => {
  const result = await spendCoinsDetailed(userId, amount);
  return result?.user ?? null;
};

/**
 * Add coins to specific wallets in one atomic update.
 *
 * Refunds pass separate bonus/bought amounts so each wallet gets back exactly
 * what it funded. Admin top-ups and gateway purchases pass bought only.
 */
export const addCoinsToWallets = async (
  userId,
  { bonus = 0, bought = 0 } = {},
) => {
  const bonusValue = Number(bonus);
  const boughtValue = Number(bought);
  const bonusAdd =
    Number.isFinite(bonusValue) && bonusValue > 0 ? bonusValue : 0;
  const boughtAdd =
    Number.isFinite(boughtValue) && boughtValue > 0 ? boughtValue : 0;

  if (bonusAdd === 0 && boughtAdd === 0) {
    return ensureWallet(userId);
  }

  const ensured = await ensureWallet(userId);
  if (!ensured) return null;

  return User.findOneAndUpdate(
    { _id: userId },
    {
      $inc: {
        coins: bonusAdd + boughtAdd,
        bonusCoins: bonusAdd,
        boughtCoins: boughtAdd,
      },
    },
    { new: true },
  );
};

/** Add coins to one named wallet. Admin top-ups use `bought` only. */
export const addCoinsToWallet = async (
  userId,
  amount,
  wallet = WALLET_BOUGHT,
) => {
  const value = Number(amount);
  if (!Number.isFinite(value) || value <= 0) {
    return ensureWallet(userId);
  }
  if (wallet === WALLET_BONUS) {
    return addCoinsToWallets(userId, { bonus: value });
  }
  return addCoinsToWallets(userId, { bought: value });
};

/**
 * Backwards-compatible name. Defaults to the bought wallet so any older caller
 * that was doing a manual top-up keeps landing in the paid wallet.
 */
export const addCoins = async (userId, amount, wallet = WALLET_BOUGHT) =>
  addCoinsToWallet(userId, amount, wallet);

/**
 * Backfill split-wallet fields for every legacy user. Legacy single balances
 * become bought coins. Safe to run repeatedly.
 */
export const migrateAllWallets = async () => {
  let scanned = 0;
  let migrated = 0;

  const cursor = User.find({})
    .select("coins bonusCoins boughtCoins")
    .lean()
    .cursor();

  for await (const user of cursor) {
    scanned += 1;
    const normalized = walletBalances(user);
    if (
      isStoredSplitConsistent(user) &&
      Number(user.bonusCoins) === normalized.bonusCoins &&
      Number(user.boughtCoins) === normalized.boughtCoins
    ) {
      continue;
    }
    await User.updateOne(
      { _id: user._id },
      {
        $set: {
          coins: normalized.coins,
          bonusCoins: normalized.bonusCoins,
          boughtCoins: normalized.boughtCoins,
        },
      },
    );
    migrated += 1;
  }

  return { scanned, migrated };
};

/** The message every caller shows when `spendCoins` returns null. */
export const insufficientCoinsMessage = (needed, current, adType) =>
  `Insufficient coins. You need ${needed} coins for a ${adType} ad. You have ${current} coins.`;
