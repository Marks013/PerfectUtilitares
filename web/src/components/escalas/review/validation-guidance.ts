import type { EscalaIssue } from "@/lib/escalas/types";
import { RULE_GUIDANCE } from "./validation-guidance-rules";

export type ReviewTarget = "generate" | "rules" | "coverage" | "team" | "roster" | "intervals";
type Guidance = { title: string; instruction: string; target?: ReviewTarget; action?: string };

const GUIDANCE: Record<string, Guidance> = {
  ...RULE_GUIDANCE,
  SATURDAY_REST_FORBIDDEN: {
    title: "Folga de sábado na sugestão automática",
    instruction:
      "A sugestão preserva as folgas de sábado já definidas como fixas ou bloqueadas. Para manter um sábado específico, marque e bloqueie essa folga na grade antes de gerar.",
    target: "generate",
    action: "Abrir Montar escala",
  },
  STORE_CLOSING_EXCEEDED: {
    title: "Saída depois do fechamento",
    instruction: "Confira a saída do turno e escolha um horário que termine até o fechamento da filial, mantendo a carga e o intervalo da jornada.",
    target: "roster",
    action: "Conferir o horário na escala",
  },
  CONSECUTIVE_REST_LIMIT: {
    title: "Mais de duas folgas comuns seguidas",
    instruction: "Redistribua uma das folgas comuns. Preserve o afastamento, o feriado fechado e os dias protegidos.",
    target: "roster",
    action: "Conferir as folgas",
  },
  CONSECUTIVE_REST_WEEK_BOUNDARY: {
    title: "Três folgas na virada da semana",
    instruction: "Confira a cobertura da equipe nesses dias. A sequência, por si só, não impede a aprovação ou publicação.",
    target: "roster",
    action: "Conferir as folgas",
  },
  WORK_STREAK: {
    title: "Mais de cinco dias consecutivos",
    instruction:
      "Interrompa a sequência com uma folga ou gere uma proposta atualizada. O limite vale também entre semanas e meses, quando há histórico disponível.",
    target: "roster",
    action: "Conferir sequência na escala",
  },
  FIVE_BY_TWO_POLICY_OUTDATED: {
    title: "Recalcular o modelo 5×2",
    instruction: "A revisão usa um limite antigo. Gere e aplique novamente para conferir a escala com no máximo cinco dias consecutivos.",
    target: "generate",
    action: "Abrir Montar escala",
  },
  SIMULATION_SHORT_MEAL_FLEX: {
    title: "Intervalo curto flexibilizado nesta simulação",
    instruction:
      "Nesta simulação, foi dispensado o intervalo mínimo de 15 minutos em jornadas acima de quatro e até seis horas. Isso não dispensa intervalos de jornadas maiores nem certifica regularidade. Confira os horários afetados.",
    target: "intervals",
    action: "Ver opção de pausa nesta simulação",
  },
  MATRIZ_CONTINUOUS_PHONE_SHIFT: {
    title: "Horário contínuo de telefonista",
    instruction: "Confira o código e o horário registrados. A escala manteve as 6h contínuas, sem inserir uma pausa fictícia.",
    target: "team",
    action: "Conferir horários da equipe",
  },
  DECEMBER_TRANSITION_EXTRA_HOURS: {
    title: "Horas acima da carga na semana de transição",
    instruction: "Confira com a administração as 8h24 acima da carga da semana de 13 a 19/12. O registro do excedente não altera a jornada contratual.",
    target: "rules",
    action: "Conferir a transição",
  },
  INDIVIDUAL_SUNDAY_EXCEPTION: {
    title: "Dois domingos pela exceção individual",
    instruction:
      "A opção vale só para o colaborador indicado. Confira com a administração quando ela se aplica. O terceiro domingo seguido continua bloqueado.",
    target: "team",
    action: "Conferir cadastro do colaborador",
  },
  MEAL_INTERVAL: {
    title: "Intervalo insuficiente no horário proposto",
    instruction: "Confira os períodos de trabalho e o intervalo do turno indicado. Intervalo e duração total da jornada são medidas diferentes.",
    target: "team",
    action: "Conferir o horário do colaborador",
  },
  MEAL_INTERVAL_EXCESSIVE: {
    title: "Pausa maior que duas horas",
    instruction: "Confira o intervalo desse horário. O rascunho pode continuar; antes do uso definitivo, ajuste a pausa ou confira a exceção específica.",
    target: "team",
    action: "Conferir intervalo do colaborador",
  },
  ABSENCE_OCCUPIED: {
    title: "Horário invade um afastamento",
    instruction: "O turno anterior termina dentro de um dia de afastamento. Ajuste esse horário; o afastamento deve ser mantido.",
    target: "roster",
    action: "Conferir dia anterior ao afastamento",
  },
  ABSENCE_AVAILABILITY: {
    title: "Disponibilidade reduzida por afastamento",
    instruction:
      "O afastamento reduz a disponibilidade no período informado. Nenhuma correção é necessária por esse tratamento; confira as datas somente se o registro estiver incorreto.",
    target: "roster",
    action: "Consultar afastamento do colaborador",
  },
  EMPLOYMENT_AVAILABILITY: {
    title: "Disponibilidade limitada pelo vínculo",
    instruction:
      "A admissão ou o encerramento do vínculo limita os dias disponíveis da semana, não a jornada contratual. Nenhuma correção é necessária se as datas estiverem corretas.",
    target: "team",
    action: "Consultar datas do vínculo",
  },
  HISTORY_UNVERIFIED: {
    title: "Continuidade anterior não conferida",
    instruction:
      "O cálculo usa apenas o histórico conhecido. Para conferir a passagem entre períodos, acrescente os registros reais anteriores; não preencha folgas por suposição.",
    target: "team",
    action: "Conferir histórico disponível",
  },
  HISTORY_UNKNOWN: {
    title: "Histórico anterior não informado",
    instruction: "É possível continuar a simulação, mas a continuidade anterior permanece sem conferência. Informe registros reais somente quando disponíveis.",
    target: "team",
    action: "Conferir histórico disponível",
  },
  SCHEDULE_UNVERIFIED: {
    title: "Folgas planejadas, sem horário fixo",
    instruction:
      "As folgas são planejadas normalmente. Sem horário informado, essas pessoas ficam fora da contagem por hora. Se houver um horário conhecido, acrescente-o ao cadastro.",
    target: "team",
    action: "Conferir horários não informados",
  },
  SCENARIO_OUTDATED: {
    title: "Atualizar a proposta",
    instruction: "O cenário mudou. Gere e aplique uma nova proposta para atualizar horários, folgas e cobertura, depois salve a revisão.",
    target: "generate",
    action: "Abrir Montar escala",
  },
  DAY_PENDING: {
    title: "Folgas ainda não geradas",
    instruction: "Peça uma sugestão em massa. O sistema distribui trabalho e folgas para toda a equipe incluída, preservando as decisões bloqueadas.",
    target: "generate",
    action: "Abrir Montar escala",
  },
  POLICY_PENDING: {
    title: "Referência documental opcional",
    instruction: "Você pode gerar, exportar e publicar internamente. A ausência de documentos não altera as regras do cenário nem confirma conformidade.",
  },
  POLICY_VALIDITY: {
    title: "Referência fora da vigência",
    instruction: "A referência salva não cobre todo o período. Isso não bloqueia o planejamento nem a publicação interna.",
    target: "rules",
    action: "Consultar referência",
  },
  CCT_VALIDITY: {
    title: "Convenção como referência",
    instruction: "O período está fora da vigência cadastrada. A escala continua utilizável, sem considerar a convenção vencida uma autorização.",
    target: "rules",
    action: "Consultar referência",
  },
  COVERAGE_PENDING: {
    title: "Faixas sem estimativa de cobertura",
    instruction: "Confira a presença prevista pelos horários da grade. As estimativas são calculadas automaticamente quando há dados suficientes.",
    target: "coverage",
    action: "Consultar cobertura por setor",
  },
  COVERAGE_REVIEW_PENDING: {
    title: "Referência automática de cobertura",
    instruction: "A estimativa ajuda a conferir a distribuição da equipe. Informe mínimos quando houver uma necessidade operacional conhecida.",
    target: "coverage",
    action: "Consultar cobertura por setor",
  },
  ESTIMATED_COVERAGE_GAP: {
    title: "Presença prevista abaixo da estimativa",
    instruction: "Compare as faixas com a operação real e avalie os horários da equipe. Os mínimos confirmados aparecem separadamente.",
    target: "coverage",
    action: "Conferir faixas abaixo da estimativa",
  },
  COVERAGE_DEFICIT: {
    title: "Cobertura confirmada não atendida",
    instruction:
      "A proposta não atende a um mínimo operacional já confirmado. Ajuste os turnos ou a equipe e gere novamente. Esse mínimo continua obrigatório.",
    target: "coverage",
    action: "Conferir mínimo confirmado",
  },
  EMPLOYEES_PENDING: {
    title: "Importar a equipe",
    instruction: "Use o FPRE136 da filial. Um único arquivo fornece os colaboradores e seus horários de referência.",
    target: "team",
    action: "Ir para importação",
  },
  ACTIVE_EMPLOYEES_PENDING: {
    title: "Nenhum colaborador incluído",
    instruction: "Confira quem está fora da geração e os motivos antes de continuar.",
    target: "team",
    action: "Conferir equipe",
  },
  SHIFTS_PENDING: {
    title: "Preparar os horários da equipe",
    instruction:
      "A sugestão em massa prepara horários compatíveis quando há referência suficiente. Cadastros sem adaptação segura ficam identificados para conferência.",
    target: "generate",
    action: "Abrir Montar escala",
  },
  TRANSITION_WEEK_PENDING: {
    title: "Confirmar a semana de mudança da jornada",
    instruction: "A escala atravessa uma redução da carga legal. Confira a adoção da carga menor para a semana completa.",
    target: "rules",
    action: "Conferir a transição",
  },
  COMPENSATION_REQUIRED: {
    title: "Conferir a autorização da jornada",
    instruction: "A distribuição acima da jornada diária padrão depende da autorização aplicável. Informe os dados reais do instrumento ou ajuste os horários.",
    target: "rules",
    action: "Conferir autorização",
  },
  COVERAGE: {
    title: "Equipe insuficiente em algumas faixas",
    instruction: "Confira os mínimos por setor e os horários disponíveis. A solução precisa preservar os descansos e a cobertura cadastrada.",
    target: "coverage",
    action: "Conferir cobertura",
  },
};

