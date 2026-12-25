import PDFDocument from "pdfkit";
import {
  getGroupHeight,
  getGroupRowCapacity,
  getJornadaPdfDebugGroups as buildJornadaPdfDebugGroups,
  groupEntries,
  type JornadaPdfDebugGroup as JornadaPdfDebugGroupData,
  type JornadaPdfEntry,
} from "./pdf-history-data";
import { drawFooter } from "./pdf-footer";
import { drawGroup, drawHeader, drawSignature } from "./pdf-history-render";

export type { JornadaPdfEntry } from "./pdf-history-data";

const PAGE_TOP = 54;
const PAGE_BOTTOM = 742;
const MIN_ROWS_BEFORE_SPLIT = 5;

export type JornadaPdfDebugGroup = JornadaPdfDebugGroupData;

export function getJornadaPdfDebugGroups(entries: JornadaPdfEntry[]): JornadaPdfDebugGroup[] {
  return buildJornadaPdfDebugGroups(entries);
}

export function generateJornadaHistoryPdf(entries: JornadaPdfEntry[]) {
  return new Promise<Buffer>((resolve, reject) => {
    const doc = new PDFDocument({
      size: "A4",
      margin: 48,
      bufferPages: true,
      info: {
        Title: "Alteração de Jornada",
        Author: "PerfectUtilitares",
      },
    });
    const chunks: Buffer[] = [];

    doc.on("data", (chunk: Buffer) => chunks.push(chunk));
    doc.on("error", reject);
    doc.on("end", () => resolve(Buffer.concat(chunks)));

    const groups = groupEntries(entries);
    drawHeader(doc, groups, entries.length);

    let y = 204;
    const rowsPerPage = getGroupRowCapacity(PAGE_BOTTOM - PAGE_TOP);
    groups.forEach((group, index) => {
      let start = 0;
      while (start < group.people.length) {
        const remaining = group.people.length - start;
        const capacity = getGroupRowCapacity(PAGE_BOTTOM - y);
        // A group that fits on a page stays whole; only a larger one is split.
        const needed = remaining > rowsPerPage ? MIN_ROWS_BEFORE_SPLIT : remaining;
        if (capacity < needed) {
          doc.addPage();
          y = PAGE_TOP;
          continue;
        }

        const rows = Math.min(remaining, capacity);
        drawGroup(doc, group, index, y, start, rows);
        y += getGroupHeight(rows) + 9;
        start += rows;
      }
    });

    if (y > 690) {
      doc.addPage();
      y = 120;
    } else {
      y += 42;
    }

    drawSignature(doc, y);
    drawFooter(doc);

    doc.end();
  });
}
