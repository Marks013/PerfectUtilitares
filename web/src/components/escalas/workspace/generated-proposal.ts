import type { EscalaInput, EscalaSolveResult, EscalaValidation } from "@/lib/escalas/types";
import type { EscalaCandidateResponse } from "@/lib/escalas/solver/candidate-reference";

export type GeneratedProposal = EscalaCandidateResponse & {
  result: EscalaSolveResult;
  proposalInput: EscalaInput;
  validation: EscalaValidation;
  proposalProof?: string;
  automatic?: boolean;
};
