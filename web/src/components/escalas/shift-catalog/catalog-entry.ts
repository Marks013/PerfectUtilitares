import type { TurnoCatalogEntryDto } from "@/lib/escalas/shift-catalog/contracts";
import { clockMinutes } from "@/lib/escalas/shift-catalog/domain";

/** A company catalog entry as the server sends it; payroll rows are checked by their own caller. */
export function validCatalogEntry(value: unknown): value is TurnoCatalogEntryDto {
  return Boolean(
    value &&
      typeof value === "object" &&
      !("fromValidator" in value) &&
      "name" in value &&
      typeof value.name === "string" &&
      "code" in value &&
      typeof value.code === "number" &&
      Number.isInteger(value.code) &&
      value.code >= 1500 &&
      value.code <= 2_147_483_647 &&
      "markings" in value &&
      Array.isArray(value.markings) &&
      value.markings.length === 4 &&
      value.markings.every((mark: unknown) => typeof mark === "string" && clockMinutes(mark) !== null),
  );
}
