import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { eligibleHolidayWork, holidayWorkKey, type HolidayWorkCategory, type HolidayWorkEntry } from "@/lib/escalas/holidays/holiday-work-hours";
import { operationalClosedHolidayDates } from "@/lib/escalas/calendar/calendar";
import type { EscalaAssignment, EscalaInput } from "@/lib/escalas/types";
import { isEscalaAdministrator, type useEscalaClientAccess } from "../access-context";
import type { RosterDay } from "./roster-model";
import type { RosterAbsences, RosterHolidays } from "./roster-types";

type HolidayCellEntry = Pick<HolidayWorkEntry, "workedMinutes" | "category">;
type HolidayList = { values: Map<string, HolidayCellEntry>; denied: Set<string> };
type HolidayBody = { entries?: HolidayWorkEntry[]; days?: { date: string; entryAllowed: boolean }[] };

/** Voltar à grade em seguida não relê: o que foi gravado aqui já aparece e cada revisão nova tem a própria leitura. */
const HOLIDAY_LIST_STALE_MS = 30_000;

async function readHolidayList(workspaceId: string, revision: number, signal: AbortSignal): Promise<HolidayList> {
  const query = new URLSearchParams({ id: workspaceId, revision: String(revision) });
  const response = await fetch(`/api/escalas/holiday-work-hours?${query}`, { signal, cache: "no-store" });
  const body = response.ok ? ((await response.json()) as HolidayBody) : null;
  if (!Array.isArray(body?.entries)) throw new Error("Lançamentos de feriado indisponíveis.");
  return {
    values: new Map(body.entries.map(row => [holidayWorkKey(row.employeeId, row.date), row])),
    denied: new Set(body.days?.filter(day => !day.entryAllowed).map(day => day.date)),
  };
}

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
}: Pick<RosterHolidays, "workspaceId" | "revision"> & {
  legacyAbsenceDays: RosterAbsences["legacyDays"];
  changeClosedHolidayRest: RosterHolidays["changeClosedRest"];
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
  // A falha não aparece na grade: o editor da célula a mostra e permite tentar de novo. O já lido continua.
  const { data } = useQuery({
    queryKey: ["escalas", "roster-holiday-hours", workspaceId, revision],
    queryFn: ({ signal }) => readHolidayList(String(workspaceId), Number(revision), signal),
    enabled: active && Boolean(holidayScope) && hasHolidayWork,
    gcTime: 0,
    retry: false,
    staleTime: HOLIDAY_LIST_STALE_MS,
    refetchOnReconnect: false,
    refetchOnWindowFocus: false,
  });
  const [recorded, setRecorded] = useState<{ scope: string; entries: Map<string, HolidayCellEntry | null> }>();
  const recordedHere = recorded?.scope === holidayScope ? recorded.entries : undefined;
  const holidayEntry = (employeeId: string, date: string) => {
    const key = holidayWorkKey(employeeId, date);
    return recordedHere?.has(key) ? (recordedHere.get(key) ?? undefined) : data?.values.get(key);
  };
  const holidayDenied = (date: string) => Boolean(data?.denied.has(date));
  /** O que o editor da célula acabou de gravar (null: removido) vale mais que uma leitura que chegue depois. */
  const recordHolidayEntry = (key: string, entry: HolidayCellEntry | null) =>
    setRecorded(previous => ({
      scope: holidayScope,
      entries: new Map(previous?.scope === holidayScope ? previous.entries : undefined).set(key, entry),
    }));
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
    recordHolidayEntry,
    holidayEntry,
    canOpenHoliday,
    canInspectHolidayRest,
    selectedHolidayKey,
    selectedHolidayWork,
    holidayCellAction,
  };
}

export type RosterHolidayWork = ReturnType<typeof useRosterHolidayWork>;
