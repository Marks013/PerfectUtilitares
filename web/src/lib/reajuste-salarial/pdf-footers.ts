const BORDER = "#d7dfdc";
const MUTED = "#64748b";

/** Rodapé dos relatórios de reajuste: aplicado depois de todas as páginas existirem. */
export function drawReportFooters(doc: PDFKit.PDFDocument, parserProfile: string) {
  const range = doc.bufferedPageRange();
  for (let pageIndex = range.start; pageIndex < range.start + range.count; pageIndex += 1) {
    doc.switchToPage(pageIndex);
    const left = doc.page.margins.left;
    const right = doc.page.width - doc.page.margins.right;
    const y = doc.page.height - doc.page.margins.bottom - 9;
    doc
      .moveTo(left, y - 4)
      .lineTo(right, y - 4)
      .strokeColor(BORDER)
      .stroke();
    doc.fillColor(MUTED).font("Helvetica").fontSize(6.5);
    doc.text("PerfectUtilitares", left, y, { width: 160, lineBreak: false });
    if (pageIndex === range.start) {
      doc.text("Documento confidencial — uso interno", left + 180, y, {
        width: right - left - 360,
        align: "center",
        lineBreak: false,
      });
    }
    doc.text(`Página ${pageIndex - range.start + 1} de ${range.count} | ${parserProfile}`, right - 210, y, {
      width: 210,
      align: "right",
      lineBreak: false,
    });
  }
}
