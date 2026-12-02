import { PDFArray, PDFDict, type PDFDocument, PDFName } from "pdf-lib";

const byteRange = PDFName.of("ByteRange");
const contents = PDFName.of("Contents");

/** Detect byte-bound signatures and timestamps, without claiming they are valid. */
export function hasPdfDigitalSignature(document: PDFDocument) {
  // A signature value may be an indirect object or a direct dictionary inside
  // a field or document-permissions dictionary. Streams are deliberately opaque.
  for (const [, object] of document.context.enumerateIndirectObjects()) {
    const pending = [object];
    while (pending.length > 0) {
      const value = pending.pop();
      if (value instanceof PDFDict) {
        // /Type is optional for a signature, and an empty signature field has
        // neither /ByteRange nor /Contents. Do not mistake it for a signature.
        const range = value.get(byteRange);
        if (range instanceof PDFArray && range.size() >= 4 && value.has(contents)) {
          return true;
        }
        for (const [, entry] of value.entries()) pending.push(entry);
      } else if (value instanceof PDFArray) {
        for (let index = 0; index < value.size(); index += 1) pending.push(value.get(index));
      }
    }
  }
  return false;
}
