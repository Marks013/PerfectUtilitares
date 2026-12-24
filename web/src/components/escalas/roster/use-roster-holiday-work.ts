import { useEffect, useMemo, useState } from "react";
import { eligibleHolidayWork, holidayWorkKey, type HolidayWorkCategory, type HolidayWorkEntry } from "@/lib/escalas/holidays/holiday-work-hours";
import { operationalClosedHolidayDates } from "@/lib/escalas/calendar/calendar";
import type { EscalaAssignment, EscalaInput } from "@/lib/escalas/types";
import { isEscalaAdministrator, type useEscalaClientAccess } from "../access-context";
import type { RosterDay } from "./roster-model";
import type { RosterProps } from "./roster-types";

/** Lançamentos de trabalho e exceções de folga em feriado fechado mostrados nas células da grade. */
export function useRosterHolidayWork({
  input,
  access,
  active,
  restOmissions,
  selected,
  hoursOnly,
  canCompleteHolidays,
  published,
  workspaceId,
  revision,
  legacyAbsenceDays,
  changeClosedHolidayRest,
}: Pick<RosterProps, "workspaceId" | "revision" | "legacyAbsenceDays" | "changeClosedHolidayRest"> & {
  input: EscalaInput;
  access: ReturnType<typeof useEscalaClientAccess>;
  active: boolean;
  restOmissions: readonly string[] | undefined;
  selected: RosterDay | null;
  hoursOnly: boolean;
  canCompleteHolidays: boolean;
  published: boolean;
}) {
  const holidayScope = workspaceId && revision ? `${workspaceId}:${revision}` : "";
  const holidayEligible = useMemo(
    () =>
      new Map(
        eligibleHolidayWork({ input }).flatMap(({ date, employees }) => employees.map(person => [holidayWorkKey(person.id, date), person.category] as const)),
      ),
    [input],
  );
  const hasHolidayWork = holidayEligible.size > 0;
  type HolidayCellEntry = Pick<HolidayWorkEntry, "workedMinutes" | "category">;
  const [holidayData, setHolidayData] = useState<{
    scope: string;
    values: Map<string, HolidayCellEntry>;
    saved: Map<string, HolidayCellEntry | null>;
    denied: Set<string>;
  }>();
  const holidayEntry = (employeeId: string, date: string) =>
    holidayData?.scope === holidayScope ? holidayData.values.get(holidayWorkKey(employeeId, date)) : undefined;
  const holidayDenied = (date: string) => holidayData?.scope === holidayScope && holidayData.denied.has(date);
  useEffect(() => {
    if (!active || !workspaceId || !revision || !hasHolidayWork) return;
    const abort = new AbortController();
    const query = new URLSearchParams({ id: workspaceId, revision: String(revision) });
    void fetch(`/api/escalas/holiday-work-hours?${query}`, { signal: abort.signal, cache: "no-store" })
      .then(async response =>
        response.ok ? ((await response.json()) as { entries?: HolidayWorkEntry[]; days?: { date: string; entryAllowed: boolean }[] }) : null,
      )
      .then(data => {
        if (!abort.signal.aborted && Array.isArray(data?.entries)) {
          setHolidayData(previous => {
            const saved = previous?.scope === holidayScope ? previous.saved : new Map();
            const values = new Map<string, HolidayCellEntry>(data.entries?.map(row => [holidayWorkKey(row.employeeId, row.date), row]));
            for (const [key, entry] of saved)
              if (entry === null) values.delete(key);
              else values.set(key, entry);
            return { scope: holidayScope, values, saved, denied: new Set(data.days?.filter(day => !day.entryAllowed).map(day => day.date)) };
          });
        }
      })
      .catch(() => {
        /* O editor da célula apresenta a falha e permite tentar novamente. */
      });
    return () => abort.abort();
  }, [active, holidayScope, hasHolidayWork, revision, workspaceId]);
  const canOpenHoliday = (employeeId: string, date: string) =>
    Boolean(
      holidayScope &&
        !restOmissions?.includes(employeeId) &&
        holidayEligible.has(holidayWorkKey(employeeId, date)) &&
        (canCompleteHolidays || holidayEntry(employeeId, date)),
    );
  const manageHolidayRest = isEscalaAdministrator(access) && Boolean(changeClosedHolidayRest && holidayScope) && !published;
  const closedHolidayDates = useMemo(() => operationalClosedHolidayDates(input), [input]);
  const legacyAbsences = useMemo(() => new Set(legacyAbsenceDays?.map(([employeeId, date]) => holidayWorkKey(employeeId, date))), [legacyAbsenceDays]);
  const omittedRestPeople = useMemo(() => new Set(restOmissions), [restOmissions]);
  const canInspectHolidayRest = (day?: EscalaAssignment) =>
    active &&
    manageHolidayRest &&
    !hoursOnly &&
    day?.kind === "HOLIDAY" &&
    closedHolidayDates.has(day.date) &&
    !omittedRestPeople.has(day.employeeId) &&
    !legacyAbsences.has(holidayWorkKey(day.employeeId, day.date));
  const selectedHolidayKey = selected ? holidayWorkKey(selected.employeeId, selected.date) : "";
  const selectedHolidayWork = selected && canOpenHoliday(selected.employeeId, selected.date);
  function holidayCellAction(category: HolidayWorkCategory | undefined, date: string, entry?: HolidayCellEntry) {
    const who = (entry?.category ?? category) === "ENC" ? "ENC" : "colaborador";
    return entry ? `Conferir trabalho no feriado · ${who}` : holidayDenied(date) ? "Consultar restrição de lançamento" : `Lançar trabalho no feriado · ${who}`;
  }
  return {
    holidayScope,
    holidayEligible,
    hasHolidayWork,
    setHolidayData,
    holidayEntry,
    canOpenHoliday,
    canInspectHolidayRest,
    selectedHolidayKey,
    selectedHolidayWork,
    holidayCellAction,
  };
}

export type RosterHolidayWork = ReturnType<typeof useRosterHolidayWork>;
