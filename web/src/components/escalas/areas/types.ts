import type { EscalaInput, EscalaWorkspace } from "@/lib/escalas/types";
import type { canDisplayEscalaAction } from "../access-context";
import type { useEscalasWorkspace } from "../workspace/use-escalas-workspace";
import type { WorkforceTrainingStatus } from "../workforce/workforce-training-preview";

export type EscalasModel = ReturnType<typeof useEscalasWorkspace>;
export type Area = "team" | "generate" | "roster" | "hours" | "files" | "coverage" | "review" | "adjustments";
export type Adjustment = "rules" | "coverage" | "shifts" | "approval";
/** Permissão do usuário na filial do planejamento aberto. */
export type Can = (capability: Parameters<typeof canDisplayEscalaAction>[1]) => boolean;

/** O que o usuário pode fazer no planejamento aberto; cada área declara só as permissões que usa. */
export type AreaPermissions = {
  can: Can;
  unrestricted: boolean;
  manageSettings: boolean;
  approvalRevoked: boolean;
  needsWorkforceSync: boolean;
  globalTeam: boolean;
  importTeam: boolean;
  editTeam: boolean;
  editRoster: boolean;
  canSaveDraft: boolean;
  canReadReports: boolean;
  canDefineShifts: boolean;
  canImportCompany: boolean;
  canImportTeam: boolean;
  canImportWorkbook: boolean;
  canAddApprovedEmployee: boolean;
  canSwapShift: boolean;
};
/** Situação da equipe e da grade, igual para as áreas que orientam o próximo passo. */
export type AreaTeamSummary = { included: number; emptyTeamHelp: string; hasRoster: boolean };
/** Treinamento entre filiais em andamento, compartilhado por equipe e grade. */
export type AreaTraining = { status: WorkforceTrainingStatus | undefined; onStatus: (status: WorkforceTrainingStatus) => void };
/** O planejamento aberto e a área em exibição. */
export type AreaPlan = { model: EscalasModel; input: EscalaInput; workspace: EscalaWorkspace; area: Area };
