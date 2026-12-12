import { PDFName, PDFNumber, type PDFPage } from "pdf-lib";

export const USER_UNIT = PDFName.of("UserUnit");

export function pageUserUnit(page: PDFPage) {
  return page.node.lookupMaybe(USER_UNIT, PDFNumber)?.asNumber() ?? 1;
}
