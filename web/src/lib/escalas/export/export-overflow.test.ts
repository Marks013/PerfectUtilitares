import { describe, expect, it, vi } from "vitest";
import { PDFDocument, PDFPage } from "pdf-lib";
import { readSheet } from "read-excel-file/node";
import { strFromU8, unzipSync } from "fflate";
import { newEmployee, newInput } from "@/components/escalas/workspace/workspace-model";
import { dateRange } from "../dates";
import { escalaInputSchema } from "../schema";
import { validateEscala } from "../validation/validation";
import { exportEscalaPdf, exportEscalaXlsx } from "./export";
import { coverageBasis } from "../generation/automatic-coverage";
import { analyzeCoverage } from "../staffing/coverage-analysis";
import { exportedPdfRowPattern } from "./export-test-utils";
import { escalaDuration } from "../presentation/presentation";
import type { EscalaWorkspace } from "../types";

function crowded(): EscalaWorkspace {
  const input = newInput("08", "Teste de continuação", "2026-11", 42);
  input.simulation = true;
  input.policy.compensationAuthorized = true;
  input.shifts = [
    {
      id: "day",
      name: "Dia",
      segments: [
        { start: 480, end: 720, kind: "WORK" },
        { start: 720, end: 780, kind: "BREAK" },
        { start: 780, end: 1044, kind: "WORK" },
      ],
    },
  ];
  input.employees = Array.from({ length: 32 }, (_, index) => ({
    ...newEmployee(42, "day"),
    id: `p${index}`,
    registration: String(index + 1),
    name: `Pessoa ${index}`,
    role: `Cargo ${String(index).padStart(2, "0")} `.padEnd(80, "W"),
    sector: "Setor",
    scheduleMode: "TIMED" as const,
    activeFrom: "",
  }));
  input.assignments = input.employees.flatMap(person =>
    dateRange(input.startDate, input.endDate).map(date => {
      const working = ![0, 6].includes(new Date(`${date}T12:00:00Z`).getUTCDay());
      return { employeeId: person.id, date, ...(working ? { kind: "WORK" as const, shiftId: "day" } : { kind: "OFF" as const }) };
    }),
  );
  input.demands = input.employees.map((person, index) => ({
    id: `d${index}`,
    date: "2026-11-01",
    sector: person.sector,
    role: person.role,
    start: 480,
    end: 720,
    minimum: 1,
    estimated: true,
  }));
  expect(escalaInputSchema.safeParse(input).success).toBe(true);
  const validation = validateEscala(input);
  expect(validation.valid).toBe(true);
  expect(validation.issues.filter(issue => issue.severity === "ERROR")).toEqual([]);
  return { id: "overflow", revision: 1, status: "DRAFT", canEdit: true, canPublish: true, updatedAt: "2026-10-30", input, validation };
}

