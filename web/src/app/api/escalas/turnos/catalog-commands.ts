import { z } from "zod";
import type { EscalaActor } from "@/lib/escalas/access/access";
import { createTurnoCatalogEntry, setTurnoCatalogArchived, syncTurnoCatalog } from "@/lib/escalas/shift-catalog/catalog";
import { deleteTurnoCatalogEntry, updateTurnoCatalogEntry } from "@/lib/escalas/shift-catalog/catalog-edit";
import { createTurnoCatalogEntryForClock } from "@/lib/escalas/shift-catalog/catalog-for-clock";
import { escalaJson } from "../http";
import { catalogCode, clockDate, clockMarks, id, revision } from "./fields";

const editableCode = z.number().int().min(1).max(2_000_000_000);
const sync = z
  .object({
    action: z.literal("SYNC"),
    sources: z
      .array(
        z
          .object({
            workspaceId: id,
            expectedRevision: revision,
            localShiftIds: z.array(id).min(1).max(120),
          })
          .strict(),
      )
      .min(1)
      .max(50),
    confirm: z.literal(true),
  })
  .strict();
const createCatalog = z.object({ action: z.literal("CREATE_CATALOG"), markings: clockMarks }).strict();
const createClock = z
  .object({
    action: z.literal("CREATE_CLOCK"),
    workspaceId: id,
    expectedRevision: revision,
    employeeId: id,
    effectiveFrom: clockDate,
    markings: clockMarks,
  })
  .strict();
const changeCatalog = z.object({ action: z.literal("SET_CATALOG_ARCHIVED"), code: catalogCode, archived: z.boolean(), confirm: z.literal(true) }).strict();
const deleteEntry = z
  .object({ action: z.literal("DELETE_CATALOG_ENTRY"), code: editableCode, expectedMarkings: clockMarks, confirm: z.literal(true) })
  .strict();
const updateEntry = z
  .object({
    action: z.literal("UPDATE_CATALOG_ENTRY"),
    code: editableCode,
    nextCode: editableCode,
    expectedMarkings: clockMarks,
    markings: clockMarks,
    confirm: z.literal(true),
  })
  .strict();

/** Registro, cadastro, correção, arquivamento e exclusão de códigos do catálogo. */
export const catalogCommands = [sync, createCatalog, createClock, changeCatalog, deleteEntry, updateEntry] as const;

export async function runCatalogCommand(actor: EscalaActor, data: z.infer<(typeof catalogCommands)[number]>) {
  switch (data.action) {
    case "SYNC":
      return escalaJson(await syncTurnoCatalog(actor, data), 201);
    case "CREATE_CATALOG":
      return escalaJson(await createTurnoCatalogEntry(actor, data.markings), 201);
    case "CREATE_CLOCK":
      return escalaJson(await createTurnoCatalogEntryForClock(actor, data), 201);
    case "SET_CATALOG_ARCHIVED":
      return escalaJson(await setTurnoCatalogArchived(actor, data.code, data.archived));
    case "DELETE_CATALOG_ENTRY":
      return escalaJson(await deleteTurnoCatalogEntry(actor, data));
    case "UPDATE_CATALOG_ENTRY":
      return escalaJson(await updateTurnoCatalogEntry(actor, data));
  }
}
