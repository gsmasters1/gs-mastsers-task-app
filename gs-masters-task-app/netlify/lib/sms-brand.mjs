// Every text the field app sends starts with the full company name,
// "G. S. Masters, Inc." (owner's rule; carriers also want the sender name).
// Same rule as the office app (gsm-builder lib/twilio-send.js brand()):
// an older "G.S. Masters" / "GSM" lead-in is replaced, never doubled.
export const BRAND = "G. S. Masters, Inc.";
const NAME_INC = /^G\.\s?S\.\s?Masters,?\s*Inc\b\.?/i;
const OLD_TAG = /^(?:G\.\s?S\.\s?Masters|GSM(?:\s+Builder)?)\s*[:\-—]\s*/i;
const NAME = /^G\.\s?S\.\s?Masters\b/i;

export function brandSms(body) {
  const b = String(body || "").trim();
  if (NAME_INC.test(b)) return b.replace(NAME_INC, BRAND);
  if (OLD_TAG.test(b)) return BRAND + ": " + b.replace(OLD_TAG, "");
  if (NAME.test(b)) return b.replace(NAME, BRAND);
  return BRAND + ": " + b;
}
