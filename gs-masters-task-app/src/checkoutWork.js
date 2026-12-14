// Crew check-out work screen (Scott, Dec 12 2026): "before they are allowed
// to checkout they have to enter some text on items worked on if not a task.
// and if they worked on a task we need 2 buttons. a worked on button, and a
// complete button. only the task of the job they are at populate when
// checking out."
//
// Every check-out path (QR page, top banner, Tasks tab, 7 PM "What time did
// you leave?" link, forgot-to-clock-out) uses the same rules from here.

// Open, non-recurring tasks at the job they are checking out of. Their own
// tasks first, then the rest of that job's open tasks.
export function checkoutTasksFor(tasks, jobId, crewId) {
  const mine = t => (Array.isArray(t.assignedTo) ? t.assignedTo : [t.assignedTo]).includes(crewId);
  return (tasks || [])
    .filter(t => t && t.jobId === jobId && !t.recurring && t.status !== "done")
    .sort((a, b) => Number(mine(b)) - Number(mine(a)));
}

// actions: { [taskId]: "worked" | "done" }
export const hasTaskAction = actions => Object.values(actions || {}).some(v => v === "worked" || v === "done");

// Check-out is allowed once they tapped a task button OR typed what they worked on.
export function checkoutReady(actions, note) {
  return hasTaskAction(actions) || Boolean(String(note || "").trim());
}

// Text for the day's check-out entry in the job log (Scott, Dec 14 2026):
// "all of that notes is what populates on what they worked on today. They
// worked on tile today. They completed tile today. Oh, they ended up cleaning
// gutters today that wasn't on the list." So it is always every tapped task
// plus whatever they typed, e.g. "Worked on: Tile. Completed: Tile. Notes: cleaned gutters".
export function checkoutLogText(actions, tasks, note) {
  const typed = String(note || "").trim();
  const title = id => String((tasks || []).find(t => t.id === id)?.title || "task").trim();
  const ids = Object.keys(actions || {});
  const worked = ids.filter(id => actions[id] === "worked").map(title);
  const done = ids.filter(id => actions[id] === "done").map(title);
  const parts = [];
  if (worked.length) parts.push(`Worked on: ${worked.join(", ")}`);
  if (done.length) parts.push(`Completed: ${done.join(", ")}`);
  if (typed) parts.push(parts.length ? `Notes: ${typed}` : typed);
  return parts.join(". ");
}

// Stable ids so a retried check-out never logs the same task twice.
export const taskLogId = (shiftId, taskId, kind) => `${kind === "done" ? "done" : "wk"}-${shiftId}-${taskId}`;

export const CHECKOUT_TEXT = {
  en: {
    title: "What did you work on today?",
    tasksHead: "Tasks at this job",
    sub: "Tap Worked on or Complete for each task you touched today.",
    worked: "Worked on",
    done: "Complete",
    loggedEarlier: "Logged earlier today",
    needsPhoto: "Needs a photo first. Take it in the app, or tap Worked on.",
    noteLabel: "What did you work on?",
    noteRequired: "What did you work on? (required if no task is tapped)",
    noteNoTasks: "What did you work on today? (required)",
    notePlaceholder: "Example: framed the back wall, hung drywall in the master bedroom",
    blocked: "Tap a task or write what you worked on before you check out.",
    langSwitch: "Language",
    otherJobFirst: job => `You're still checked in at ${job}. Check out there first, then you'll be checked in here.`,
  },
  es: {
    title: "¿En qué trabajaste hoy?",
    tasksHead: "Tareas en este trabajo",
    sub: "Toca Trabajé en esto o Terminada en cada tarea que hiciste hoy.",
    worked: "Trabajé en esto",
    done: "Terminada",
    loggedEarlier: "Registrada hoy más temprano",
    needsPhoto: "Primero necesita una foto. Tómala en la app, o toca Trabajé en esto.",
    noteLabel: "¿En qué trabajaste?",
    noteRequired: "¿En qué trabajaste? (obligatorio si no tocas una tarea)",
    noteNoTasks: "¿En qué trabajaste hoy? (obligatorio)",
    notePlaceholder: "Ejemplo: armé la pared de atrás, puse tablaroca en la recámara principal",
    blocked: "Toca una tarea o escribe en qué trabajaste antes de salir.",
    langSwitch: "Idioma",
    otherJobFirst: job => `Todavía tienes entrada en ${job}. Sal de ahí primero y luego quedarás registrado aquí.`,
  },
};

// lang "both" = English / Spanish on one line (the QR page has no language switch).
export function checkoutText(lang, key, ...args) {
  const pick = l => { const v = CHECKOUT_TEXT[l][key]; return typeof v === "function" ? v(...args) : v; };
  if (lang === "both") return `${pick("en")} / ${pick("es")}`;
  return pick(lang === "es" ? "es" : "en");
}
