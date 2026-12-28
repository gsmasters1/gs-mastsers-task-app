// Finished vs worked on, and the count boxes on a job page (Dec 28 2026).
import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import { act } from "react-dom/test-utils";
jest.mock("react-leaflet", () => ({ MapContainer: () => null, TileLayer: () => null, Marker: () => null, Popup: () => null }));
jest.mock("leaflet", () => ({ Icon: { Default: { prototype: {}, mergeOptions: () => {} } }, icon: () => ({}), divIcon: () => ({}) }));
jest.mock("leaflet/dist/leaflet.css", () => ({}));
import { JobDetail, saveTaskStatus } from "./App";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const patch = { status: "done", completed_at: "2026-12-28T15:00:00Z" };
const queue = () => JSON.parse(localStorage.getItem("gsm_offline_queue") || "[]");
const reply = (status, body) => { global.fetch = jest.fn(async () => ({ ok: status < 300, status, json: async () => body, text: async () => JSON.stringify(body) })); };
beforeEach(() => { localStorage.clear(); window.alert = jest.fn(); window.scrollTo = jest.fn(); jest.spyOn(console, "error").mockImplementation(() => {}); });

test("a finish that saved is saved, with nothing left waiting", async () => {
  reply(200, [{ id: "t1" }]);
  expect(await saveTaskStatus("t1", patch)).toBe(true);
  expect(queue()).toHaveLength(0); expect(window.alert).not.toHaveBeenCalled();
});
test("a blocked finish (no rows changed, or refused) is never reported as saved", async () => {
  reply(200, []);
  expect(await saveTaskStatus("t1", patch)).toBe(false);
  reply(403, { message: "no" });
  expect(await saveTaskStatus("t1", patch)).toBe(false);
  expect(queue()).toHaveLength(0); expect(window.alert).toHaveBeenCalledTimes(2);
  expect(window.alert.mock.calls[0][0]).toMatch(/still open.*sigue abierta/);
});
test("no signal or a server hiccup: kept on the phone, and only the newest tap is kept", async () => {
  global.fetch = jest.fn(async () => { throw new TypeError("Failed to fetch"); });
  expect(await saveTaskStatus("t1", patch)).toBe(true);
  expect(await saveTaskStatus("t1", { status: "pending", completed_at: null })).toBe(true);
  expect(queue()).toHaveLength(1); expect(queue()[0]).toMatchObject({ method: "PATCH", table: "field_tasks", id: "t1", payload: { status: "pending" } });
  reply(503, {}); expect(await saveTaskStatus("t2", patch)).toBe(true);
  expect(queue().map(a => a.id)).toEqual(["t1", "t2"]);
});

const day = (() => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; })();
const data = {
  jobs: [{ id: "j1", name: "Sample House", address: "1 Test Rd" }], users: [{ id: "c1", name: "Alex Crew" }], signoffs: [],
  tasks: [{ id: "t1", jobId: "j1", title: "Frame wall", status: "done", assignedTo: ["c1"] }, { id: "t2", jobId: "j1", title: "Hang drywall", status: "pending", assignedTo: ["c1"] }, { id: "t3", jobId: "other", title: "Other job task", status: "pending", assignedTo: [] }],
  photos: [{ id: "p1", jobId: "j1", date: day, type: "before", dataUrl: "data:image/png;base64,AA==" }],
  receipts: [{ id: "r1", jobId: "j1", createdAt: day, crewId: "c1", store: "Sample Supply", amount: "42", paidBy: "company" }],
  logs: [{ id: "l1", jobId: "j1", crewId: "c1", date: day, en: "Worked on: Hang drywall" }],
};
let box;
const Page = () => { const [id] = useState("j1"); return <JobDetail {...data} selectedJobId={id} setTab={() => {}} deletePhoto={() => {}} deleteReceipt={() => {}} deleteLog={() => {}} />; };
const tap = async el => { await act(async () => { el.dispatchEvent(new MouseEvent("click", { bubbles: true })); }); };
const has = () => ({ done: /Frame wall/.test(box.textContent), open: /Hang drywall/.test(box.textContent), photo: !!box.querySelector(".pthumb"), receipt: /Sample Supply/.test(box.textContent), boxes: box.querySelectorAll(".stat").length, progress: /Overall Progress/.test(box.textContent), tabs: /Logs \(/.test(box.textContent) });
test("each count box opens only its own list, and back returns to the job", async () => {
  box = document.createElement("div"); document.body.appendChild(box);
  await act(async () => { createRoot(box).render(<Page />); });
  const none = { done: false, open: false, photo: false, receipt: false, boxes: 0, progress: false, tabs: false };
  const want = { all: { done: true, open: true }, complete: { done: true }, pending: { open: true }, photos: { photo: true }, receipts: { receipt: true }, spend: { receipt: true } };
  const heading = { all: "All tasks (2)", complete: "Complete (1)", pending: "Pending (1)", photos: "Photos (1)", receipts: "Receipts (1)", spend: "Receipts (1)" };
  for (const k of Object.keys(want)) {
    expect(has()).toMatchObject({ boxes: 6, progress: true, tabs: true });
    await tap(box.querySelector(`[data-testid="job-box-${k}"]`));
    expect({ k, ...has() }).toEqual({ k, ...none, ...want[k] });
    expect(box.querySelector("h2").textContent).toBe(heading[k]);
    expect(box.querySelectorAll('input[type="date"]').length).toBe(["photos", "receipts", "spend"].includes(k) ? 2 : 0);
    expect(box.textContent).not.toMatch(/Other job task/);
    await tap([...box.querySelectorAll("button")].find(b => b.textContent === "← Sample House"));
  }
});
