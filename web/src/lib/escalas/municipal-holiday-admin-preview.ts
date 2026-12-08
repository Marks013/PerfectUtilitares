import { z } from "zod";
import { holidayCalendarFor } from "./calendar";
import { isDate } from "./dates";
import type { MunicipalHolidaySettings } from "./municipal-holiday-settings";

const holidayMunicipalities = ["UMUARAMA", "ICARAIMA"] as const;
type Municipality = typeof holidayMunicipalities[number];
const day = z.string().refine(isDate);
const state = z.enum(["NO_HOLIDAY", "OPEN_HOLIDAY", "CLOSED_HOLIDAY"]);
const plan = z.strictObject({
  branchCode: z.string(), branchName: z.string(), startDate: day, endDate: day,
  dates: z.array(day).min(1),
});
export const municipalHolidayPreviewSchema = z.strictObject({
  revision: z.number().int().nonnegative(),
  changes: z.array(z.strictObject({
    municipality: z.enum(holidayMunicipalities), date: day, name: z.string(),
    before: state, after: state,
  })),
  drafts: z.array(plan),
  publications: z.array(plan),
});
export type MunicipalHolidayPreview = z.infer<typeof municipalHolidayPreviewSchema>;

export function municipalHolidayCalendarEntries(settings: MunicipalHolidaySettings, municipality: Municipality, year: string) {
  const automatic = holidayCalendarFor({
    branchCode: municipality === "ICARAIMA" ? "02" : "01", startDate: `${year}-01-01`, endDate: `${year}-12-31`,
  }).holidays;
  const builtIn = new Map(automatic.map(entry => [entry.date, entry]));
  const region = settings[municipality];
  const registered = new Set(region.holidayDates.filter(date => date.startsWith(`${year}-`)));
  const closed = new Set(region.closedDates);
  return [...new Set([...builtIn.keys(), ...registered])].sort().map(date => {
    const entry = builtIn.get(date);
    return {
      date, name: entry?.name ?? "Feriado cadastrado",
      automatic: Boolean(entry), manual: registered.has(date),
      automaticClosure: entry?.closed ?? false, closed: entry?.closed === true || closed.has(date),
    };
  });
}

export function municipalHolidayChanges(before: MunicipalHolidaySettings, after: MunicipalHolidaySettings): MunicipalHolidayPreview["changes"] {
  return holidayMunicipalities.flatMap(municipality => {
    const years = new Set([...before[municipality].holidayDates, ...after[municipality].holidayDates].map(date => date.slice(0, 4)));
    const changes: MunicipalHolidayPreview["changes"] = [];
    for (const year of [...years].sort()) {
      const oldDays = new Map(municipalHolidayCalendarEntries(before, municipality, year).map(entry => [entry.date, entry]));
      const newDays = new Map(municipalHolidayCalendarEntries(after, municipality, year).map(entry => [entry.date, entry]));
      const effective = (entry: { closed: boolean } | undefined) =>
        entry ? entry.closed ? "CLOSED_HOLIDAY" : "OPEN_HOLIDAY" : "NO_HOLIDAY";
      for (const date of [...new Set([...oldDays.keys(), ...newDays.keys()])].sort()) {
        const oldEntry = oldDays.get(date), newEntry = newDays.get(date);
        if (effective(oldEntry) !== effective(newEntry)) changes.push({ municipality, date,
          name: newEntry?.name ?? oldEntry?.name ?? "Feriado cadastrado", before: effective(oldEntry), after: effective(newEntry) });
      }
    }
    return changes;
  });
}

export function municipalHolidayEditedDates(before: MunicipalHolidaySettings, after: MunicipalHolidaySettings) {
  const registered = (days: Set<string>, closures: Set<string>, date: string) =>
    closures.has(date) ? "REGISTERED_CLOSED" : days.has(date) ? "REGISTERED_OPEN" : "NO_OVERRIDE";
  return holidayMunicipalities.flatMap(municipality => {
    const oldDays = new Set(before[municipality].holidayDates), oldClosures = new Set(before[municipality].closedDates);
    const newDays = new Set(after[municipality].holidayDates), newClosures = new Set(after[municipality].closedDates);
    return [...new Set([...oldDays, ...newDays])].sort()
      .map(date => ({ municipality, date, before: registered(oldDays, oldClosures, date), after: registered(newDays, newClosures, date) }))
      .filter(change => change.before !== change.after);
  });
}
