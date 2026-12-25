/** Versioned, tenant-scoped inputs. All durations are integer minutes. */
export type WeeklyHours = 40 | 42 | 44;
type SundayRestRule = "PROTECTIVE" | "UNREVIEWED" | "CLT_386" | "COMMERCE";
export const escalaAbsenceReasons = ["VACATION", "ABSENCE", "MEDICAL_CERTIFICATE", "WORK_ACCIDENT"] as const;
export type EscalaAbsenceReason = (typeof escalaAbsenceReasons)[number];
export const escalaAbsenceReasonLabels: Record<EscalaAbsenceReason, string> = {
  VACATION: "Férias",
  ABSENCE: "Falta",
  MEDICAL_CERTIFICATE: "Atestado",
  WORK_ACCIDENT: "Acidente de trabalho",
};
export type EscalaAssignment = {
  employeeId: string;
  date: string;
  kind: "WORK" | "DUTY" | "OFF" | "ABSENCE" | "HOLIDAY";
  shiftId?: string;
  locked?: boolean;
  absenceSource?: "MANUAL";
  absenceReason?: EscalaAbsenceReason;
  monthlyCarry?: true;
  carriedHolidayRest?: true;
  /** Administrative decision for this saved closed holiday only. */
  holidayRestApproved?: true;
};
export type EscalaShift = {
  id: string;
  name: string;
  /** Offsets from midnight of the journey's reference date; end may exceed 1440. */
  segments: { start: number; end: number; kind: "WORK" | "PAID_BREAK" | "BREAK" }[];
};
export type EscalaManualShiftOverride = {
  catalogCode: number | null;
  shiftId: string;
  markings: readonly [string, string, string, string];
  effectiveFrom: string;
  effectiveUntil: string;
  /** Continue in the next compatible planning period; stored dates remain bounded to this revision. */
  continues?: true;
};

export type EscalaFixedRestSlot = { enabled: boolean; weekday: number | null };

