export type AgeBracketForm = {
  localId: string;
  code: string;
  label: string;
  minAge: string;
  maxAge: string;
  sortOrder: string;
};

export type PlanPriceForm = {
  localId: string;
  planCode: string;
  ageBracketCode: string;
  companyAmount: string;
  employeeAmount: string;
};

export type AddonPriceForm = {
  localId: string;
  code: string;
  label: string;
  amount: string;
};

export type ReasonForm = {
  localId: string;
  code: string;
  label: string;
  documentKind: "NONE" | "RN561" | "INACTIVE_TERM";
};

export type ConfigurationForm = {
  validFrom: string;
  billingClosure: "" | "OPEN" | "AUTOMATIC_DAY_25";
  annualAdjustmentPercent: string;
  differencePercent: string;
  ageBrackets: AgeBracketForm[];
  planPrices: PlanPriceForm[];
  addonPrices: AddonPriceForm[];
  reasons: ReasonForm[];
  emailEnabled: boolean;
  emailRecipients: string;
  emailSubjectTemplate: string;
};
