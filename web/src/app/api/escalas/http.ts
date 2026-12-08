import { promisify } from "node:util";
import { gzip } from "node:zlib";
import { NextResponse } from "next/server";
import { jsonError } from "@/lib/api/security";
import { EscalaError } from "@/lib/escalas/access";
import { EscalaSolverError } from "@/lib/escalas/solver-client";

export function escalaJson(value: unknown, status = 200) {
  return NextResponse.json(value, { status, headers: { "Cache-Control": "private, no-store", Vary: "Cookie" } });
}

const gzipWorkspace = promisify(gzip);

/** Send a bounded snapshot with explicit framing. Only the authenticated workspace GET uses this. */
export async function escalaWorkspaceJson(value: unknown, request: Request) {
  const headers = new Headers({ "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "private, no-store, no-transform", Vary: "Cookie, Accept-Encoding" });
  const serialized = Buffer.from(JSON.stringify(value), "utf8");
  const acceptsGzip = request.headers.get("Accept-Encoding")?.split(",").some(item => {
    const [encoding, ...parameters] = item.trim().toLowerCase().split(";");
    if (encoding.trim() !== "gzip") return false;
    const quality = parameters.map(parameter => parameter.trim()).find(parameter => /^q\s*=/.test(parameter));
    return quality === undefined || Number(quality.split("=")[1]) > 0;
  });
  const compressed = acceptsGzip && serialized.length >= 32 * 1024 ? await gzipWorkspace(serialized, { level: 4 }) : null;
  const body = compressed && compressed.length < serialized.length ? compressed : serialized;
  if (body === compressed) headers.set("Content-Encoding", "gzip");
  headers.set("Content-Length", String(body.length));
  return new NextResponse(new Uint8Array(body), { headers });
}

export function escalaFailure(error: unknown) {
  if (error instanceof EscalaError) return jsonError(error.status, error.code, error.message);
  if (error instanceof EscalaSolverError && error.code === "SOLVER_BUSY") {
    const response = jsonError(429, error.code, error.message);
    response.headers.set("Retry-After", "3");
    return response;
  }
  if (error instanceof EscalaSolverError) return jsonError(
    error.code === "SOLVER_INVALID_INPUT" ? 400 : error.code === "SOLVER_INTERNAL_ERROR" ? 500 : error.code === "SOLVER_INPUT_TOO_LARGE" ? 413 : error.code === "SOLVER_CANCELLED" ? 409 : error.code === "SOLVER_TIMED_OUT" ? 504 : 503,
    error.code, error.message);
  if (error && typeof error === "object" && "code" in error && error.code === "P2002") {
    return jsonError(409, "ESCALA_ALREADY_EXISTS", "Já existe uma escala para esta filial e período. Abra a proposta existente.");
  }
  return jsonError(503, "ESCALA_ACCESS_UNAVAILABLE", "O planejamento está temporariamente indisponível. Seu rascunho foi preservado; tente novamente.");
}
