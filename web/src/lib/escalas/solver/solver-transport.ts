import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { z } from "zod";
import { EscalaSolverError } from "./solver-errors";
import { logSolverRejection } from "./solver-diagnostics";
import { workerRestPolicy } from "../rest/rest-configuration";
import { storeClosingMinutes } from "../hours/store-hours";
import type { CoverageServiceProtection } from "../staffing/coverage-protection";
import type { CoverageComparisonBounds } from "../generation/roster-quality";
import type { EscalaAssignment, EscalaInput } from "../types";
import { trainingCoverageExclusions } from "../training/training-coverage";

type SolverOperation = { operationId: string; cancelToken: string };
/** Initial proposals are private hints, never a replacement for the saved assignments. */
export type SolverOptions = Partial<SolverOperation> & { signal?: AbortSignal; initialAssignments?: EscalaAssignment[] };
const terminal = z.enum(["CANCELLED", "CANCEL_REQUESTED", "COMPLETED", "FAILED", "TIMED_OUT"]);
// Match the bounded private service, including server-added published continuity.
const maxSolverRequestBytes = 8 * 1024 * 1024;

function secret(): string {
  const path = process.env.ESCALAS_SOLVER_SECRET_FILE || "/run/secrets/escalas_solver_secret";
  let descriptor: number | undefined;
  try {
    // This protected file is mounted at runtime, not a project asset to bundle.
    descriptor = openSync(/* turbopackIgnore: true */ path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = fstatSync(descriptor);
    if (!info.isFile() || (info.mode & 0o077) !== 0 || info.size < 43 || info.size > 129) throw new Error("Invalid secret file");
    const value = readFileSync(/* turbopackIgnore: true */ descriptor, "utf8").trim();
    if (!/^[A-Za-z0-9_-]{43,128}$/.test(value)) throw new Error("Invalid secret");
    return value;
  } catch {
    throw new EscalaSolverError("SOLVER_AUTH_FAILED");
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}

/** Domain-separated authentication for ephemeral complete-proposal receipts, never solver capabilities. */
export function candidateReferenceSignature(payload: string): string {
  return createHmac("sha256", secret()).update("escalas-candidate-v1\0").update(payload).digest("hex");
}

/** Capability is derived only on the server; never stored in browser or operation rows. */
export function solverCapability(operationId: string, ownerKey: string): string {
  return createHmac("sha256", secret()).update(`escalas-solve\0${operationId}\0${ownerKey}`).digest("hex");
}

function endpoint(path: "/solve" | "/cancel"): URL {
  const base = process.env.ESCALAS_SOLVER_URL;
  if (!base) throw new EscalaSolverError("SOLVER_UNAVAILABLE");
  try {
    const url = new URL(path, base);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) throw new Error("Invalid URL");
    return url;
  } catch {
    throw new EscalaSolverError("SOLVER_UNAVAILABLE");
  }
}

async function boundedJson(response: Response, limit: number): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) {
    logSolverRejection("transport-body", "BODY_MISSING");
    throw new EscalaSolverError("SOLVER_INVALID_RESPONSE");
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        logSolverRejection("transport-body", "BODY_LIMIT", { actual: size, expected: limit });
        await reader.cancel();
        throw new EscalaSolverError("SOLVER_INVALID_RESPONSE");
      }
      chunks.push(value);
    }
    try {
      return JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      logSolverRejection("transport-json", "JSON_INVALID");
      throw new EscalaSolverError("SOLVER_INVALID_RESPONSE");
    }
  } catch (error) {
    if (!(error instanceof EscalaSolverError)) logSolverRejection("transport-body", "BODY_READ");
    throw error;
  } finally {
    reader.releaseLock();
  }
}

