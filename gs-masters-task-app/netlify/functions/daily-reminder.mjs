import { uniqueLatestCrewCheckins } from "./field-reminder-dedupe.mjs";
import { APP_URL, centralHour, localDate, reminderData, sendSMS, twilioReady } from "../lib/reminder-data.mjs";
import { adminSummary, eveningMessages, logMessages } from "../lib/reminder-messages.mjs";
// ════════════════════════════════════════════════════════════════════════
//  GS MASTERS FIELD APP — 7 PM evening reminder
//  1. Texts crew still clocked in, with a link that opens the app to
//     "What time did you leave?" (saved as the check-out, flagged as
//     entered after the reminder).
//  2. Texts crew who haven't logged today.
//  3. Sends the admin daily summary (incl. who is still on the clock).
//  NO auto-close: the next-morning modal still forces a real check-out time.
// ════════════════════════════════════════════════════════════════════════

export default async () => {
  if (!twilioReady()) return new Response("Missing Twilio env", { status: 500 });
  // Cron fires at both UTC hours; only the one that is 7 PM Central proceeds
  if (centralHour() !== 19) return new Response(JSON.stringify({ skipped: "not 7pm Central" }), { status: 200 });
  const today = localDate();
  const now = new Date().toISOString();
  const results = { date: today, checkoutReminders: [], logReminders: [], adminSummary: null };
  try {
    const data = await reminderData(today);
    for (const m of eveningMessages(data, now, APP_URL)) {
      try { await sendSMS(m.to, m.body); results.checkoutReminders.push({ name: m.name, sent: true }); }
      catch (e) { results.checkoutReminders.push({ name: m.name, sent: false, error: e.message }); }
    }
    for (const m of logMessages(data, APP_URL)) {
      try { await sendSMS(m.to, m.body); results.logReminders.push({ name: m.name, sent: true }); }
      catch (e) { results.logReminders.push({ name: m.name, sent: false, error: e.message }); }
    }
    if (data.admin?.phone) {
      const names = Object.fromEntries([...(data.crew || []), data.admin].map(p => [p.id, p.name]));
      const stillOpen = [...new Set(uniqueLatestCrewCheckins(data.open_checkins || []).map(c => names[c.crew_id]).filter(Boolean))];
      try { await sendSMS(data.admin.phone, adminSummary(data, today, stillOpen, APP_URL)); results.adminSummary = { sent: true }; }
      catch (e) { results.adminSummary = { sent: false, error: e.message }; }
    }
    console.log("daily-reminder", JSON.stringify(results));
    return new Response(JSON.stringify(results, null, 2), { status: 200, headers: { "Content-Type": "application/json" } });
  } catch (e) {
    console.error("daily-reminder failed:", e.message);
    return new Response(JSON.stringify({ error: e.message }), { status: 500 });
  }
};

// Fires 00:00 + 01:00 UTC; centralHour() guard picks whichever is 7 PM CT (CDT or CST).
export const config = { schedule: "0 0,1 * * *" };
