import { brandSms } from "./sms-brand.mjs";

// The reminder jobs used to read field_* tables with the public key. Those
// tables are locked to signed-in users now, so every run failed with 401 and
// no reminder went out. They read through one database function instead,
// gated by the same worker secret the office push worker uses.
const SB_URL = process.env.SUPABASE_URL || "https://mkibgjnzbgfqjkhowafr.supabase.co";
const SB_KEY = process.env.SUPABASE_ANON_KEY || "sb_publishable_zh5Soyi6iNGd8CLxPfD9Lg_dVdAwDe7";
const WORKER_SECRET = String(process.env.OFFICE_PUSH_SECRET || "");

export const APP_URL = process.env.APP_URL || "https://quiet-seahorse-2ba028.netlify.app";

// DST-proof: real Central time, not a fixed offset
export const localDate = (d = new Date()) => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago" }).format(d);
export const centralHour = (d = new Date()) => parseInt(new Intl.DateTimeFormat("en-US", { timeZone: "America/Chicago", hour: "numeric", hourCycle: "h23" }).format(d), 10);

export function twilioReady() {
  return Boolean(process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN && process.env.TWILIO_FROM);
}

export async function reminderData(day, fetchImpl = fetch) {
  if (!WORKER_SECRET) throw new Error("Missing OFFICE_PUSH_SECRET");
  const r = await fetchImpl(`${SB_URL}/rest/v1/rpc/field_reminder_data`, {
    method: "POST",
    headers: { apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({ p_secret: WORKER_SECRET, p_day: day }),
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`Reminder data ${r.status}: ${text.slice(0, 200)}`);
  return JSON.parse(text);
}

export function normalizePhone(to) {
  const digits = String(to || "").replace(/\D/g, "");
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits[0] === "1") return `+${digits}`;
  return null;
}

export async function sendSMS(to, body, fetchImpl = fetch) {
  const sid = process.env.TWILIO_ACCOUNT_SID, token = process.env.TWILIO_AUTH_TOKEN, from = process.env.TWILIO_FROM;
  const normalized = normalizePhone(to);
  if (!normalized) throw new Error("bad phone number");
  const creds = Buffer.from(`${sid}:${token}`).toString("base64");
  const params = new URLSearchParams({ To: normalized, From: from, Body: brandSms(body) });
  const r = await fetchImpl(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
    method: "POST",
    headers: { Authorization: `Basic ${creds}`, "Content-Type": "application/x-www-form-urlencoded" },
    body: params.toString(),
  });
  if (!r.ok) throw new Error(`Twilio ${r.status}: ${(await r.text()).slice(0, 200)}`);
  return r.json();
}

