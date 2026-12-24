import { constants } from "node:fs";
import { open, readlink, realpath } from "node:fs/promises";
import path from "node:path";
import { getPdfStorageRoot, PdfStorageError, resolveInsideStorage } from "./storage-core";

function refuse(): never {
  throw new PdfStorageError("UPLOAD_FAILED", "Não foi possível ler o arquivo armazenado.");
}

/**
 * Opens a stored file without following any link. The pdf-processor writes into
 * this volume while opening hostile files, and a link there could point at
 * anything the reading process is allowed to open.
 */
export async function openStoredPdfFile(storageKey: string) {
  const target = resolveInsideStorage(storageKey);
  const expected = path.join(await realpath(getPdfStorageRoot()), path.relative(getPdfStorageRoot(), target));
  if ((await realpath(target)) !== expected) refuse();
  // NONBLOCK: a named pipe planted in place of the file must not hang the reader.
  const handle = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    // Checked again on the open descriptor, so a folder swapped in between is caught.
    if (process.platform === "linux" && (await readlink(`/proc/self/fd/${handle.fd}`)) !== expected) refuse();
    if (!(await handle.stat()).isFile()) refuse();
    return handle;
  } catch (error) {
    await handle.close().catch(() => undefined);
    throw error;
  }
}
