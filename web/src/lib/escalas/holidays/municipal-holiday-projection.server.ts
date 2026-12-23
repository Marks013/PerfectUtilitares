import type { Prisma } from "@/generated/prisma/client";
import { applyLocalHolidayCalendar } from "../calendar";
import { EscalaError } from "../errors";
import { readMunicipalHolidaySettings } from "./municipal-holiday-settings.server";
import type { EscalaInput } from "../types";

export async function withMunicipalHolidays(tenantId: string, input: EscalaInput, db?: Prisma.TransactionClient): Promise<EscalaInput> {
  const { revision, settings } = await readMunicipalHolidaySettings(tenantId, db);
  // Pausing the registry editor must never suspend use of settings already saved.
  return revision === 0 ? input : applyLocalHolidayCalendar(input, settings);
}

/** Compare the applied period and city, not the registry revision of unrelated dates. */
export async function requireCurrentMunicipalHolidays(
  tenantId: string,
  input: EscalaInput,
  db?: Prisma.TransactionClient,
  operationalScope?: readonly string[],
) {
  const current = await withMunicipalHolidays(tenantId, input, db);
  const scope = operationalScope && new Set(operationalScope);
  const dates = ({ policy }: EscalaInput) =>
    [policy.holidayDates, policy.closedDates, policy.paidHolidayDates ?? [], policy.authorizedHolidayDates].map(values =>
      [...new Set(values.filter(date => !scope || scope.has(date)))].sort(),
    );
  if (current !== input && JSON.stringify(dates(current)) !== JSON.stringify(dates(input))) {
    throw new EscalaError(
      409,
      "ESCALA_MUNICIPAL_CALENDAR_CHANGED",
      "O calendário mudou para estas datas. Abra «Conferir feriados» no rascunho e revise os dias afetados. A grade salva não foi alterada.",
    );
  }
}
