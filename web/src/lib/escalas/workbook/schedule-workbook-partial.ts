import { ScheduleWorkbookContentError, type WorkbookIssue } from "./schedule-workbook-errors";

const MAX_PARTIAL_PASSES = 5;
const partialCodes = new Set(["ESCALA_WORKBOOK_CONTENT", "ESCALA_WORKBOOK_CONFLICT", "ESCALA_ABSENCE_CONFLICT"]);

/**
 * Importação parcial da planilha: as linhas com erro ficam de fora e o resto entra.
 * Cada passagem exclui as linhas que a anterior apontou. Erro sem linha própria, ou que
 * não nomeia nenhuma linha nova, continua bloqueando. A pessoa de uma linha excluída não muda no rascunho.
 */
export async function withPartialRows<T>(
  allowPartial: boolean | undefined,
  pass: (excluded: ReadonlySet<number>, ignored: WorkbookIssue[]) => Promise<T>,
): Promise<T> {
  if (!allowPartial) return pass(new Set(), []);
  const excluded = new Set<number>(),
    ignored = new Map<number, WorkbookIssue[]>();
  for (let attempt = 1; ; attempt++) {
    try {
      return await pass(excluded, [...ignored.values()].flat());
    } catch (error) {
      const fresh =
        error instanceof ScheduleWorkbookContentError && partialCodes.has(error.code) ? error.details.issues.filter(issue => !excluded.has(issue.line)) : [];
      if (!fresh.length || attempt >= MAX_PARTIAL_PASSES) throw error;
      for (const issue of fresh) {
        excluded.add(issue.line);
        ignored.set(issue.line, [...(ignored.get(issue.line) ?? []), issue]);
      }
    }
  }
}
