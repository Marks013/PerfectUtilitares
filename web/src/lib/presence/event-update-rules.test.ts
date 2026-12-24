import { describe, expect, it } from "vitest";
import { resolveEventUpdate } from "./event-update-rules";

const saved = {
  startsAt: new Date("2027-03-20T20:00:00Z"),
  confirmationDeadline: new Date("2027-03-10T20:00:00Z"),
  status: "PUBLISHED" as const,
  reminderAt: new Date("2027-03-05T20:00:00Z"),
  retentionUntil: new Date("2027-09-20T20:00:00Z"),
};

describe("presence event update rules", () => {
  it("keeps the saved dates that were not sent and clears the ones sent empty", () => {
    expect(resolveEventUpdate(saved, { reminderAt: null })).toEqual({
      ok: true,
      ...saved,
      reminderAt: null,
    });
  });

  it.each([
    [{ confirmationDeadline: "2027-03-21T00:00:00Z" }, "INVALID_CONFIRMATION_DEADLINE"],
    [{ reminderAt: "2027-03-11T00:00:00Z" }, "INVALID_REMINDER_AT"],
    [{ retentionUntil: "2027-03-20T20:00:00Z" }, "INVALID_RETENTION_UNTIL"],
    [{ status: "DRAFT" as const }, "INVALID_STATUS_TRANSITION"],
  ])("rejects %o", (changes, code) => {
    expect(resolveEventUpdate(saved, changes)).toMatchObject({ ok: false, code });
  });
});
