import { EscalaError } from "../errors";

type CsvImportIssue = { line: number; message: string; branchCode?: string };

export class CsvImportDiagnosticsError extends EscalaError {
  readonly issues: CsvImportIssue[];

  constructor(code: string, message: string, issues: readonly CsvImportIssue[]) {
    super(422, code, message);
    this.issues = [
      ...new Map(
        issues.map(({ line, message: issue, branchCode }) => [JSON.stringify([line, issue, branchCode]), { line, message: issue, branchCode }]),
      ).values(),
    ];
  }
}
