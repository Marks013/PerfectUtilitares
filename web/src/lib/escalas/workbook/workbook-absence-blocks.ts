import { EscalaError } from "../errors";
import { ScheduleWorkbookContentError, type WorkbookIssue } from "./schedule-workbook-errors";

export type WorkbookAbsenceBlock = { registration: string; date: string; cause: "RECORDED" | "LOCKED" | "ADMIN_ONLY" | "PUBLISHED" };

const fixes: Record<WorkbookAbsenceBlock["cause"], string> = {
  RECORDED: "O rascunho já tem um afastamento com outro motivo. Use o mesmo motivo ou retire o afastamento do rascunho.",
  LOCKED: "O dia está fixado na grade. Abra o dia e use “Retirar proteção deste dia”.",
  ADMIN_ONLY: "Só um administrador pode lançar afastamento sobre este dia.",
  PUBLISHED: "O dia já consta em um planejamento publicado. Reabra essa publicação para alterar.",
};
const label = (date: string) => date.split("-").reverse().join("/");

/** Uma frase por matrícula e causa, com todos os dias que impedem o lançamento. */
function describe(blocks: readonly WorkbookAbsenceBlock[]) {
  const groups = new Map<string, { registration: string; cause: WorkbookAbsenceBlock["cause"]; dates: Set<string> }>();
  for (const { registration, date, cause } of blocks) {
    const key = `${registration}\0${cause}`;
    const group = groups.get(key) ?? { registration, cause, dates: new Set<string>() };
    group.dates.add(date);
    groups.set(key, group);
  }
  return [...groups.values()].map(({ registration, cause, dates }) => {
    const sorted = [...dates].sort();
    const shown = sorted.slice(0, 5).map(label).join(", ");
    return {
      registration,
      dates: sorted,
      message: `Matrícula ${registration}, ${shown}${sorted.length > 5 ? ` e mais ${sorted.length - 5} dia(s)` : ""}: ${fixes[cause]}`,
    };
  });
}

export class WorkbookAbsenceBlockedError extends EscalaError {
  constructor(readonly blocks: readonly WorkbookAbsenceBlock[]) {
    super(
      409,
      "ESCALA_ABSENCE_CONFLICT",
      `${describe(blocks)
        .map(item => item.message)
        .join(" ")} Nenhum afastamento foi alterado.`,
    );
  }
}

/** Liga o impedimento às linhas do arquivo, para o usuário ver quem corrigir ou importar só as outras. */
export function workbookAbsenceRowError(error: unknown, rows: readonly { line: number; registration: string }[]): unknown {
  if (!(error instanceof WorkbookAbsenceBlockedError)) return error;
  const lines = new Map(rows.map(row => [row.registration, row.line]));
  const issues: WorkbookIssue[] = [];
  for (const { registration, dates, message } of describe(error.blocks)) {
    const line = lines.get(registration);
    if (line === undefined) return error;
    issues.push({ line, message, source: "DRAFT", checks: [{ source: "DRAFT", title: "Dia que impede o afastamento", message, dates }] });
  }
  const summary =
    issues.length === 1 ? `Linha ${issues[0].line}: ${issues[0].message}` : "O afastamento não pôde ser lançado em algumas linhas. Confira cada uma abaixo.";
  return new ScheduleWorkbookContentError(`${summary} Nenhum afastamento foi alterado.`, { issues }, error.code, error.status);
}
