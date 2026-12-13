/**
 * Comparison form of an Indian phone number.
 *
 * Users type things like "+91 98765 43210", "098765-43210" and
 * "9876543210". All three must compare equal, so keep only the final 10
 * digits. This is intentionally the same storage format as `User.phoneNo`.
 */
export const normalizePhone = (value) => {
  const digits = String(value || "").replace(/\D/g, "");
  return digits.length > 10 ? digits.slice(-10) : digits;
};
