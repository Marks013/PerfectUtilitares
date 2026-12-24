import type { EscalaActor } from "../access/access";
import { generateEscalaWith } from "../solver/service-generation";
import { recheckEscalaGeneration } from "./service-proposal-scope";
import { getEscala } from "./service-read";
import { assertRevision, parseEscalaInput } from "./service-shared";

export { createEscala, createEscalaApproved, createEscalaMonth, upgradeEscalaCalendar } from "./service-create";
export { deleteEscala } from "./service-delete";
export { getEscala, getEscalaForOperationalReport, getEscalaForRead } from "./service-read";
export { saveEscala } from "./service-save";
export { addEscalaEmployee, changeEscalaAbsence, rebaseEscalaApproval, removeEscalaEmployee } from "./service-team";
export { validateEscalaOperational } from "./service-validate";
export { listEscalas } from "./workspace-list.server";
export { parseEscalaInput, recheckEscalaGeneration };

export function generateEscala(actor: EscalaActor, id: string, expectedRevision: number, options?: Parameters<typeof generateEscalaWith>[4]) {
  return generateEscalaWith({ getEscala, assertRevision, parseEscalaInput, recheckEscalaGeneration }, actor, id, expectedRevision, options);
}
