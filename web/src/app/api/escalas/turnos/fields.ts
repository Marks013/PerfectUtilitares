import { z } from "zod";

export const id = z.string().min(1).max(100);
export const revision = z.number().int().min(1).max(2_000_000_000);
export const clockDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
export const catalogCode = z.number().int().min(1500).max(2_000_000_000);
export const clock = z.string().length(5);
export const clockMarks = z.tuple([clock, clock, clock, clock]);
export const previewId = z.string().regex(/^[a-f0-9]{64}$/);
