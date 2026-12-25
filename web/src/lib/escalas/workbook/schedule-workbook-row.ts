import type { TurnoClockMarks } from "../shift-catalog/contracts";
import type { EscalaAssignment, EscalaEmployee } from "../types";

export type WorkbookHeldMark = "AF" | "FE" | "FV";
type WorkbookTraining = { days: ReadonlySet<string>; changes: readonly string[]; only: boolean };
export type WorkbookRow = {
  line: number;
  registration: string;
  /** Binding of a rehired person, told apart from the sheet; absent means the only or latest binding. */
  employeeId?: string;
  sector?: string;
  role?: string;
  dates: string[];
  clocks: Map<string, TurnoClockMarks>;
  rests: Set<string>;
  duties: Set<string>;
  works: Set<string>;
  held: Set<string>;
  workDates: ReadonlySet<string>;
  blankDates?: Set<string>;
  absenceMarks?: Set<string>;
  heldMarks?: ReadonlyMap<string, WorkbookHeldMark>;
  ignoredHiddenRows?: number;
  ignoredHiddenSectors?: string[];
  unmarkedCalendar?: true;
  omitsLegacyPrefix?: true;
  proposedClockEdited?: true;
  legacyClock?: true;
  paidBreak?: true;
  paidBreakDates?: Set<string>;
  training?: WorkbookTraining;
};
export const label = (date: string) => date.split("-").reverse().join("/");
export const text = (value: unknown) => String(value ?? "").trim();
export const normalize = (value: unknown) =>
  text(value)
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase();
export const weekdays = ["segunda", "terça", "quarta", "quinta", "sexta", "sábado", "domingo"];
export const assignmentKey = (day: Pick<EscalaAssignment, "employeeId" | "date">) => `${day.employeeId}\0${day.date}`;
export const active = (person: EscalaEmployee, date: string) => date >= person.activeFrom && (!person.activeUntil || date <= person.activeUntil);
