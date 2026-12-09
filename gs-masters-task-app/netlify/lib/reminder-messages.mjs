import { uniqueLatestCrewCheckins } from "../functions/field-reminder-dedupe.mjs";

const first = name => String(name || "").trim().split(/\s+/)[0] || "there";

// 9 AM Central: a plain reminder to clock in, for active crew who haven't.
// Its link (?clockin=1) opens the app straight to the check-in page.
export function morningMessages(data, day, appUrl) {
  const checkedIn = new Set(data.checked_in_today || []);
  const jobMap = Object.fromEntries((data.jobs || []).map(j => [j.id, j.name]));
  const out = [];
  for (const p of data.crew || []) {
    if (!p.phone || checkedIn.has(p.id)) continue;
    const es = p.preferred_lang === "es";
    const disp = (data.dispatch || []).find(d => d.crew_id === p.id);
    const stops = (disp?.job_ids || []).map(id => jobMap[id]?.split(",")[0]).filter(Boolean);
    const stopLine = stops.length ? (es ? `Hoy: ${stops.join(" → ")}. ` : `Today: ${stops.join(" → ")}. `) : "";
    const mine = (data.due_tasks || []).filter(t => (t.assigned_to || []).includes(p.id));
    const dueToday = mine.filter(t => t.due_date === day).map(t => (es && t.title_es) || t.title);
    const overdueN = mine.filter(t => t.due_date < day).length;
    const more = dueToday.length > 3 ? "…" : "";
    const dueLine = (dueToday.length ? (es ? `Vence hoy: ${dueToday.slice(0, 3).join(", ")}${more}. ` : `Due today: ${dueToday.slice(0, 3).join(", ")}${more}. `) : "")
      + (overdueN ? (es ? `${overdueN} tarea(s) atrasada(s). ` : `${overdueN} overdue task${overdueN !== 1 ? "s" : ""}. `) : "");
    // The link opens straight to the check-in page, not the task list.
    const link = `${appUrl}/?clockin=1`;
    const body = es
      ? `Buenos días ${first(p.name)}. Todavía no has registrado tu entrada. ${stopLine}${dueLine}Registra tu entrada cuando llegues al trabajo: ${link}`
      : `Good morning ${first(p.name)}. You haven't clocked in yet. ${stopLine}${dueLine}Clock in when you get to the job: ${link}`;
    out.push({ crew_id: p.id, name: p.name, to: p.phone, body });
  }
  return out;
}

// One overdue-task summary for the office, if anything is overdue.
export function overdueSummary(data, day) {
  const overdue = (data.due_tasks || []).filter(t => t.due_date < day);
  if (!overdue.length) return null;
  const nameOf = id => first((data.crew || []).find(c => c.id === id)?.name) || "?";
  const lines = overdue.slice(0, 5).map(t => `• ${t.title} (${(t.assigned_to || []).map(nameOf).join("/") || "unassigned"}, due ${String(t.due_date).slice(5)})`);
  return `GS Field: ${overdue.length} overdue task${overdue.length !== 1 ? "s" : ""}:\n${lines.join("\n")}${overdue.length > 5 ? `\n+${overdue.length - 5} more` : ""}`;
}

// 7 PM Central: anyone still clocked in gets a link that opens the app
// straight to "What time did you leave?".
export function eveningMessages(data, now, appUrl) {
  const profiles = Object.fromEntries((data.crew || []).map(p => [p.id, p]));
  const jobMap = Object.fromEntries((data.jobs || []).map(j => [j.id, j.name]));
  const out = [];
  for (const ci of uniqueLatestCrewCheckins(data.open_checkins || [])) {
    const p = profiles[ci.crew_id];
    if (!p?.phone) continue;
    const es = p.preferred_lang === "es";
    const hrs = Math.max(0, (new Date(now) - new Date(ci.check_in)) / 3600000).toFixed(1);
    const job = jobMap[ci.job_id] || (es ? "el trabajo" : "the job");
    const link = `${appUrl}/?leave=1`;
    const body = es
      ? `Hola ${first(p.name)}, todavía estás registrado en ${job} (${hrs} hrs). Si ya te fuiste, toca aquí y pon la hora en que saliste: ${link}`
      : `Hi ${first(p.name)}, you're still clocked in at ${job} (${hrs} hrs). If you already left, tap here and enter the time you left: ${link}`;
    out.push({ crew_id: p.id, name: p.name, to: p.phone, body });
  }
  return out;
}

export function logMessages(data, appUrl) {
  const logged = new Set(data.logged_today || []);
  return (data.crew || []).filter(m => m.phone && !logged.has(m.id)).map(m => {
    const es = m.preferred_lang === "es";
    const link = `${appUrl}/?log=1`;
    return { crew_id: m.id, name: m.name, to: m.phone, body: es
      ? `Hola ${first(m.name)}, no olvides registrar tu trabajo de hoy. Toca aquí: ${link}`
      : `Hi ${first(m.name)}, don't forget to log today's work. Tap here: ${link}` };
  });
}

export function adminSummary(data, day, stillOpenNames, appUrl) {
  const s = data.summary || {};
  return [
    `📋 Daily Summary — ${day}`,
    `👷 ${s.crew_worked || 0} crew worked · ${(+(s.hours || 0)).toFixed(1)} hrs total`,
    stillOpenNames.length ? `⏰ Still clocked in: ${stillOpenNames.join(", ")}` : "",
    +s.receipts_total > 0 ? `🧾 Receipts: $${(+s.receipts_total).toFixed(2)}` : "",
    s.issues ? `🚩 ${s.issues} issue(s) flagged` : "",
    s.materials_pending ? `🔧 ${s.materials_pending} material request(s) pending` : "",
    `📱 ${appUrl}`,
  ].filter(Boolean).join("\n");
}
