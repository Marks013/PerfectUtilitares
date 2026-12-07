import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { newEmployee, newInput } from "@/components/escalas/workspace-model";
import { exportEscalaXlsx } from "./export";
import { readScheduleWorkbook } from "./schedule-workbook";
import type { EscalaWorkspace } from "./types";

function fixture() {
  const input = newInput("07", "Loja sintética", "2026-12", 42);
  const shiftId = input.shifts[0].id;
  input.employees = ["0017", "17"].map((registration, index) => ({
    ...newEmployee(42, shiftId), id: `p${index}`, registration, name: `Pessoa ${index}`,
    sector: "Caixa", role: "Operador", activeFrom: "2026-12-01", scheduleMode: "TIMED",
  }));
  input.assignments = input.employees.flatMap(person => ["2026-12-15", "2026-12-16"].map(date =>
    ({ employeeId: person.id, date, kind: "WORK" as const, locked: false, shiftId })));
  const workspace: EscalaWorkspace = { id: "reading-fixture", revision: 1, status: "DRAFT", input, canEdit: true, canPublish: false,
    updatedAt: "2026-12-01", validation: { valid: true, readyToPublish: false, issues: [], summaries: [], minimumCoverageMargin: null } };
  const bytes = exportEscalaXlsx(workspace, "rest");
  return { input, bytes };
}

function withGrid(bytes: Uint8Array, edit: (xml: string) => string) {
  const files = unzipSync(bytes), path = "xl/worksheets/sheet1.xml";
  const xml = strFromU8(files[path]), next = edit(xml);
  expect(next).not.toBe(xml);
  files[path] = strToU8(next);
  return Buffer.from(zipSync(files));
}

function setCell(xml: string, address: string, body: string, type = "inlineStr") {
  const pattern = new RegExp(`<c r="${address}"[^>]*>[\\s\\S]*?</c>`);
  expect(xml).toMatch(pattern);
  return xml.replace(pattern, `<c r="${address}" t="${type}">${body}</c>`);
}

describe("leitura do XLSX de Escalas pelos dados visíveis", () => {
  it("mantém matrículas textuais distintas e recusa a versão convertida para número", async () => {
    const { input, bytes } = fixture();
    const rows = await readScheduleWorkbook(Buffer.from(bytes), input);
    expect(rows.map(row => row.registration)).toEqual(["0017", "17"]);
    const changed = withGrid(bytes, xml => setCell(xml, "B5", "<v>17</v>", "n"));
    await expect(readScheduleWorkbook(changed, input)).rejects.toMatchObject({ code: "ESCALA_WORKBOOK_CONTENT", details: { issues: [
      expect.objectContaining({ line: 5, message: expect.stringMatching(/Matrícula.+formate a célula como Texto.+zeros do cadastro/) }),
    ] } });
  });

  it("ignora linhas ocultas e retém o número físico da linha seguinte", async () => {
    const { input, bytes } = fixture();
    const changed = withGrid(bytes, xml => setCell(xml, "B5", '<f>17</f><v>17</v>', "n")
      .replace('<row r="5"', '<row hidden="1" r="5"'));
    const rows = await readScheduleWorkbook(changed, input);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ line: 6, registration: "17", ignoredHiddenRows: 1 });
    expect(rows[0].works.has("2026-12-15")).toBe(true);
  });

  it.each([["B5", "Matrícula", "0017"], ["E5", "Horário proposto", "08:00-12:00 / 13:00-17:24"], ["T5", "15/12/2026", "F"]])(
    "recusa valores de fórmula em %s sem usar resultado salvo",
    async (address, field, value) => {
      const { input, bytes } = fixture();
      const changed = withGrid(bytes, xml => setCell(xml, address, `<f>"${value}"</f><v>${value}</v>`, "str"));
      await expect(readScheduleWorkbook(changed, input)).rejects.toMatchObject({ details: { issues: [
        expect.objectContaining({ line: 5, message: `Cole como valor, sem fórmula: ${field}.` }),
      ] } });
    },
  );

  it("não avalia fórmulas em campos que não determinam marcações, nem em datas ocultas", async () => {
    const { input, bytes } = fixture();
    const changed = withGrid(bytes, xml => setCell(setCell(xml, "C5", '<f>"Pessoa"</f><v>Pessoa</v>', "str"),
      "T5", '<f>"F"</f><v>F</v>', "str").replace('<col min="20" max="20"', '<col hidden="1" min="20" max="20"'));
    const rows = await readScheduleWorkbook(changed, input);
    expect(rows[0].dates).not.toContain("2026-12-15");
    expect(rows[0].works.has("2026-12-16")).toBe(true);
  });

  it.each(["15/12/2026 a 31/02/2027", "15/12/2026 a 01/01/2027", "16/12/2026 a 15/12/2026"])(
    "rejeita o intervalo inválido %s em vez de truncar para o rascunho",
    async (range) => {
      const { input, bytes } = fixture();
      const changed = withGrid(bytes, xml => setCell(xml, "E5", `<is><t>Varia no mês: T01 08:00-12:00 / 13:00-17:24 — Aplicado: ${range}</t></is>`));
      await expect(readScheduleWorkbook(changed, input)).rejects.toMatchObject({ details: { issues: [
        expect.objectContaining({ line: 5, message: expect.stringContaining("datas válidas dentro do período") }),
      ] } });
    },
  );

  it("carrega AF, FE e FV como estados preservados, sem inventar marcações", async () => {
    const { input, bytes } = fixture();
    const changed = withGrid(bytes, xml => setCell(setCell(setCell(xml, "S5", "<is><t>AF</t></is>"),
      "T5", "<is><t>FE*</t></is>"), "U5", "<is><t>FV</t></is>"));
    const rows = await readScheduleWorkbook(changed, input);
    expect([...rows[0].heldMarks ?? []]).toEqual([["2026-12-14", "AF"], ["2026-12-15", "FE"], ["2026-12-16", "FV"]]);
    expect(rows[0].clocks.size).toBe(0);
  });
});
