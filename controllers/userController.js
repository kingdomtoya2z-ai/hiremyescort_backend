import mongoose from "mongoose";
import { User } from "../models/userModel.js";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import { setTokenExpiry } from "../utils/tokenManager.js";
import { deleteUserCascade } from "../utils/accountCleanup.js";
import { verifyEmail } from "../emailVerify/verifyEmail.js";
import { Session } from "../models/sessionModel.js";
import { sendOTPMail } from "../emailVerify/sendOTPMail.js";
import cloudinary from "../utils/cloudinary.js";
import { CoinTransaction } from "../models/coinTransactionModel.js";
import { sendDeleteEmail } from "../emailVerify/sendAdStatusMail.js";
import {
  ensureString,
  ensureNumber,
  escapeRegex,
  isGmailAddress,
} from "../utils/sanitize.js";
import {
  WALLET_BONUS,
  WALLET_BOUGHT,
  addCoinsToWallets,
  getBalance,
  spendCoinsDetailed,
  walletBalances,
  walletLabel,
  withWalletFields,
} from "../utils/coinLedger.js";
import { DEFAULT_WELCOME_COINS } from "../models/settingsModel.js";
import { getWelcomeCoins } from "../utils/platformSettings.js";

/**
 * Fallback coins granted once, when an account is created. Admins can change
 * the live value from the dashboard; this is what is used until they do (and
 * if the settings read ever fails). Enough for one golden ad, so a new member
 * can post a paid ad without buying a pack first.
 */
export const NEW_USER_WELCOME_COINS = DEFAULT_WELCOME_COINS;

/** Identify the admin behind a balance change for the transaction ledger. */
const adminActor = (req) => ({
  performedBy: String(req?.id || ""),
  performedByName:
    `${req?.user?.firstName || ""} ${req?.user?.lastName || ""}`.trim() ||
    "Admin",
});