const INFORMATION_CODES = new Set([
  "POLICY_PENDING",
  "POLICY_VALIDITY",
  "CCT_VALIDITY",
  "COMPENSATION_REQUIRED",
  "COLLECTIVE_AGREEMENT_REQUIRED",
  "CCT_SUNDAY_CERTIFICATE",
  "CCT_HOLIDAY_CERTIFICATE",
  "CCT_NIGHT_CERTIFICATE",
  "SCHEDULE_UNVERIFIED",
  "SHORT_REFERENCE_PRESERVED",
  "HISTORY_UNVERIFIED",
  "HISTORY_UNKNOWN",
  "NIGHT_REVIEW",
  "COVERAGE_PENDING",
  "COVERAGE_REVIEW_PENDING",
]);

const PERMITTED_RULE_WARNING_CODES = new Set(["INDIVIDUAL_SUNDAY_EXCEPTION", "MATRIZ_CONTINUOUS_PHONE_SHIFT", "DECEMBER_TRANSITION_EXTRA_HOURS"]);

export function shouldShowReviewIssue(issue: Pick<EscalaIssue, "code" | "severity">) {
  return issue.severity !== "WARNING" || !PERMITTED_RULE_WARNING_CODES.has(issue.code);
}

/** Presentation only: the original validation and publication decision stay unchanged. */
export function isReviewInformation(code: string, severity: EscalaIssue["severity"]) {
  return severity !== "ERROR" && INFORMATION_CODES.has(code);
}

