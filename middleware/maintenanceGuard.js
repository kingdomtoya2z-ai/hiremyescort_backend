/**
 * Maintenance mode guard.
 *
 * When `MAINTENANCE_MODE=true`, every API route is frozen with a 503 so no
 * visitor - or an already-open browser tab - can log in, post an ad, spend
 * coins, send a contact message or hit an admin action while the site is down.
 * Public reads are blocked as well: the site is frozen, not degraded.
 *
 * The flag is read on each request, so flipping the environment variable and
 * restarting/letting the host restart the service is enough. `/cron-job` is
 * left reachable so infrastructure pings still succeed; it performs no user
 * activity.
 */
const BYPASS_PATHS = new Set(["/cron-job"]);

export function isMaintenanceMode() {
  return String(process.env.MAINTENANCE_MODE || "").trim().toLowerCase() === "true";
}

export function maintenanceGuard(req, res, next) {
  if (!isMaintenanceMode()) return next();
  if (req.method === "OPTIONS" || BYPASS_PATHS.has(req.path)) return next();

  res.setHeader("Retry-After", "3600");
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
  return res.status(503).json({
    success: false,
    maintenance: true,
    message: "Website is currently under maintenance. Please try again later.",
  });
}
