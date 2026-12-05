import { uniqueLatestCrewCheckins } from "./field-reminder-dedupe.mjs";
import { brandSms } from "../lib/sms-brand.mjs";
// ════════════════════════════════════════════════════════════════════════
//  GS MASTERS FIELD APP — Evening Reminder
//  Scheduled Netlify Function — 22:30 UTC ≈ 5:30 PM Central (CDT)
//  1. Texts crew who are still clocked in — "time to check out"
//  2. Texts crew who haven't logged today
//  3. Sends admin daily summary (incl. who is still on the clock)
//  NO auto-close — stale check-in modal forces real checkout time next open.
// ════════════════════════════════════════════════════════════════════════

// Falls back to the anon key (RLS allows full anon access on all field_* tables)
const SB_URL   = process.env.SUPABASE_URL || "https://mkibgjnzbgfqjkhowafr.supabase.co";
const SB_KEY   = process.env.SUPABASE_SERVICE_KEY || process.env.SUPABASE_ANON_KEY || "sb_publishable_zh5Soyi6iNGd8CLxPfD9Lg_dVdAwDe7";
const TW_SID   = process.env.TWILIO_ACCOUNT_SID;
const TW_TOKEN = process.env.TWILIO_AUTH_TOKEN;
const TW_FROM  = process.env.TWILIO_FROM;
const APP_URL  = process.env.APP_URL || "https://quiet-seahorse-2ba028.netlify.app";

// DST-proof: real Central time, not a fixed offset
const localDate  = () => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago" }).format(new Date());
const centralHour = () => parseInt(new Intl.DateTimeFormat("en-US", { timeZone: "America/Chicago", hour: "numeric", hour12: false }).format(new Date()), 10);

