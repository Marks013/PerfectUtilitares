import { and, db } from "@/lib/db";
import { DOCX_CONTENT_TYPE, TEMPLATE_DEFINITIONS, UnimedDocumentError, type GeneratedDocumentKind } from "./document-core";
import { loadVerifiedTemplate, renderUnimedDocumentTemplate } from "./document-template";
import { buildUnimedDocumentValues } from "./document-values";

export { UnimedDocumentError, buildUnimedDocumentValues, renderUnimedDocumentTemplate };

export async function generateUnimedDocument(
  tenantId: string,
  beneficiaryId: string,
  documentKindOrLegacyReason: GeneratedDocumentKind | 1 | 2 | 8,
  options?: {
    dependentIds?: string[];
    manualDependents?: Array<{ fullName: string; cpf: string }>;
    reasonCode?: number;
  },
) {
  const selectedDependentIds = options?.dependentIds;
  const beneficiary = await db.orm.public.UnimedBeneficiary.where(row =>
    and(
      row.id.eq(beneficiaryId),
      row.tenantId.eq(tenantId),
      row.competency.some(competency => competency.status.in(["ACTIVE", "PREVIOUS"])),
    ),
  )
    .select("fullName", "cpf", "rg", "category")
    .include("holder", holder => holder.select("fullName", "cpf"))
    .include("dependents", dependents =>
      (selectedDependentIds ? dependents.where(dependent => dependent.id.in(selectedDependentIds)) : dependents)
        .orderBy(dependent => dependent.sourceKey.asc())
        .select("id", "fullName", "cpf"),
    )
    .include("address", address => address.select("addressLine", "number", "postalCode", "city", "state"))
    .include("branch", branch =>
      branch.select("name", "companyName", "cnpj", "addressLine", "number", "district", "city", "state", "stateRegistration", "phone"),
    )
    .first();

  if (!beneficiary) {
    throw new UnimedDocumentError("UNIMED_DOCUMENT_BENEFICIARY_NOT_FOUND", 404);
  }
  if (selectedDependentIds && beneficiary.dependents.length !== selectedDependentIds.length) {
    throw new UnimedDocumentError("UNIMED_DOCUMENT_BENEFICIARY_NOT_FOUND", 404);
  }

  const templateReasonCode: 1 | 2 | 8 =
    options?.reasonCode === 1 || options?.reasonCode === 2 || options?.reasonCode === 8
      ? options.reasonCode
      : typeof documentKindOrLegacyReason === "number"
        ? documentKindOrLegacyReason
        : documentKindOrLegacyReason === "INACTIVE_TERM"
          ? 8
          : beneficiary.category === "DEPENDENT"
            ? 1
            : 2;
  const document = buildUnimedDocumentValues(
    {
      ...beneficiary,
      dependents: [...beneficiary.dependents, ...(options?.manualDependents ?? [])],
    },
    templateReasonCode,
  );
  const template = await loadVerifiedTemplate(document.kind);
  const bytes = await renderUnimedDocumentTemplate(template, document.kind, document.values);

  return {
    bytes,
    contentType: DOCX_CONTENT_TYPE,
    fileName: TEMPLATE_DEFINITIONS[document.kind].downloadName,
    kind: document.kind,
  };
}
