import { renderAsAdministrator, renderWithQueries } from "../access-test-support";
import { EscalaAccessProvider } from "../access-context";
import { describe, expect, it, vi } from "vitest";
import type { EscalaClientAccess } from "@/lib/escalas/access/access-view";
import type { EscalaWorkspace } from "@/lib/escalas/types";
import { Publication } from "./publication";
import { newEmployee, newInput } from "../workspace/workspace-model";

function fixture(): EscalaWorkspace {
  const input = newInput("08", "Filial sintética", "2026-11", 42);
  input.shifts = [
    {
      id: "clock",
      name: "Turno sintético",
      segments: [
        { kind: "WORK", start: 480, end: 720 },
        { kind: "BREAK", start: 720, end: 780 },
        { kind: "WORK", start: 780, end: 1044 },
      ],
    },
  ];
  input.employees = [
    { ...newEmployee(42, "clock"), id: "p", name: "Pessoa sintética", registration: "0001", sector: "Setor A", role: "Operador", activeFrom: "2024-01-01" },
  ];
  input.assignments = [{ employeeId: "p", date: "2026-11-04", kind: "WORK", shiftId: "clock" }];
  const validation = {
    valid: true,
    readyToPublish: true,
    issues: [],
    summaries: [],
    minimumCoverageMargin: null,
  };
  return { id: "synthetic", revision: 4, status: "DRAFT", canEdit: true, canPublish: true, updatedAt: "2026-11-20T00:00:00.000Z", input, validation };
}

function render(
  options: {
    workspace?: EscalaWorkspace;
    dirty?: boolean;
    busy?: boolean;
    outdated?: boolean;
    candidatePending?: boolean;
    canUseCandidate?: boolean;
    anonymous?: boolean;
    access?: EscalaClientAccess;
    view?: "files" | "review";
  } = {},
) {
  const workspace = options.workspace ?? fixture();
  const publication = (
    <Publication
      workspace={workspace}
      validation={workspace.validation}
      dirty={options.dirty ?? false}
      busy={options.busy ?? false}
      outdated={options.outdated ?? false}
      view={options.view}
      onPublish={vi.fn()}
      onReopen={vi.fn()}
      candidatePending={options.candidatePending}
      canUseCandidate={options.canUseCandidate}
      onUseCandidate={vi.fn()}
    />
  );
  return options.anonymous || options.access
    ? renderWithQueries(<EscalaAccessProvider value={options.access ?? null}>{publication}</EscalaAccessProvider>)
    : renderAsAdministrator(publication);
}

function approval(html: string) {
  const portion = html.split("Aprovação interna (opcional)")[1];
  expect(portion).toBeTruthy();
  return portion;
}

describe("dedicated publication views", () => {
  it("shows only downloads and their options in Arquivos", () => {
    const html = render({ view: "files" });
    expect(html).toContain(">Baixar escala</h2>");
    expect(html).toContain("Conteúdo do PDF e XLSX");
    expect(html).toContain(">Gerar PDF<");
    expect(html).toContain(">Gerar XLSX<");
    expect(html).not.toContain("Aprovação interna (opcional)");
    expect(html).not.toContain(">Publicar proposta<");
    expect(html).not.toContain(">Reabrir como rascunho<");
  });

  it("shows the draft revision and its confirmation directly in Conferência", () => {
    const html = render({ view: "review", candidatePending: true, canUseCandidate: true });
    expect(html).toContain(">Conferência</h2>");
    expect(html).toContain("revisão salva 4");
    expect(html).toContain(">Aprovação interna (opcional)</h3>");
    expect(html).not.toContain("<details");
    expect(html).toContain("Conferi esta revisão da filial 08");
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Publicar proposta<\/button>/);
    expect(html).not.toContain("Conteúdo do PDF e XLSX");
    expect(html).not.toContain(">Gerar PDF<");
    expect(html).not.toContain(">Gerar XLSX<");
    expect(html).not.toContain(">Usar proposta na grade<");
  });

  it("respects branch-scoped download and approval permissions in both views", () => {
    const access: EscalaClientAccess = {
      channel: "USERNAME",
      roleLabel: "Operador",
      administrator: false,
      allBranches: false,
      branches: [{ code: "08", label: "Filial sintética", capabilities: ["workspace.read", "export.schedule.pdf"] }],
    };
    const files = render({ view: "files", access });
    expect(files).toContain(">Gerar PDF<");
    expect(files).not.toContain(">Gerar XLSX<");
    expect(render({ view: "files", access: { ...access, branches: [] } })).not.toContain(">Gerar PDF<");
    const review = render({ view: "review", access });
    expect(review).toContain("Rascunho não publicado.");
    expect(review).not.toContain(">Publicar proposta<");
  });

  it("requires confirmation and authorization to reopen a published revision in Conferência", () => {
    const workspace = { ...fixture(), status: "PUBLISHED" as const };
    const review = render({ workspace, view: "review" });
    expect(review).toContain("Quero reabrir a revisão 4 da filial 08 como rascunho");
    expect(review).toMatch(/<button[^>]*disabled=""[^>]*>Reabrir como rascunho<\/button>/);
    expect(review).not.toContain(">Publicar proposta<");
    expect(render({ workspace, view: "files" })).not.toContain(">Reabrir como rascunho<");
    const anonymous = render({ workspace, view: "review", anonymous: true });
    expect(anonymous).toContain("Revisão publicada e preservada.");
    expect(anonymous).not.toContain(">Reabrir como rascunho<");
  });
});

