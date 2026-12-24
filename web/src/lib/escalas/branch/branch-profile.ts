import { z } from "zod";
import { canonicalBranchCode } from "./branch-code";

/** Administrative branch parameters. They never replace holiday or employee approvals. */
export const branchProfileSchema = z.strictObject({
  municipality: z.enum(["UMUARAMA", "ICARAIMA"]),
  closesOnSunday: z.boolean(),
});
export type BranchProfile = z.infer<typeof branchProfileSchema>;

/** Behaviour of saved revisions that predate the parameter: only the legacy code 02 rule. */
export function legacyBranchProfile(branchCode: string): BranchProfile {
  const icaraima = canonicalBranchCode(branchCode) === "02";
  return { municipality: icaraima ? "ICARAIMA" : "UMUARAMA", closesOnSunday: icaraima };
}

/** The stamped profile wins; a missing one keeps the saved scenario exactly as it was. */
export function branchProfileOf(input: { branchCode: string; branchProfile?: BranchProfile }): BranchProfile {
  return input.branchProfile ?? legacyBranchProfile(input.branchCode);
}

/** The stamped parameter is administrative: saves and imports from a client cannot change it. */
export function keepBranchProfile<T extends { branchProfile?: BranchProfile }>(saved: { branchProfile?: BranchProfile }, input: T): T {
  const { branchProfile: _client, ...rest } = input;
  return (saved.branchProfile ? { ...rest, branchProfile: saved.branchProfile } : rest) as T;
}
