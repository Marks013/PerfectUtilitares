import { z } from "zod";
import { isDate } from "../dates";
import type { TurnoCatalogEntryDto, TurnoCatalogOptionDto, TurnoCatalogPageDto } from "./contracts";

const id = z.string().min(1).max(100);

export type TurnoPayrollComparison = { code: string; clocks: TurnoCatalogEntryDto["markings"][] };

export const turnoCatalogOptionsSchema = z
  .strictObject({
    workspaceId: id,
    expectedRevision: z.coerce.number().int().min(1).max(2_000_000_000),
    employeeId: id,
    effectiveFrom: z.string().refine(isDate),
    effectiveUntil: z.string().refine(isDate).optional(),
    search: z.string().trim().max(48).default(""),
    cursor: z.coerce.number().int().min(0).max(2_147_483_647).default(0),
    limit: z.coerce.number().int().min(1).max(100).default(30),
  })
  .refine(value => value.effectiveUntil === undefined || value.effectiveFrom <= value.effectiveUntil, "Confira o período da atribuição.");
export type TurnoCatalogOptionsRequest = z.infer<typeof turnoCatalogOptionsSchema>;
export type TurnoCatalogOptionsDto = Omit<TurnoCatalogPageDto, "entries"> & {
  entries: TurnoCatalogOptionDto[];
  validatorEntries?: TurnoCatalogOptionDto[];
  validatorSearchAvailable?: boolean;
  currentPayrollReference?: { code: string; markings: TurnoCatalogEntryDto["markings"] };
  context: {
    workspaceId: string;
    revision: number;
    employeeId: string;
    effectiveFrom: string;
    effectiveUntil: string;
  };
};
