import { cleanupExpiredTokens } from "./tokenManager.js";
import createCheckAndExpireAds from "./adExpiryChecker.js";
import { expireFeaturedPlacements } from "./featured.js";

// Schedule token cleanup to run every hour (3600000 ms)
export const startTokenCleanupJob = () => {
  console.log("🕐 Starting token cleanup scheduler...");

  // Run cleanup immediately on startup
  cleanupExpiredTokens();

  // Then run every hour
  setInterval(
    async () => {
      await cleanupExpiredTokens();
    },
    60 * 60 * 1000,
  ); // 1 hour in milliseconds

  console.log("✅ Token cleanup job scheduled to run every 1 hour");
};

// Schedule ad expiry check to run every 6 hours
export const startAdExpiryJob = () => {
  console.log("⏰ Starting ad expiry scheduler...");

  const checkAndExpireAds = createCheckAndExpireAds();

  // Run expiry check immediately on startup
  checkAndExpireAds();

  // Then run every 6 hours
  setInterval(
    async () => {
      await checkAndExpireAds();
    },
    6 * 60 * 60 * 1000,
  ); // 6 hours in milliseconds

  console.log("✅ Ad expiry job scheduled to run every 6 hours");
};

/**
 * Featured placements expire on their own timer, which can be much shorter
 * than an ad's lifetime. Sweep every minute and lazily on reads so an expired
 * placement is removed as soon as its time is up.
 */
export const startFeaturedExpiryJob = () => {
  console.log("⭐ Starting featured placement expiry scheduler...");

  expireFeaturedPlacements();

  setInterval(
    async () => {
      await expireFeaturedPlacements();
    },
    60 * 1000,
  ); // 1 minute

  console.log("✅ Featured placement expiry job scheduled every 1 minute");
};

export default startTokenCleanupJob;
