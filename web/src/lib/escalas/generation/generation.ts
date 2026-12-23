import { RestOnlyClockRequired } from "../rest/rest-only-clock-error";
import type { EscalaGenerationPreparation, EscalaInput } from "../types";
import { createGenerationContext } from "./generation-context";
import { finalizeGeneration } from "./generation-finalize";
import { adaptPersonClock } from "./generation-person";
export { matchesRestOnlyReferences } from "./generation-references";

/** Prepare a preview, without approving documents, inventing attendance or overwriting branch decisions. */
export function prepareGeneration(
  rawInput: EscalaInput,
  {
    officialFpre136EmployeeIds,
    preserveImplicitLocks = false,
  }: {
    officialFpre136EmployeeIds?: readonly string[];
    preserveImplicitLocks?: boolean;
  } = {},
): { input: EscalaInput; preparation: EscalaGenerationPreparation } {
  const context = createGenerationContext(rawInput, officialFpre136EmployeeIds, preserveImplicitLocks);
  const { missingClocks } = context;
  const adjustedEmployees = context.input.employees.map(original => adaptPersonClock(context, original));
  if (missingClocks.length) {
    const [first, ...rest] = missingClocks;
    throw new RestOnlyClockRequired({
      ...first,
      ...(rest.length
        ? {
            others: rest.slice(0, 60).map(({ employeeId, registration, name, requiredMinutes, availableMinutes }) => ({
              employeeId,
              registration,
              name,
              requiredMinutes,
              availableMinutes,
            })),
          }
        : {}),
    });
  }
  return finalizeGeneration(context, adjustedEmployees);
}
