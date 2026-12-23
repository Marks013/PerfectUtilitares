import type { TurnoClockMarks } from "./contracts";

export const CATALOG_MAINTENANCE_OPERATIONS = ["KEEP_ORDER", "BY_TIME", "DELETE_UNUSED"] as const;
export type CatalogMaintenanceOperation = (typeof CATALOG_MAINTENANCE_OPERATIONS)[number];

export type CatalogMaintenancePreview = {
  previewId: string;
  operation: CatalogMaintenanceOperation;
  changes: { code: number; nextCode: number | null; markings: TurnoClockMarks }[];
  protectedCount: number;
  blockedReason: string | null;
};

export type CatalogMaintenanceResult = { changedCount: number };
