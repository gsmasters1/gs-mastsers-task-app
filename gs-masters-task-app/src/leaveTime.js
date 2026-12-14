// "What time did you leave?" (Scott, Dec 14 2026: "Day ends at 5.")
// A check-out tapped after 5:00 PM Central on the shift's own day asks what
// time they left and saves that, marked as entered (with when it was entered).
// At or before 5:00 PM the tap time is saved as before. The 7 PM text link
// opens the same question.

export const DAY_END_MIN = 17 * 60; // 5:00 PM Central
export const CREW_TZ = "America/Chicago";
// Tests set clock.now to a fixed evening time.
export const clock = { now: () => new Date() };

export function centralParts(when = clock.now()) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", {
    timeZone: CREW_TZ, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(when).map(p => [p.type, p.value]));
  const hour = Number(parts.hour) % 24;
  return { date: `${parts.year}-${parts.month}-${parts.day}`, hour, min: hour * 60 + Number(parts.minute) };
}

// True when this open shift's check-out should ask what time they left.
export function askLeaveTime(shiftDate, checkInIso, now = clock.now()) {
  const c = centralParts(now);
  if (c.min <= DAY_END_MIN) return false; // 5:00 PM itself saves the tap time
  const day = shiftDate || (checkInIso ? centralParts(new Date(checkInIso)).date : null);
  return day === c.date;
}

// Checks a typed "HH:MM" on the shift's date. bad: "time" | "early" | "future" | null.
export function leaveTimeCheck(date, hhmm, checkInIso, now = clock.now()) {
  const dt = date && /^\d{2}:\d{2}$/.test(hhmm || "") ? new Date(`${date}T${hhmm}:00`) : null;
  const bad = !dt || isNaN(dt) ? "time" : dt < new Date(checkInIso) ? "early" : dt > now ? "future" : null;
  return { dt, bad };
}

// The check-out row for a typed time: the time they left, flagged as typed in.
export function enteredCheckoutPatch(dt, checkInIso, now = clock.now()) {
  const hours = Math.max(0, Math.round((dt - new Date(checkInIso)) / 36000) / 100);
  return { check_out: dt.toISOString(), hours, checkout_entered_at: now.toISOString(), checkout_after_reminder: true };
}

export const LEAVE_TEXT = {
  en: { label: "What time did you leave?", help: "It's after 5 PM. Enter the time you actually left the job.",
    early: "That's before you clocked in.", future: "That time hasn't happened yet.", need: "Enter the time you left." },
  es: { label: "¿A qué hora saliste?", help: "Ya pasaron las 5 PM. Pon la hora real en que saliste del trabajo.",
    early: "Esa hora es antes de tu entrada.", future: "Esa hora todavía no ha pasado.", need: "Pon la hora en que saliste." },
};
