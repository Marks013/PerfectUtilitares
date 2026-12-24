import { beforeEach, describe, expect, it, vi } from "vitest";
import { holidayCalendarFor } from "../calendar/calendar";
import { municipalHolidayCalendarEntries, municipalHolidayChanges, municipalHolidayEditedDates } from "./municipal-holiday-admin-preview";
import { emptyMunicipalHolidaySettings, municipalHolidaySettingsSchema } from "./municipal-holiday-settings";

vi.mock("../calendar/calendar", async importOriginal => {
  const calendar = await importOriginal<typeof import("../calendar/calendar")>();
  return { ...calendar, holidayCalendarFor: vi.fn(calendar.holidayCalendarFor) };
});

beforeEach(() => vi.clearAllMocks());

describe("comparação do cadastro municipal", () => {
  it("projects only the city-years actually edited, not every year in the registry", () => {
    const before = emptyMunicipalHolidaySettings();
    before.UMUARAMA.holidayDates = Array.from({ length: 30 }, (_, index) => `${2027 + index}-02-10`);
    before.ICARAIMA.holidayDates = ["2027-07-20", ...before.UMUARAMA.holidayDates];
    const after = structuredClone(before);
    after.UMUARAMA.holidayDates.push("2027-08-15", "2027-01-01", "2027-03-02");
    after.UMUARAMA.closedDates.push("2027-08-15");
    after.ICARAIMA.holidayDates = after.ICARAIMA.holidayDates.filter(date => date !== "2027-07-20");
    after.ICARAIMA.holidayDates.push("2027-07-25");
    after.ICARAIMA.closedDates.push("2027-07-25");

    const changes = municipalHolidayChanges(municipalHolidayEditedDates(before, after));
    expect(changes).toEqual([
      { municipality: "UMUARAMA", date: "2027-03-02", name: "Feriado cadastrado", before: "NO_HOLIDAY", after: "OPEN_HOLIDAY" },
      { municipality: "UMUARAMA", date: "2027-08-15", name: "Assunção de Nossa Senhora", before: "OPEN_HOLIDAY", after: "CLOSED_HOLIDAY" },
      { municipality: "ICARAIMA", date: "2027-07-20", name: "Feriado cadastrado", before: "OPEN_HOLIDAY", after: "NO_HOLIDAY" },
      { municipality: "ICARAIMA", date: "2027-07-25", name: "Fundação de Icaraíma", before: "OPEN_HOLIDAY", after: "CLOSED_HOLIDAY" },
    ]);
    expect(holidayCalendarFor).toHaveBeenCalledTimes(2);
    expect(municipalHolidayCalendarEntries(after, "UMUARAMA", "2027")).toContainEqual({
      date: "2027-01-01",
      name: "Ano Novo",
      automatic: true,
      manual: true,
      automaticClosure: true,
      closed: true,
    });
  });

  it("does not resolve the automatic calendar when the registry is unchanged", () => {
    const settings = emptyMunicipalHolidaySettings();
    settings.ICARAIMA.holidayDates.push("2027-07-20");
    expect(municipalHolidayChanges(municipalHolidayEditedDates(settings, structuredClone(settings)))).toEqual([]);
    expect(holidayCalendarFor).not.toHaveBeenCalled();
  });

  it("still refuses closures lacking a matching holiday, even when the other municipality registers that day", () => {
    const settings = emptyMunicipalHolidaySettings();
    settings.ICARAIMA.closedDates.push("2027-07-20");
    settings.UMUARAMA.holidayDates.push("2027-07-20");
    const result = municipalHolidaySettingsSchema.safeParse(settings);
    expect(result.success).toBe(false);
    expect(!result.success && result.error.issues).toEqual([expect.objectContaining({ path: ["ICARAIMA", "closedDates"] })]);
  });
});
