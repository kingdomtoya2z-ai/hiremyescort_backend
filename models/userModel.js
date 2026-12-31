import mongoose from "mongoose";

const userSchema = new mongoose.Schema(
  {
    firstName: { type: String, required: true },
    lastName: { type: String, required: true },
    profilePic: { type: String, default: "" }, //Cloudinary image URL
    profilePicPublicId: { type: String, default: "" }, //Cloudinary public_id for deletation
    email: { type: String, required: true, unique: true },
    password: { type: String, required: true },
    role: {
      type: String,
      enum: ["user", "admin"],
      default: "user",
    },
    token: { type: String, default: null },
    isVerified: { type: Boolean, default: false },
    isLoggedIn: { type: Boolean, default: false },
    tokenExpiry: { type: Date, default: null },
    otp: { type: String, default: null },
    otpExpiry: { type: Date, default: null },
    address: { type: String },
    city: { type: String },
    zipCode: { type: String },
    state: { type: String },
    phoneNo: {
      type: String,
      required: true,
      unique: true,
      match: /^[6-9]\d{9}$/,
    },
    coins: { type: Number, default: 0 }, // Total spendable coins (bonusCoins + boughtCoins)
    bonusCoins: { type: Number, default: 0 }, // Free welcome coins granted at signup
    boughtCoins: { type: Number, default: 0 }, // Coins added by an admin or bought via payment
  },
  { timestamps: true },
);

// Admin users table: newest-first pagination plus the wallet sorts it exposes.
userSchema.index({ createdAt: -1 });
userSchema.index({ coins: -1, createdAt: -1 });
userSchema.index({ bonusCoins: -1, createdAt: -1 });
userSchema.index({ boughtCoins: -1, createdAt: -1 });

export const User = mongoose.model("User", userSchema);