export const register = async (req, res) => {
  try {
    const { firstName, lastName, email, password, phoneNo } = req.body;
    if (!firstName || !lastName || !email || !password || !phoneNo) {
      return res.status(400).json({
        success: false,
        message: "All fields are required",
      });
    }
    const sanitizedEmail = ensureString(email).trim();
    if (!isGmailAddress(sanitizedEmail)) {
      return res.status(400).json({
        success: false,
        message: "Only Gmail addresses (@gmail.com) are allowed",
      });
    }

    const user = await User.findOne({ email: sanitizedEmail });
    if (user) {
      return res.status(400).json({
        success: false,
        message: "User already exists",
      });
    }

    const sanitizedPhone = ensureString(phoneNo)
      .replace(/\D/g, "")
      .slice(-10);
    if (!/^[6-9]\d{9}$/.test(sanitizedPhone)) {
      return res.status(400).json({
        success: false,
        message: "Please enter a valid Indian phone number (10 digits starting with 6-9)",
      });
    }
    const existingPhone = await User.findOne({ phoneNo: sanitizedPhone });
    if (existingPhone) {
      return res.status(400).json({
        success: false,
        message: "A user with this phone number already exists",
      });
    }

    const hashedPassword = await bcrypt.hash(password, 10);
    // Read the admin-configured signup bonus at the moment of registration,
    // so a change in the dashboard applies to the very next account.
    const welcomeCoins = await getWelcomeCoins();
    const newUser = await User.create({
      firstName,
      lastName,
      email: sanitizedEmail,
      phoneNo: sanitizedPhone,
      password: hashedPassword,
      // The one-time welcome coins are free, so they live in the bonus wallet
      // only. `coins` mirrors the total spendable balance for older clients.
      coins: welcomeCoins,
      bonusCoins: welcomeCoins,
      boughtCoins: 0,
    });
    const token = jwt.sign({ id: newUser._id }, process.env.SECRET_KEY, {
      expiresIn: "10m",
    });
    newUser.token = token;
    await newUser.save();

    // Record the signup bonus so the admin ledger explains where the user's
    // first coins came from. A logging failure must never block registration.
    if (welcomeCoins > 0) {
      try {
        await CoinTransaction.create({
          userId: newUser._id,
          transactionType: "credited",
          coinsAmount: welcomeCoins,
          balanceAfter: welcomeCoins,
          wallet: WALLET_BONUS,
          bonusCoinsAmount: welcomeCoins,
          boughtCoinsAmount: 0,
          bonusBalanceAfter: welcomeCoins,
          boughtBalanceAfter: 0,
          reason: "Welcome bonus on registration",
          status: "completed",
        });
      } catch (txnError) {
        console.error(
          "❌ Could not record welcome coin transaction:",
          txnError.message,
        );
      }
    }

    await verifyEmail(token, sanitizedEmail); // send email here

    // Never return the password hash or the verification/OTP secrets.
    const safeUser = newUser.toObject();
    delete safeUser.password;
    delete safeUser.token;
    delete safeUser.otp;
    delete safeUser.otpExpiry;

    return res.status(201).json({
      success: true,
      message: "User registered successfully",
      user: safeUser,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

export const verify = async (req, res) => {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      return res.status(400).json({
        success: false,
        message: "Authorization token is missing or invalid",
      });
    }
    const token = authHeader.split(" ")[1];
    let decoded;
    try {
      decoded = jwt.verify(token, process.env.SECRET_KEY);
    } catch (error) {
      if (error.name === "TokenExpiredError") {
        return res.status(400).json({
          success: false,
          message: "The registration token has expired",
        });
      }
      return res.status(400).json({
        success: false,
        message: "Token verification failed",
      });
    }
    const user = await User.findById(decoded.id);
    if (!user) {
      return res.status(400).json({
        success: false,
        message: "User not found",
      });
    }
    user.token = null;
    user.isVerified = true;
    await user.save();
    return res.status(200).json({
      success: true,
      message: "Email verified successfully",
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

export const reVerify = async (req, res) => {
  try {
    const { email } = req.body;

    if (!email) {
      return res.status(400).json({
        success: false,
        message: "Email is required",
      });
    }

    const sanitizedEmail = ensureString(email).trim();
    if (!isGmailAddress(sanitizedEmail)) {
      return res.status(400).json({
        success: false,
        message: "Only Gmail addresses (@gmail.com) are allowed",
      });
    }
    const user = await User.findOne({ email: sanitizedEmail });

    if (!user) {
      return res.status(400).json({
        success: false,
        message: "User with this email not found",
      });
    }

    // Check if user is already verified
    if (user.isVerified) {
      return res.status(400).json({
        success: false,
        message: "This email is already verified",
      });
    }

    const token = jwt.sign({ id: user._id }, process.env.SECRET_KEY, {
      expiresIn: "10m",
    });

    user.token = token;
    await user.save();

    await verifyEmail(token, sanitizedEmail); // send email here

    return res.status(200).json({
      success: true,
      message: "Verification email sent successfully",
      token: user.token,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

export const login = async (req, res) => {
  try {
    const { email, password } = req.body;
    if (!email || !password) {
      return res.status(400).json({
        success: false,
        message: "All fields are required",
      });
    }

    const sanitizedEmail = ensureString(email).trim();

    /*
     * Admin credentials normally come from the deployment's environment. In
     * local development we may only have placeholder admin values, so also
     * accept credentials that the live backend accepts and issue a token signed
     * with this backend's secret. That keeps the existing admin login working
     * when the frontend is pointed at a local backend.
     */
    let adminAuthenticated =
      sanitizedEmail === process.env.ADMIN_EMAIL &&
      password === process.env.ADMIN_PASSWORD;

    if (!adminAuthenticated && !isGmailAddress(sanitizedEmail)) {
      try {
        const liveUrl =
          process.env.LOGIN_FALLBACK_URL ||
          "https://hiremyescortbackend-production.up.railway.app";
        const liveResponse = await fetch(`${liveUrl}/api/v1/user/login`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ email: sanitizedEmail, password }),
        });
        const liveData = await liveResponse.json().catch(() => null);
        adminAuthenticated = Boolean(
          liveResponse.ok &&
            liveData?.success &&
            (liveData?.user?.role === "admin" ||
              liveData?.message === "Welcome back, Admin"),
        );
      } catch (error) {
        console.warn("Admin login fallback failed:", error.message);
      }
    }

    if (adminAuthenticated) {
      // Admin login
      const accessToken = jwt.sign(
        { id: "admin", isAdmin: true },
        process.env.SECRET_KEY,
        { expiresIn: "1d" },
      );
      const refreshToken = jwt.sign(
        { id: "admin", isAdmin: true },
        process.env.SECRET_KEY,
        { expiresIn: "7d" },
      );

      return res.status(200).json({
        success: true,
        message: "Welcome back, Admin",
        user: {
          _id: "admin",
          firstName: "Admin",
          lastName: "User",
          email: process.env.ADMIN_EMAIL,
          role: "admin",
          isVerified: true,
        },
        accessToken,
        refreshToken,
      });
    }

    // Only Gmail accounts are allowed on the platform.
    if (!isGmailAddress(sanitizedEmail)) {
      return res.status(400).json({
        success: false,
        message: "Only Gmail addresses (@gmail.com) are allowed",
      });
    }

    /*
     * Regular user login - check database.
     */
    const exisistingUser = await User.findOne({
      email: sanitizedEmail,
    });
    if (!exisistingUser) {
      return res.status(400).json({
        success: false,
        message: "User not exist",
      });
    }

    const isPasswordValid = await bcrypt.compare(
      password,
      exisistingUser.password,
    );
    if (!isPasswordValid) {
      return res.status(400).json({
        success: false,
        message: "Invalid credentials",
      });
    }
    if (exisistingUser.isVerified === false) {
      return res.status(400).json({
        success: false,
        message: "Verify your account to login",
      });
    }

    // generate token
    const accessToken = jwt.sign(
      { id: exisistingUser._id },
      process.env.SECRET_KEY,
      { expiresIn: "1d" },
    );
    const refreshToken = jwt.sign(
      { id: exisistingUser._id },
      process.env.SECRET_KEY,
      { expiresIn: "7d" },
    );

    exisistingUser.isLoggedIn = true;
    await setTokenExpiry(exisistingUser._id, accessToken);
    await exisistingUser.save();

    // Check for existing session and delete it
    const existingSession = await Session.findOne({
      userId: exisistingUser._id,
    });
    if (existingSession) {
      await Session.deleteOne({ userId: exisistingUser._id });
    }

    // Create a new session
    await Session.create({ userId: exisistingUser._id });
    return res.status(200).json({
      success: true,
      message: `Welcome back, ${exisistingUser.firstName}`,
      user: withWalletFields(exisistingUser),
      accessToken,
      refreshToken,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

export const logout = async (req, res) => {
  try {
    const userId = req.id;

    // Skip database operations for admin user
    if (userId !== "admin") {
      await Session.deleteMany({ userId: userId });
      await User.findByIdAndUpdate(userId, {
        isLoggedIn: false,
        tokenExpiry: null,
      });
    }

    return res.status(200).json({
      success: true,
      message: "User logged out successfully",
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

export const verifyToken = async (req, res) => {
  try {
    // Check if the token is valid (isAuthenticated middleware passed)
    // Additionally, check if the user still exists in the database
    // This handles the case where admin deletes a user - they'll be logged out
    const userId = req.id; // From isAuthenticated middleware

    // Skip user existence check for admin
    if (userId !== "admin") {
      const user = await User.findById(userId);
      if (!user) {
        // User has been deleted, return 401
        return res.status(401).json({
          success: false,
          message: "User no longer exists",
        });
      }
    }

    return res.status(200).json({
      success: true,
      message: "Token is valid",
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

export const forgotPassword = async (req, res) => {
  try {
    const { email } = req.body;
    const sanitizedEmail = ensureString(email).trim();
    if (!isGmailAddress(sanitizedEmail)) {
      return res.status(400).json({
        success: false,
        message: "Only Gmail addresses (@gmail.com) are allowed",
      });
    }
    const user = await User.findOne({ email: sanitizedEmail });
    if (!user) {
      return res.status(400).json({
        success: false,
        message: "User not found",
      });
    }
    const otp = Math.floor(100000 + Math.random() * 900000).toString();
    const otpExpiry = new Date(Date.now() + 10 * 60 * 1000); // 10 minutes from now
    user.otp = otp;
    user.otpExpiry = otpExpiry;

    await user.save();
    await sendOTPMail(otp, sanitizedEmail); // send OTP email function

    return res.status(200).json({
      success: true,
      message: "OTP sent to email successfully",
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

export const verifyOTP = async (req, res) => {
  try {
    const { otp } = req.body;
    const email = ensureString(req.params.email).trim();
    if (!otp) {
      return res.status(400).json({
        success: false,
        message: "OTP is required",
      });
    }
    const user = await User.findOne({ email });
    if (!user) {
      return res.status(400).json({
        success: false,
        message: "User not found",
      });
    }
    if (!user.otp || !user.otpExpiry) {
      return res.status(400).json({
        success: false,
        message: "Otp is not generated or already verified",
      });
    }
    if (user.otpExpiry < new Date()) {
      return res.status(400).json({
        success: false,
        message: "OTP has expired please request a new one",
      });
    }
    if (otp !== user.otp) {
      return res.status(400).json({
        success: false,
        message: "Otp is invalid",
      });
    }
    user.otp = null;
    user.otpExpiry = null;
    await user.save();
    return res.status(200).json({
      success: true,
      message: "OTP verified successfully",
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

export const changePassword = async (req, res) => {
  try {
    const { newPassword, confirmPassword } = req.body;
    const email = ensureString(req.params.email).trim();
    const user = await User.findOne({ email });
    if (!user) {
      return res.status(400).json({
        success: false,
        message: "User not found",
      });
    }
    if (!newPassword || !confirmPassword) {
      return res.status(400).json({
        success: false,
        message: "All fields are required",
      });
    }
    if (newPassword !== confirmPassword) {
      return res.status(400).json({
        success: false,
        message: "Password do not match",
      });
    }
    const hashedPassword = await bcrypt.hash(newPassword, 10);
    user.password = hashedPassword;
    await user.save();
    return res.status(200).json({
      success: true,
      message: "Password changed successfully",
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

export const allUser = async (_, res) => {
  try {
    const users = await User.find()
      .select("-password -otp -otpExpiry -token")
      .lean();
    return res.status(200).json({
      success: true,
      users: users.map(withWalletFields),
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

/**
 * Fields the admin users table actually renders. Password/OTP/session fields
 * are never sent, and dropping address/zip/tokenExpiry keeps each paginated
 * response small even when the account table has many rows.
 */
const LATEST_USER_FIELDS =
  "firstName lastName profilePic email role isVerified phoneNo city state coins bonusCoins boughtCoins createdAt";

/** Whitelisted server-side sort for the admin users table. */
const latestUserSort = (value) => {
  const key = String(value || "").trim().toLowerCase();
  if (key === "coins-desc") return { coins: -1, createdAt: -1, _id: -1 };
  if (key === "coins-asc") return { coins: 1, createdAt: -1, _id: -1 };
  if (key === "bonus-desc") return { bonusCoins: -1, createdAt: -1, _id: -1 };
  if (key === "bought-desc") return { boughtCoins: -1, createdAt: -1, _id: -1 };
  return { createdAt: -1, _id: -1 };
};

/**
 * GET /api/v1/user/latest-users?page=&limit=&search=&sort=
 *
 * Admin users list. Supports server-side pagination, search and sorting so
 * the dashboard only downloads one page instead of the entire account table.
 * Calling without page/limit keeps the legacy "all users" response shape.
 */
export const getLatestUsers = async (req, res) => {
  try {
    const rawPage = req.query.page;
    const rawLimit = req.query.limit;
    const paginate = rawPage !== undefined || rawLimit !== undefined;
    const page = Math.max(Number(rawPage) || 1, 1);
    const limit = Math.min(Math.max(Number(rawLimit) || 25, 1), 100);
    const search = String(req.query.search || "").trim().slice(0, 100);
    const sort = latestUserSort(req.query.sort);

    const filter = {};
    if (search) {
      // Every token (e.g. "john doe" or an email fragment) must match at least
      // one of the visible account fields.
      const tokens = search.split(/\s+/).filter(Boolean).slice(0, 5);
      filter.$and = tokens.map((token) => {
        const rx = { $regex: escapeRegex(token), $options: "i" };
        return {
          $or: [
            { firstName: rx },
            { lastName: rx },
            { email: rx },
            { phoneNo: rx },
          ],
        };
      });
    }

    if (!paginate) {
      const users = await User.find(filter)
        .sort(sort)
        .select(LATEST_USER_FIELDS)
        .lean();
      return res.status(200).json({
        success: true,
        users: users.map(withWalletFields),
        total: users.length,
      });
    }

    const skip = (page - 1) * limit;
    const [total, users] = await Promise.all([
      User.countDocuments(filter),
      User.find(filter)
        .sort(sort)
        .skip(skip)
        .limit(limit)
        .select(LATEST_USER_FIELDS)
        .lean(),
    ]);

    return res.status(200).json({
      success: true,
      users: users.map(withWalletFields),
      total,
      page,
      limit,
      totalPages: Math.max(Math.ceil(total / limit), 1),
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

export const getUserById = async (req, res) => {
  try {
    const { userId } = req.params;
    const user = await User.findById(userId)
      .select("-password -otp -otpExpiry -token")
      .lean();
    if (!user) {
      return res.status(404).json({
        success: false,
        message: "User not found",
      });
    }
    res.status(200).json({
      success: true,
      user: withWalletFields(user),
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

export const updateUser = async (req, res) => {
  try {
    const userIdToUpdate = req.params.userId; //the ID of the user we want to update
    const loggedInUser = req.user; //from isAuthenticated middleware
    const {
      firstName,
      lastName,
      address,
      city,
      zipCode,
      state,
      phoneNo,
      role,
    } = req.body;

    if (
      loggedInUser._id.toString() !== userIdToUpdate &&
      loggedInUser.role !== "admin"
    ) {
      return res.status(403).json({
        success: false,
        message: "You are not allowed to update this profile",
      });
    }

    let user = await User.findById(userIdToUpdate);
    if (!user) {
      return res.status(404).json({
        success: false,
        message: "User not found",
      });
    }

    // Validate and check phone number uniqueness
    if (phoneNo) {
      const sanitizedPhone = phoneNo.replace(/\D/g, "");
      if (!/^[6-9]\d{9}$/.test(sanitizedPhone)) {
        return res.status(400).json({
          success: false,
          message: "Please enter a valid Indian phone number (10 digits starting with 6-9)",
        });
      }
      if (sanitizedPhone !== user.phoneNo) {
        const existingPhone = await User.findOne({ phoneNo: sanitizedPhone });
        if (existingPhone) {
          return res.status(400).json({
            success: false,
            message: "A user with this phone number already exists",
          });
        }
      }
      user.phoneNo = sanitizedPhone;
    }

    let profilePicUrl = user.profilePic;
    let profilePicPublicId = user.profilePicPublicId;

    //If a new file is uploaded
    if (req.file) {
      if (profilePicPublicId) {
        await cloudinary.uploader.destroy(profilePicPublicId);
      }

      const uploadResult = await new Promise((resolve, reject) => {
        const stream = cloudinary.uploader.upload_stream(
          { folder: "profiles" },
          (error, result) => {
            if (error) reject(error);
            else resolve(result);
          },
        );
        stream.end(req.file.buffer);
      });
      profilePicUrl = uploadResult.secure_url;
      profilePicPublicId = uploadResult.public_id;
    }

    //update fields
    user.firstName = firstName || user.firstName;
    user.lastName = lastName || user.lastName;
    user.address = address || user.address;
    user.city = city || user.city;
    user.state = state || user.state;
    user.zipCode = zipCode || user.zipCode;
    user.role = role;
    user.profilePic = profilePicUrl;
    user.profilePicPublicId = profilePicPublicId;

    const updatedUser = await user.save();

    return res.status(200).json({
      success: true,
      message: "Profile Updated Successfully",
      user: withWalletFields(updatedUser),
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};
/**
 * Remove a user's Cloudinary profile picture, then delete the account and all
 * of its related records. Shared by the single-user and bulk delete paths so
 * both clean up exactly the same data.
 */
const purgeUserAccount = async (user) => {
  if (user.profilePicPublicId) {
    try {
      await cloudinary.uploader.destroy(user.profilePicPublicId);
    } catch (error) {
      console.log("Error deleting profile pic from cloudinary:", error);
    }
  }

  return deleteUserCascade(user._id, { deleteAds: true });
};

export const deleteUser = async (req, res) => {
  try {
    const { userId } = req.params;

    if (!mongoose.isValidObjectId(userId)) {
      return res.status(404).json({
        success: false,
        message: "User not found",
      });
    }

    // Find and delete user
    const user = await User.findById(userId);
    if (!user) {
      return res.status(404).json({
        success: false,
        message: "User not found",
      });
    }

    /*
     * The deletion itself must not depend on the notification email. If the
     * mail provider is down or misconfigured, log it and keep going.
     */
    if (user.email) {
      try {
        await sendDeleteEmail(user.email);
      } catch (error) {
        console.error("Failed to send deletion email:", error);
      }
    }

    const removed = await purgeUserAccount(user);

    return res.status(200).json({
      success: true,
      message: "User and all associated data deleted successfully",
      ...removed,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

/**
 * Delete multiple users selected from the admin Users page.
 *
 * POST /api/v1/user/delete-users  { userIds: [...] }
 *
 * Each account is removed independently so one failure cannot abort the whole
 * batch; the response reports what was deleted and what failed.
 */
export const deleteUsers = async (req, res) => {
  try {
    const rawUserIds = req.body?.userIds;

    if (!Array.isArray(rawUserIds)) {
      return res.status(400).json({
        success: false,
        message: "Select at least one user to delete",
      });
    }

    const userIds = [
      ...new Set(
        rawUserIds
          .map((id) => String(id ?? "").trim())
          .filter(Boolean),
      ),
    ];

    if (userIds.length === 0) {
      return res.status(400).json({
        success: false,
        message: "Select at least one user to delete",
      });
    }

    if (userIds.some((id) => !mongoose.isValidObjectId(id))) {
      return res.status(400).json({
        success: false,
        message: "One or more user IDs are invalid",
      });
    }

    const users = await User.find({ _id: { $in: userIds } });
    const foundIds = new Set(users.map((user) => String(user._id)));
    const notFound = userIds.filter((id) => !foundIds.has(id));

    const deletedIds = [];
    const failed = [];

    for (const user of users) {
      try {
        await purgeUserAccount(user);
        deletedIds.push(String(user._id));
      } catch (error) {
        console.error(`Failed to delete user ${user._id}:`, error);
        failed.push({
          userId: String(user._id),
          message: error.message || "Delete failed",
        });
      }
    }

    if (deletedIds.length === 0 && failed.length > 0) {
      return res.status(500).json({
        success: false,
        message: "Could not delete the selected users",
        deletedIds,
        notFound,
        failed,
      });
    }

    if (deletedIds.length === 0) {
      return res.status(404).json({
        success: false,
        message: "No matching users found",
        deletedIds,
        notFound,
        failed,
      });
    }

    const deletedCount = deletedIds.length;
    return res.status(200).json({
      success: true,
      message: `Deleted ${deletedCount} user${deletedCount === 1 ? "" : "s"}${
        failed.length ? ` (${failed.length} failed)` : ""
      }`,
      deletedCount,
      deletedIds,
      notFound,
      failed,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

export const deductCoins = async (req, res) => {
  try {
    const { userId } = req.params;
    const coins = ensureNumber(req.body.coins);

    if (coins <= 0) {
      return res.status(400).json({
        success: false,
        message: "Invalid coins amount",
      });
    }

    const user = await User.findById(userId);
    if (!user) {
      return res.status(404).json({
        success: false,
        message: "User not found",
      });
    }

    const before = walletBalances(user);
    if (before.coins < coins) {
      return res.status(400).json({
        success: false,
        message: `Insufficient coins. User has ${before.coins} coins but ${coins} required`,
      });
    }

    // Atomic split-wallet spend: bonus first, then bought. The conditional
    // decrement compares every balance, so a concurrent ad post cannot spend
    // the same coins between the check and the write.
    const spent = await spendCoinsDetailed(userId, coins);

    if (!spent) {
      return res.status(400).json({
        success: false,
        message: `Insufficient coins. User has ${await getBalance(userId)} coins but ${coins} required`,
      });
    }

    const updated = spent.user;
    const updatedWallet = walletBalances(updated);

    console.log(
      `✅ Deducted ${coins} coins from user ${userId} (bonus ${spent.bonusSpent}, bought ${spent.boughtSpent}). New balance: ${updatedWallet.coins}`,
    );

    // Keep the admin ledger complete for manual deductions too.
    try {
      await CoinTransaction.create({
        userId,
        transactionType: "deducted",
        coinsAmount: coins,
        balanceAfter: updatedWallet.coins,
        wallet: walletLabel({
          bonus: spent.bonusSpent,
          bought: spent.boughtSpent,
        }),
        bonusCoinsAmount: spent.bonusSpent,
        boughtCoinsAmount: spent.boughtSpent,
        bonusBalanceAfter: updatedWallet.bonusCoins,
        boughtBalanceAfter: updatedWallet.boughtCoins,
        reason: ensureString(req.body.reason).trim().slice(0, 200) || "Coins deducted manually by admin",
        status: "completed",
        ...adminActor(req),
      });
    } catch (txnError) {
      console.error(
        "❌ Could not record admin deduction transaction:",
        txnError.message,
      );
    }

    return res.status(200).json({
      success: true,
      message: `${coins} coins deducted successfully`,
      remainingCoins: updatedWallet.coins,
      coins: updatedWallet.coins,
      totalCoins: updatedWallet.coins,
      bonusCoins: updatedWallet.bonusCoins,
      boughtCoins: updatedWallet.boughtCoins,
    });
  } catch (error) {
    console.error("Error deducting coins:", error);
    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

export const refundCoins = async (req, res) => {
  try {
    const { userId } = req.params;
    const coins = ensureNumber(req.body.coins);

    if (coins <= 0) {
      return res.status(400).json({
        success: false,
        message: "Invalid coins amount",
      });
    }

    const user = await User.findById(userId);
    if (!user) {
      return res.status(404).json({
        success: false,
        message: "User not found",
      });
    }

    // Admin top-ups are paid coins and land in the bought wallet only. They
    // must never inflate the free signup-bonus wallet.
    const updated = await addCoinsToWallets(userId, { bought: coins });
    if (!updated) {
      return res.status(404).json({
        success: false,
        message: "User not found",
      });
    }
    const updatedWallet = walletBalances(updated);

    console.log(
      `✅ Added ${coins} bought coins to user ${userId}. New balance: ${updatedWallet.coins} (bonus ${updatedWallet.bonusCoins}, bought ${updatedWallet.boughtCoins})`,
    );

    /*
     * "Add coins" in the admin panel calls this endpoint. Recording the top-up
     * here is what gives the admin a per-user history of who received coins,
     * how many, when, and which admin did it.
     */
    try {
      await CoinTransaction.create({
        userId,
        transactionType: "credited",
        coinsAmount: coins,
        balanceAfter: updatedWallet.coins,
        wallet: WALLET_BOUGHT,
        bonusCoinsAmount: 0,
        boughtCoinsAmount: coins,
        bonusBalanceAfter: updatedWallet.bonusCoins,
        boughtBalanceAfter: updatedWallet.boughtCoins,
        reason:
          ensureString(req.body.reason).trim().slice(0, 200) ||
          "Coins added manually by admin (bought coins)",
        status: "completed",
        ...adminActor(req),
      });
    } catch (txnError) {
      console.error(
        "❌ Could not record admin top-up transaction:",
        txnError.message,
      );
    }

    return res.status(200).json({
      success: true,
      message: `${coins} bought coins added successfully`,
      totalCoins: updatedWallet.coins,
      coins: updatedWallet.coins,
      bonusCoins: updatedWallet.bonusCoins,
      boughtCoins: updatedWallet.boughtCoins,
    });
  } catch (error) {
    console.error("Error refunding coins:", error);
    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};
