import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { newEmployee, newInput } from "@/components/escalas/workspace/workspace-model";
import { exportEscalaXlsx } from "../export/export";
import { planScheduleWorkbook, readScheduleWorkbook } from "./schedule-workbook";
import { reviewWorkbookAbsences } from "./schedule-workbook-absences";
import { resolveNumericRegistration, resolveNumericRegistrations } from "./schedule-workbook-registration";
import type { EscalaWorkspace } from "../types";

describe("matrícula numérica na planilha", () => {
  const known = (...registrations: string[]) => registrations.map(registration => ({ registration }));
  it("completa os zeros quando só uma matrícula do cadastro corresponde", () => {
    expect(resolveNumericRegistration(647, known("0647", "1033", "5545"))).toEqual({ registration: "0647" });
    expect(resolveNumericRegistration(1033, known("0647", "1033"))).toEqual({ registration: "1033" });
  });
  it("bloqueia quando duas matrículas servem ou nenhuma existe", () => {
    expect(resolveNumericRegistration(17, known("0017", "17"))).toEqual({ problem: expect.stringContaining("pode ser 0017 ou 17") });
    expect(resolveNumericRegistration(99, known("0017"))).toEqual({ problem: expect.stringContaining("não existe neste rascunho") });
    expect(resolveNumericRegistration(1.5, known("0017"))).toEqual({ problem: expect.stringContaining("não está como texto") });
  });
  it("usa o nome da linha para desempatar e para confirmar antes de corrigir", () => {
    const people = [
      { registration: "0017", name: "Ana Souza" },
      { registration: "17", name: "Bruno Lima" },
    ];
    expect(resolveNumericRegistration(17, people, "ANA  souza")).toEqual({ registration: "0017" });
    expect(resolveNumericRegistration(17, people, "Bruno Líma")).toEqual({ registration: "17" });
    expect(resolveNumericRegistration(17, people, "Carla")).toEqual({ problem: expect.stringContaining("o nome da linha não decide") });
    expect(resolveNumericRegistration(647, [{ registration: "0647", name: "Katia Prandini" }], "Katia Prandini")).toEqual({ registration: "0647" });
    expect(resolveNumericRegistration(647, [{ registration: "0647", name: "Katia Prandini" }], "Outra Pessoa")).toEqual({
      problem: expect.stringContaining("não confere com a matrícula 0647 (Katia Prandini)"),
    });
    expect(resolveNumericRegistration(647, [{ registration: "0647", name: "Katia Prandini" }])).toEqual({ registration: "0647" });
  });
  it("troca só a célula numérica e guarda o problema por linha", () => {
    const rows = [
      ["Caixa", 17, "A"],
      ["Caixa", "0023", "B"],
      ["Caixa", 99, "C"],
    ];
    const result = resolveNumericRegistrations(rows, 5, known("0017", "0023"));
    expect(result.rows.map(row => row[1])).toEqual(["0017", "0023", 99]);
    expect(result.corrected).toBe(1);
    expect([...result.problems.keys()]).toEqual([7]);
    expect(rows[0][1]).toBe(17);
  });
});

function fixture(registrations: string[]) {
  const input = newInput("07", "Loja sintética", "2026-12", 42);
  const shiftId = input.shifts[0].id;
  input.employees = registrations.map((registration, index) => ({
    ...newEmployee(42, shiftId),
    id: `p${index}`,
    registration,
    name: `Pessoa ${index}`,
    sector: "Caixa",
    role: "Operador",
    activeFrom: "2026-12-01",
    scheduleMode: "TIMED" as const,
  }));
  input.assignments = input.employees.flatMap(person =>
    ["2026-12-15", "2026-12-16"].map(date => ({ employeeId: person.id, date, kind: "WORK" as const, locked: false, shiftId })),
  );
  const workspace: EscalaWorkspace = {
    id: "registration-fixture",
    revision: 1,
    status: "DRAFT",
    input,
    canEdit: true,
    canPublish: false,
    updatedAt: "2026-12-01",
    validation: { valid: true, readyToPublish: false, issues: [], summaries: [], minimumCoverageMargin: null },
  };
  return { input, bytes: exportEscalaXlsx(workspace, "rest") };
}

