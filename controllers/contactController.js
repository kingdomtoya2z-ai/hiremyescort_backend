import { ensureString } from "../utils/sanitize.js";

/**
 * Contact form endpoint.
 *
 * Outbound email is reserved for verification links and password-reset OTPs,
 * so this endpoint no longer emails the admin notification or the user's
 * confirmation copy. Validation and the success response stay the same so the
 * public contact form keeps working.
 */
export const sendContactEmail = async (req, res) => {
  try {
    const rawName = ensureString(req.body?.name);
    const rawEmail = ensureString(req.body?.email);
    const rawMessage = ensureString(req.body?.message);

    // Validation
    if (!rawName || !rawEmail || !rawMessage) {
      return res.status(400).json({
        success: false,
        message: "Name, email, and message are required fields",
      });
    }

    return res.status(200).json({
      success: true,
      message:
        "Your message has been received. We'll get back to you soon!",
    });
  } catch (error) {
    console.error("Contact form error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to send your message. Please try again later.",
      error: error.message,
    });
  }
};