// Heavy real PDF/XLSX/solver work: the 5 s default fails on a loaded release server.
describe("large but valid operational reports", { timeout: 30_000 }, () => {
  it("keeps grouped table headings with data near the bottom of A4 pages", async () => {
    const workspace = crowded();
    const drawn: { text: string; y: number; page: PDFPage }[] = [];
    const original = PDFPage.prototype.drawText;
    const spy = vi.spyOn(PDFPage.prototype, "drawText").mockImplementation(function (this: PDFPage, text, options) {
      drawn.push({ text, y: options?.y ?? 0, page: this });
      return original.call(this, text, options);
    });
    try {
      for (const count of [7, 8, 9, 10, 11]) {
        drawn.length = 0;
        const employees = workspace.input.employees.slice(0, count);
        const ids = new Set(employees.map(person => person.id));
        const input = { ...workspace.input, employees, assignments: workspace.input.assignments.filter(day => ids.has(day.employeeId)) };
        input.coverageBasis = coverageBasis(input);
        const before = structuredClone(input);
        await exportEscalaPdf({ ...workspace, input }, "both");
        const hasDataOn = (heading: string, matches: (text: string) => boolean) => {
          const headers = drawn.filter(item => item.text === heading);
          expect(headers.length).toBeGreaterThan(0);
          expect(
            headers.every(header => drawn.some(item => item.page === header.page && item.y < header.y && item.y >= 45 && matches(item.text))),
            JSON.stringify(
              headers.map(header => ({
                heading,
                y: header.y,
                values: drawn
                  .filter(item => item.page === header.page && item.y < header.y)
                  .map(item => item.text)
                  .filter(text => /^(Estimada|32|Referência|Origem|\\d\\d:\\d\\d)/.test(text))
                  .slice(0, 12),
              })),
            ),
          ).toBe(true);
        };
        hasDataOn("Horário", text => text.includes("08:00-12:00 /"));
        hasDataOn("Setor / referência", text => text === "Estimada");
        hasDataOn("Setor / referência", text => text === "32");
        hasDataOn("Setor / referência", text => text === "08:00-12:00");
        expect(drawn.filter(item => item.y < 16)).toEqual([]);
        expect(input).toEqual(before);
      }
    } finally {
      spy.mockRestore();
    }
  });

  it("keeps each hourly sector heading beside its first employee on A4", async () => {
    const workspace = crowded();
    workspace.input.demands = [];
    workspace.input.employees.forEach((person, index) => {
      person.sector = `Setor ${String(index).padStart(2, "0")}`;
    });
    const drawn: { text: string; page: PDFPage }[] = [];
    const original = PDFPage.prototype.drawText;
    const spy = vi.spyOn(PDFPage.prototype, "drawText").mockImplementation(function (this: PDFPage, text, options) {
      drawn.push({ text, page: this });
      return original.call(this, text, options);
    });
    try {
      await exportEscalaPdf(workspace, "hours");
      for (const person of workspace.input.employees) {
        const heading = drawn.find(item => item.text === person.sector);
        const employee = drawn.find(item => item.text === `${person.registration} - ${person.name}`);
        expect(heading, person.sector).toBeDefined();
        expect(employee, person.name).toBeDefined();
        expect(heading?.page, person.sector).toBe(employee?.page);
      }
    } finally {
      spy.mockRestore();
    }
  });

  it("keeps 6,000 demands compact in PDF while XLSX contains only the retained hourly view", async () => {
    const workspace = crowded();
    const days = dateRange("2026-11-01", "2026-11-30");
    const requiredSectors = Array.from({ length: 8 }, (_, index) => `Obrigatório ${index}`);
    workspace.input.demands = days.flatMap(date => [
      ...workspace.input.employees.flatMap(person =>
        Array.from({ length: 6 }, (_, index) => ({
          id: `estimate-${date}-${person.id}-${index}`,
          date,
          sector: person.sector,
          role: person.role,
          start: 720 + index * 10,
          end: 725 + index * 10,
          minimum: 1,
          estimated: true,
        })),
      ),
      ...requiredSectors.map((sector, index) => ({
        id: `minimum-${date}-${index}`,
        date,
        sector,
        start: 1050,
        end: 1080,
        minimum: index + 1,
        estimated: false,
      })),
    ]);
    // Known TIMED cohorts make the mandatory shortage numeric; absent cohorts are intentionally unknown.
    const mandatoryPeople = requiredSectors.map((sector, index) => ({
      ...newEmployee(42, "day"),
      id: `required-${index}`,
      registration: `R${index}`,
      name: `Pessoa de referência ${index}`,
      role: "Atendente",
      sector,
      scheduleMode: "TIMED" as const,
      activeFrom: "",
    }));
    workspace.input.employees.push(...mandatoryPeople);
    workspace.input.assignments.push(
      ...mandatoryPeople.flatMap(person =>
        dateRange(workspace.input.startDate, workspace.input.endDate).map(date => ({ employeeId: person.id, date, kind: "OFF" as const })),
      ),
    );
    workspace.input.coverageBasis = coverageBasis(workspace.input);
    expect(workspace.input.demands).toHaveLength(6000);
    expect(escalaInputSchema.safeParse(workspace.input).success).toBe(true);
    const before = structuredClone(workspace);
    const central = analyzeCoverage(workspace.input, workspace.input, { referenceOrigin: "PERSISTED", details: true });
    const drawn: { text: string; y: number; page: PDFPage }[] = [];
    const original = PDFPage.prototype.drawText;
    const spy = vi.spyOn(PDFPage.prototype, "drawText").mockImplementation(function (this: PDFPage, text, options) {
      drawn.push({ text, y: options?.y ?? 0, page: this });
      return original.call(this, text, options);
    });
    try {
      const bytes = await exportEscalaPdf(workspace, "hours", { separateSectors: false });
      expect((await PDFDocument.load(bytes)).getPageCount()).toBeGreaterThan(1);
      expect(drawn.filter(item => item.y < 16)).toEqual([]);
      const report = new Set(drawn.filter(item => item.text.includes("Desfalques de cobertura")).map(item => item.page));
      expect(report.size).toBeGreaterThanOrEqual(1);
      expect(report.size).toBeLessThanOrEqual(2);
      const reportText = drawn.filter(item => report.has(item.page));
      for (const sector of requiredSectors) expect(reportText.filter(item => item.text === sector)).toHaveLength(1);
      expect(reportText.map(item => item.text).join(" ")).not.toMatch(/Cargo \d\d/);
    } finally {
      spy.mockRestore();
    }
    const reportText = drawn.map(item => item.text).join(" ");
    for (const [index, sector] of requiredSectors.entries()) {
      const analysis = central.sectors.find(item => item.sector === sector)?.confirmed;
      if (!analysis) throw new Error(`Mandatory analysis missing for ${sector}`);
      expect(analysis.requiredPersonMinutes).toBe(900 * (index + 1));
      expect(analysis.deficitPersonMinutes).toBe(900 * (index + 1));
      expect(reportText).toMatch(
        exportedPdfRowPattern([sector, "Confirmada", "01/11/2026", "17:30-18:00", 0, index + 1, index + 1, "00:30", 30, escalaDuration(900 * (index + 1))]),
      );
    }
    expect(central.sectors.find(item => item.sector === "Setor")?.estimated?.deficitPersonMinutes).toBe(28800);
    expect(reportText).toMatch(exportedPdfRowPattern(["Setor", "Estimada", "01/11/2026", "12:00-12:05", 0, 32, 32, "00:05", 30, "480:00"]));
    const bytes = exportEscalaXlsx(workspace, "hours"),
      files = unzipSync(bytes);
    const workbook = strFromU8(files["xl/workbook.xml"]);
    expect([...workbook.matchAll(/<sheet name="([^"]+)"/g)].map(match => match[1])).toEqual(["Horarios"]);
    const hours = await readSheet(Buffer.from(bytes), "Horarios");
    expect(hours[3]).toHaveLength(8);
    expect(
      hours
        .slice(4)
        .map(row => Number(row[1]))
        .sort((left, right) => left - right),
    ).toEqual(Array.from({ length: 32 }, (_, index) => index + 1));
    expect(hours.some(row => typeof row[1] === "string" && /^R\d+$/.test(row[1]))).toBe(false);
    for (const [path, value] of Object.entries(files))
      if (/worksheets\/sheet\d+\.xml$/.test(path)) {
        for (const match of strFromU8(value).matchAll(/<row[^>]* ht="([\d.]+)"/g)) expect(Number(match[1])).toBeLessThanOrEqual(409);
      }
    expect(workspace).toEqual(before);
  });
});
