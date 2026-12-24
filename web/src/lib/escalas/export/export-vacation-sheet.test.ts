import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import { readSheet } from "read-excel-file/node";
import { describe, expect, it } from "vitest";
import { dayOfWeek, operationalDates } from "../dates";
import { exportEscalaXlsx } from "./export";
import { readScheduleWorkbook } from "../workbook/schedule-workbook";
import { scopedMonthDraft } from "../workspace/scoped-month-draft";
import type { EscalaAssignment, EscalaEmployee, EscalaWorkspace } from "../types";
import { buildTeamVacationAdvice } from "../reports/vacation-advice";

const TAB = "Sugestão de Férias";
const person = (index: number, extra: Partial<EscalaEmployee> = {}): EscalaEmployee => ({
  id: `p${index}`,
  registration: String(1000 + index),
  name: `Pessoa ${index}`,
  sector: index < 2 ? "Caixa" : "Mercearia",
  role: "Operador",
  weeklyHours: 40,
  shiftIds: [],
  activeFrom: "2020-01-01",
  offMode: "VARIABLE",
  fixedOffDays: [],
  offPattern: "ANY",
  maxConsecutiveSundays: 1,
  preferredOffDays: [],
  historyKnown: false,
  history: [],
  ...extra,
});

function workspace(employees: EscalaEmployee[], assign: (index: number, date: string) => EscalaAssignment["kind"] | null) {
  const input = scopedMonthDraft("07", "2027-01");
  input.policy.calendarMode = "MANUAL";
  input.policy.holidayDates = ["2027-01-01", "2027-01-20", "2027-02-02"];
  input.policy.closedDates = ["2027-01-01"];
  input.employees = employees;
  input.assignments = employees.flatMap((employee, index) =>
    operationalDates(input).flatMap(date => {
      const kind = assign(index, date);
      return kind ? [{ employeeId: employee.id, date, kind }] : [];
    }),
  );
  return { input, revision: 1 } as unknown as EscalaWorkspace;
}

const weekends = (index: number, date: string): EscalaAssignment["kind"] | null => (dayOfWeek(date) >= 5 ? "OFF" : index >= 0 ? "DUTY" : null);
const mixed = () =>
  workspace(
    [
      person(0),
      person(1, { planningFuture: [{ employeeId: "p1", date: "2027-02-01", kind: "OFF" }] }),
      person(2, { activeUntil: "2027-01-25" }),
      person(3, { fixedOffDays: [2] }),
    ],
    (index, date) =>
      index === 1 && date >= "2027-01-11" && date <= "2027-01-15"
        ? "ABSENCE"
        : index === 3 && date >= "2027-01-25"
          ? null
          : dayOfWeek(date) === (index + 1) % 5 || dayOfWeek(date) === 6
            ? "OFF"
            : "DUTY",
  );

const sheetNames = (bytes: Uint8Array) => [...strFromU8(unzipSync(bytes)["xl/workbook.xml"]).matchAll(/<sheet name="([^"]+)"/g)].map(match => match[1]);
const weekdays = (dates: string[]) => dates.filter(date => dayOfWeek(date) < 5);
const startCells = async (bytes: Uint8Array) => {
  const rows = await readSheet(Buffer.from(bytes), TAB);
  const header = rows.findIndex(row => row[1] === "Matrícula");
  const days = rows[header].flatMap((value, column) => (column > 2 && value !== null ? [{ day: Number(value), column }] : []));
  return new Map(
    rows
      .slice(header + 1)
      .filter(row => row[1])
      .map(row => [String(row[1]), days.map(({ column }) => row[column] ?? "")]),
  );
};

