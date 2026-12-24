import { parse } from "csv-parse/sync";
import { EscalaError } from "../errors";
import { FPRE113_MAX_TEXT_LENGTH } from "./payroll-reference-contracts";
import type { PayrollReferenceSupplement } from "./payroll-reference-contracts";

const MAX_ROWS = 5_000;
const headerValue = (value: string) =>
  value
    .trim()
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase()
    .replace(/\s+/gu, " ");
const invalidFormat = () =>
  new EscalaError(422, "TURNO_FPRE113_FORMAT", "Confira o FPRE113 em CSV ou TXT. Use um cabeçalho com código e horários ou com as colunas de entrada e saída.");

/** Read only explicit clock columns. A description is accepted if it contains solely the clock marks. */
export function readFpre113(text: string): PayrollReferenceSupplement[] {
  if (text.length > FPRE113_MAX_TEXT_LENGTH || /\p{Cc}/u.test(text.replace(/[\t\r\n]/gu, ""))) {
    throw invalidFormat();
  }
  let parsed: string[][];
  try {
    parsed = parse(text, { bom: true, delimiter: [";", ",", "\t"], relax_column_count: true, skip_empty_lines: true, trim: true, max_record_size: 512 });
  } catch {
    throw invalidFormat();
  }
  const rows = parsed.filter(row => row.some(Boolean));
  if (rows[0]?.length === 1 && headerValue(rows[0][0]) === "fpre113") rows.shift();
  const header = rows.shift()?.map(headerValue);
  if (!header?.length || !["codigo", "horario", "codigo da jornada"].includes(header[0]) || !rows.length || rows.length > MAX_ROWS) throw invalidFormat();

  const hasCombined = header.length === 2 && ["horarios", "descricao", "jornada", "nome da jornada"].includes(header[1]);
  const clockHeader = header.slice(header.length === 6 ? 2 : 1);
  const hasMarks =
    (header.length === 5 || (header.length === 6 && ["descricao", "nome da jornada"].includes(header[1]))) &&
    (clockHeader.join("|") === "entrada 1|saida 1|entrada 2|saida 2" || clockHeader.join("|") === "entrada|saida|entrada|saida");
  if (!hasCombined && !hasMarks) throw invalidFormat();

  return rows.map((row, index) => {
    if (row.length !== header.length)
      throw new EscalaError(
        422,
        "TURNO_FPRE113_FORMAT",
        `A linha de dados ${index + 1} tem número de colunas diferente do cabeçalho. Confira essa linha no FPRE113 e exporte de novo.`,
      );
    if (hasCombined) return { code: row[0], markings: row[1] };
    const marks = row.slice(row.length === 6 ? 2 : 1);
    // Keep partial pairs invalid instead of silently shifting the following field.
    const printable = marks[2] || marks[3] ? marks.map(value => value || "?") : marks.slice(0, 2);
    return { code: row[0], markings: printable.join(" ") };
  });
}
