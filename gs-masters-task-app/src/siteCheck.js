// Check in only at a job (Scott, Dec 11 2026): "they either check in on a job
// or they're not allowed to check in or they are asked, are they at a new job
// location?" Every job gets a map point from its address (office quick job),
// so the check-in spot is compared with the tapped job's point.

export const SITE_RADIUS_MI = 0.5;

export function distanceMi(a, b) {
  if (!a || !b || a.lat == null || a.lng == null || b.lat == null || b.lng == null) return null;
  const R = 3959, dLat = (b.lat - a.lat) * Math.PI / 180, dLng = (b.lng - a.lng) * Math.PI / 180;
  const x = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * Math.PI / 180) * Math.cos(b.lat * Math.PI / 180) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(x), Math.sqrt(1 - x));
}

// Nearest active job with a map point within the radius, or null.
export function nearestJob(loc, jobs, exceptId) {
  let best = null;
  for (const j of jobs || []) {
    if (!j || j.status === "closed" || j.id === exceptId) continue;
    const d = distanceMi(loc, j);
    if (d !== null && d <= SITE_RADIUS_MI && (!best || d < best.dist)) best = { job: j, dist: d };
  }
  return best;
}

// loc = { lat, lng, status } from the check-in snapshot.
//  ok       -> check in to the tapped job
//  nearOther-> they're standing at another job: offer that one
//  newJob   -> at no job: ask "Are you at a new job location?"
// No GPS fix (permission given but no signal) or a job with no map point yet
// can't be checked, so it goes through as before.
export function siteDecision(loc, job, jobs) {
  if (!loc || loc.status !== "ok" || loc.lat == null) return { kind: "ok", dist: null };
  const dist = distanceMi(loc, job);
  if (dist === null) return { kind: "ok", dist: null };
  if (dist <= SITE_RADIUS_MI) return { kind: "ok", dist };
  const other = nearestJob(loc, jobs, job && job.id);
  if (other) return { kind: "nearOther", dist, job: other.job, otherDist: other.dist };
  return { kind: "newJob", dist };
}

export const NEW_JOB_TEXT = {
  en: {
    title: "Are you at a new job location?",
    body: "You're not at any of the jobs on the list.",
    yes: "Yes, new job",
    no: "No",
    notAllowed: "You can only check in at a job. If this is a job, call the office.",
    nearOther: (name) => `You're at ${name}. Check in there?`,
    started: "New job started. The office will name it.",
    needSignal: "Starting a new job needs your location and internet. Try again when you have signal.",
    button: "New job location",
  },
  es: {
    title: "¿Estás en un trabajo nuevo?",
    body: "No estás en ninguno de los trabajos de la lista.",
    yes: "Sí, trabajo nuevo",
    no: "No",
    notAllowed: "Solo puedes registrar tu entrada en un trabajo. Si esto es un trabajo, llama a la oficina.",
    nearOther: (name) => `Estás en ${name}. ¿Registrar tu entrada ahí?`,
    started: "Trabajo nuevo iniciado. La oficina le pondrá nombre.",
    needSignal: "Para iniciar un trabajo nuevo necesitas ubicación e internet. Intenta de nuevo cuando tengas señal.",
    button: "Trabajo nuevo",
  },
};
