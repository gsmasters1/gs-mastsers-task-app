import { siteDecision, hereDecision, nearestJob, SITE_RADIUS_MI, NEW_JOB_TEXT } from "./siteCheck";

const sims = { id: "j1", name: "Sims", lat: 33.22502, lng: -86.24073, status: "active" };
const harvest = { id: "j2", name: "Harvest Creek", lat: 33.33, lng: -86.63, status: "active" };
const noPoint = { id: "j3", name: "No point", lat: null, lng: null, status: "active" };
const closed = { id: "j4", name: "Closed", lat: 33.22933, lng: -86.33159, status: "closed" };
const jobs = [sims, harvest, noPoint, closed];
const at = (lat, lng) => ({ lat, lng, status: "ok" });

test("at the tapped job checks in", () => {
  expect(siteDecision(at(33.2255, -86.2410), sims, jobs).kind).toBe("ok");
});

test("Alberto on Dec 11: 5.3 mi from Sims and at no job -> ask about a new job", () => {
  const d = siteDecision(at(33.22933, -86.33159), sims, jobs);
  expect(d.kind).toBe("newJob");
  expect(d.dist).toBeGreaterThan(5);
});

test("standing at a different listed job: that job, not the tapped one (Dec 14)", () => {
  const d = siteDecision(at(33.3301, -86.6302), sims, jobs);
  expect(d.kind).toBe("here");
  expect(d.job.id).toBe("j2");
});

test("two jobs on the same spot: choose between just those", () => {
  const barn = { id: "j5", name: "Harvest Creek lot 2", lat: 33.3302, lng: -86.6301, status: "active" };
  const d = siteDecision(at(33.3301, -86.6302), sims, [...jobs, barn]);
  expect(d.kind).toBe("choose");
  expect(d.jobs.map(j => j.id).sort()).toEqual(["j2", "j5"]);
  expect(hereDecision(at(33.3301, -86.6302), [sims]).kind).toBe("newJob");
});

test("closed jobs are never offered", () => {
  expect(nearestJob(at(33.22933, -86.33159), jobs)).toBe(null);
});

test("no GPS fix or no map point on the job goes through as before", () => {
  expect(siteDecision({ lat: null, lng: null, status: "timeout" }, sims, jobs).kind).toBe("ok");
  expect(siteDecision(at(30, -80), noPoint, jobs).kind).toBe("ok");
});

test("radius is half a mile and the question is in English and Spanish", () => {
  expect(SITE_RADIUS_MI).toBe(0.5);
  expect(NEW_JOB_TEXT.en.late).toBe("I'm on my way / running late to my job");
  expect(NEW_JOB_TEXT.es.sentNew).toBe("La oficina me mandó a un trabajo NUEVO aquí");
  expect(NEW_JOB_TEXT.es.lateBlocked("Sims")).toMatch(/Sims/);
});

test("driving speed is caught; blank speed never blocks", () => {
  const { isDriving } = require("./siteCheck");
  expect(isDriving({ lat: 1, lng: 1, speed: 20 })).toBe(true);
  expect(isDriving({ lat: 1, lng: 1, speed: 0.5 })).toBe(false);
  expect(isDriving({ lat: 1, lng: 1 })).toBe(false);
  expect(isDriving({ lat: 1, lng: 1, speed: null })).toBe(false);
});
