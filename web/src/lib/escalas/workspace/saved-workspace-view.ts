import type { EscalaPermission } from "../access/access";
import { workAfterStoreClosing } from "../hours/store-hours";
import type { EscalaInput, EscalaWorkspace } from "../types";
import { validateSavedEscala } from "../validation/validation";

export function savedWorkspaceView(
  row: { id: string; revision: number; status: string; updatedAt: Date },
  input: EscalaInput,
  permission: EscalaPermission,
): EscalaWorkspace {
  const published = row.status === "PUBLISHED";
  // Mark saved drafts that predate the closing rule without rewriting their revisions.
  const visible = !published && !input.needsRegeneration && workAfterStoreClosing(input).length ? { ...input, needsRegeneration: true } : input;
  return {
    id: row.id,
    revision: row.revision,
    status: published ? "PUBLISHED" : "DRAFT",
    input: visible,
    validation: validateSavedEscala(visible, published),
    ...permission,
    updatedAt: row.updatedAt.toISOString(),
  };
}
