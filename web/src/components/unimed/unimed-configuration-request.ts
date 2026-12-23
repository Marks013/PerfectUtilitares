import { errorMessagesFromBody, parsePtBrDecimal } from "@/components/unimed/form-utils";
import { DEFAULT_UNIMED_EMAIL_SUBJECT } from "@/lib/unimed/defaults";
import { type ConfigurationForm, type ConfigurationResponse, configurationToForm } from "./unimed-configuration-manager-model";
import { parseInteger, parseRecipients } from "./unimed-configuration-manager-validation";

const URL = "/api/unimed/configuration";

type ErrorBody = { error?: { message?: string; details?: unknown } };

export async function fetchConfiguration(signal?: AbortSignal) {
  const response = await fetch(URL, { cache: "no-store", signal });
  const body = (await response.json().catch(() => null)) as ConfigurationResponse | ErrorBody | null;
  if (!response.ok || !body || !("ageBrackets" in body)) {
    throw new Error(errorMessagesFromBody(body && "error" in body ? body : null, "Não foi possível carregar as configurações.").join(" "));
  }
  return { form: configurationToForm(body), priceHistory: body.priceHistory ?? [] };
}

function configurationPayload(form: ConfigurationForm) {
  return {
    validFrom: form.validFrom,
    billingClosure: form.billingClosure,
    annualAdjustmentPercent: parsePtBrDecimal(form.annualAdjustmentPercent),
    differencePercent: parsePtBrDecimal(form.differencePercent),
    ageBrackets: form.ageBrackets.map((bracket) => ({
      code: bracket.code.trim(),
      label: bracket.label.trim(),
      minAge: parseInteger(bracket.minAge),
      maxAge: bracket.maxAge.trim() ? parseInteger(bracket.maxAge) : null,
      sortOrder: parseInteger(bracket.sortOrder),
    })),
    planPrices: form.planPrices.map((price) => ({
      planCode: price.planCode.trim(),
      ageBracketCode: price.ageBracketCode,
      companyAmount: parsePtBrDecimal(price.companyAmount),
      employeeAmount: parsePtBrDecimal(price.employeeAmount),
    })),
    addonPrices: form.addonPrices.map((price) => ({
      code: price.code.trim(),
      label: price.label.trim(),
      amount: parsePtBrDecimal(price.amount),
    })),
    reasons: form.reasons.map((reason) => ({
      code: parseInteger(reason.code),
      label: reason.label.trim(),
      documentKind: reason.documentKind,
    })),
    email: {
      enabled: form.emailEnabled,
      recipients: parseRecipients(form.emailRecipients),
      subjectTemplate: DEFAULT_UNIMED_EMAIL_SUBJECT,
    },
  };
}

/** The server answered and refused: `body` may point at the fields to fix. */
export class ConfigurationRejected extends Error {
  constructor(readonly body: ErrorBody | null) {
    super("Não foi possível salvar as configurações.");
  }
}

export async function putConfiguration(form: ConfigurationForm) {
  const response = await fetch(URL, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(configurationPayload(form)),
  });
  const body = (await response.json().catch(() => null)) as ({ validFrom?: string } & ErrorBody) | null;
  if (!response.ok || !body || !("validFrom" in body)) throw new ConfigurationRejected(body);
}
