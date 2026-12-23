export type PartialFileBranch = { branchCode: string; removed: number; listedBefore: number };

/** A file that drops many people of one branch at once usually lists only some sectors; the administrator must see that. */
const PARTIAL_FILE_MIN_REMOVED = 5;
const PARTIAL_FILE_MIN_SHARE = 0.3;

export function partialFileBranches(removedByBranch: ReadonlyMap<string, number>, listedBefore: ReadonlyMap<string, number>): PartialFileBranch[] {
  return [...removedByBranch]
    .flatMap(([branchCode, removed]) => {
      const total = listedBefore.get(branchCode) ?? 0;
      return removed >= PARTIAL_FILE_MIN_REMOVED && total > 0 && removed / total >= PARTIAL_FILE_MIN_SHARE
        ? [{ branchCode, removed, listedBefore: total }]
        : [];
    })
    .sort((a, b) => a.branchCode.localeCompare(b.branchCode));
}
