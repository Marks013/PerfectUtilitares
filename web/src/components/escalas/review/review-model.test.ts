import { afterEach, describe, expect, it, vi } from "vitest";
import { buildEscalaDiagnostics } from "@/lib/escalas/presentation/diagnostics";
import type { EscalaIssue } from "@/lib/escalas/types";
import { copyToClipboard } from "./review-clipboard";
import { buildReviewRows, datesText, listTable, listText, rowContext, rowText } from "./review-model";
import { newEmployee, newInput } from "../workspace/workspace-model";

function sample(issues: EscalaIssue[]) {
  const input = newInput("00", "Loja sintética", "2026-12", 42);
  input.employees = [
    { ...newEmployee(42, input.shifts[0].id), id: "a", registration: "0101", name: "Alice Exemplo", sector: "Caixa", role: "Operadora" },
    { ...newEmployee(42, input.shifts[0].id), id: "b", registration: "0102", name: "Bruno Modelo", sector: "Padaria", role: "Padeiro" },
    { ...newEmployee(42, input.shifts[0].id), id: "c", registration: "0103", name: "Fora <Escala>", sector: "Caixa", role: "Fiscal", planningEnabled: false },
  ];
  return buildReviewRows(input, buildEscalaDiagnostics(input, issues).notices);
}
const issue = (code: string, employeeId: string | undefined, date: string, message = "Mensagem sintética.") => ({
  code,
  severity: "ERROR" as const,
  employeeId,
  date,
  message,
});

describe("lista da conferência", () => {
  it("junta dias seguidos em intervalos", () => {
    expect(datesText(["2026-12-16", "2026-12-14", "2026-12-15", "2026-12-22"])).toBe("14/12 a 16/12, 22/12");
    expect(datesText([])).toBe("");
  });

  it("separa nome e setor no texto copiado, sem grudar", () => {
    const [row] = sample([issue("WORK_STREAK", "a", "2026-12-14")]);
    expect(rowText(row)).toContain("0101 · Alice Exemplo · Caixa / Operadora · 14/12 · ");
  });

  it("dá a cada pessoa de um aviso geral só as próprias datas", () => {
    const rows = sample([issue("DAY_PENDING", "a", "2026-12-28"), issue("DAY_PENDING", "b", "2026-12-30")]);
    expect(rows.map(row => [row.person?.name, datesText(row.dates)])).toEqual([
      ["Alice Exemplo", "28/12"],
      ["Bruno Modelo", "30/12"],
    ]);
  });

  it("agrupa o texto por problema e por pessoa", () => {
    const rows = sample([issue("WORK_STREAK", "a", "2026-12-14"), issue("WORK_STREAK", "b", "2026-12-21")]);
    expect(listText(rows, "issue").split("\n")[0]).toMatch(/\(2\)$/);
    expect(listText(rows, "person")).toContain("0102 · Bruno Modelo · Padaria / Padeiro\n- 21/12 · ");
  });

  it("monta colunas para o Excel mantendo os zeros e escapando o HTML", () => {
    const table = listTable(sample([issue("WORK_STREAK", "c", "2026-12-14")]));
    expect(table.text.split("\n")[1].split("\t").slice(0, 2)).toEqual(["0103", "Fora <Escala>"]);
    expect(table.html).toContain("mso-number-format");
    expect(table.html).toContain("Fora &lt;Escala&gt;");
  });

  it("escapa aspas e apóstrofos como o restante do sistema", () => {
    const [row] = sample([issue("WORK_STREAK", "a", "2026-12-14")]);
    const table = listTable([{ ...row, problem: { ...row.problem, message: `"A" & 'B'` } }]);
    expect(table.html).toContain("&quot;A&quot; &amp; &#039;B&#039;");
    expect(table.text).toContain(`"A" & 'B'`);
  });

  it("leva à grade da pessoa no primeiro dia afetado, ou no anterior ao afastamento", () => {
    const [streak] = sample([issue("WORK_STREAK", "a", "2026-12-15")]);
    expect(rowContext(streak)).toEqual({ employeeId: "a", date: "2026-12-15" });
    const [absence] = sample([issue("ABSENCE_OCCUPIED", "a", "2026-12-15")]);
    expect(rowContext(absence)).toEqual({ employeeId: "a", date: "2026-12-14" });
  });

  it("marca quem está fora da grade", () => {
    expect(sample([issue("WORK_STREAK", "c", "2026-12-14")])[0].person?.onRoster).toBe(false);
  });
});

describe("cópia para a área de transferência", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("copia texto simples, texto com tabela, e avisa quando o navegador recusa", async () => {
    const writeText = vi.fn(async () => {}),
      write = vi.fn(async () => {});
    vi.stubGlobal("navigator", { clipboard: { writeText, write } });
    vi.stubGlobal(
      "ClipboardItem",
      class {
        constructor(readonly items: Record<string, Blob>) {}
      },
    );
    await expect(copyToClipboard("linha")).resolves.toBe(true);
    expect(writeText).toHaveBeenCalledWith("linha");
    await expect(copyToClipboard("a\tb", "<table></table>")).resolves.toBe(true);
    expect(write).toHaveBeenCalledOnce();
    writeText.mockRejectedValueOnce(new Error("negado"));
    await expect(copyToClipboard("linha")).resolves.toBe(false);
  });
});

describe("avisos de semana", () => {
  it("mostra o período inteiro, não só o primeiro e o último dia", () => {
    const [row] = sample([{ code: "WEEKLY_HOURS", severity: "ERROR", employeeId: "a", date: "2026-12-07", periodEnd: "2026-12-13", message: "Semana longa." }]);
    expect(datesText(row.dates)).toBe("07/12 a 13/12");
  });
});
