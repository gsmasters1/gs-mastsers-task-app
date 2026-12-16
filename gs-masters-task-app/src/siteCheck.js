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

// Every active job with a map point within the radius, nearest first.
export function jobsHere(loc, jobs) {
  const out = [];
  for (const j of jobs || []) {
    if (!j || j.status === "closed") continue;
    const d = distanceMi(loc, j);
    if (d !== null && d <= SITE_RADIUS_MI) out.push({ job: j, dist: d });
  }
  return out.sort((a, b) => a.dist - b.dist);
}

// Jobs this close together (same lot, next-door lots) can't be told apart
// by GPS, so the crew picks from just those.
export const SAME_SPOT_MI = 0.05;

// The GPS spot decides the job (Scott, Dec 14 2026): "We do not need to rely
// on crew ... to say they're at the right location."
// loc = { lat, lng, status } from the check-in snapshot.
//  ok       -> at the tapped job: check in there
//  here     -> at another job: check in there instead (the tap is not trusted)
//  choose   -> at two or more jobs in the same spot: pick one of those only
//  newJob   -> at no job: ask "Are you at a new job location?"
// No GPS fix (permission given but no signal) or a job with no map point yet
// can't be checked, so it goes through as before (the office's address check
// flags it if it's far from the job).
export function siteDecision(loc, job, jobs) {
  if (!loc || loc.status !== "ok" || loc.lat == null) return { kind: "ok", dist: null };
  const dist = distanceMi(loc, job);
  if (dist === null) return { kind: "ok", dist: null };
  if (dist <= SITE_RADIUS_MI) return { kind: "ok", dist };
  return hereDecision(loc, jobs, { kind: "newJob", dist });
}

// Where am I, with no job tapped ("New job location" button).
export function hereDecision(loc, jobs, none = { kind: "newJob", dist: null }) {
  const here = jobsHere(loc, jobs);
  if (!here.length) return none;
  const same = here.filter(h => h.dist - here[0].dist <= SAME_SPOT_MI);
  if (same.length > 1) return { kind: "choose", dist: none.dist, jobs: same.map(h => h.job) };
  return { kind: "here", dist: none.dist, job: here[0].job, otherDist: here[0].dist };
}

// Moving fast enough that they're driving, not standing on a lot
// (Dec 15 2026: a crew member was checking in from the road).
// speed is meters/second from the phone's GPS; many phones leave it blank,
// and then this can't tell, so it never blocks on a blank.
export const DRIVING_MPS = 4.5; // about 10 mph
export function isDriving(loc) {
  return !!loc && typeof loc.speed === "number" && isFinite(loc.speed) && loc.speed >= DRIVING_MPS;
}

// Away from every job (Dec 15 2026): first remind them they don't
// check in until they reach the jobsite, then (Scott, Dec 16 2026) they pick
// one of two: running late to their job (pick the job; no check-in until
// they're there) or a NEW job the office sent them to (confirm the GPS
// address, then say who sent them and what the work is, in English or
// Spanish; the office sees it in English).
export const NEW_JOB_TEXT = {
  en: {
    title: "STOP: check in only when you reach the jobsite",
    body: "Your location doesn't match any job on your list. Never check in from the road or on the way to a job.",
    question: "Which one is it?",
    late: "I'm on my way / running late to my job",
    sentNew: "The office sent me to a NEW job here",
    pickJob: "Which job are you headed to?",
    pickJobNone: "Pick your job",
    lateBlocked: (name) => `You can't check in until you're at ${name}. Check in when you get there.`,
    confirmTitle: "Are you sure?",
    confirmBody: (addr) => `This starts a NEW job at ${addr}. The office will be told.`,
    thisSpot: "this spot",
    whoLabel: "Who sent you, and what's the work?",
    whoPlaceholder: "Type in English or Spanish",
    yes: "Yes, start the new job",
    cancel: "Cancel",
    no: "No",
    notAllowed: "Then don't check in yet. Wait until you are at the jobsite, then check in. If you're already at the job and still see this, call the office.",
    driving: "You're moving. Don't check in from the road. Wait until you're parked at the jobsite, then check in.",
    nearOther: (name) => `You're at ${name}. Check in there?`,
    here: (name) => `Your location shows you at ${name}. Checking you in there.`,
    choose: "You're at more than one job here. Which one?",
    started: "New job started. The office will name it.",
    needSignal: "Starting a new job needs your location and internet. Try again when you have signal.",
    button: "New job location",
  },
  es: {
    title: "ALTO: registra tu entrada solo cuando llegues al trabajo",
    body: "Tu ubicación no coincide con ningún trabajo de tu lista. Nunca registres tu entrada desde la carretera ni en camino al trabajo.",
    question: "¿Cuál es?",
    late: "Voy en camino / voy tarde a mi trabajo",
    sentNew: "La oficina me mandó a un trabajo NUEVO aquí",
    pickJob: "¿A qué trabajo vas?",
    pickJobNone: "Elige tu trabajo",
    lateBlocked: (name) => `No puedes registrar tu entrada hasta que estés en ${name}. Registra tu entrada cuando llegues.`,
    confirmTitle: "¿Estás seguro?",
    confirmBody: (addr) => `Esto inicia un trabajo NUEVO en ${addr}. Se le avisará a la oficina.`,
    thisSpot: "este lugar",
    whoLabel: "¿Quién te mandó y qué trabajo es?",
    whoPlaceholder: "Escribe en inglés o español",
    yes: "Sí, iniciar el trabajo nuevo",
    cancel: "Cancelar",
    no: "No",
    notAllowed: "Entonces no registres tu entrada todavía. Espera hasta llegar al trabajo y luego registra tu entrada. Si ya estás en el trabajo y sigues viendo esto, llama a la oficina.",
    driving: "Te estás moviendo. No registres tu entrada desde la carretera. Espera hasta estacionarte en el trabajo y luego registra tu entrada.",
    nearOther: (name) => `Estás en ${name}. ¿Registrar tu entrada ahí?`,
    here: (name) => `Tu ubicación muestra que estás en ${name}. Registrando tu entrada ahí.`,
    choose: "Estás en más de un trabajo aquí. ¿Cuál?",
    started: "Trabajo nuevo iniciado. La oficina le pondrá nombre.",
    needSignal: "Para iniciar un trabajo nuevo necesitas ubicación e internet. Intenta de nuevo cuando tengas señal.",
    button: "Trabajo nuevo",
  },
};
