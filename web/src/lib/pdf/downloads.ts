import path from "node:path";
import { uniqueZipEntryName } from "@/lib/zip-entry-name";

export function createAttachmentHeader(fileName: string) {
  const safeName = path
    .basename(fileName)
    .replace(/[^\x20-\x7e]/g, "_")
    .replace(/["\\]/g, "_");
  return `attachment; filename="${safeName || "documento.pdf"}"; filename*=UTF-8''${encodeURIComponent(fileName)}`;
}

export function uniqueDownloadName(
  fileName: string,
  usedNames: Set<string>,
) {
  return uniqueZipEntryName(path.win32.basename(fileName) || "documento.pdf", usedNames);
}