export type EscalaEmployee = {
  id: string;
  registration: string;
  name: string;
  sector: string;
  role: string;
  /** Operational responsibility only; never evidence of a legal classification or hourly substitution. */
  leadership?: { role: "SECTOR" | "BRANCH" | "NONE"; source: "INFERRED" | "MANUAL"; sectors: string[] };
  weeklyHours: WeeklyHours;
  /** FPRE136 has no contract-hours field; a branch reference remains adjustable until individually overridden. */
  weeklyHoursMode?: "BRANCH" | "INDIVIDUAL";
  /** Jornada parcial escolhida no cadastro; ausente = padrão da filial. */
  journey?: "40H" | "35H" | "24H";
  /** Short imported clock retained for a draft; never evidence of a contractual weekly workload. */
  simulationDailyMinutes?: number;
  shiftIds: string[];
  /** Manual references retained across the optional mixed-hours simulation, not solver alternatives. */
  originalShiftIds?: string[];
  /** Derived during preparation: a compatible imported clock is fixed on unlocked workdays. */
  fixedImportedShiftId?: string;
  /** Explicit catalog choices; imported provenance remains separate and unchanged. */
  manualShiftOverrides?: EscalaManualShiftOverride[];
  /** Ordinary choices outside manual validity, retained through preparation/reimport. */
  manualShiftBaseIds?: string[];
  /** Derived transport restriction: applies only when WORK exists on the date. */
  manualShiftByDate?: Record<string, string>;
  /** Empty means employment dates are unknown; it never represents a new admission. */
  activeFrom: string;
  /** Optional for historical records created before the field was introduced. */
  sex?: "M" | "F";
  activeUntil?: string;
  planningEnabled?: boolean;
  /** DUTY assigns a workday without inventing a clock schedule or credited hours. */
  scheduleMode?: "TIMED" | "MISSING" | "UNTIMED";
  planningExclusionReason?: string;
  sourceSchedule?: { report: "FPRE136"; code: string; description: string; weekday: string; saturday: string };
  offMode: "VARIABLE" | "MIXED" | "FIXED";
  /** Monday=0, Sunday=6. Approved fixed days are hard constraints. */
  fixedOffDays: number[];
  /** Explicit independent controls; disabled weekdays are remembered, never inferred from assignments. */
  fixedRestSlots?: [EscalaFixedRestSlot, EscalaFixedRestSlot];
  offPattern: "ANY" | "CONSECUTIVE" | "PREFER_CONSECUTIVE";
  maxConsecutiveSundays: 1 | 2;
  allowTwoConsecutiveSundays?: boolean;
  /** Administrator's standing decision: closed holidays of this person are confirmed as rest until it is turned off. */
  holidayRestStanding?: boolean;
  /** Explicit legal classification, never inferred from names or the numeric cap. */
  sundayRestRule?: SundayRestRule;
  preferredOffDays: number[];
  historyKnown: boolean;
  /** Previous actual assignments covering the policy lookback, not inferred absences. */
  history: EscalaAssignment[];
  /** Prior published schedules, kept separate from actual attendance history. */
  planningHistory?: EscalaAssignment[];
  /** Trusted following published days; context only, never monthly assignments or actual attendance. */
  planningFuture?: EscalaAssignment[];
};
type EscalaDemand = {
  id: string;
  date: string;
  sector: string;
  role?: string;
  start: number;
  end: number;
  minimum: number;
  /** Estimates remain provisional; a legacy branch-wide review never makes them mandatory. */
  estimated?: boolean;
};
export type EscalaPolicy = {
  source: string;
  validFrom: string;
  validUntil: string;
  reviewed: boolean;
  reviewedBy: string;
  calendarMode?: "LOCAL" | "MANUAL";
  calendarProvenance?: { version: string; municipality: "UMUARAMA" | "ICARAIMA"; dates: string[]; closedDates: string[] };
  /** Closed holidays are non-attendance days, never regular weekly OFF or fictitious work credit. */
  paidHolidayDates?: string[];
  weeklyLimit: WeeklyHours;
  dailyLimitMinutes: number;
  compensationAuthorized: boolean;
  normativeProfile?: "CUSTOM" | "SINDECOMU_SUPERMARKETS_2026_2027";
  planningProfile?: "FIXED_WEEKEND_ENTRY_ONLY";
  transitionWeekAccepted?: boolean;
  /** Opt-in for the 13–19 December 2026 transition week in the civil December plan. */
  allowSingleRestDec2026Transition?: boolean;
  coverageReview?: "SUGGESTED" | "CONFIRMED";
  collectiveAgreement?: {
    source: string;
    validFrom: string;
    validUntil: string;
    reviewedBy: string;
    reviewed: boolean;
  };
  /** Specific, reviewed evidence for an unpaid meal interval above the general two-hour ceiling. */
  mealIntervalAgreement?: {
    source: string;
    validFrom: string;
    validUntil: string;
    reviewedBy: string;
    reviewed: boolean;
    maximumMinutes: number;
  };
  operationalCertificate?: {
    identifier: string;
    validFrom: string;
    validUntil: string;
    reviewedBy: string;
    reviewed: boolean;
    sundays: boolean;
    holidays: boolean;
    after20: boolean;
  };
  minInterShiftMinutes: number;
  minWeeklyRestMinutes: number;
  minMealMinutes: number;
  /** Model limit is five; six is accepted only to read and flag legacy scenarios. */
  maxConsecutiveWorkDays: number;
  /** Opt-in draft exception for the 15-minute pause in journeys over four and up to six hours. */
  allowShortMealSimulation?: boolean;
  /** Optional preference: rebalance automatic two-block proposals; disabled by default to preserve coverage. */
  limitContinuousWorkBlocks?: boolean;
  /** Dates that may not be worked, and holiday work expressly authorized by the policy. */
  closedDates: string[];
  holidayDates: string[];
  authorizedHolidayDates: string[];
  holidayRestAllowed: boolean;
  nightWorkReviewed: boolean;
};
export type EscalaTrainingTransfer = {
  id: string;
  direction: "OUTBOUND" | "INBOUND";
  peerWorkspaceId: string;
  peerBranchCode: string;
  employeeId: string;
  registration: string;
  employeeName: string;
  startDate: string;
  endDate: string;
  days: { date: string; kind: "WORK" | "DUTY" | "OFF" | "HOLIDAY"; clockLabel?: string; paidMinutes?: number; overnight?: true; previousLocked?: boolean }[];
};

