import {
  prepareXlsxArchive,
  validateXlsxArchive,
  XlsxSecurityError,
} from "@/lib/spreadsheets/xlsx-security";

export class UnimedXlsxSecurityError extends Error {
  readonly code = "UNIMED_XLSX_UNSAFE";

  constructor(reason: string) {
    super(
      `A planilha XLSX foi recusada por segurança: ${reason}. Exporte novamente como XLSX e tente outra vez; a base anterior foi preservada.`,
    );
    this.name = "UnimedXlsxSecurityError";
  }
}

function guarded<T>(read: () => T) {
  try {
    return read();
  } catch (error) {
    if (error instanceof XlsxSecurityError) {
      throw new UnimedXlsxSecurityError(error.reason);
    }
    throw error;
  }
}

export function validateUnimedXlsxArchive(bytes: Buffer) {
  return guarded(() => validateXlsxArchive(bytes));
}

/** Conteúdo conferido item a item; é este arquivo que o leitor de planilha deve receber. */
export function prepareUnimedXlsxArchive(bytes: Buffer) {
  return guarded(() => prepareXlsxArchive(bytes));
}
