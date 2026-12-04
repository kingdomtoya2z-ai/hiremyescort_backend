import express from "express";
import {
  getUserCoins,
  getUserCoinUsage,
  getAdminUserCoinUsage,
  getAllCoinTransactions,
  createUnlimitPayment,
  verifyUnlimitPayment,
} from "../controllers/paymentController.js";
import { isAdmin, isAuthenticated } from "../middleware/isAuthenticated.js";

const router = express.Router();

// Unlimit payment routes
router.post("/create-payment", isAuthenticated, createUnlimitPayment);
router.post("/verify-payment", isAuthenticated, verifyUnlimitPayment);

// Get coins
router.get("/get-coins", isAuthenticated, getUserCoins);
router.get("/get-used-coins", isAuthenticated, getUserCoinUsage);

// Admin routes
router.get(
  "/admin/user-coin-usage/:userId",
  isAuthenticated,
  getAdminUserCoinUsage,
);
router.get(
  "/admin/coin-transactions",
  isAuthenticated,
  isAdmin,
  getAllCoinTransactions,
);

export default router;
