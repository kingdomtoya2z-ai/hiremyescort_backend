/**
 * Ad and account lifecycle notification emails are disabled.
 *
 * Policy: outbound email is reserved for account verification links
 * (`verifyEmail.js`) and password-reset OTPs (`sendOTPMail.js`). Approval,
 * rejection, expiry and account-deletion notices must not be sent.
 *
 * The exports and their async signatures are kept so every existing caller and
 * its error handling continues to work unchanged; they simply report that
 * nothing was sent.
 */

const skipped = () => ({ skipped: true, disabled: true });

export const sendAdApprovalMail = async () => skipped();

export const sendAdRejectionMail = async () => skipped();

export const sendDeleteEmail = async () => skipped();

export const sendAdExpiryMail = async () => skipped();
