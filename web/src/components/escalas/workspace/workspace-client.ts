import { parseRetryAfterSeconds } from "@/lib/api/retry-after";
import { escalaCommandUrl } from "@/lib/escalas/workspace/command-url";
import { restOnlyClockContext } from "@/lib/escalas/rest/rest-only-clock-error";
import { workforceConflictContext } from "@/lib/escalas/workforce/workforce-conflict";
import type { EscalaWorkspace } from "@/lib/escalas/types";
import { EscalaRequestError, responseCode } from "./workspace-feedback-model";
import { responseMessage } from "./workspace-model";

export async function requestWorkspaceJson<T>(url: string, init?: RequestInit): Promise<T> {
  init?.signal?.throwIfAborted();
  const response = await fetch(url, { cache: "no-store", ...init });
  init?.signal?.throwIfAborted();
  if (response.status === 401) window.dispatchEvent(new Event("escalas:unlock-required"));
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    init?.signal?.throwIfAborted();
    throw new EscalaRequestError(
      "INVALID_RESPONSE",
      response.status,
      "O servidor não retornou uma resposta válida.",
      parseRetryAfterSeconds(response.headers.get("Retry-After")),
    );
  }
  init?.signal?.throwIfAborted();
  if (!response.ok) {
    const code = responseCode(body);
    const payload = body as { error?: { details?: { workforceConflict?: unknown; restOnlyClock?: unknown } } } | null;
    const detail = code === "ESCALA_WORKFORCE_DRAFT_CONFLICT" ? workforceConflictContext.safeParse(payload?.error?.details?.workforceConflict).data : undefined;
    const clock = code === "ESCALA_REST_ONLY_CLOCK_REQUIRED" ? restOnlyClockContext.safeParse(payload?.error?.details?.restOnlyClock).data : undefined;
    throw new EscalaRequestError(code, response.status, responseMessage(body), parseRetryAfterSeconds(response.headers.get("Retry-After")), detail, clock);
  }
  return body as T;
}

/** A second read can recover a body cut after HTTP 200; writes are never retried here. */
export async function loadWorkspaceSnapshot(id: string, signal: AbortSignal): Promise<EscalaWorkspace> {
  const load = () => requestWorkspaceJson<EscalaWorkspace>(`/api/escalas?id=${encodeURIComponent(id)}`, { signal });
  let result: EscalaWorkspace;
  try {
    result = await load();
  } catch (error) {
    signal.throwIfAborted();
    if (!(error instanceof EscalaRequestError && error.code === "INVALID_RESPONSE" && error.status === 200)) throw error;
    result = await load();
  }
  signal.throwIfAborted();
  if (result?.id !== id || !result.input || !Number.isSafeInteger(result.revision) || result.revision < 1) {
    throw new EscalaRequestError("INVALID_RESPONSE", 200, "A resposta não corresponde ao planejamento solicitado.");
  }
  return result;
}

export async function postWorkspaceCommand<T>(body: Record<string, unknown>, signal: AbortSignal, session: AbortSignal): Promise<T> {
  try {
    return await requestWorkspaceJson<T>(escalaCommandUrl(body.action), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      keepalive: body.action === "CANCEL_GENERATION",
      signal: AbortSignal.any([signal, session]),
    });
  } catch (cause) {
    if (body.action === "GENERATE" && cause instanceof EscalaRequestError && cause.status === 413) {
      throw new EscalaRequestError("SOLVER_INPUT_TOO_LARGE", 413, cause.message);
    }
    throw cause;
  }
}