async function sbGet(path) {
  const res = await fetch(`${SB_URL}/rest/v1/${path}`, {
    headers: { apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}` },
  });
  if (!res.ok) throw new Error(`Supabase GET ${res.status}: ${await res.text()}`);
  return res.json();
}

async function sbPatch(path, body) {
  const res = await fetch(`${SB_URL}/rest/v1/${path}`, {
    method: "PATCH",
    headers: { apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}`, "Content-Type": "application/json", Prefer: "return=minimal" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`Supabase PATCH ${res.status}: ${await res.text()}`);
}

async function sendSMS(to, body) {
  if (!TW_SID || !TW_TOKEN || !TW_FROM) return;
  const digits = to.replace(/\D/g, "");
  const normalized = digits.length === 10 ? `+1${digits}` : `+${digits}`;
  const creds = Buffer.from(`${TW_SID}:${TW_TOKEN}`).toString("base64");
  const params = new URLSearchParams({ To: normalized, From: TW_FROM, Body: brandSms(body) });
  const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${TW_SID}/Messages.json`, {
    method: "POST",
    headers: { Authorization: `Basic ${creds}`, "Content-Type": "application/x-www-form-urlencoded" },
    body: params.toString(),
  });
  if (!res.ok) throw new Error(`Twilio ${res.status}: ${await res.text()}`);
  return res.json();
}

export default async (req) => {
  // Cron fires at both UTC hours; only the one that is 5:30pm Central proceeds
  if (centralHour() !== 17) return new Response(JSON.stringify({ skipped: "not 5:30pm Central" }), { status: 200 });
  const today = localDate();
  const now = new Date().toISOString();
  const results = { date: today, checkoutReminders: [], logReminders: [], adminSummary: null };
  let stillOpenNames = [];

  try {
    // ── 1. FIND CREW STILL CLOCKED IN ────────────────────────────────
    const openCheckins = await sbGet(`field_checkins?check_out=is.null&select=id,check_in,crew_id,job_id`);

    // ── 2. SEND CHECK-OUT REMINDER to anyone still on the clock ──────
    if (TW_SID && openCheckins?.length) {
      // Multiple open jobs for one person are one reminder, not multiple
      // SMS messages. Keep the most recent check-in for context.
      const crewOpen = uniqueLatestCrewCheckins(openCheckins);
      const profileIds = [...new Set(crewOpen.map(c => c.crew_id))];
      const jobIds     = [...new Set(crewOpen.map(c => c.job_id))];
      const [profiles, jobs] = await Promise.all([
        sbGet(`field_profiles?id=in.(${profileIds.join(",")})&select=id,name,phone,preferred_lang`),
        sbGet(`field_jobs?id=in.(${jobIds.join(",")})&select=id,name`),
      ]);
      const profileMap = Object.fromEntries((profiles || []).map(p => [p.id, p]));
      const jobMap     = Object.fromEntries((jobs || []).map(j => [j.id, j]));

      stillOpenNames = [...new Set(crewOpen.map(c => profileMap[c.crew_id]?.name).filter(Boolean))];
      for (const ci of crewOpen) {
        const p = profileMap[ci.crew_id];
        const j = jobMap[ci.job_id];
        if (!p?.phone) continue;
        const es = p.preferred_lang === "es";
        const hrs = Math.round((new Date(now) - new Date(ci.check_in)) / 36000) / 100;
        const msg = es
          ? `Hola ${p.name.split(" ")[0]}, llevas ${hrs.toFixed(1)} hrs en ${j?.name || "el trabajo"}. ¡No olvides registrar tu salida! ${APP_URL}`
          : `Hi ${p.name.split(" ")[0]}, you've been clocked in ${hrs.toFixed(1)} hrs at ${j?.name || "the job"}. Don't forget to clock out! ${APP_URL}`;
        try {
          await sendSMS(p.phone, msg);
          results.checkoutReminders.push({ name: p.name, sent: true });
        } catch (e) {
          results.checkoutReminders.push({ name: p.name, sent: false, error: e.message });
        }
      }
    }

    // ── 3. NO AUTO-CLOSE — crew must enter real checkout time.
    // If they ignore tonight's texts, the app blocks them with the stale
    // check-in modal next morning until they enter when they actually left.

    // ── 4. LOG REMINDERS to crew who haven't logged today ─────────────
    if (TW_SID) {
      const crew = await sbGet(`field_profiles?role=eq.crew&active=eq.true&select=id,name,phone,preferred_lang`);
      const todaysLogs = await sbGet(`field_logs?log_date=eq.${today}&select=crew_id`);
      const loggedIds = new Set((todaysLogs || []).map(l => l.crew_id));

      for (const member of (crew || [])) {
        if (loggedIds.has(member.id) || !member.phone) continue;
        const es = member.preferred_lang === "es";
        const link = `${APP_URL}/?log=1`;
        const body = es
          ? `Hola ${member.name.split(" ")[0]}, no olvides registrar tu trabajo de hoy. Toca aquí: ${link}`
          : `Hi ${member.name.split(" ")[0]}, don't forget to log today's work. Tap here: ${link}`;
        try {
          await sendSMS(member.phone, body);
          results.logReminders.push({ name: member.name, sent: true });
        } catch (e) {
          results.logReminders.push({ name: member.name, sent: false, error: e.message });
        }
      }

      // ── 5. DAILY SUMMARY to admin ──────────────────────────────────
      const adminProfile = await sbGet(`field_profiles?role=eq.admin&active=eq.true&select=id,name,phone&limit=1`);
      const admin = adminProfile?.[0];
      if (admin?.phone) {
        try {
          const [checkins, receipts, issues, mats] = await Promise.all([
            sbGet(`field_checkins?work_date=eq.${today}&check_out=not.is.null&auto_closed=eq.false&select=crew_id,hours`),
            sbGet(`field_receipts?created_at=gte.${today}&select=amount&limit=100`),
            sbGet(`field_logs?log_date=eq.${today}&text_en=ilike.*ISSUE*&select=id`),
            sbGet(`field_material_requests?fulfilled=eq.false&select=id`),
          ]);
          const totalHours = (checkins || []).reduce((s, c) => s + (+(c.hours || 0)), 0);
          const workedToday = new Set((checkins || []).map(c => c.crew_id)).size;
          const receiptTotal = (receipts || []).reduce((s, r) => s + (+(r.amount || 0)), 0);
          const summary = [
            `📋 Daily Summary — ${today}`,
            `👷 ${workedToday} crew worked · ${totalHours.toFixed(1)} hrs total`,
            stillOpenNames.length ? `⏰ Still clocked in: ${stillOpenNames.join(", ")}` : "",
            receiptTotal > 0 ? `🧾 Receipts: $${receiptTotal.toFixed(2)}` : "",
            issues?.length ? `🚩 ${issues.length} issue(s) flagged` : "",
            mats?.length ? `🔧 ${mats.length} material request(s) pending` : "",
            `📱 ${APP_URL}`,
          ].filter(Boolean).join("\n");
          await sendSMS(admin.phone, summary);
          results.adminSummary = { sent: true };
        } catch (e) {
          results.adminSummary = { sent: false, error: e.message };
        }
      }
    }

    return new Response(JSON.stringify(results, null, 2),
      { status: 200, headers: { "Content-Type": "application/json" } });
  } catch (e) {
    return new Response(JSON.stringify({ error: e.message }), { status: 500 });
  }
};

// ── SCHEDULE ──────────────────────────────────────────────────────────
// Fires 22:30 + 23:30 UTC; centralHour() guard picks whichever is 5:30pm CT (CDT or CST).
export const config = {
  schedule: "30 22,23 * * *",
};
