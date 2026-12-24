import { z } from "zod";
import { isDate } from "@/lib/escalas/dates";

export const id = z.string().trim().min(1).max(100);
export const version = { id, expectedRevision: z.number().int().min(1).max(2_000_000_000) };
export const civilDate = z.string().refine(isDate);
