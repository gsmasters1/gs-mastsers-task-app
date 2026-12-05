// Clock-in outcomes distinguish a confirmed database write from a pending
// offline upload. HTTP failures are permissions/validation problems and
// must never be disguised as "success".
export async function saveCheckinOrQueue(row, post, enqueue) {
  try {
    await post("field_checkins", row);
    return "saved";
  } catch (error) {
    if (error?.status) throw error;
    enqueue({ table: "field_checkins", payload: row });
    return "queued";
  }
}

// One check-in per crew member per job within 3 hours. Real job hopping
// (leave for another job, come back later) is still allowed; the double
// tap / accidental second check-in is not. The database enforces the same
// rule (trigger field_checkins_3h_rule, error "checkin_too_soon").
export const CHECKIN_GAP_MS = 3 * 3600000;

const fmtClock = iso => new Date(iso).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

// Most recent check-in by this crew member at this job in the last 3 hours, or null.
export async function recentCheckinSameJob(get, crewId, jobId, now = new Date()) {
  const since = new Date(now.getTime() - CHECKIN_GAP_MS).toISOString();
  const rows = await get("field_checkins",
    `crew_id=eq.${encodeURIComponent(crewId)}&job_id=eq.${encodeURIComponent(jobId)}&check_in=gt.${encodeURIComponent(since)}&order=check_in.desc&limit=1&select=id,check_in`);
  return (rows && rows[0]) || null;
}

export function tooSoonMessage(prevCheckIn, lang = "en") {
  const at = prevCheckIn ? fmtClock(prevCheckIn) : "";
  const again = prevCheckIn ? fmtClock(new Date(new Date(prevCheckIn).getTime() + CHECKIN_GAP_MS).toISOString()) : "";
  if (lang === "es") return prevCheckIn
    ? `Ya registraste entrada en este trabajo a las ${at}. Solo se permite 1 entrada por trabajo cada 3 horas. Puedes volver a registrarte aquí después de las ${again}. NO se registró una nueva entrada.`
    : "Ya registraste entrada en este trabajo en las últimas 3 horas. NO se registró una nueva entrada.";
  return prevCheckIn
    ? `You already checked in at this job at ${at}. Only 1 check-in per job every 3 hours. You can check in here again after ${again}. A new check-in was NOT recorded.`
    : "You already checked in at this job in the last 3 hours. A new check-in was NOT recorded.";
}

export const isTooSoonError = error => error?.status === 409 && /checkin_too_soon/.test(String(error?.message || ""));

export function checkinSaveMessage(error, lang = "en") {
  if (isTooSoonError(error)) return tooSoonMessage(null, lang);
  const permission = [401, 403].includes(error?.status);
  if (lang === "es") return permission
    ? "Entrada rechazada por permisos de la cuenta. Pide a la oficina que revise tu acceso; NO se registró la entrada."
    : "La entrada no se guardó. Revisa tu conexión y avisa a la oficina si continúa.";
  return permission
    ? "Check-in blocked by account permissions. Ask the office to verify your access. You are NOT checked in."
    : "Check-in did not save. Please try again or ask the office for help.";
}