describe("internal publication UI preserves permissions and explicit review", () => {
  it("allows the approver to review but never publishes before explicit revision acknowledgement", () => {
    const area = approval(render());
    expect(area).toContain("Conferi esta revisão da filial 08");
    expect(area).toMatch(/<input[^>]*type="checkbox"[^>]*>/);
    expect(area).toMatch(/<button[^>]*disabled=""[^>]*>Publicar proposta<\/button>/);
  });

  it("does not offer a usable publishing control to a viewer", () => {
    const workspace = fixture();
    workspace.canPublish = false;
    const html = render({ workspace });
    expect(html).not.toContain("Aprovação interna (opcional)");
    expect(html).not.toContain(">Publicar proposta<");
    expect(html).toContain("Rascunho não publicado.");
  });

  it("does not infer authority from a saved workspace when the access context is absent", () => {
    const html = render({ anonymous: true });
    expect(html).not.toContain("Aprovação interna (opcional)");
    expect(html).not.toContain(">Gerar PDF<");
    expect(html).not.toContain(">Gerar XLSX<");
  });

  it.each([{ dirty: true }, { busy: true }, { outdated: true }])("blocks acknowledgement and publish while revision is not ready (%o)", state => {
    const area = approval(render(state));
    expect(area).toMatch(/<input[^>]*type="checkbox"[^>]*disabled=""/);
    expect(area).toMatch(/<button[^>]*disabled=""[^>]*>Publicar proposta<\/button>/);
  });

  it("offers an explicit confirmation to reopen a publication but never to edit it in place", () => {
    const workspace = fixture();
    workspace.status = "PUBLISHED";
    const area = approval(render({ workspace }));
    expect(area).toContain("Quero reabrir a revisão 4 da filial 08 como rascunho");
    expect(area).toMatch(/<button[^>]*disabled=""[^>]*>Reabrir como rascunho<\/button>/);
    expect(area).not.toContain(">Publicar proposta<");
    const anonymous = render({ workspace, anonymous: true });
    expect(anonymous).not.toContain(">Reabrir como rascunho<");
    expect(anonymous).toContain("Revisão publicada e preservada.");
  });

  it("explains a pending candidate is not the saved roster being exported", () => {
    const html = render({ candidatePending: true, canUseCandidate: false });
    expect(html).toContain("Há uma proposta candidata ainda não aplicada");
    expect(html).toContain("PDF e XLSX usam a revisão salva da grade atual");
    expect(html).not.toContain(">Usar proposta na grade<");
    expect(html).toContain("aguarde a atualização da grade por uma pessoa autorizada");
    expect(render({ candidatePending: true, canUseCandidate: true })).toContain(">Usar proposta na grade<");
  });

  it("does not present HOURS_ONLY references as a publishable daily roster", () => {
    const workspace = fixture();
    workspace.input.generationMode = "HOURS_ONLY";
    workspace.input.assignments = [];
    const html = render({ workspace });
    expect(html).toContain("Não representa presença diária nem cobertura garantida");
    expect(approval(html)).toMatch(/<button[^>]*disabled=""[^>]*>Publicar proposta<\/button>/);
    expect(html).toContain("Horários sem escala diária");
  });
});

