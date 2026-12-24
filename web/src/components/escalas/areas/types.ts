import type { canDisplayEscalaAction } from "../access-context";
import type { useEscalasWorkspace } from "../workspace/use-escalas-workspace";

export type EscalasModel = ReturnType<typeof useEscalasWorkspace>;
export type Area = "team" | "generate" | "roster" | "hours" | "files" | "coverage" | "review" | "adjustments";
export type Adjustment = "rules" | "coverage" | "shifts" | "approval";
/** Permissão do usuário na filial do planejamento aberto. */
export type Can = (capability: Parameters<typeof canDisplayEscalaAction>[1]) => boolean;
