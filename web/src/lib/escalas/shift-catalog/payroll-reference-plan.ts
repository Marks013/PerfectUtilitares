import type { TurnoClockMarks } from "./contracts";
import { isValidatorIntegrationCode, readTurnoClockMarks } from "./domain";
import type { PayrollReferencePreview, PayrollReferenceRow, PayrollReferenceSupplement } from "./payroll-reference-contracts";

function readPayrollReferenceMarks(value: string): TurnoClockMarks | null {
  // The payroll list writes some early hours with one digit ("7:00 09:00" in code 0528).
  const normalized = value
    .trim()
    .replace(/\s+/g, " ")
    .replace(/(^| )(\d):(\d{2})(?= |$)/g, "$10$2:$3");
  return readTurnoClockMarks(normalized.split(" ").length === 2 ? `${normalized} 00:00 00:00` : normalized);
}

type Candidate = { code: string; markings: string; source: PayrollReferenceRow["source"] };
type Rejection = PayrollReferencePreview["rejected"][number];
type Decision = Pick<PayrollReferencePreview, "additions" | "existing" | "rejected">;

export function planPayrollReferences(
  candidates: readonly Candidate[],
  existing: readonly PayrollReferenceRow[],
  ownedMarkings: ReadonlySet<string>,
): Decision {
  const byCode = new Map<number, Set<string>>();
  const byMarks = new Map<string, Set<number>>();
  const addIdentity = (code: number, markings: string) => {
    const clocks = byCode.get(code) ?? new Set();
    clocks.add(markings);
    byCode.set(code, clocks);
    const codes = byMarks.get(markings) ?? new Set();
    codes.add(code);
    byMarks.set(markings, codes);
  };
  for (const row of existing) addIdentity(row.code, row.markings);
  const rejected: Rejection[] = [];
  const valid = new Map<string, PayrollReferenceRow>();
  for (const raw of candidates) {
    const code = Number(raw.code);
    const marks = readPayrollReferenceMarks(raw.markings);
    if (!/^\d{1,4}$/.test(raw.code) || !isValidatorIntegrationCode(code) || !marks) {
      rejected.push({ code: raw.code.slice(0, 64), markings: raw.markings.slice(0, 64), reason: marks ? "INVALID_CODE" : "INVALID_CLOCK" });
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
    if (!current || (raw.source !== "ADMIN_CONFIRMED" && current.source === "ADMIN_CONFIRMED")) {
      valid.set(identity, { code, markings, source: raw.source, linkOnly: ownedMarkings.has(markings) && raw.source !== "ADMIN_CONFIRMED" });
    }
  }
  const additions: PayrollReferenceRow[] = [];
  const saved = new Set(existing.map(row => row.code));
  for (const row of valid.values()) {
    const reason =
      (byCode.get(row.code)?.size ?? 0) > 1
        ? "CODE_CONFLICT"
        : (byMarks.get(row.markings)?.size ?? 0) > 1
          ? "CLOCK_CONFLICT"
          : ownedMarkings.has(row.markings) && !row.linkOnly
            ? "ESCALAS_CLOCK_EXISTS"
            : undefined;
    if (reason) rejected.push({ code: String(row.code).padStart(4, "0"), markings: row.markings, reason });
    else if (!saved.has(row.code)) additions.push(row);
  }
  additions.sort((a, b) => a.code - b.code);
  rejected.sort((a, b) => a.code.localeCompare(b.code) || a.markings.localeCompare(b.markings) || a.reason.localeCompare(b.reason));
  const uniqueRejected = [...new Map(rejected.map(row => [JSON.stringify(row), row])).values()];
  return { additions, existing: existing.length, rejected: uniqueRejected };
}

/** Entries already owned by Escalas can confirm an exact external code. They never enter the legacy registry. */
export function planFpre113References(
  candidates: readonly PayrollReferenceSupplement[],
  existing: readonly PayrollReferenceRow[],
  escalaClocks: ReadonlyMap<number, string>,
): Decision & { confirmedEscalaCodes: number[] } {
  const result = planPayrollReferences(
    candidates.filter(row => !(Number(row.code) >= 1500)).map(row => ({ ...row, source: "FPRE113" })),
    existing,
    new Set(escalaClocks.values()),
  );
  const confirmations = new Set<number>();
  const conflicted = new Set<number>();
  const rejected = new Map(result.rejected.map(row => [JSON.stringify(row), row]));
  for (const row of candidates) {
    const code = Number(row.code);
    if (!(code >= 1500)) continue;
    const markings = readPayrollReferenceMarks(row.markings)?.join(" ");
    const known = escalaClocks.get(code);
    if (markings && /^[0-9]{1,10}$/.test(row.code) && Number.isInteger(code) && known === markings) {
      confirmations.add(code);
      continue;
    }
    conflicted.add(code);
    const reason = !markings
      ? "INVALID_CLOCK"
      : !/^[0-9]{1,10}$/.test(row.code) || code > 2_147_483_647 || !Number.isInteger(code)
        ? "INVALID_CODE"
        : known === undefined
          ? "ESCALAS_CODE_UNKNOWN"
          : "CODE_CONFLICT";
    const issue = { code: row.code.slice(0, 64), markings: row.markings.slice(0, 64), reason } as const;
    rejected.set(JSON.stringify(issue), issue);
  }
  return {
    ...result,
    rejected: [...rejected.values()].sort((a, b) => a.code.localeCompare(b.code) || a.markings.localeCompare(b.markings)),
    confirmedEscalaCodes: [...confirmations].filter(code => !conflicted.has(code)).sort((a, b) => a - b),
  };
}