describe("vacation suggestion tab", () => {
  it("adds a visible tab and a hidden calculation sheet only to the importable schedule", () => {
    const source = workspace([person(0)], weekends);
    const bytes = exportEscalaXlsx(source, "both");
    expect(sheetNames(bytes)).toEqual(["Escala", TAB, "_Ferias"]);
    expect(strFromU8(unzipSync(bytes)["xl/workbook.xml"])).toMatch(/<sheet name="_Ferias"[^>]*state="hidden"/);
    expect(sheetNames(exportEscalaXlsx(source, "hours"))).toEqual(["Horarios"]);
  });

  it("writes the cells of every row in column order, as Excel requires", () => {
    const files = unzipSync(
      exportEscalaXlsx(
        workspace(
          Array.from({ length: 12 }, (_, index) => person(index)),
          weekends,
        ),
        "both",
      ),
    );
    const order = (ref: string) => [...ref].reduce((total, letter) => total * 26 + letter.charCodeAt(0) - 64, 0);
    for (const [name, data] of Object.entries(files).filter(([name]) => name.startsWith("xl/worksheets/"))) {
      for (const [row] of strFromU8(data).matchAll(/<row [^>]*>.*?<\/row>/g)) {
        const columns = [...row.matchAll(/<c r="([A-Z]+)\d+"/g)].map(match => order(match[1]));
        expect(columns, `${name} ${row.slice(0, 12)}`).toEqual([...columns].sort((a, b) => a - b));
      }
    }
  });

  it("groups people under a sector title, in alphabetical order, with the role in the first column", async () => {
    const named = (index: number, name: string, sector: string, role: string) => person(index, { name, sector, role });
    const source = workspace(
      [
        named(0, "Zeca", "Caixa", "Operador"),
        named(1, "ana", "Caixa", "Fiscal"),
        named(2, "Bruno", "Mercearia", "Repositor"),
        named(3, "Álvaro", "Mercearia", "Repositor"),
      ],
      weekends,
    );
    const rows = await readSheet(Buffer.from(exportEscalaXlsx(source, "rest")), TAB);
    const header = rows.findIndex(row => row[1] === "Matrícula");
    expect(rows[header].slice(0, 3)).toEqual(["Cargo", "Matrícula", "Colaborador"]);
    expect(
      rows
        .slice(header + 1)
        .filter(row => row[0])
        .map(row => [row[0], row[2] ?? ""]),
    ).toEqual([
      ["Caixa", ""],
      ["Fiscal", "ana"],
      ["Operador", "Zeca"],
      ["Mercearia", ""],
      ["Repositor", "Álvaro"],
      ["Repositor", "Bruno"],
    ]);
  });

  it("saves the same answers as the system rule, without weekend columns", async () => {
    const source = mixed(),
      dates = operationalDates(source.input);
    const cells = await startCells(exportEscalaXlsx(source, "rest"));
    for (const { employee, days } of buildTeamVacationAdvice(source.input, source.input.employees)) {
      const expected = days
        .filter(day => weekdays(dates).includes(day.date))
        .map(day => (day.status === "suggested" ? Number(day.date.slice(8)) : day.status === "unknown" ? "?" : ""));
      const shown = cells.get(employee.registration)?.map(value => (value === "F" || value === "AF" ? "" : value));
      expect(shown, employee.name).toEqual(expected);
    }
  });

  it("is ignored by the schedule import, even when the tab was changed or broken", async () => {
    const source = workspace([person(0), person(1)], weekends);
    const bytes = Buffer.from(exportEscalaXlsx(source, "rest"));
    const files = unzipSync(bytes);
    const expected = await readScheduleWorkbook(bytes, source.input);
    expect(expected).toHaveLength(2);
    for (const name of ["xl/worksheets/sheet2.xml", "xl/worksheets/sheet3.xml"]) {
      files[name] = strToU8(strFromU8(files[name]).replace(/<f>[^<]*<\/f><v>[^<]*<\/v>/g, "<f>#REF!</f><v>#REF!</v>"));
    }
    await expect(readScheduleWorkbook(Buffer.from(zipSync(files)), source.input)).resolves.toEqual(expected);
  });

  it("gives every cell its own formula, because Excel discards the shared ones of this tab", () => {
    const files = unzipSync(exportEscalaXlsx(workspace([person(0), person(1)], weekends), "both"));
    for (const [name, data] of Object.entries(files).filter(([name]) => name.startsWith("xl/worksheets/"))) {
      expect(strFromU8(data), name).not.toMatch(/<f [^>]*>/);
    }
  });

  it("keeps a 250 person schedule within the import limits", async () => {
    const source = workspace(
      Array.from({ length: 250 }, (_, index) => person(index)),
      weekends,
    );
    const bytes = Buffer.from(exportEscalaXlsx(source, "rest"));
    expect(bytes.length).toBeLessThan(512 * 1024);
    for (const entry of Object.values(unzipSync(bytes))) expect(entry.length).toBeLessThan(4 * 1024 * 1024);
    await expect(readScheduleWorkbook(bytes, source.input)).resolves.toHaveLength(250);
  });
});
