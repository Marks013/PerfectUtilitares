export const CORE_IMPORT_SOURCES = ["BENEFICIARIES", "INVOICES", "ADDRESSES"] as const;

export type CoreImportSource = (typeof CORE_IMPORT_SOURCES)[number];