function editCells(bytes: Uint8Array, edits: Record<string, string>) {
  const files = unzipSync(bytes),
    path = "xl/worksheets/sheet1.xml";
  let xml = strFromU8(files[path]);
  for (const [address, cell] of Object.entries(edits)) {
    const pattern = new RegExp(`<c r="${address}"[^>]*>[\\s\\S]*?</c>`);
    expect(xml).toMatch(pattern);
    xml = xml.replace(pattern, cell);
  }
  files[path] = strToU8(xml);
  return Buffer.from(zipSync(files));
}
const numberCell = (address: string, value: number) => `<c r="${address}"><v>${value}</v></c>`;
const textCell = (address: string, value: string) => `<c r="${address}" t="inlineStr"><is><t>${value}</t></is></c>`;

describe("importação da planilha com a matrícula numérica", () => {
  it("lê a matrícula sem zeros como a do cadastro, sem pedir a correção à pessoa", async () => {
    const { input, bytes } = fixture(["0017", "0023"]);
    const rows = await readScheduleWorkbook(editCells(bytes, { B5: numberCell("B5", 17) }), input);
    expect(rows.map(row => row.registration)).toEqual(["0017", "0023"]);
  });
  it("usa o nome da linha para decidir entre duas matrículas parecidas", async () => {
    const { input, bytes } = fixture(["0017", "17"]);
    const rows = await readScheduleWorkbook(editCells(bytes, { B5: numberCell("B5", 17) }), input);
    expect(rows.map(row => row.registration)).toEqual(["0017", "17"]);
  });
  it("aponta a linha quando a matrícula não existe, o nome não confere ou não decide", async () => {
    const missing = fixture(["0017", "0023"]);
    await expect(readScheduleWorkbook(editCells(missing.bytes, { B5: numberCell("B5", 99) }), missing.input)).rejects.toMatchObject({
      code: "ESCALA_WORKBOOK_CONTENT",
      message: expect.stringContaining("não existe neste rascunho"),
    });
    await expect(
      readScheduleWorkbook(editCells(missing.bytes, { B5: numberCell("B5", 17), C5: textCell("C5", "Outra pessoa") }), missing.input),
    ).rejects.toMatchObject({ code: "ESCALA_WORKBOOK_CONTENT", message: expect.stringContaining("não confere com a matrícula 0017") });
    const ambiguous = fixture(["0017", "17"]);
    await expect(
      readScheduleWorkbook(editCells(ambiguous.bytes, { B5: numberCell("B5", 17), C5: textCell("C5", "Outra pessoa") }), ambiguous.input),
    ).rejects.toMatchObject({ code: "ESCALA_WORKBOOK_CONTENT", message: expect.stringContaining("pode ser") });
  });
});

describe("colaborador ausente da planilha", () => {
  it("identifica o afastado sem data de retorno e o lista depois dos demais", async () => {
    const { input, bytes } = fixture(["0017", "0023", "0031"]);
    const rows = await readScheduleWorkbook(Buffer.from(bytes), input);
    const onlyLast = rows.filter(row => row.registration === "0031");
    const review = reviewWorkbookAbsences(input, onlyLast, undefined, [
      { registration: "0017", startDate: "2020-03-02", endDate: null, reason: "VACATION", source: "MANUAL" },
      { registration: "0023", startDate: "2020-03-02", endDate: "2020-03-09", reason: "VACATION", source: "MANUAL" },
    ]);
    expect(review.missingPeopleWarnings?.general?.map(item => item.title)).toEqual([
      "0023 - Pessoa 1",
      "0017 - Pessoa 0 (Afastado, sem data de retorno informada)",
    ]);
    expect(review.missingPeopleWarnings?.general?.[1].message).toContain("Afastado desde 02/03/2020");
  });

  it("só gera aviso e não bloqueia a importação das outras linhas", async () => {
    const { input, bytes } = fixture(["0017", "0023"]);
    const rows = await readScheduleWorkbook(Buffer.from(bytes), input);
    const onlyFirst = rows.filter(row => row.registration === "0017");
    expect(onlyFirst).toHaveLength(1);
    const review = reviewWorkbookAbsences(input, onlyFirst);
    expect(review.missingPeopleWarnings?.general?.map(item => item.title)).toEqual(["0023 - Pessoa 1"]);
    expect(review.missingPeopleWarnings?.general?.[0].message).toContain("não vêm da planilha");
    const issues: { line: number; message: string }[] = [];
    const plan = planScheduleWorkbook(input, onlyFirst, new Map(), false, issues);
    expect(issues).toEqual([]);
    expect(plan.acceptedRows).toHaveLength(1);
  });
});