export type EscalaInput = {
  trainingTransfers?: EscalaTrainingTransfer[];
  schemaVersion: 1;
  /** Missing metadata preserves Monday-based saved revisions. New proposals use Sunday. */
  planningWeekStartsOn?: "MONDAY" | "SUNDAY";
  /** Immutable origin of an explicitly created calendar-upgrade draft. */
  planningCalendarSource?: { workspaceId: string; revision: number };
  restRulesVersion?: 1 | 2 | 3;
  /** Missing preserves the full search; REST_ONLY fixes one reference per daily duration. */
  generationMode?: "REST_ONLY" | "DAYS_AND_HOURS" | "HOURS_ONLY";
  /** Support scenario: missing administrative evidence remains a publication pending, not approval. */
  simulation?: boolean;
  /** UI scenario changed after a roster existed; persists across saved revisions and reloads. */
  needsRegeneration?: boolean;
  /** Scenario fingerprint for a prepared proposal; neither authorization nor attendance evidence. */
  generationBasis?: string;
  /** Versioned cache-invalidation fingerprint, not evidence of operational demand or authorization. */
  coverageBasis?: string;
  branchCode: string;
  branchName: string;
  /** Administrative city and Sunday closing stamped at creation; absent keeps the legacy code-02 rule. */
  branchProfile?: import("./branch/branch-profile").BranchProfile;
  /** Latest end of automatic proposals; absent uses 20:00, except branch 18 at 22:00. */
  storeClosingMinutes?: number;
  startDate: string;
  endDate: string;
  /** Civil month shown to users. Technical dates retain full weeks for continuity. */
  visibleMonth?: string;
  /** The payroll cycle is named by its closing month, taken from endDate. */
  periodMode?: "PAYROLL_21_20";
  scheduleWorkbookDates?: string[];
  /** An imported December 2026 schedule started on the 13th without a preceding 6×1 roster. */
  scheduleWorkbookLegacyPrefixOmitted?: true;
  defaultWeeklyHours: WeeklyHours;
  /** Opt-in draft distribution: 3 × 8h and 2 × 9h with a 3h meal in selected sectors. */
  mixed42Sectors?: string[];
  timeZone: "America/Sao_Paulo";
  policy: EscalaPolicy;
  /** Explicit operational priorities; absence never implies weekend peaks or confirmed staffing demand. */
  movementPriorities?: { startDate: string; endDate: string; sector?: string; level: "LOW" | "NORMAL" | "HIGH" }[];
  employees: EscalaEmployee[];
  shifts: EscalaShift[];
  demands: EscalaDemand[];
  assignments: EscalaAssignment[];
};
export type EscalaIssue = {
  code: string;
  message: string;
  severity: "ERROR" | "PENDING" | "WARNING";
  employeeId?: string;
  date?: string;
  /** Start of the sequence when date identifies the point where the rule was exceeded. */
  periodStart?: string;
  /** End of a concrete affected interval, not the first day of a repeated warning. */
  periodEnd?: string;
  /** Configured duration or limit used to distinguish overlapping duration checks. */
  referenceMinutes?: number;
  actualMinutes?: number;
};
export type EscalaEmployeeSummary = {
  employeeId: string;
  workedMinutes: number;
  workDays: number;
  offDays: number;
  /** Subset of displayed rests, not extra days or a store opening. */
  holidayOffDays?: number;
  maxStreak: number;
  sundaysWorked: number;
};
export type EscalaValidation = {
  valid: boolean;
  readyToPublish: boolean;
  issues: EscalaIssue[];
  summaries: EscalaEmployeeSummary[];
  minimumCoverageMargin: number | null;
  /** Fixed day off just beyond the horizon needed to preserve a consecutive pair. */
  boundaryReservations?: EscalaAssignment[];
};
export type EscalaGenerationConflict = {
  code: string;
  message: string;
  target: "team" | "coverage" | "rules" | "roster";
  employeeId?: string;
  date?: string;
  sector?: string;
  role?: string;
};
type EscalaOptimizationPhase = {
  objective:
    | "COVERAGE"
    | "MOVEMENT_COVERAGE"
    | "SUNDAY_COVERAGE"
    | "SUNDAY_PEAK"
    | "CLOSING_COVERAGE"
    | "REST_DISTRIBUTION"
    | "SUNDAY_BALANCE"
    | "LEADERSHIP"
    | "REST_SPACING"
    | "UNTIMED_ROTATION"
    | "SATURDAY_BALANCE"
    | "WEEKEND_BALANCE"
    | "REST_ROTATION"
    | "PEOPLE_CHANGED"
    | "STABILITY"
    | "PREFERENCES"
    | "TIE_BREAK"
    | "SECONDARY_POLISH";
  status: "OPTIMAL" | "FEASIBLE" | "INFEASIBLE" | "UNKNOWN" | "MODEL_INVALID";
  wallTimeSeconds: number;
  budgetSeconds: number;
  preparationSeconds?: number;
  decisionHintStatus?: "NO_TIME" | "DEADLINE" | "INCOMPLETE" | "EMPTY" | "INVALID" | "COMPLETE_DECISIONS" | "FAILED";
  searchSkippedReason?: "DEADLINE" | "INSUFFICIENT_ALLOCATION" | "PREPARATION_EXHAUSTED";
  incumbentValue: number;
  bestBound?: number;
  searchScope?: "GLOBAL" | "SELECTED_PEOPLE" | "ROLLING_WEEKS" | "ROLLING_WEEK";
  initialValue?: number;
  workers?: 1 | 2;
  linearizationLevel?: number;
  symmetryLevel?: number;
  movableWeeks?: number;
  movablePeople?: number;
  /** One joint search; timings are not repeated for its protected objectives. */
  members?: {
    objective: Exclude<EscalaOptimizationPhase["objective"], "SECONDARY_POLISH">;
    initialValue: number;
    incumbentValue: number;
  }[];
};
type EscalaGenerationOutcome =
  | { kind: "NEW_PROPOSAL" }
  | { kind: "REFERENCE_RETAINED" }
  | { kind: "SEARCH_UNFINISHED"; reason: "SOLVER_UNKNOWN" | "TIMED_OUT" | "LOCAL_REPAIR_EXHAUSTED" }
  | { kind: "PROVEN_INFEASIBLE"; scope: "SCENARIO" | "PROTECTED_MODEL" };

