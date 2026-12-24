import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { newEmployee, newInput } from "@/components/escalas/workspace/workspace-model";
import { exportEscalaXlsx } from "../export/export";
import { readScheduleWorkbook } from "./schedule-workbook";
import type { EscalaWorkspace } from "../types";

function fixture() {
  const input = newInput("07", "Loja sintética", "2026-12", 42);
  const shiftId = input.shifts[0].id;
  input.employees = ["0017", "17"].map((registration, index) => ({
    ...newEmployee(42, shiftId),
    id: `p${index}`,
    registration,
    name: `Pessoa ${index}`,
    sector: "Caixa",
    role: "Operador",
    activeFrom: "2026-12-01",
    scheduleMode: "TIMED",
  }));
  input.assignments = input.employees.flatMap(person =>
    ["2026-12-15", "2026-12-16"].map(date => ({ employeeId: person.id, date, kind: "WORK" as const, locked: false, shiftId })),
  );
  const workspace: EscalaWorkspace = {
    id: "reading-fixture",
    revision: 1,
    status: "DRAFT",
    input,
    canEdit: true,
    canPublish: false,
    updatedAt: "2026-12-01",
    validation: { valid: true, readyToPublish: false, issues: [], summaries: [], minimumCoverageMargin: null },
  };
  const bytes = exportEscalaXlsx(workspace, "rest");
  return { input, bytes };
}

