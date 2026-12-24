import { EscalaError } from "../errors";
import type { EscalaInput } from "../types";

type Snapshot = Pick<EscalaInput, "employees" | "trainingTransfers">;

export function requireExtendedEscalaSnapshotWrites() {
  if (process.env.ESCALAS_EXTENDED_SNAPSHOT_WRITES === "0") {
    throw new EscalaError(
      409,
      "ESCALA_EXTENDED_WRITES_PAUSED",
      "A gravação de realocações e da exceção individual de domingo está temporariamente pausada. O planejamento não foi alterado.",
    );
  }
}

/** A paused writer (flag set to 0) still reads and preserves extended values that were already saved. */
export function assertExtendedEscalaSnapshotWritable(next: Snapshot, previous?: Snapshot) {
  if (process.env.ESCALAS_EXTENDED_SNAPSHOT_WRITES !== "0") return;
  const saved = new Map(previous?.employees.map(person => [person.id, person.allowTwoConsecutiveSundays]));
  if (
    next.employees.some(person => person.allowTwoConsecutiveSundays !== saved.get(person.id)) ||
    (next.trainingTransfers !== undefined && previous?.trainingTransfers === undefined)
  ) {
    requireExtendedEscalaSnapshotWrites();
  }
}