describe("publication accessibility guidance", () => {
  it("associates the publish control with a human-readable revision acknowledgement", () => {
    const area = approval(render());
    expect(area).toContain('id="escala-publication-guidance"');
    expect(area).toContain('aria-describedby="escala-publication-guidance"');
    expect(area).toContain("Confira a revisão salva e marque a confirmação antes de publicar.");
    expect(area).toMatch(/<button[^>]*disabled=""[^>]*>Publicar proposta<\/button>/);
  });

  it.each([
    [{ dirty: true }, "Há alterações ainda não salvas."],
    [{ outdated: true }, "A grade está desatualizada."],
    [{ busy: true }, "Conclua a operação em andamento"],
  ])("explains why publication is blocked for %o", (options, message) => {
    const area = approval(render(options));
    expect(area).toContain(message);
    expect(area).toContain('aria-describedby="escala-publication-guidance"');
    expect(area).toMatch(/<button[^>]*disabled=""[^>]*>Publicar proposta<\/button>/);
  });

  it("distinguishes permission, validation and already-published revisions", () => {
    const viewer = fixture();
    viewer.canPublish = false;
    expect(render({ workspace: viewer })).toContain("Rascunho não publicado.");
    const unready = fixture();
    const original = unready.validation;
    if (!original) throw new Error("Expected synthetic validation");
    unready.validation = { ...original, readyToPublish: false };
    expect(approval(render({ workspace: unready }))).toContain("pendências da validação");
    const published = fixture();
    published.status = "PUBLISHED";
    expect(approval(render({ workspace: published }))).toContain("Esta revisão publicada permanece congelada.");
  });

  it("identifies the unmarked employee and confirmed minimum deficits beside the disabled confirmation", () => {
    const workspace = fixture();
    const validation = workspace.validation;
    if (!validation) throw new Error("Expected synthetic validation");
    workspace.input.scheduleWorkbookDates = ["2026-11-04", "2026-11-28"];
    workspace.validation = {
      ...validation,
      readyToPublish: false,
      issues: [
        { code: "DAY_PENDING", severity: "PENDING", message: "Dia sem definição.", employeeId: "p", date: "2026-11-28" },
        ...["Caixa", "Padaria", "Reposição", "Açougue"].map(sector => ({
          code: "COVERAGE_DEFICIT",
          severity: "ERROR" as const,
          message: `Setor ${sector}: presença 1, mínimo 2.`,
          date: "2026-11-28",
        })),
        { code: "COVERAGE_PENDING", severity: "WARNING", message: "Setor Deli: sem estimativa." },
        { code: "POLICY_PENDING", severity: "WARNING", message: "Referência documental." },
      ],
    };
    const area = approval(render({ workspace }));
    expect(area).toContain("28/11/2026 · Pessoa sintética");
    expect(area).toContain("Confira a planilha e ajuste somente os dias indicados na grade");
    expect(area).toContain("Mínimos confirmados não atendidos (4)");
    expect(area).toContain("28/11/2026 · Setor Caixa: presença 1, mínimo 2.");
    expect(area).toContain("A lista completa está em Erros e Avisos, no topo desta aba (1 a mais).");
    expect(area).not.toContain("Referência documental.");
    expect(area).toContain("Setor Deli: sem estimativa.");
    expect(area).toContain("Confira a equipe e os horários das faixas indicadas.");
    expect(area).toMatch(/<input[^>]*type="checkbox"[^>]*disabled=""/);
    expect(area).toMatch(
      /<button[^>]*aria-describedby="escala-publication-guidance escala-publication-blockers escala-publication-estimates"[^>]*disabled=""[^>]*>Publicar proposta<\/button>/,
    );

    expect(approval(render({ workspace, dirty: true }))).not.toContain("Mínimos confirmados não atendidos");
  });

  it("shows the three estimated coverage warnings without blocking confirmation", () => {
    const workspace = fixture();
    if (!workspace.validation) throw new Error("Expected synthetic validation");
    workspace.validation.issues = [
      { code: "COVERAGE_PENDING", severity: "WARNING", message: "Setor Caixa: sem estimativa." },
      { code: "ESTIMATED_SECTOR_EMPTY", severity: "WARNING", message: "Setor Deli: sem presença horária conhecida." },
      { code: "ESTIMATED_COVERAGE_GAP", severity: "WARNING", message: "Setor Padaria: 1 presente(s), estimativa 2." },
    ];
    const operator = approval(
      render({
        workspace,
        access: {
          channel: "USERNAME",
          roleLabel: "Operador",
          administrator: false,
          allBranches: false,
          branches: [{ code: "08", label: "Filial sintética", capabilities: ["workspace.publish"] }],
        },
      }),
    );
    expect(operator).toContain("Confira a revisão salva e marque a confirmação antes de publicar.");
    expect(operator).toContain("Avisos de cobertura estimada (3)");
    expect(operator).toContain("Setor Caixa: sem estimativa.");
    expect(operator).toContain("Setor Deli: sem presença horária conhecida.");
    expect(operator).toContain("Setor Padaria: 1 presente(s), estimativa 2.");
    expect(operator).toMatch(/<input(?:(?!disabled)[^>])*type="checkbox"(?:(?!disabled)[^>])*\/>/);
    expect(operator).not.toContain("escala-publication-blockers");
    expect(operator).not.toContain("Peça ao administrador");
  });

  it("does not present an empty roster or reference-only scenario as publishable", () => {
    const empty = fixture();
    empty.input.assignments = [];
    expect(approval(render({ workspace: empty }))).toContain("Gere e aplique uma grade");
    const reference = fixture();
    reference.input.generationMode = "HOURS_ONLY";
    reference.input.assignments = [];
    const area = approval(render({ workspace: reference }));
    expect(area).toContain("Os horários foram salvos, mas ainda não há uma escala diária para publicar.");
    expect(area).toMatch(/<button[^>]*disabled=""[^>]*>Publicar proposta<\/button>/);
  });

  it("preserves an explicit review requirement even when all validation gates are ready", () => {
    const area = approval(render());
    expect(area).toContain("Conferi esta revisão da filial 08");
    expect(area).toMatch(/<input[^>]*type="checkbox"[^>]*>/);
    expect(area).toMatch(/<button[^>]*disabled=""[^>]*>Publicar proposta<\/button>/);
  });

  it("blocks files and publication for a draft with stale workforce but preserves frozen publications", () => {
    const workspace = fixture();
    workspace.workforce = { needsSync: true };
    const draft = render({ workspace });
    expect(draft).toContain("Use “Atualizar somente o necessário” para gerar arquivos.");
    expect(draft).toMatch(/<button[^>]*disabled=""[^>]*>Gerar PDF<\/button>/);
    expect(draft).toMatch(/<button[^>]*disabled=""[^>]*>Gerar XLSX<\/button>/);
    expect(approval(draft)).toMatch(/<input[^>]*type="checkbox"[^>]*disabled=""/);
    const frozen = { ...workspace, status: "PUBLISHED" as const };
    const published = render({ workspace: frozen });
    expect(published).not.toContain("Atualizar somente o necessário");
    expect(published).toMatch(/<button(?![^>]*disabled)[^>]*>Gerar PDF<\/button>/);
    expect(render({ workspace: frozen, outdated: true })).toMatch(/<button(?![^>]*disabled)[^>]*>Gerar PDF<\/button>/);
  });

  it("guides a branch operator who can export but cannot update the draft team", () => {
    const workspace = fixture();
    workspace.workforce = { needsSync: true };
    const access: EscalaClientAccess = {
      channel: "USERNAME",
      roleLabel: "Operador",
      administrator: false,
      allBranches: false,
      branches: [{ code: "08", label: "Filial sintética", capabilities: ["workspace.read", "export.schedule.pdf"] }],
    };
    const html = render({ workspace, access });
    expect(html).toContain("Peça a alguém com permissão para atualizar a equipe deste rascunho.");
    expect(html).not.toContain('href="#escala-workforce-sync"');
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Gerar PDF<\/button>/);
    workspace.workforce = { needsSync: false };
    const pending = render({ workspace, access, dirty: true });
    expect(pending).toContain("Seu acesso não permite salvar estas alterações.");
    expect(pending).not.toContain("o salvamento será confirmado");
    expect(pending).toMatch(/<button[^>]*disabled=""[^>]*>Gerar PDF<\/button>/);
    expect(render({ workspace, access })).toMatch(/<button(?![^>]*disabled)[^>]*>Gerar PDF<\/button>/);
    expect(render({ workspace, dirty: true })).toMatch(/<button(?![^>]*disabled)[^>]*>Gerar PDF<\/button>/);
  });

  it.each([true, false])("offers a marked draft PDF with a weekly hours error regardless of the regeneration flag (%s)", needsRegeneration => {
    const workspace = fixture();
    workspace.input.needsRegeneration = needsRegeneration;
    if (!workspace.validation) throw new Error("Expected synthetic validation");
    workspace.validation = {
      ...workspace.validation,
      valid: false,
      readyToPublish: false,
      issues: [{ code: "WEEKLY_LIMIT", message: "Jornada de referência acima do limite.", severity: "ERROR" }],
    };
    const html = render({ workspace, outdated: true });
    expect(html).toContain("Rascunho para conferência.");
    expect(html).toMatch(/<button(?![^>]*disabled)[^>]*>Gerar PDF do rascunho<\/button>/);
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Gerar XLSX<\/button>/);
    expect(approval(html)).toMatch(/<button[^>]*disabled=""[^>]*>Publicar proposta<\/button>/);
    expect(render({ workspace, outdated: true, anonymous: true })).not.toContain("PDF do rascunho");
  });
});