export async function cancelSolverOperation(operation: SolverOperation) {
  let response: Response;
  try {
    response = await fetch(endpoint("/cancel"), {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${secret()}` },
      body: JSON.stringify({ requestId: operation.operationId, cancelToken: operation.cancelToken }),
      signal: AbortSignal.timeout(3500),
      cache: "no-store",
    });
  } catch (error) {
    if (error instanceof EscalaSolverError) throw error;
    throw new EscalaSolverError("SOLVER_UNAVAILABLE");
  }
  if ([401, 403].includes(response.status)) throw new EscalaSolverError("SOLVER_AUTH_FAILED");
  if (!response.ok) throw new EscalaSolverError("SOLVER_UNAVAILABLE");
  try {
    const parsed = z.object({ state: terminal }).safeParse(await boundedJson(response, 2048));
    if (!parsed.success) throw new EscalaSolverError("SOLVER_INVALID_RESPONSE");
    return parsed.data.state;
  } catch (error) {
    if (error instanceof EscalaSolverError) throw error;
    throw new EscalaSolverError("SOLVER_UNAVAILABLE");
  }
}

function scopedHistory(entries: EscalaAssignment[]) {
  // The containing employee already provides identity. Keep dates, shifts,
  // absences and locks unchanged; never compact the flat assignment list.
  return entries.map(({ employeeId: _employeeId, ...entry }) => entry);
}

export async function requestSolver(
  input: EscalaInput,
  options: SolverOptions & {
    coverageComparison?: CoverageComparisonBounds;
    coverageServiceProtection?: CoverageServiceProtection;
    repairDecemberPresence?: boolean;
  } = {},
) {
  if (options.signal?.aborted) throw new EscalaSolverError("SOLVER_CANCELLED");
  const { trainingTransfers: _privateTransfers, ...wireInput } = input;
  const workerIds = new Set(input.employees.filter(person => person.planningEnabled !== false).map(person => person.id));
  const training = trainingCoverageExclusions(input).filter(({ employeeId }) => workerIds.has(employeeId));
  const body = JSON.stringify({
    input: {
      ...wireInput,
      policy: workerRestPolicy(input),
      storeClosingMinutes: storeClosingMinutes(input),
      employees: input.employees.map(person => ({
        ...person,
        history: scopedHistory(person.history),
        ...(person.planningHistory ? { planningHistory: scopedHistory(person.planningHistory) } : {}),
        ...(person.planningFuture ? { planningFuture: scopedHistory(person.planningFuture) } : {}),
      })),
      ...(options.initialAssignments ? { _initialAssignments: options.initialAssignments } : {}),
      ...(options.coverageComparison ? { _coverageComparison: options.coverageComparison } : {}),
      ...(options.coverageServiceProtection ? { _coverageServiceProtection: options.coverageServiceProtection } : {}),
      ...(training.length ? { _trainingCoverageExclusions: training } : {}),
      // The Python worker retains this private wire marker for compatibility; it is not a pair limit.
      ...(options.repairDecemberPresence ? { _restPairTarget: 20 } : {}),
    },
  });
  if (Buffer.byteLength(body, "utf8") > maxSolverRequestBytes) throw new EscalaSolverError("SOLVER_INPUT_TOO_LARGE");
  const operation = { operationId: options.operationId || randomUUID(), cancelToken: options.cancelToken || randomBytes(32).toString("hex") };
  const timeout = AbortSignal.timeout(options.repairDecemberPresence ? 32_000 : 20_000);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  let response: Response;
  try {
    response = await fetch(endpoint("/solve"), {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${secret()}`,
        "X-Request-ID": operation.operationId,
        "X-Cancel-Token": operation.cancelToken,
      },
      body,
      signal,
      cache: "no-store",
    });
    if (response.ok) {
      const result = await boundedJson(response, 8 * 1024 * 1024);
      if (signal.aborted) throw signal.reason;
      return result;
    }
  } catch (error) {
    if (error instanceof EscalaSolverError) throw error;
    if (signal.aborted) {
      // Cancellation has its own transport; it must not inherit the aborted signal.
      await cancelSolverOperation(operation).catch(() => undefined);
      throw new EscalaSolverError(options.signal?.aborted ? "SOLVER_CANCELLED" : "SOLVER_TIMED_OUT");
    }
    throw new EscalaSolverError("SOLVER_UNAVAILABLE");
  }
  if (!response.ok) logSolverRejection("transport-http", "HTTP_REJECTED", { httpStatus: response.status });
  if ([401, 403].includes(response.status)) throw new EscalaSolverError("SOLVER_AUTH_FAILED");
  if (response.status === 400 || response.status === 422) throw new EscalaSolverError("SOLVER_INVALID_INPUT");
  if (response.status === 500) throw new EscalaSolverError("SOLVER_INTERNAL_ERROR");
  if (response.status === 429) throw new EscalaSolverError("SOLVER_BUSY");
  if (response.status === 413) throw new EscalaSolverError("SOLVER_INPUT_TOO_LARGE");
  if (response.status === 504) throw new EscalaSolverError("SOLVER_TIMED_OUT");
  if (response.status === 409) {
    const body = await response.json().catch(() => null);
    if (body?.error === "SOLVER_CANCELLED") throw new EscalaSolverError("SOLVER_CANCELLED");
  }
  if (!response.ok) throw new EscalaSolverError("SOLVER_UNAVAILABLE");
  if (options.signal?.aborted) throw new EscalaSolverError("SOLVER_CANCELLED");
  throw new EscalaSolverError("SOLVER_INVALID_RESPONSE");
}
