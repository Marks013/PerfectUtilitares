import { z } from "zod";
import { requireEscalaAccess } from "@/lib/escalas/access/access.server";
import type { EscalaActor } from "@/lib/escalas/access/access";
import {
  enforcePersistentRateLimit,
  jsonError,
  methodNotAllowed,
  readJsonBody,
  requireContentType,
  requireMaxContentLength,
  requireSameOrigin,
} from "@/lib/api/security";
import { escalaFailure } from "../http";
import { catalogCommands, runCatalogCommand } from "./catalog-commands";
import { maintenanceCommands, runMaintenanceCommand } from "./maintenance-commands";
import { payrollReferenceCommands, runPayrollReferenceCommand } from "./payroll-reference-commands";
import { readCatalog, readRegistry } from "./reads";
import { runSwapCommand, swapCommands } from "./swap-commands";

export const runtime = "nodejs";
const command = z.discriminatedUnion("action", [...catalogCommands, ...swapCommands, ...maintenanceCommands, ...payrollReferenceCommands]);

function runCommand(actor: EscalaActor, data: z.infer<typeof command>) {
  switch (data.action) {
    case "PREVIEW_SWAP":
    case "APPLY_SWAP":
      return runSwapCommand(actor, data);
    case "PREVIEW_CATALOG_MAINTENANCE":
    case "APPLY_CATALOG_MAINTENANCE":
      return runMaintenanceCommand(actor, data);
    case "PREVIEW_PAYROLL_REFERENCES":
    case "APPLY_PAYROLL_REFERENCES":
      return runPayrollReferenceCommand(actor, data);
    default:
      return runCatalogCommand(actor, data);
  }
}

export async function GET(request: Request) {
  const guard = await requireEscalaAccess();
  if (!guard.ok) return guard.response;
  const params = new URL(request.url).searchParams;
  const read = params.get("view") === "registry" ? readRegistry : readCatalog;
  return read(request, guard.actor, params);
}

export async function POST(request: Request) {
  const guard = await requireEscalaAccess();
  if (!guard.ok) return guard.response;
  const originError = requireSameOrigin(request);
  if (originError) return originError;
  const contentError = requireContentType(request, ["application/json"]) ?? requireMaxContentLength(request, 512 * 1024);
  if (contentError) return contentError;
  const body = await readJsonBody(request);
  if (!body.ok) return body.response;
  const parsed = command.safeParse(body.data);
  if (!parsed.success) return jsonError(400, "TURNO_INVALID_COMMAND", "A ação ou os dados da solicitação são inválidos.");
  try {
    const limited = await enforcePersistentRateLimit(request, { keyPrefix: "escalas-turnos-write", limit: 20, windowMs: 60_000 });
    if (limited) return limited;
    return await runCommand(guard.actor, parsed.data);
  } catch (error) {
    return escalaFailure(error);
  }
}

export function PATCH() {
  return methodNotAllowed(["GET", "POST"]);
}
export function DELETE() {
  return methodNotAllowed(["GET", "POST"]);
}
