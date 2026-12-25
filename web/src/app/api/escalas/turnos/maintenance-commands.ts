import { z } from "zod";
import { jsonError } from "@/lib/api/security";
import type { EscalaActor } from "@/lib/escalas/access/access";
import { applyCatalogMaintenance, previewCatalogMaintenance } from "@/lib/escalas/shift-catalog/catalog-maintenance";
import { CATALOG_MAINTENANCE_OPERATIONS } from "@/lib/escalas/shift-catalog/catalog-maintenance-contracts";
import { escalaJson } from "../http";
import { previewId } from "./fields";

const operation = z.enum(CATALOG_MAINTENANCE_OPERATIONS);
const preview = z.object({ action: z.literal("PREVIEW_CATALOG_MAINTENANCE"), operation }).strict();
const apply = z.object({ action: z.literal("APPLY_CATALOG_MAINTENANCE"), operation, previewId, confirm: z.literal(true) }).strict();

/** Manutenção provisória do catálogo, exclusiva da administração. */
export const maintenanceCommands = [preview, apply] as const;

export async function runMaintenanceCommand(actor: EscalaActor, data: z.infer<(typeof maintenanceCommands)[number]>) {
  if (!actor.admin) return jsonError(403, "ESCALA_ACTION_FORBIDDEN", "A manutenção do catálogo é exclusiva da administração.");
  return escalaJson(
    data.action === "PREVIEW_CATALOG_MAINTENANCE"
      ? await previewCatalogMaintenance(actor, data.operation)
      : await applyCatalogMaintenance(actor, data.operation, data.previewId),
  );
}
