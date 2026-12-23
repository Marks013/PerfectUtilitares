import { z } from "zod";
import { isDate } from "../dates";

const day = z.string().refine(isDate, "Informe uma data válida.");
const dates = z
  .array(day)
  .max(1000)
  .refine(values => new Set(values).size === values.length, "Não repita datas.");
const municipality = z.strictObject({ holidayDates: dates, closedDates: dates }).superRefine((value, context) => {
  const registered = new Set(value.holidayDates);
  if (value.closedDates.some(date => !registered.has(date))) {
    context.addIssue({ code: "custom", path: ["closedDates"], message: "Marque o fechamento apenas em um feriado cadastrado." });
  }
});

export const municipalHolidaySettingsSchema = z.strictObject({ UMUARAMA: municipality, ICARAIMA: municipality });
export type MunicipalHolidaySettings = z.infer<typeof municipalHolidaySettingsSchema>;

export const holidayWorkDenialsSchema = z.strictObject({ UMUARAMA: z.array(day), ICARAIMA: z.array(day) });
export type HolidayWorkDenials = z.infer<typeof holidayWorkDenialsSchema>;
export const holidayWorkChangesSchema = z
  .array(
    z.strictObject({
      municipality: z.enum(["UMUARAMA", "ICARAIMA"]),
      date: day,
      allowed: z.boolean(),
    }),
  )
  .max(400)
  .refine(changes => new Set(changes.map(change => `${change.municipality}:${change.date}`)).size === changes.length);
export type HolidayWorkChanges = z.infer<typeof holidayWorkChangesSchema>;

export function emptyMunicipalHolidaySettings(): MunicipalHolidaySettings {
  return { UMUARAMA: { holidayDates: [], closedDates: [] }, ICARAIMA: { holidayDates: [], closedDates: [] } };
}
