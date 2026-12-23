import { describe, expect, it } from "vitest";
import type { EscalaOperatorView } from "@/lib/escalas/access/access-contracts";
import { ESCALA_OPERATOR_CAPABILITIES } from "@/lib/escalas/access/permissions";
import { operatorBranchGrantsForCommand, operatorCapabilityGroups, previewOperatorBranchAccess } from "./operator-administration";

describe("operator grant editing boundary", () => {
  it("copies readonly capabilities into the restricted command without changing the received grants", () => {
    const capabilities = Object.freeze(["workspace.read", "shift.manage"] as const);
    const grants: EscalaOperatorView["branchGrants"] = [{ branchCode: "07", active: true, capabilities }];
    const command = operatorBranchGrantsForCommand(grants);
    expect(command).toEqual(grants);
    command[0].capabilities.push("workspace.save");
    expect(grants[0].capabilities).toEqual(["workspace.read", "shift.manage"]);
  });

  it("rejects an administrative capability and preserves every original permission for review", () => {
    const grants: EscalaOperatorView["branchGrants"] = [{ branchCode: "07", active: true, capabilities: Object.freeze(["workspace.read", "settings.manage"]) }];
    expect(() => operatorBranchGrantsForCommand(grants)).toThrow(/07.*settings\.manage.*seleção foi preservada/);
    expect(grants[0].capabilities).toEqual(["workspace.read", "settings.manage"]);
  });

  it("lists every grantable capability once, including new scoped import and publication", () => {
    const grouped = operatorCapabilityGroups.flatMap<string>(group => group.capabilities);
    expect(grouped.sort()).toEqual([...ESCALA_OPERATOR_CAPABILITIES].sort());
    expect(grouped).toContain("import.schedule.xlsx");
    expect(grouped).toContain("workspace.publish");
    for (const capability of ["import.manage", "workspace.reopen", "workspace.unlock"]) {
      expect(grouped).not.toContain(capability);
    }
  });

  it("reports missing action dependencies without granting them", () => {
    const grants: EscalaOperatorView["branchGrants"] = [
      { branchCode: "07", active: true, capabilities: Object.freeze(["workspace.create", "import.schedule.xlsx", "schedule.apply"]) },
      { branchCode: "08", active: true, capabilities: Object.freeze(["workspace.read", "employee.manage"]) },
    ];
    const [first, second] = previewOperatorBranchAccess(grants, true, "SCOPED");
    expect(first.availability).toContain("não permite consultar");
    expect(first.requirements).toEqual([
      "Criar ou abrir o planejamento do mês requer: Consultar planejamentos.",
      "Aplicar propostas e editar dias requer: Salvar alterações permitidas.",
      "Importar folgas e horários no rascunho (XLSX) requer: Salvar alterações permitidas; Atribuir horários permitidos; Gerenciar equipe e ocorrências.",
    ]);
    expect(second).toEqual({ availability: "Consulta de planejamentos disponível nesta filial.", requirements: [] });
    expect(operatorBranchGrantsForCommand(grants)).toEqual(grants);
  });

  it("does not present inactive, ambiguous or admin-only grants as available", () => {
    const grant = { branchCode: "07", active: true, capabilities: ["workspace.read"] } as const;
    expect(previewOperatorBranchAccess([{ ...grant, active: false }], true, "SCOPED")[0].availability).toContain("desativado");
    expect(previewOperatorBranchAccess([grant], false, "SCOPED")[0].availability).toContain("inativo");
    expect(previewOperatorBranchAccess([grant], true, "ADMIN_ONLY")[0].availability).toContain("modo atual");
    const duplicates = previewOperatorBranchAccess([grant, { ...grant, branchCode: "7" }], true, "SCOPED");
    expect(duplicates.every(result => result.availability.includes("mais de um vínculo"))).toBe(true);
  });
});
