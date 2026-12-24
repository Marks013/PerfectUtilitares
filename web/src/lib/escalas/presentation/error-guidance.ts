/**
 * Standard orientation for every EscalaError: the server message says what happened, to whom and when;
 * this adds where to correct it and, for stale or forbidden requests, what to do next.
 */
const AREAS: readonly (readonly [RegExp, string])[] = [
  [/^ESCALA_CLOCK_SUGGESTION_DISABLED$/, "“O que gerar?”, dentro do rascunho"],
  [/^(?:ESCALA_)?(?:WORKFORCE|FPRE129)/, "Escalas > Base de pessoal"],
  [/^(?:ESCALA_)?(?:TRAINING|TRANSFER)/, "Realocação e treinamento, dentro do rascunho"],
  [/^(?:ESCALA_)?(?:HOLIDAY|MUNICIPAL|CALENDAR|CCT_HOLIDAY|CIVIL_MONTH|DECEMBER|MANUAL_HOLIDAY)/, "Conferir feriados e fechamentos, dentro do rascunho"],
  [/^(?:ESCALA_)?CLOSING/, "Fechamento da loja, nas regras do rascunho"],
  [/^(?:ESCALA_)?(?:PERIOD|REPORT|VACATION|OPERATIONAL|OPERATION|COMPARISON)/, "Relatórios do planejamento (período, férias e operacional)"],
  [/^(?:ESCALA_)?(?:WORKBOOK|IMPORT_XLSX)/, "Importar planilha (XLSX), dentro do rascunho"],
  [/^(?:ESCALA_)?(?:ABSENCE)/, "Afastamentos do colaborador, na equipe do rascunho"],
  [/^(?:ESCALA_)?(?:IMPORT|IMPORTED)/, "Equipe > Importar, dentro do rascunho"],
  [/^TURNO_VALIDATOR/, "Catálogo de turnos > Validador"],
  [/^TURNO_(?:PAYROLL|FPRE113)/, "Catálogo de turnos > Códigos da folha"],
  [/^TURNO_(?:EXPORT|MANIFEST)/, "Catálogo de turnos > Exportação"],
  [/^TURNO_/, "Catálogo de turnos"],
  [
    /^(?:ESCALA_)?(?:MANUAL_SHIFT|SHIFT|MEAL|DAILY_LIMIT|MIXED_42|REDUCED_CLOCK|HOURS|CONTINUITY_SHIFT|REST_ONLY|MEAL_INTERVAL)/,
    "Colaboradores > horários da pessoa",
  ],
  [/^(?:ESCALA_)?(?:FIXED|EMPLOYEE|DUPLICATE_REGISTRATION|IDENTITY|LEGACY|MANUAL_WORK|SETUP)/, "Colaboradores > Editar colaborador"],
  [
    /^(?:ESCALA_)?(?:OPERATOR|INVALID_OPERATOR|CONFIG|INVALID_APPROVED_POLICY|ACCESS|BRANCH_FORBIDDEN|TENANT|DENIED|ACTION_FORBIDDEN|EXTENDED_WRITES)/,
    "Acessos e configurações (administrador)",
  ],
  [/^ESCALA_REVISION_(?:ADMIN_ONLY|INVALID|TRAINING_CHANGED|TEAM_CHANGED)$/, "Histórico de revisões, dentro do rascunho (administrador)"],
  [/^(?:ESCALA_)?(?:DELETE|REOPEN|PUBLISHED|NOT_PUBLISHED|REVISION|STALE_REVISION|ALREADY_EXISTS|NOT_FOUND|NOT_READY)/, "Lista de planejamentos"],
  [
    /^(?:ESCALA_)?(?:LOCKED|COVERAGE|FROZEN|PROPOSAL|SCENARIO|MONTHLY|FIRST_ENTRY|PROTECTED|INVALID|EXPORT|OPERATION|REFERENCE|CCT|CONTINUITY|SHIFT|CALENDAR)/,
    "Grade do rascunho",
  ],
];

const NEXT_STEPS: readonly (readonly [RegExp, string])[] = [
  [/(?:^|_)(?:STALE|CHANGED)(?:_|$)|REVISION_CONFLICT|PREVIEW_CHANGED/, "Recarregue o rascunho e confira os dados atuais antes de repetir; nada foi perdido."],
  [/FORBIDDEN|DENIED|ADMIN_ONLY|ADMIN_REQUIRED|ACCESS_REQUIRED/, "Peça a um administrador com acesso a esta filial."],
  [/PAUSED|UNAVAILABLE/, "O recurso está pausado ou indisponível agora; tente de novo mais tarde ou fale com o administrador."],
];

export function errorArea(code: string) {
  return AREAS.find(([pattern]) => pattern.test(code))?.[1];
}

export function errorGuidance(code: string) {
  const area = errorArea(code);
  const next = NEXT_STEPS.find(([pattern]) => pattern.test(code))?.[1];
  return [area ? `Onde corrigir: ${area}.` : "", next ?? ""].filter(Boolean).join(" ");
}

/** The message shown to the person: the server text plus the standard orientation, never twice. */
export function messageWithGuidance(code: string, message: string) {
  const guidance = errorGuidance(code);
  return guidance && !message.includes("Onde corrigir:") ? `${message} ${guidance}` : message;
}
