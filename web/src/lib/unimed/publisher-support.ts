import type { ModelFields, Transaction } from "@/lib/db";
import { toDateOnly } from "@/lib/db-values";
import type { ParsedAddress, ParsedBeneficiary, ParsedInvoiceItem, ParsedUnimedSource } from "@/lib/unimed/importer";
import type { CoreImportSource } from "@/lib/unimed/publisher-maintenance";
import type { UnimedReconciliation } from "@/lib/unimed/reconcile";

type CoreParsedRow = ParsedBeneficiary | ParsedInvoiceItem | ParsedAddress;
type CoreParsedSource = ParsedUnimedSource<CoreParsedRow>;

export type PublishUnimedInput = {
  tenantId: string;
  userId?: string;
  moduleSessionId?: string;
  year: number;
  month: number;
  beneficiaries?: ParsedUnimedSource<ParsedBeneficiary>;
  invoiceItems?: ParsedUnimedSource<ParsedInvoiceItem>;
  addresses?: ParsedUnimedSource<ParsedAddress>;
};

export type PublishUnimedResult = {
  idempotent: boolean;
  ready: boolean;
  missingSources: CoreImportSource[];
  competencyId: string;
  batchId: string;
  summary: {
    beneficiaries: number;
    invoiceItems: number;
    addresses: number;
    branches: number;
    skippedRows: number;
    warnings: {
      unmatchedInvoiceItems: number;
      unmatchedDependents: number;
      ambiguousPlanCodes: number;
    };
    warningDetails?: UnimedReconciliation["warningDetails"];
    information: UnimedReconciliation["information"];
  };
};

export class UnimedPublishError extends Error {
  constructor(
    readonly code:
      | "IMPORT_REJECTED"
      | "IMPORT_IN_PROGRESS"
      | "INVALID_ACTOR"
      | "MISSING_BRANCH"
      | "DUPLICATE_BRANCH_CNPJ"
      | "COMPETENCY_OUTSIDE_RETENTION_WINDOW",
    message: string,
  ) {
    super(message);
    this.name = "UnimedPublishError";
  }
}

/** Valor de coluna `@db.Date`; uma data inválida interrompe a publicação, como antes. */
export function dateOnly(value: string) {
  return toDateOnly(new Date(`${value}T00:00:00.000Z`));
}

type SnapshotPayload = ModelFields["UnimedImportSnapshot"]["payload"];

export function sourceWarningCount<T>(source: ParsedUnimedSource<T>) {
  return source.diagnostics.filter(diagnostic => diagnostic.severity === "WARNING").length;
}

export function sourceSummary<T>(source: ParsedUnimedSource<T>) {
  return {
    rows: source.rows.length,
    rejected: source.rejectedCount,
    skipped: source.skippedCount,
    warnings: sourceWarningCount(source),
  };
}

export function hasAddressValue(address: ParsedBeneficiary["address"]) {
  return Object.values(address).some(Boolean);
}

export function snapshotPayload<T>(source: ParsedUnimedSource<T>) {
  return source as unknown as SnapshotPayload;
}

export function readSnapshot<T>(payload: SnapshotPayload): ParsedUnimedSource<T> {
  if (
    !payload ||
    typeof payload !== "object" ||
    Array.isArray(payload) ||
    !("rows" in payload) ||
    !Array.isArray(payload.rows) ||
    !("checksum" in payload) ||
    typeof payload.checksum !== "string"
  ) {
    throw new UnimedPublishError("IMPORT_REJECTED", "O snapshot normalizado da competência está inválido.");
  }
  return payload as unknown as ParsedUnimedSource<T>;
}

export function requireMapValue<K, V>(map: ReadonlyMap<K, V>, key: K): V {
  const value = map.get(key);
  if (value === undefined) {
    throw new UnimedPublishError("IMPORT_REJECTED", "A publicação encontrou dados internos inconsistentes.");
  }
  return value;
}

export function providedSources(input: PublishUnimedInput) {
  const sources: Array<{
    source: CoreImportSource;
    data: CoreParsedSource;
  }> = [];
  if (input.beneficiaries) {
    sources.push({ source: "BENEFICIARIES", data: input.beneficiaries });
  }
  if (input.invoiceItems) {
    sources.push({ source: "INVOICES", data: input.invoiceItems });
  }
  if (input.addresses) {
    sources.push({ source: "ADDRESSES", data: input.addresses });
  }
  return sources;
}

export function incompleteSummary(): PublishUnimedResult["summary"] {
  return {
    beneficiaries: 0,
    invoiceItems: 0,
    addresses: 0,
    branches: 0,
    skippedRows: 0,
    warnings: {
      unmatchedInvoiceItems: 0,
      unmatchedDependents: 0,
      ambiguousPlanCodes: 0,
    },
    information: {
      addressOnlyRows: 0,
      dependentsLinkedByRegistration: 0,
      dependentsLinkedFromPreviousCompetency: 0,
    },
  };
}

/**
 * Uma competência existente não é regravada: a escrita invalidaria a versão da
 * planilha sem mudar nada. Chame com o bloqueio de publicação da empresa.
 */
export async function findOrCreateCompetency(tx: Transaction, tenantId: string, year: number, month: number) {
  const competencies = tx.orm.public.UnimedCompetency.select("id");
  return (await competencies.first({ tenantId, year, month })) ?? competencies.create({ tenantId, year, month, status: "DRAFT" });
}

/** SQLSTATE ou código `RUNTIME.*`/`ORM.*` para o log, sem mensagem nem parâmetros. */
export function databaseErrorCode(error: unknown) {
  let current = error;
  for (let depth = 0; depth < 8 && typeof current === "object" && current !== null; depth += 1) {
    const { cause, code, sqlState } = current as { cause?: unknown; code?: unknown; sqlState?: unknown };
    if (typeof sqlState === "string") return sqlState;
    if (typeof code === "string" && /^(RUNTIME|ORM)\./.test(code)) return code;
    current = cause;
  }
  return undefined;
}
