import { z } from "zod";
import { holidayCalendarFor } from "../calendar/calendar";
import { isDate } from "../dates";
import type { MunicipalHolidaySettings } from "./municipal-holiday-settings";

const holidayMunicipalities = ["UMUARAMA", "ICARAIMA"] as const;
type Municipality = (typeof holidayMunicipalities)[number];
const day = z.string().refine(isDate);
const state = z.enum(["NO_HOLIDAY", "OPEN_HOLIDAY", "CLOSED_HOLIDAY"]);
const plan = z.strictObject({
  branchCode: z.string(),
  branchName: z.string(),
  startDate: day,
  endDate: day,
  dates: z.array(day).min(1),
});
export const municipalHolidayPreviewSchema = z.strictObject({
  revision: z.number().int().nonnegative(),
  changes: z.array(
    z.strictObject({
      municipality: z.enum(holidayMunicipalities),
      date: day,
      name: z.string(),
      before: state,
      after: state,
    }),
  ),
  drafts: z.array(plan),
  publications: z.array(plan),
});
export type MunicipalHolidayPreview = z.infer<typeof municipalHolidayPreviewSchema>;

function automaticDates(municipality: Municipality, year: string) {
  const { holidays } = holidayCalendarFor({
    branchCode: municipality === "ICARAIMA" ? "02" : "01",
    startDate: `${year}-01-01`,
    endDate: `${year}-12-31`,
  });
  return new Map(holidays.map(entry => [entry.date, entry]));
}

export function municipalHolidayCalendarEntries(settings: MunicipalHolidaySettings, municipality: Municipality, year: string) {
  const builtIn = automaticDates(municipality, year);
  const region = settings[municipality];
  const registered = new Set(region.holidayDates.filter(date => date.startsWith(`${year}-`)));
  const closed = new Set(region.closedDates);
  return [...new Set([...builtIn.keys(), ...registered])].sort().map(date => {
    const entry = builtIn.get(date);
    return {
      date,
      name: entry?.name ?? "Feriado cadastrado",
      automatic: Boolean(entry),
      manual: registered.has(date),
      automaticClosure: entry?.closed ?? false,
      closed: entry?.closed === true || closed.has(date),
    };
  });
}

export function municipalHolidayEditedDates(before: MunicipalHolidaySettings, after: MunicipalHolidaySettings) {
  const registered = (days: Set<string>, closures: Set<string>, date: string) =>
    closures.has(date) ? "REGISTERED_CLOSED" : days.has(date) ? "REGISTERED_OPEN" : "NO_OVERRIDE";
  return holidayMunicipalities.flatMap(municipality => {
    const oldDays = new Set(before[municipality].holidayDates),
      oldClosures = new Set(before[municipality].closedDates);
    const newDays = new Set(after[municipality].holidayDates),
      newClosures = new Set(after[municipality].closedDates);
    return [...new Set([...oldDays, ...newDays])]
      .sort()
      .map(date => ({ municipality, date, before: registered(oldDays, oldClosures, date), after: registered(newDays, newClosures, date) }))
      .filter(change => change.before !== change.after);
  });
}

/** Only dates whose registry entry changed can differ in the effective calendar. */
export function municipalHolidayChanges(edited: ReturnType<typeof municipalHolidayEditedDates>): MunicipalHolidayPreview["changes"] {
  const calendars = new Map<string, ReturnType<typeof automaticDates>>();
  return edited.flatMap(({ municipality, date, before, after }) => {
    const year = date.slice(0, 4),
      key = `${municipality}:${year}`;
    let calendar = calendars.get(key);
    if (!calendar) {
      calendar = automaticDates(municipality, year);
      calendars.set(key, calendar);
    }
    const automatic = calendar.get(date);
    const effective = (value: typeof before) =>
      automatic?.closed || value === "REGISTERED_CLOSED" ? "CLOSED_HOLIDAY" : automatic || value === "REGISTERED_OPEN" ? "OPEN_HOLIDAY" : "NO_HOLIDAY";
    const oldState = effective(before),
      newState = effective(after);
    return oldState === newState ? [] : [{ municipality, date, name: automatic?.name ?? "Feriado cadastrado", before: oldState, after: newState }];
  });
}