export function reviewNoticeText(code: string): { title: string; message: string } | undefined {
  const text: Record<string, { title: string; message: string }> = {
    POLICY_PENDING: {
      title: "Referência documental opcional",
      message: "Você pode gerar, revisar, exportar e publicar internamente. Isso não certifica conformidade nem altera as regras configuradas.",
    },
    POLICY_VALIDITY: {
      title: "Referência fora da vigência",
      message: "A referência salva não cobre todas as datas. Ela permanece informativa, sem bloquear a publicação interna.",
    },
    SCHEDULE_UNVERIFIED: {
      title: "Folgas planejadas, sem horário fixo",
      message: "Essas pessoas participam das folgas. Como não têm horário informado, ficam fora da contagem de pessoas por hora.",
    },
    SHORT_REFERENCE_PRESERVED: {
      title: "Horário reduzido mantido",
      message: "A sugestão ajusta as folgas. Para trocar o horário, use a edição manual ou a importação.",
    },
    HISTORY_UNVERIFIED: {
      title: "Sem dados do mês anterior",
      message: "A proposta usa os dias conhecidos. Se precisar conferir a passagem entre meses, acrescente o histórico real.",
    },
    HISTORY_UNKNOWN: { title: "Sem dados do mês anterior", message: "O histórico é opcional para o rascunho. Informe somente os dias que você conhece." },
    COVERAGE_PENDING: {
      title: "Faixas sem estimativa de cobertura",
      message: "A presença prevista vem da grade. As estimativas são calculadas automaticamente quando há dados suficientes.",
    },
    COVERAGE_REVIEW_PENDING: {
      title: "Cobertura sugerida automaticamente",
      message: "Use a estimativa para conferir a distribuição da equipe. Os mínimos confirmados aparecem separadamente.",
    },
    COMPENSATION_REQUIRED: {
      title: "Jornada acima da diária padrão no rascunho",
      message: "A proposta usa a jornada escolhida. A autorização necessária deve ser conferida antes do uso definitivo.",
    },
  };
  return text[code];
}

/** One actionable group per cause; every original issue remains available in details. */
export function groupValidationIssues(issues: EscalaIssue[]) {
  const groups = new Map<string, { key: string; severity: EscalaIssue["severity"]; guidance: Guidance; issues: EscalaIssue[] }>();
  for (const issue of issues) {
    const key = `${issue.severity}:${issue.code}`;
    const current = groups.get(key);
    if (current) current.issues.push(issue);
    else
      groups.set(key, {
        key,
        severity: issue.severity,
        guidance: GUIDANCE[issue.code] ?? {
          title: issue.severity === "WARNING" ? "Limite da conferência" : issue.severity === "ERROR" ? "Ajuste necessário na escala" : "Conferência necessária",
          instruction: issue.message,
          ...(issue.severity === "ERROR" ? { target: "roster" as const, action: "Conferir grade" } : {}),
        },
        issues: [issue],
      });
  }
  const priority = { ERROR: 0, PENDING: 1, WARNING: 2 };
  return [...groups.values()].sort(
    (a, b) => priority[a.severity] - priority[b.severity] || Number(a.issues[0].code === "DAY_PENDING") - Number(b.issues[0].code === "DAY_PENDING"),
  );
}
