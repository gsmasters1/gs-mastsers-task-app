import { checkoutTasksFor, checkoutReady, checkoutLogText, taskLogId, checkoutText } from "./checkoutWork";

const tasks = [
  { id: "a", jobId: "j1", title: "Hang drywall", assignedTo: ["c2"], status: "pending" },
  { id: "b", jobId: "j1", title: "Frame wall", assignedTo: ["c1"], status: "pending" },
  { id: "c", jobId: "j1", title: "Old", assignedTo: ["c1"], status: "done" },
  { id: "d", jobId: "j1", title: "Sweep", assignedTo: ["c1"], status: "pending", recurring: true },
  { id: "e", jobId: "j2", title: "Other job", assignedTo: ["c1"], status: "pending" },
];

test("only open tasks of the job they're checking out of, theirs first", () => {
  expect(checkoutTasksFor(tasks, "j1", "c1").map(t => t.id)).toEqual(["b", "a"]);
  expect(checkoutTasksFor(tasks, "j9", "c1")).toEqual([]);
});

test("a tapped task or a typed note is needed to check out", () => {
  expect(checkoutReady({}, "")).toBe(false);
  expect(checkoutReady({}, "   ")).toBe(false);
  expect(checkoutReady({}, "Cabinets in kitchen")).toBe(true);
  expect(checkoutReady({ b: "worked" }, "")).toBe(true);
  expect(checkoutReady({ b: "done" }, "")).toBe(true);
});

test("job log text: their words, or the tasks they tapped", () => {
  expect(checkoutLogText({ b: "done" }, tasks, " Trim out ")).toBe("Completed: Frame wall. Notes: Trim out");
  expect(checkoutLogText({ b: "done", a: "worked" }, tasks, "")).toBe("Worked on: Hang drywall. Completed: Frame wall");
});

test("stable log ids and both languages", () => {
  expect(taskLogId("ci1", "b", "done")).toBe("done-ci1-b");
  expect(taskLogId("ci1", "b", "worked")).toBe("wk-ci1-b");
  expect(checkoutText("both", "worked")).toBe("Worked on / Trabajé en esto");
  expect(checkoutText("es", "done")).toBe("Terminada");
  expect(checkoutText("en", "otherJobFirst", "Sims")).toMatch(/still checked in at Sims/);
});

test("check-out text keeps every tap and the typed note together (Dec 14)", () => {
  const tasks = [{ id: "t", title: "Tile" }, { id: "u", title: "Grout" }];
  expect(checkoutLogText({ t: "worked", u: "done" }, tasks, "cleaned gutters"))
    .toBe("Worked on: Tile. Completed: Grout. Notes: cleaned gutters");
  expect(checkoutLogText({}, tasks, "cleaned gutters")).toBe("cleaned gutters");
});

test("working_on tasks stay on the check-out list (Dec 17)", () => {
  const list = [...tasks, { id: "f", jobId: "j1", title: "Tile", assignedTo: ["c1"], status: "working_on" }];
  expect(checkoutTasksFor(list, "j1", "c1").map(t => t.id)).toContain("f");
});
