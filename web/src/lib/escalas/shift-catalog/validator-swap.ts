import type { Prisma } from "@/generated/prisma/client";
import { EscalaError } from "../errors";
import type { EscalaInput, EscalaManualShiftOverride } from "../types";
import type { TurnoClockMarks } from "./contracts";
import { isValidatorIntegrationCode, markingKey } from "./domain";
import { getValidatorTurnoClock } from "./validator-registered-clocks";

export type ValidatorShiftIntent = { employeeId: string; code: number; markings: TurnoClockMarks };

// Gate new selections only; compatible return must keep saved choices and verified monthly continuity readable.
export function validatorShiftWritesEnabled() {
  return process.env.ESCALAS_VALIDATOR_SHIFT_WRITES === "1";
}

export function requireValidatorShiftWrites() {
  if (!validatorShiftWritesEnabled()) {
    throw new EscalaError(409, "TURNO_VALIDATOR_SWAP_DISABLED",
      "A troca para um horário do Validador ainda não está liberada. O horário atual foi preservado.");
  }
}

export function savedValidatorShiftCovers(previous: readonly EscalaManualShiftOverride[] | undefined, choice: EscalaManualShiftOverride) {
  return previous?.some(old => old.catalogCode === choice.catalogCode && old.shiftId === choice.shiftId
    && markingKey(old.markings) === markingKey(choice.markings) && old.effectiveFrom <= choice.effectiveFrom
    && old.effectiveUntil >= choice.effectiveUntil && (!choice.continues || old.continues)) ?? false;
}

/** New Validator bindings must come from a reviewed swap, not a raw draft payload. */
export function assertValidatorShiftIntent(previous: EscalaInput | undefined, next: EscalaInput, intent?: ValidatorShiftIntent) {
  const known = new Map(previous?.employees.map(person => [person.id, person.manualShiftOverrides ?? []]));
  for (const person of next.employees) for (const choice of person.manualShiftOverrides ?? []) {
    const code = choice.catalogCode;
    if (code === null || !isValidatorIntegrationCode(code)) continue;
    const key = markingKey(choice.markings);
    if (intent?.employeeId === person.id && intent.code === code && markingKey(intent.markings) === key) {
      requireValidatorShiftWrites();
      continue;
    }
    if (savedValidatorShiftCovers(known.get(person.id), choice)) continue;
    throw new EscalaError(403, "TURNO_VALIDATOR_INTENT_REQUIRED", "Use Alterar horário para conferir as novas atribuições do Validador antes de salvar.");
  }
}

export async function lockValidatorShiftRegistry(tx: Prisma.TransactionClient) {
  // The Validator does not have a uniqueness constraint on its textual code.
  // Freeze its writers until the checked marks and draft are saved together.
  try { await tx.$executeRaw`LOCK TABLE "CodigoJornada" IN SHARE MODE NOWAIT`; }
  catch (error) {
    const reason = error as { code?: unknown; meta?: { code?: unknown } } | null;
    if (reason?.code === "55P03" || reason?.meta?.code === "55P03") {
      throw new EscalaError(409, "TURNO_VALIDATOR_BUSY", "Há uma atualização em andamento no Validador. Faça uma nova conferência.");
    }
    throw error;
  }
}

export async function verifyValidatorShiftIntent(tx: Prisma.TransactionClient, intent: ValidatorShiftIntent) {
  await lockValidatorShiftRegistry(tx);
  const entry = await getValidatorTurnoClock(intent.code, tx);
  if (!entry || markingKey(entry.markings) !== markingKey(intent.markings)) {
    throw new EscalaError(409, "TURNO_VALIDATOR_CHANGED", "O código ou as marcações do Validador mudaram. Faça uma nova conferência.");
  }
}
