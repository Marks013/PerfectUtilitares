"use client";

import { createContext, useContext, type ReactNode } from "react";
import type { EscalaClientAccess } from "@/lib/escalas/access/access-view";
import { ESCALA_OPERATOR_CAPABILITIES, type EscalaCapability } from "@/lib/escalas/access/permissions";
import { canonicalBranchCode } from "@/lib/escalas/branch/branch-code";

const AccessContext = createContext<EscalaClientAccess | null>(null);

/** Display policy only: every operation still requires server authorization. */
export function EscalaAccessProvider({ value, children }: { value: EscalaClientAccess | null; children: ReactNode }) {
  return <AccessContext.Provider value={value}>{children}</AccessContext.Provider>;
}

export function useEscalaClientAccess() {
  return useContext(AccessContext);
}

export function isEscalaAdministrator(access: EscalaClientAccess | null): boolean {
  return access?.channel === "ACCOUNT" && access.administrator && access.allBranches;
}

export function canDisplayEscalaAction(access: EscalaClientAccess | null, capability: EscalaCapability, branchCode?: string): boolean {
  if (!access) return false;
  if (isEscalaAdministrator(access)) return true;
  if (access.channel === "USERNAME" && !(ESCALA_OPERATOR_CAPABILITIES as readonly string[]).includes(capability)) return false;
  const code = canonicalBranchCode(branchCode ?? "");
  const branches = access.branches.filter(branch => canonicalBranchCode(branch.code) === code);
  return branches.length === 1 && branches[0].capabilities.includes(capability);
}

/** Read operational coverage in the same branch as proposal generation; no administrative report grant. */
export function canReadEscalaCoverage(access: EscalaClientAccess | null, branchCode?: string): boolean {
  return canDisplayEscalaAction(access, "report.analytics", branchCode) || canDisplayEscalaAction(access, "schedule.generate", branchCode);
}
