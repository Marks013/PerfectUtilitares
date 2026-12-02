export class PdfOfficeError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    details?: string,
  ) {
    super(message, {
      cause: details ? new Error(details.slice(0, 8_000)) : undefined,
    });
    this.name = "PdfOfficeError";
  }
}
