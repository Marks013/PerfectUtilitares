import { isConnectionTimeout, isTransactionTimeout, isUniqueViolation, isWriteConflict } from "@/lib/db-errors";
import { messageWithGuidance } from "@/lib/escalas/error-guidance";
import { NextResponse } from "next/server";
import { jsonError } from "@/lib/api/security";
import { EscalaError } from "@/lib/escalas/access/access";
import { EscalaSolverError } from "@/lib/escalas/solver/solver-client";

export function escalaJson(value: unknown, status = 200) {
  return NextResponse.json(value, { status, headers: { "Cache-Control": "private, no-store", Vary: "Cookie" } });
}

export function escalaFailure(error: unknown) {
  if (error instanceof EscalaError) return jsonError(error.status, error.code, messageWithGuidance(error.code, error.message));
  if (error instanceof EscalaSolverError && error.code === "SOLVER_BUSY") {
    const response = jsonError(429, error.code, error.message);
    response.headers.set("Retry-After", "3");
    return response;
  }
  if (error instanceof EscalaSolverError)
    return jsonError(
      error.code === "SOLVER_INVALID_INPUT"
        ? 400
        : error.code === "SOLVER_INTERNAL_ERROR"
          ? 500
          : error.code === "SOLVER_INPUT_TOO_LARGE"
            ? 413
            : error.code === "SOLVER_CANCELLED"
              ? 409
              : error.code === "SOLVER_TIMED_OUT"
                ? 504
                : 503,
      error.code,
      error.message,
    );
  if (isUniqueViolation(error)) {
    return jsonError(409, "ESCALA_ALREADY_EXISTS", "Já existe uma escala para esta filial e período. Abra a proposta existente.");
  }
  // Transação que não começou ou estourou o tempo, e conflito de escrita: em todos a gravação foi desfeita.
  if (isTransactionTimeout(error) || isConnectionTimeout(error) || isWriteConflict(error)) {
    const response = jsonError(
      503,
      "ESCALA_BUSY",
      "Outra gravação do planejamento da empresa ainda estava em andamento. Nada foi salvo e o rascunho foi preservado. Aguarde alguns segundos e tente de novo.",
    );
    response.headers.set("Retry-After", "5");
    return response;
  }
  // Only the error class and code are logged: messages can carry personal payload.
  console.error(
    JSON.stringify({
      event: "escalas_unexpected_failure",
      name: error instanceof Error ? error.name : typeof error,
      code: error && typeof error === "object" && "code" in error && typeof error.code === "string" ? error.code : undefined,
    }),
  );
  return jsonError(503, "ESCALA_ACCESS_UNAVAILABLE", "O planejamento está temporariamente indisponível. Seu rascunho foi preservado; tente novamente.");
}
