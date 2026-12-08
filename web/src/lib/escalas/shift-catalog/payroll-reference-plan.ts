import type { TurnoClockMarks } from "./contracts";
import { isValidatorIntegrationCode, readTurnoClockMarks } from "./domain";
import type { PayrollReferencePreview, PayrollReferenceRow } from "./payroll-reference-contracts";

function readPayrollReferenceMarks(value: string): TurnoClockMarks | null {
  const normalized = value.trim().replace(/\s+/g, " ");
  return readTurnoClockMarks(normalized.split(" ").length === 2 ? normalized + " 00:00 00:00" : normalized);
}

type Candidate = { code: string; markings: string; source: PayrollReferenceRow["source"] };
type Rejection = PayrollReferencePreview["rejected"][number];
type Decision = Pick<PayrollReferencePreview, "additions" | "existing" | "rejected">;

export function planPayrollReferences(candidates: readonly Candidate[], existing: readonly PayrollReferenceRow[],
  ownedMarkings: ReadonlySet<string>): Decision {
  const byCode = new Map<number, Set<string>>();
  const byMarks = new Map<string, Set<number>>();
  const addIdentity = (code: number, markings: string) => {
    const clocks = byCode.get(code) ?? new Set();
    clocks.add(markings); byCode.set(code, clocks);
    const codes = byMarks.get(markings) ?? new Set();
    codes.add(code); byMarks.set(markings, codes);
  };
  for (const row of existing) addIdentity(row.code, row.markings);
  const rejected: Rejection[] = [];
  const valid = new Map<string, PayrollReferenceRow>();
  for (const raw of candidates) {
    const code = Number(raw.code);
    const marks = readPayrollReferenceMarks(raw.markings);
    if (!/^\d{1,4}$/.test(raw.code) || !isValidatorIntegrationCode(code) || !marks) {
      rejected.push({ code: raw.code.slice(0, 64), markings: raw.markings.slice(0, 64),
        reason: marks ? "INVALID_CODE" : "INVALID_CLOCK" });
      // Do not admit a different geometry for a code whose source entry is malformed.
      if (/^\d{1,4}$/.test(raw.code) && isValidatorIntegrationCode(code)) addIdentity(code, "");
      // An ambiguous geometry must also remain visible when its source code is malformed.
      if (marks && (!/^\d{1,4}$/.test(raw.code) || !isValidatorIntegrationCode(code))) addIdentity(0, marks.join(" "));
      continue;
    }
    const markings = marks.join(" ");
    addIdentity(code, markings);
    const identity = `${code}:${markings}`;
    const current = valid.get(identity);
    if (!current || raw.source === "VALIDATOR_COPY" && current.source !== raw.source) {
      valid.set(identity, { code, markings, source: raw.source, linkOnly: ownedMarkings.has(markings) && raw.source === "VALIDATOR_COPY" });
    }
  }
  const additions: PayrollReferenceRow[] = [];
  const saved = new Set(existing.map(row => row.code));
  for (const row of valid.values()) {
    const reason = (byCode.get(row.code)?.size ?? 0) > 1 ? "CODE_CONFLICT"
      : (byMarks.get(row.markings)?.size ?? 0) > 1 ? "CLOCK_CONFLICT"
      : ownedMarkings.has(row.markings) && !row.linkOnly ? "ESCALAS_CLOCK_EXISTS" : undefined;
    if (reason) rejected.push({ code: String(row.code).padStart(4, "0"), markings: row.markings, reason });
    else if (!saved.has(row.code)) additions.push(row);
  }
  additions.sort((a, b) => a.code - b.code);
  rejected.sort((a, b) => a.code.localeCompare(b.code) || a.markings.localeCompare(b.markings) || a.reason.localeCompare(b.reason));
  const uniqueRejected = [...new Map(rejected.map(row => [JSON.stringify(row), row])).values()];
  return { additions, existing: existing.length, rejected: uniqueRejected };
}