function withGrid(bytes: Uint8Array, edit: (xml: string) => string) {
  const files = unzipSync(bytes),
    path = "xl/worksheets/sheet1.xml";
  const xml = strFromU8(files[path]),
    next = edit(xml);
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
  it.each([
    "08:00-12:00 / 14:00-18:24",
    "08:00 12:00/14:00 18:24",
    "08:00 12:00 14:00 18:24",
    "8:00 12h/14h 18h24",
    "8H – 12h ／ 14：00 — 18∶24",
    "08-00-12-00 / 14-00-18-24",
  ])("normaliza os quatro horários de %s na leitura do XLSX", async clock => {
    const { input, bytes } = fixture();
    const changed = withGrid(bytes, xml => setCell(xml, "E5", `<is><t>${clock}</t></is>`));
    const rows = await readScheduleWorkbook(changed, input);
    expect(rows[0].clocks.get("2026-12-15")).toEqual(["08:00", "12:00", "14:00", "18:24"]);
    expect(rows[0].works.has("2026-12-15")).toBe(true);
    expect(rows[1].clocks.get("2026-12-15")).toEqual(["08:00", "12:00", "13:00", "17:24"]);
  });

  it.each(["8h 12h", "8:00‑12:00", "8h 12h"])("lê um único par de horários: %s", async clock => {
    const { input, bytes } = fixture();
    const changed = withGrid(bytes, xml => setCell(xml, "E5", `<is><t>${clock}</t></is>`));
    const [row] = await readScheduleWorkbook(changed, input);
    expect(row.clocks.get("2026-12-15")).toEqual(["08:00", "12:00", "00:00", "00:00"]);
  });

  it.each([
    "8 12",
    "0800 1200",
    "8.00 12.00",
    "8:0 12:00",
    "8h60 12h",
    "8h 24h",
    "8h 12h 14h",
    "8h 12h/14h",
    "8h/12h 14h 18h24",
    "8h 12h//14h 18h24",
    "8h 12h/0h 18h24",
    "8h 12h/11h 16h",
    "12h 8h",
    "0h 0h 0h",
    "0h 0h 0h 0h 0h",
    "8h 12h turno A",
    "08:00-12:00 — texto livre",
  ])("recusa horário inválido ou ambíguo e aponta a linha: %s", async clock => {
    const { input, bytes } = fixture();
    const changed = withGrid(bytes, xml => setCell(xml, "E5", `<is><t>${clock}</t></is>`));
    await expect(readScheduleWorkbook(changed, input)).rejects.toMatchObject({
      code: "ESCALA_WORKBOOK_CONTENT",
      details: { issues: [expect.objectContaining({ line: 5, message: expect.stringContaining("Horário proposto") })] },
    });
  });

  it.each(["0h 0h 0h 0h", "00:00 00:00 00:00 00:00", "00:00-00:00/00:00-00:00"])("lê quatro marcações zeradas como ENC: %s", async clock => {
    const { input, bytes } = fixture();
    const read = (value: string) =>
      readScheduleWorkbook(
        withGrid(bytes, xml => setCell(xml, "E5", `<is><t>${value}</t></is>`)),
        input,
      ).then(
        rows => ({ rows }),
        (error: unknown) => ({ error: JSON.stringify(error) }),
      );
    expect(await read(clock)).toEqual(await read("ENC"));
  });

  it("mantém as datas explícitas e recusa dois pares para o mesmo dia", async () => {
    const { input, bytes } = fixture();
    const variant = (date: string) => `Varia no mês: T01 8h 12h/13h 17h24 — Aplicado: 15/12/2026 | T02 9h–13h/14h–18h24 — Aplicado: ${date}`;
    const withVariants = (date: string) => withGrid(bytes, xml => setCell(xml, "E5", `<is><t>${variant(date)}</t></is>`));
    const [row] = await readScheduleWorkbook(withVariants("16/12/2026"), input);
    expect(row.clocks.get("2026-12-15")).toEqual(["08:00", "12:00", "13:00", "17:24"]);
    expect(row.clocks.get("2026-12-16")).toEqual(["09:00", "13:00", "14:00", "18:24"]);
    await expect(readScheduleWorkbook(withVariants("15/12/2026"), input)).rejects.toMatchObject({
      details: { issues: [expect.objectContaining({ line: 5, message: expect.stringContaining("um único horário por dia") })] },
    });
  });

  it("não converte números do Excel em horários nem ignora a duração marcada", async () => {
    const { input, bytes } = fixture();
    const numeric = withGrid(bytes, xml => setCell(xml, "E5", "<v>8</v>", "n"));
    const incompatible = withGrid(bytes, xml => setCell(setCell(xml, "E5", "<is><t>8h 12h/14h 18h24</t></is>"), "T5", "<is><t>T8H</t></is>"));
    await expect(readScheduleWorkbook(numeric, input)).rejects.toMatchObject({
      details: { issues: [expect.objectContaining({ line: 5, message: expect.stringContaining("Horário proposto") })] },
    });
    await expect(readScheduleWorkbook(incompatible, input)).rejects.toMatchObject({
      details: { issues: [expect.objectContaining({ line: 5, workMinutes: 504, message: expect.stringContaining("não corresponde à duração") })] },
    });
  });

  it("mantém matrículas textuais distintas e só aceita a versão convertida para número quando o nome decide", async () => {
    const { input, bytes } = fixture();
    const rows = await readScheduleWorkbook(Buffer.from(bytes), input);
    expect(rows.map(row => row.registration)).toEqual(["0017", "17"]);
    // O nome da linha (Pessoa 0) desempata entre 0017 e 17: a matrícula é corrigida sem pedir nada à pessoa.
    const byName = withGrid(bytes, xml => setCell(xml, "B5", "<v>17</v>", "n"));
    expect((await readScheduleWorkbook(byName, input)).map(row => row.registration)).toEqual(["0017", "17"]);
    // Sem o nome para decidir, continua bloqueando e indica como corrigir.
    const changed = withGrid(bytes, xml => setCell(setCell(xml, "B5", "<v>17</v>", "n"), "C5", "<is><t>Outra pessoa</t></is>"));
    await expect(readScheduleWorkbook(changed, input)).rejects.toMatchObject({
      code: "ESCALA_WORKBOOK_CONTENT",
      details: { issues: [expect.objectContaining({ line: 5, message: expect.stringMatching(/Matrícula.+formate a célula como Texto.+zeros do cadastro/) })] },
    });
  });

  it("ignora linhas ocultas e retém o número físico da linha seguinte", async () => {
    const { input, bytes } = fixture();
    const changed = withGrid(bytes, xml => setCell(xml, "B5", "<f>17</f><v>17</v>", "n").replace('<row r="5"', '<row hidden="1" r="5"'));
    const rows = await readScheduleWorkbook(changed, input);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ line: 6, registration: "17", ignoredHiddenRows: 1 });
    expect(rows[0].ignoredHiddenSectors).toHaveLength(1);
    expect(rows[0].works.has("2026-12-15")).toBe(true);
  });

  it.each([
    ["B5", "Matrícula", "0017"],
    ["E5", "Horário proposto", "08:00-12:00 / 13:00-17:24"],
    ["T5", "15/12/2026", "F"],
  ])("recusa valores de fórmula em %s sem usar resultado salvo", async (address, field, value) => {
    const { input, bytes } = fixture();
    const changed = withGrid(bytes, xml => setCell(xml, address, `<f>"${value}"</f><v>${value}</v>`, "str"));
    await expect(readScheduleWorkbook(changed, input)).rejects.toMatchObject({
      details: { issues: [expect.objectContaining({ line: 5, message: `Cole como valor, sem fórmula: ${field}.` })] },
    });
  });

  it("não avalia fórmulas em campos que não determinam marcações, nem em datas ocultas", async () => {
    const { input, bytes } = fixture();
    const changed = withGrid(bytes, xml =>
      setCell(setCell(xml, "C5", '<f>"Pessoa"</f><v>Pessoa</v>', "str"), "T5", '<f>"F"</f><v>F</v>', "str").replace(
        '<col min="20" max="20"',
        '<col hidden="1" min="20" max="20"',
      ),
    );
    const rows = await readScheduleWorkbook(changed, input);
    expect(rows[0].dates).not.toContain("2026-12-15");
    expect(rows[0].works.has("2026-12-16")).toBe(true);
  });

  it.each(["15/12/2026 a 31/02/2027", "15/12/2026 a 01/01/2027", "16/12/2026 a 15/12/2026"])(
    "rejeita o intervalo inválido %s em vez de truncar para o rascunho",
    async range => {
      const { input, bytes } = fixture();
      const changed = withGrid(bytes, xml => setCell(xml, "E5", `<is><t>Varia no mês: T01 08:00-12:00 / 13:00-17:24 — Aplicado: ${range}</t></is>`));
      await expect(readScheduleWorkbook(changed, input)).rejects.toMatchObject({
        details: { issues: [expect.objectContaining({ line: 5, message: expect.stringContaining("datas válidas dentro do período") })] },
      });
    },
  );

  it("carrega AF, FE e FV como estados preservados, sem inventar marcações", async () => {
    const { input, bytes } = fixture();
    const changed = withGrid(bytes, xml => setCell(setCell(setCell(xml, "S5", "<is><t>AF</t></is>"), "T5", "<is><t>FE*</t></is>"), "U5", "<is><t>FV</t></is>"));
    const rows = await readScheduleWorkbook(changed, input);
    expect([...(rows[0].heldMarks ?? [])]).toEqual([
      ["2026-12-14", "AF"],
      ["2026-12-15", "FE"],
      ["2026-12-16", "FV"],
    ]);
    expect(rows[0].clocks.size).toBe(0);
  });
});
