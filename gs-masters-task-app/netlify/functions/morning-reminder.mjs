import { APP_URL, centralHour, localDate, reminderData, sendSMS, twilioReady } from "../lib/reminder-data.mjs";
import { morningMessages, overdueSummary } from "../lib/reminder-messages.mjs";
// ════════════════════════════════════════════════════════════════════════
//  GS MASTERS — 9 AM morning clock-in reminder (Mon–Sat)
//  Texts active crew who haven't clocked in yet. No "not coming" option:
//  if they aren't working, they simply don't clock in.
//  Tasks due today / overdue for that person are folded into the same text,
//  plus one overdue summary text to the office.
// ════════════════════════════════════════════════════════════════════════

const ADMIN_PHONE = process.env.ADMIN_PHONE || "+12053699710";

export default async () => {
  if (!twilioReady()) return new Response("Missing Twilio env", { status: 500 });
  // Cron fires at both UTC hours; only the one that is 9 AM Central proceeds
  if (centralHour() !== 9) return new Response(JSON.stringify({ skipped: "not 9am Central" }), { status: 200 });
  const today = localDate();
  const results = { date: today, sent: [], failed: [] };
  try {
    const data = await reminderData(today);
    for (const m of morningMessages(data, today, APP_URL)) {
      try { await sendSMS(m.to, m.body); results.sent.push(m.name); }
      catch (e) { results.failed.push({ name: m.name, reason: e.message }); }
    }
    const summary = overdueSummary(data, today);
    if (summary) {
      try { await sendSMS(ADMIN_PHONE, summary); results.adminSummary = true; }
      catch (e) { results.adminSummaryError = e.message; }
    }
    console.log("morning-reminder", JSON.stringify(results));
    return new Response(JSON.stringify(results, null, 2), { status: 200, headers: { "Content-Type": "application/json" } });
  } catch (e) {
    console.error("morning-reminder failed:", e.message);
    return new Response(JSON.stringify({ error: e.message }), { status: 500 });
  }
};

// Fires 14:00 + 15:00 UTC Mon-Sat; centralHour() guard picks whichever is 9 AM CT (CDT or CST). No Sunday texts.
export const config = { schedule: "0 14,15 * * 1-6" };
