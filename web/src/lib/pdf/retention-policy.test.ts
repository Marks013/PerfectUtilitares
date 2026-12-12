import { describe, expect, it } from "vitest";
import {
  getPdfJobExpiry,
  getPdfResultExpiry,
  PDF_RESULT_RETENTION_MINUTES,
} from "@/lib/pdf/constants";
import { getPdfActiveExpiry, getPdfQueuedExpiry } from "./office-queue-budget";

describe("PDF operational retention", () => {
  it("keeps outputs only for the short download window", () => {
    expect(PDF_RESULT_RETENTION_MINUTES).toBe(10);
    const now = new Date("2026-07-29T12:00:00.000Z");
    expect(getPdfResultExpiry(now).toISOString()).toBe("2026-07-29T12:10:00.000Z");
  });

  it("does not shorten drafts or active Office recovery when downloads expire earlier", () => {
    const now = new Date("2026-07-29T12:00:00.000Z");

    expect(getPdfJobExpiry(now).toISOString()).toBe(
      "2026-07-29T12:30:00.000Z",
    );
    expect(getPdfQueuedExpiry(now).toISOString()).toBe("2026-07-30T12:00:00.000Z");
    expect(getPdfActiveExpiry(now).toISOString()).toBe("2026-07-29T12:50:00.000Z");
    expect(getPdfActiveExpiry(now, 2_400).toISOString()).toBe("2026-07-29T13:10:00.000Z");
  });
});
