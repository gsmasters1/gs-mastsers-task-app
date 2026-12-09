import { createHash } from "node:crypto";
import { APP_URL, localDate, reminderData, sendSMS, twilioReady } from "../lib/reminder-data.mjs";
import { eveningMessages, morningMessages } from "../lib/reminder-messages.mjs";
// One-off test of the crew reminder texts. Sends a sample of the 9 AM and
// 7 PM texts to the office cell ONLY (never to crew), and lists who the real
// runs would text today. Needs a one-time token and stops working after
// TEST_UNTIL.

const ADMIN_PHONE = process.env.ADMIN_PHONE || "+12053699710";
const TOKEN_HASH = "ba8d0056dc18a2b50fe1a94d44030217dfb651e3122cdbeb24892615ad67c208";
const TEST_UNTIL = Date.parse("2026-12-10T06:00:00Z");

export default async (req) => {
  const token = new URL(req.url).searchParams.get("token") || "";
  if (Date.now() > TEST_UNTIL || createHash("sha256").update(token).digest("hex") !== TOKEN_HASH) {
    return new Response("Not found", { status: 404 });
  }
  if (!twilioReady()) return new Response("Missing Twilio env", { status: 500 });
  const today = localDate();
  const data = await reminderData(today);
  const office = { id: "office-test", name: data.admin?.name || "Office", phone: ADMIN_PHONE, preferred_lang: "en" };
  const job = (data.jobs || [])[0];
  const morning = morningMessages({ ...data, crew: [office], checked_in_today: [] }, today, APP_URL)[0];
  const evening = eveningMessages({ ...data, crew: [office],
    open_checkins: [{ id: "t", crew_id: office.id, job_id: job?.id, check_in: new Date(Date.now() - 9 * 3600000).toISOString() }] },
    new Date().toISOString(), APP_URL)[0];
  const sent = [];
  for (const m of [morning, evening]) {
    const r = await sendSMS(ADMIN_PHONE, "TEST (only to you): " + m.body);
    sent.push({ sid: r.sid, status: r.status });
  }
  const wouldMorning = morningMessages(data, today, APP_URL).map(m => m.name);
  const wouldEvening = eveningMessages(data, new Date().toISOString(), APP_URL).map(m => m.name);
  return new Response(JSON.stringify({ ok: true, sent, wouldTextAt9am: wouldMorning, wouldTextAt7pmStillClockedIn: wouldEvening }, null, 2),
    { status: 200, headers: { "Content-Type": "application/json" } });
};
