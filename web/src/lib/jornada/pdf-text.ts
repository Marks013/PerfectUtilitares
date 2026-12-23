/**
 * PDFKit wraps every text that has a width, even with lineBreak:false, and only
 * cuts it when a height is given. These helpers keep a cell inside its space.
 */
export function clampedTextHeight(
  doc: PDFKit.PDFDocument,
  text: string,
  width: number,
  maxLines: number,
) {
  const limit = doc.currentLineHeight(true) * maxLines;
  return Math.min(doc.heightOfString(text || "-", { width }), limit);
}

export function drawClampedText(
  doc: PDFKit.PDFDocument,
  text: string,
  x: number,
  y: number,
  options: PDFKit.Mixins.TextOptions & { width: number },
  maxLines = 1,
) {
  const value = text || "-";
  const limit = doc.currentLineHeight(true) * maxLines + 0.5;
  // Height and ellipsis only when something is left out: PDFKit also marks a
  // last line that fits when they are always present.
  const cut = doc.heightOfString(value, { width: options.width }) > limit;
  doc.text(value, x, y, cut ? { ...options, height: limit, ellipsis: true } : options);
}
