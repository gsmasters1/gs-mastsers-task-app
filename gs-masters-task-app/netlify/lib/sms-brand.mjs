// Every text the field app sends starts with the full company name,
// "G. S. Masters, Inc." (owner's rule; carriers also want the sender name).
// Same rule as the office app (gsm-builder lib/twilio-send.js brand()):
// an older "G.S. Masters" / "GSM" lead-in is replaced, never doubled.
export const BRAND = "G. S. Masters, Inc.";
const NAME_INC = /^G\.\s?S\.\s?Masters,?\s*Inc\b\.?/i;
const OLD_TAG = /^(?:G\.\s?S\.\s?Masters|GSM(?:\s+Builder)?)\s*[:\-—]\s*/i;
const NAME = /^G\.\s?S\.\s?Masters\b/i;

// ...and every text ends with this line: a text is never a contract or an
// approval (owner's rule, 12/4). Same line as the office app. Never doubled.
export const DISCLAIMER = "Info only; not a contract or approval. Verify w/ office.";

export function brandSms(body) {
  let b = String(body || "").trim();
  if (NAME_INC.test(b)) b = b.replace(NAME_INC, BRAND);
  else if (OLD_TAG.test(b)) b = BRAND + ": " + b.replace(OLD_TAG, "");
  else if (NAME.test(b)) b = b.replace(NAME, BRAND);
  else b = BRAND + ": " + b;
  return b.endsWith(DISCLAIMER) ? b : b + "\n" + DISCLAIMER;
}
