import { parseBeneficiaryCsvFiles, parseInvoiceCsvFiles, type UnimedImportFile } from "@/lib/unimed/importer";

type Input = { beneficiaryFiles: UnimedImportFile[]; invoiceFiles: UnimedImportFile[] };

/** A cópia entre threads entrega Uint8Array; o importador trabalha com Buffer. */
const toFile = ({ name, bytes }: UnimedImportFile) => ({ name, bytes: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength) });

export function unimedCsvTask({ beneficiaryFiles, invoiceFiles }: Input) {
  return {
    beneficiaries: beneficiaryFiles.length ? parseBeneficiaryCsvFiles(beneficiaryFiles.map(toFile)) : undefined,
    invoiceItems: invoiceFiles.length ? parseInvoiceCsvFiles(invoiceFiles.map(toFile)) : undefined,
  };
}
