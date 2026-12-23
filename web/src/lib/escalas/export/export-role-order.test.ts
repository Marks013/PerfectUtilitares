import { describe, expect, it } from "vitest";
import { readSheet } from "read-excel-file/node";
import { strFromU8, unzipSync } from "fflate";
import { newEmployee, newInput } from "@/components/escalas/workspace/workspace-model";
import { pdfJsServerDocumentOptions } from "@/lib/pdf/pdfjs-server";
import { dateRange } from "../dates";
import { exportEscalaPdf, exportEscalaXlsx } from "./export";
import { planScheduleWorkbook, readScheduleWorkbook } from "../workbook/schedule-workbook";
import type { EscalaWorkspace } from "../types";

function fixture(): EscalaWorkspace {
  const input = newInput("08", "Ordenação sintética", "2026-11", 42);
  input.startDate = "2026-11-02";
  input.endDate = "2026-11-03";
  input.visibleMonth = undefined;
  input.policy.closedDates = [];
  input.policy.holidayDates = [];
  const clock = (id: string, start: number, pause: number, resume: number, end: number) => ({
    id,
    name: id,
    segments: [
      { start, end: pause, kind: "WORK" as const },
      { start: pause, end: resume, kind: "BREAK" as const },
      { start: resume, end, kind: "WORK" as const },
    ],
  });
  input.shifts = [
    clock("five", 300, 540, 600, 840),
    clock("manual", 360, 600, 660, 900),
    clock("geometry", 420, 630, 750, 960),
    clock("early", 420, 660, 720, 960),
    clock("eight", 480, 720, 780, 1020),
    clock("nine", 540, 780, 840, 1080),
    clock("ten", 600, 840, 900, 1140),
  ];
  const definitions = [
    ["01", "Zélia Outro Setor", "Açougue", "Repositor", "nine"],
    ["02", "Zélia Ajudante", "Padaria", "Ajudante", "nine"],
    ["03", "Zélia Manual", "Padaria", "Auxiliar", "manual"],
    ["04", "Zélia Geometria", "Padaria", "Auxiliar", "geometry"],
    ["05", "Álvaro Mesmo Horário", "Padaria", "Auxiliar", "early"],
    ["06", "Bia Mesmo Horário", "Padaria", "Auxiliar", "early"],
    ["07", "Caio Variantes", "Padaria", "Auxiliar", "eight"],
    ["08", "Ana Horário Posterior", "Padaria", "Auxiliar", "nine"],
    ["09", "Aline Sem Horário", "Padaria", "Auxiliar", "early"],
    ["10", "Ana Outro Cargo", "Padaria", "Padeiro", "five"],
  ];
  input.employees = definitions
    .map(([id, name, sector, role, shift]) => ({
      ...newEmployee(42, shift),
      id,
      registration: id,
      name,
      sector,
      role,
      activeFrom: "",
      planningEnabled: true,
      scheduleMode: id === "09" ? ("UNTIMED" as const) : ("TIMED" as const),
      shiftIds: id === "07" ? ["eight", "ten"] : [shift],
      ...(id === "03"
        ? {
            manualShiftOverrides: [
              {
                catalogCode: 1500,
                shiftId: "manual",
                markings: ["06:00", "10:00", "11:00", "15:00"] as [string, string, string, string],
                effectiveFrom: "2026-11-02",
                effectiveUntil: "2026-11-03",
              },
            ],
          }
        : {}),
    }))
    .reverse();
  input.assignments = definitions.flatMap(([id, , , , shift]) =>
    ["2026-11-02", "2026-11-03"].map(date => ({
      employeeId: id,
      date,
      ...(id === "09" ? { kind: "DUTY" as const } : { kind: "WORK" as const, shiftId: id === "07" && date === "2026-11-03" ? "ten" : shift }),
    })),
  );
  input.demands = [{ id: "confirmed", date: "2026-11-02", sector: "Padaria", start: 480, end: 540, minimum: 2, estimated: false }];
  return {
    id: "role-order",
    revision: 4,
    status: "DRAFT",
    canEdit: true,
    canPublish: false,
    updatedAt: "2026-11-02",
    input,
    validation: { valid: true, readyToPublish: false, issues: [], summaries: [], minimumCoverageMargin: null },
  };
}

