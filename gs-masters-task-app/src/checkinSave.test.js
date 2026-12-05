import { saveCheckinOrQueue, checkinSaveMessage, recentCheckinSameJob, tooSoonMessage, isTooSoonError, CHECKIN_GAP_MS } from "./checkinSave";

test("3h rule: looks back exactly 3 hours for same crew + job", async () => {
  const now = new Date("2026-12-04T15:00:00Z");
  const get = jest.fn().mockResolvedValue([{ id: "ci1", check_in: "2026-12-04T13:00:00Z" }]);
  expect(await recentCheckinSameJob(get, "crew-1", "job-1", now)).toEqual({ id: "ci1", check_in: "2026-12-04T13:00:00Z" });
  const q = get.mock.calls[0][1];
  expect(q).toContain("crew_id=eq.crew-1");
  expect(q).toContain("job_id=eq.job-1");
  expect(q).toContain(encodeURIComponent(new Date(now.getTime() - CHECKIN_GAP_MS).toISOString()));
  expect(await recentCheckinSameJob(jest.fn().mockResolvedValue([]), "c", "j", now)).toBeNull();
});

test("3h rule: database rejection gets the clear message, both languages", () => {
  const err = Object.assign(new Error('{"code":"23505","message":"checkin_too_soon"}'), { status: 409 });
  expect(isTooSoonError(err)).toBe(true);
  expect(isTooSoonError(Object.assign(new Error("duplicate key"), { status: 409 }))).toBe(false);
  expect(checkinSaveMessage(err, "en")).toMatch(/3 hours/);
  expect(checkinSaveMessage(err, "es")).toMatch(/3 horas/);
  expect(tooSoonMessage("2026-12-04T13:00:00Z", "en")).toMatch(/check in here again after/);
});

const row = { id: "ci-test", crew_id: "crew-1", job_id: "job-1" };

test("confirmed insert returns saved without queueing", async () => {
  const queue = jest.fn();
  const post = jest.fn().mockResolvedValue([{ id: row.id }]);
  expect(await saveCheckinOrQueue(row, post, queue)).toBe("saved");
  expect(post).toHaveBeenCalledWith("field_checkins", row);
  expect(queue).not.toHaveBeenCalled();
});

test("lost network queues the original record and makes status explicit", async () => {
  const queue = jest.fn();
  const post = jest.fn().mockRejectedValue(new TypeError("Failed to fetch"));
  expect(await saveCheckinOrQueue(row, post, queue)).toBe("queued");
  expect(queue).toHaveBeenCalledWith({ table: "field_checkins", payload: row });
});

test.each([401, 403, 409, 422, 500])("HTTP %s is never quietly queued", async status => {
  const queue = jest.fn();
  const error = Object.assign(new Error("Rejected"), { status });
  await expect(saveCheckinOrQueue(row, jest.fn().mockRejectedValue(error), queue)).rejects.toBe(error);
  expect(queue).not.toHaveBeenCalled();
});

test("permission errors give crew actionable instructions in both languages", () => {
  expect(checkinSaveMessage({ status: 403 }, "en")).toMatch(/NOT checked in/i);
  expect(checkinSaveMessage({ status: 401 }, "es")).toMatch(/NO se registró/i);
});