export type EscalaSolveResult = {
  /** Application outcome, distinct from processor feasibility and operation lifecycle. */
  outcome?: EscalaGenerationOutcome;
  /** Independently derived diagnostics; never accepted as input or persisted as scheduling rules. */
  restQuality?: {
    before: import("./rest/rest-quality-contracts").RestPairSummary;
    after: import("./rest/rest-quality-contracts").RestPairSummary;
    search: { attempted: boolean; retainedReference: boolean; retentionReason?: string };
    preparationSeconds: number;
    requestSeconds: number;
  };
  /** Numeric diagnostics only; no employee identifiers or personal payload. */
  optimization?: {
    budgetSeconds: number;
    phases: EscalaOptimizationPhase[];
    unattemptedObjectives?: EscalaOptimizationPhase["objective"][];
    constructionSeconds?: number;
    feasibilitySeconds?: number;
    refinementSeconds?: number;
    stopReason?: string;
    leadership?: {
      criticalSectorDays: number;
      criticalSectorDaysWithoutLeader: number;
      prioritizedSectorDays: number;
      prioritizedSectorDaysWithoutLeader: number;
      timedCoverageIncluded: false;
    };
  };
  /** Safe explanatory families; never a full model dump or a minimum-conflict guarantee. */
  solverDiagnostics?: { family: string; message: string; dates?: string[] }[];
  /** Safe evidence marker derived from the private processor contract. */
  rejectionEvidence?: "PRECHECK" | "MODEL_PROOF";
  /** Concrete necessary-condition conflicts, never an invented diagnosis. */
  conflicts?: EscalaGenerationConflict[];
  status: "OPTIMAL" | "FEASIBLE" | "INFEASIBLE" | "UNKNOWN" | "MODEL_INVALID";
  assignments: EscalaAssignment[];
  message: string;
  wallTimeSeconds: number;
};
export type EscalaGenerationPreparation = {
  adjustedEmployeeIds: string[];
  excludedEmployeeIds: string[];
  generatedCoverageSlots: number;
  includedEmployees: number;
  untimedEmployees: number;
};
export type EscalaWorkspace = {
  id: string;
  revision: number;
  status: "DRAFT" | "PUBLISHED";
  input: EscalaInput;
  validation: EscalaValidation;
  canEdit: boolean;
  canPublish: boolean;
  updatedAt: string;
  workforce?: {
    needsSync: boolean;
    /** Draft IDs whose imported source still matches the confirmed team base. */
    officialFpre136EmployeeIds?: string[];
    legacyAbsenceDays?: [employeeId: string, date: string][];
    /** Presentation only. Published revisions use the snapshot saved at publication. */
    openEndedAbsenceEmployeeIds?: string[];
  };
};
