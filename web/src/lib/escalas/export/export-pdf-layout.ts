import type { PDFFont } from "pdf-lib";
import { EXCLUDED_HOURS_LABEL } from "./export-labels";
import { compareSectors } from "../presentation/order";

export function safePdfText(text: string, font: PDFFont) {
  return [...text.replace(/[\r\n\t]+/g, " ")]
    .map(character => {
      try {
        font.encodeText(character);
        return character;
      } catch {
        return "?";
      }
    })
    .join("");
}

/** Wrap, including long tokens, rather than discarding names or schedule details. */
export function wrapText(text: string, width: number, font: PDFFont, size: number): string[] {
  const result: string[] = [];
  let current = "";
  for (const word of safePdfText(text, font).split(/\s+/).filter(Boolean)) {
    if (current && font.widthOfTextAtSize(`${current} ${word}`, size) > width) {
      result.push(current);
      current = "";
    }
    let remainder = word;
    while (font.widthOfTextAtSize(remainder, size) > width) {
      let count = 1;
      while (count < remainder.length && font.widthOfTextAtSize(remainder.slice(0, count + 1), size) <= width) count++;
      result.push(remainder.slice(0, count));
      remainder = remainder.slice(count);
    }
    current = current ? `${current} ${remainder}` : remainder;
  }
  if (current || !result.length) result.push(current);
  return result;
}

export type PdfRosterGroup = { employee: { sector: string }; baseReferenceOnly: boolean };

export function orderPdfRosterGroups<T extends PdfRosterGroup>(rows: readonly T[]): T[] {
  return [...rows].sort(
    (left, right) => compareSectors(left.employee.sector, right.employee.sector) || Number(left.baseReferenceOnly) - Number(right.baseReferenceOnly),
  );
}

export function pdfRosterGroupTitle({ employee, baseReferenceOnly }: PdfRosterGroup) {
  const sector = employee.sector || "Setor não informado";
  return baseReferenceOnly ? `${sector} · ${EXCLUDED_HOURS_LABEL} (somente consulta)` : sector;
}

export function samePdfRosterGroup(previous: PdfRosterGroup | undefined, row: PdfRosterGroup) {
  return previous?.employee.sector === row.employee.sector && previous.baseReferenceOnly === row.baseReferenceOnly;
}