const restOrder = ["01", "02", "09", "05", "08", "06", "07", "04", "03", "10"];
const hoursOrder = ["01", "02", "03", "04", "05", "06", "08", "07", "09", "10"];

// Heavy real PDF/XLSX/solver work: the 5 s default fails on a loaded release server.
describe("role order in real operational exports", { timeout: 30_000 }, () => {
  it("omits the original FPRE136 clock from the grade workbook while preserving the PDF reference", async () => {
    const workspace = fixture(),
      input = workspace.input;
    const employee = input.employees.find(person => person.id === "08");
    if (!employee) throw new Error("Employee missing from fixture");
    input.employees = [employee];
    input.employees[0].sourceSchedule = { report: "FPRE136", code: "import", description: "Original", weekday: "07:18-11:18 / 12:18-15:48", saturday: "" };
    input.assignments = [{ employeeId: "08", date: input.startDate, kind: "OFF" }];
    const before = structuredClone(workspace);
    const bytes = Buffer.from(exportEscalaXlsx(workspace, "both")),
      rows = await readSheet(bytes, "Escala");
    expect(rows[4].slice(4, 6)).toEqual(["Sem trabalho com horário neste período", "F"]);
    expect(rows).toHaveLength(5);
    expect(rows.flat().join(" ")).not.toMatch(/Detalhes de horários|07:18-11:18|desconsiderado|FPRE136/i);
    const hours = await readSheet(Buffer.from(exportEscalaXlsx(workspace, "hours")), "Horarios");
    expect(hours.flat().join(" ")).not.toMatch(/07:18-11:18|desconsiderado/i);
    const reimported = await readScheduleWorkbook(bytes, input);
    expect(reimported).toHaveLength(1);
    expect(reimported[0].clocks.size).toBe(0);
    expect(reimported[0].rests.has(input.startDate)).toBe(true);
    const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
    const task = pdfjs.getDocument(pdfJsServerDocumentOptions(await exportEscalaPdf(workspace, "hours", { separateSectors: false, draftForReview: true })));
    try {
      const document = await task.promise,
        page = await document.getPage(1),
        content = await page.getTextContent();
      const text = content.items
        .filter(item => "str" in item)
        .map(item => item.str)
        .join(" ")
        .replace(/\s+/g, " ");
      expect(text).toContain("Horários desconsiderados no planejamento (somente consulta)");
      expect(text).toContain("07:18-11:18 / 12:18-15:48 — Horário original desconsiderado no planejamento");
      expect(text).toContain("07:30");
      expect(text).not.toContain("FPRE136");
      expect(text).not.toContain("09:00-13:00 / 14:00-18:00");
    } finally {
      await task.destroy();
    }
    expect(workspace).toEqual(before);
  });
  it.each(["rest", "hours", "both"] as const)("preserves alphabetical rest rows and chronological hours rows by sector and role in the %s XLSX", async mode => {
    const workspace = fixture(),
      before = structuredClone(workspace),
      bytes = Buffer.from(exportEscalaXlsx(workspace, mode));
    const archive = unzipSync(bytes),
      workbook = strFromU8(archive["xl/workbook.xml"]);
    expect([...workbook.matchAll(/<sheet name="([^"]+)"/g)].map(match => match[1])).toEqual(
      mode === "hours" ? ["Horarios"] : ["Escala", "Sugestão de Férias", "_Ferias"],
    );
    expect(workbook).not.toMatch(/Capacidade|Desfalques|Print_Titles/);
    if (mode !== "hours") {
      const rows = (await readSheet(bytes, "Escala")).slice(4);
      expect(rows.map(row => row[1])).toEqual(restOrder);
      expect(rows.find(row => row[1] === "07")?.[4]).toBe("10:00-14:00 / 15:00-19:00\nÚltima alteração dia 03/11");
      expect(rows.find(row => row[1] === "03")?.[4]).toBe("06:00-10:00 / 11:00-15:00");
      expect(rows.find(row => row[1] === "09")?.slice(5, 7)).toEqual(["ENC", "ENC"]);
    }
    if (mode === "hours") {
      const report = await readSheet(bytes, "Horarios");
      expect(report[3].slice(4, 6)).toEqual(["Código", "Horário"]);
      const rows = report.slice(4);
      expect(rows.map(row => row[1])).toEqual(hoursOrder);
      expect(rows.filter(row => row[1] === "07").map(row => row[5])).toEqual(["10:00-14:00 / 15:00-19:00\nÚltima alteração dia 03/11"]);
      const manual = rows.find(row => row[1] === "03");
      expect(manual?.[5]).toBe("06:00-10:00 / 11:00-15:00 — Aplicado: 02/11/2026 a 03/11/2026 (escolha manual)");
      expect(manual?.[5]).not.toContain("Referência manual");
      const enc = rows.find(row => row[1] === "09");
      expect(enc?.[5]).toBe("ENC — Sem horário fixo");
      expect(enc?.[7]).toBe("Não apurada");
      expect(enc?.slice(4).join(" ")).not.toContain("00:00");
    }
    expect(workspace).toEqual(before);
  });

  it.each((["rest", "hours", "both"] as const).flatMap(mode => [true, false].map(separateSectors => ({ mode, separateSectors }))))(
    "preserves the $mode PDF order and page bounds with separateSectors=$separateSectors",
    async ({ mode, separateSectors }) => {
      const workspace = fixture(),
        before = structuredClone(workspace);
      const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
      const task = pdfjs.getDocument(pdfJsServerDocumentOptions(await exportEscalaPdf(workspace, mode, { separateSectors })));
      const document = await task.promise;
      try {
        const pages: string[] = [];
        for (let index = 1; index <= document.numPages; index++) {
          const page = await document.getPage(index),
            content = await page.getTextContent(),
            viewport = page.getViewport({ scale: 1 });
          for (const item of content.items)
            if ("str" in item) {
              expect(item.transform[4]).toBeGreaterThanOrEqual(25);
              expect(item.transform[4] + item.width).toBeLessThanOrEqual(viewport.width - 25);
              expect(item.transform[5]).toBeGreaterThanOrEqual(16);
            }
          pages.push(
            content.items
              .filter(item => "str" in item)
              .map(item => item.str)
              .join(" "),
          );
        }
        const text = pages.join(" ").replace(/\s+/g, " ");
        const identities = [...text.matchAll(/\b(0[1-9]|10) - (?:Zélia|Álvaro|Bia|Caio|Ana|Aline)\b/g)].map(match => match[1]);
        const expected =
          mode === "rest"
            ? restOrder
            : mode === "hours"
              ? hoursOrder
              : separateSectors
                ? ["01", "01", ...restOrder.slice(1), ...hoursOrder.slice(1)]
                : [...restOrder, ...hoursOrder];
        expect(identities).toEqual(expected);
        expect(text).not.toMatch(/(?:Cargo|Função):/);
        expect(text).toContain("ENC — Sem horário fixo");
        expect(text).not.toMatch(/Aplicado:|\(escolha manual\)/);
        if (mode !== "rest") {
          expect(text).toContain("Código");
          expect(text).toContain("06:00-10:00 / 11:00-15:00");
          expect(text).not.toContain("Referência manual");
          expect(text).toContain("Nominal semanal:");
          expect(text).toContain("Desfalques de cobertura");
          expect(text).toContain("10:00-14:00 / 15:00-19:00");
        }
        expect(workspace).toEqual(before);
      } finally {
        await task.destroy();
      }
    },
  );

  it("prints one clock without repeating each run of work days after importing a December workbook", async () => {
    const input = newInput("08", "Loja sintética", "2026-12", 42);
    const shiftId = input.shifts[0].id;
    input.policy.closedDates = ["2026-12-25"];
    input.policy.holidayDates = ["2026-12-25"];
    input.employees = [
      {
        ...newEmployee(42, shiftId),
        id: "p",
        registration: "0001",
        name: "Pessoa Sintética",
        sector: "Caixa",
        role: "Operador",
        activeFrom: "2026-12-01",
        scheduleMode: "TIMED",
      },
    ];
    input.assignments = [{ employeeId: "p", date: "2026-12-25", kind: "HOLIDAY", locked: true }];
    const target: EscalaWorkspace = { ...fixture(), id: "december-clock-import", input };
    const source = structuredClone(target);
    source.input.scheduleWorkbookDates = dateRange("2026-12-15", "2026-12-26");
    source.input.shifts[0].segments = [
      { start: 480, end: 720, kind: "WORK" },
      { start: 720, end: 840, kind: "BREAK" },
      { start: 840, end: 1104, kind: "WORK" },
    ];
    source.input.assignments = source.input.scheduleWorkbookDates.map(date => {
      const day = { employeeId: "p", date };
      if (date === "2026-12-25") return { ...day, kind: "HOLIDAY" };
      if (["2026-12-20", "2026-12-21", "2026-12-26"].includes(date)) return { ...day, kind: "OFF" };
      return { ...day, kind: "WORK", shiftId };
    });
    const rows = await readScheduleWorkbook(Buffer.from(exportEscalaXlsx(source, "rest")), target.input);
    const plan = planScheduleWorkbook(target.input, rows, new Map());
    const imported = { ...target, input: plan.input };
    expect(imported.input.employees[0].manualShiftOverrides).toEqual([
      expect.objectContaining({
        markings: ["08:00", "12:00", "14:00", "18:24"],
        effectiveFrom: "2026-12-15",
        effectiveUntil: "2026-12-24",
      }),
    ]);
    expect(imported.input.employees[0].manualShiftByDate?.["2026-12-26"]).toBeUndefined();
    expect(imported.input.assignments.map(({ date, kind }) => [date, kind]).sort()).toEqual(
      source.input.assignments.map(({ date, kind }) => [date, kind]).sort(),
    );
    expect(imported.input.assignments.find(day => day.date === "2026-12-25")).toEqual(target.input.assignments[0]);

    const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
    const task = pdfjs.getDocument(pdfJsServerDocumentOptions(await exportEscalaPdf(imported, "both", { separateSectors: false })));
    try {
      const document = await task.promise;
      const pages: string[] = [];
      for (let index = 1; index <= document.numPages; index++) {
        const page = await document.getPage(index),
          content = await page.getTextContent();
        pages.push(
          content.items
            .filter(item => "str" in item)
            .map(item => item.str)
            .join(" ")
            .replace(/\s+/g, " "),
        );
      }
      expect(pages[0]).toContain("Horário: 08:00-12:00 / 14:00-18:24");
      expect(pages.slice(1).join(" ")).toContain("08:00-12:00 / 14:00-18:24");
      expect(pages.join(" ")).not.toMatch(/Aplicado:|\(escolha manual\)|Aplicação nas semanas/);
    } finally {
      await task.destroy();
    }
  });

  it("keeps an unapplied manual reference distinct from applied attendance in XLSX and PDF", async () => {
    const workspace = fixture();
    workspace.input.assignments = workspace.input.assignments.filter(day => day.employeeId !== "03");
    const before = structuredClone(workspace);
    const bytes = Buffer.from(exportEscalaXlsx(workspace, "hours"));
    const rows = await readSheet(bytes, "Horarios"),
      manual = rows.find(row => row[1] === "03");
    expect(manual?.[5]).toBe("06:00-10:00 / 11:00-15:00 — Referência manual: 02/11/2026 a 03/11/2026");
    expect(manual?.[5]).not.toContain("Aplicado:");
    const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
    const task = pdfjs.getDocument(pdfJsServerDocumentOptions(await exportEscalaPdf(workspace, "hours", { separateSectors: false })));
    const document = await task.promise;
    try {
      const pages: string[] = [];
      for (let index = 1; index <= document.numPages; index++) {
        const page = await document.getPage(index),
          content = await page.getTextContent();
        pages.push(
          content.items
            .filter(item => "str" in item)
            .map(item => item.str)
            .join(" "),
        );
      }
      const text = pages.join(" ").replace(/\s+/g, " ");
      expect(text).toContain("06:00-10:00 / 11:00-15:00 — Referência manual: 02/11/2026 a 03/11/2026");
      expect(text).not.toContain("(escolha manual)");
      expect(workspace.input.assignments.some(day => day.employeeId === "03")).toBe(false);
      expect(workspace).toEqual(before);
    } finally {
      await task.destroy();
    }
  });

  it.each((["rest", "hours", "both"] as const).flatMap(mode => [true, false].map(separateSectors => ({ mode, separateSectors }))))(
    "groups base-only hours after other $mode rows in the same sector with separateSectors=$separateSectors",
    async ({ mode, separateSectors }) => {
      const workspace = fixture();
      const references = ["02", "05"];
      workspace.input.assignments = workspace.input.assignments.filter(day => day.employeeId !== "03" && !references.includes(day.employeeId));
      workspace.input.assignments.push({ employeeId: "02", date: "2026-11-02", kind: "OFF" }, { employeeId: "02", date: "2026-11-03", kind: "ABSENCE" });
      const before = structuredClone(workspace);
      const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
      const task = pdfjs.getDocument(pdfJsServerDocumentOptions(await exportEscalaPdf(workspace, mode, { separateSectors })));
      try {
        const document = await task.promise;
        const pages: string[] = [];
        for (let index = 1; index <= document.numPages; index++) {
          const page = await document.getPage(index),
            content = await page.getTextContent();
          pages.push(
            content.items
              .filter(item => "str" in item)
              .map(item => item.str)
              .join(" "),
          );
        }
        const text = pages.join(" ").replace(/\s+/g, " ");
        const heading = "Padaria · Horários desconsiderados no planejamento (somente consulta)";
        expect(text).toContain(heading);
        expect(text).not.toContain("Açougue · Horários desconsiderados no planejamento");
        const identities = [...text.matchAll(/\b(0[1-9]|10) - (?:Zélia|Álvaro|Bia|Caio|Ana|Aline)\b/g)].map(match => match[1]);
        const groupedRest = [...restOrder.filter(id => !references.includes(id)), ...references];
        const groupedHours = [...hoursOrder.filter(id => !references.includes(id)), ...references];
        expect(identities).toEqual(
          mode === "rest"
            ? groupedRest
            : mode === "hours"
              ? groupedHours
              : separateSectors
                ? ["01", "01", ...groupedRest.slice(1), ...groupedHours.slice(1)]
                : [...groupedRest, ...groupedHours],
        );
        expect(text.indexOf(heading)).toBeGreaterThan(text.indexOf("10 - Ana Outro Cargo"));
        expect(text.indexOf("02 - Zélia Ajudante")).toBeGreaterThan(text.indexOf(heading));
        expect(text).toContain("Referência manual");
        if (mode !== "hours") {
          expect(text).toMatch(/02 - Zélia Ajudante.*?Referência base: 02\/11\/2026 a 03\/11\/2026 F AF/);
          expect(pages.find(page => page.includes("05 - Álvaro Mesmo Horário"))).toContain(heading);
        }
        expect(workspace).toEqual(before);
      } finally {
        await task.destroy();
      }
    },
  );
});
