/**
 * Correspondência entre as regras do modelo (Python) e os códigos do verificador (TypeScript),
 * diferenças conhecidas e contagem do teste diferencial. Ver verify-differential.mjs.
 */

const UNAVAILABLE = [
  "CLOSED_DATE",
  "ABSENCE_OCCUPIED",
  "HOLIDAY_OCCUPIED",
  "OFF_OCCUPIED",
  "HOLIDAY_CLOSURE",
  "PRESERVACAO_ABSENCE_CHANGED",
];
const STRUCTURE = ["PRESERVACAO_ABSENCE_CHANGED", "HOLIDAY_INVALID", "HOLIDAY_CLOSURE", "CLOSED_DATE", "SCHEDULE_MODE", "DAY_PENDING"];
const WEEK_COUNT = ["FIVE_BY_TWO"];

/** Regra do modelo -> códigos do verificador que expressam a mesma regra (basta um). */
const RULE_CODES = {
  INDISPONIVEL_TURNO: UNAVAILABLE,
  INDISPONIVEL_SEM_HORARIO: UNAVAILABLE,
  ESTRUTURA_DIA: STRUCTURE,
  ESTRUTURA_TURNO: STRUCTURE,
  PRESERVACAO_AUSENCIA_FERIADO: STRUCTURE,
  SABADO_SEM_FOLGA: ["SATURDAY_REST_FORBIDDEN"],
  SOMENTE_HORARIOS: ["HOURS_ONLY_CHANGED"],
  FIM_DE_SEMANA_FIXO: ["FIXED_WEEKEND_WEEKDAY_REST", "FIXED_OFF"],
  FOLGA_FIXA: ["FIXED_OFF"],
  FERIADO_DEZEMBRO: ["FERIADO_DEZEMBRO"],
  FERIADO_ABERTO_SEM_FOLGA: ["HOLIDAY_REST"],
  BLOQUEIO: ["PRESERVACAO_LOCK_CHANGED", "HOURS_ONLY_CHANGED", "SELECAO_MANUAL", "REST_ONLY_CHANGED"],
  FDS_FIXO_DIAS: ["FIVE_BY_TWO", "WORK_STREAK"],
  FDS_FIXO_CARGA: ["WEEKLY_MINUTES"],
  TRANSICAO_UMA_FOLGA: WEEK_COUNT,
  SEMANA_DIAS_TRABALHO: WEEK_COUNT,
  SEMANA_FOLGAS: WEEK_COUNT,
  SEMANA_PARCIAL_DIAS: ["FIVE_BY_TWO", "WORK_STREAK"],
  SEMANA_CORTADA_FOLGAS: WEEK_COUNT,
  SEMANA_CARGA_EXATA: ["WEEKLY_MINUTES", "WEEKLY_LIMIT", "MIXED_42_WEEK"],
  SEMANA_CARGA_MAXIMA: ["WEEKLY_LIMIT"],
  MISTA42_DOIS_LONGOS: ["MIXED_42_WEEK"],
  MODO_HORARIO: ["SCHEDULE_MODE"],
  PADRAO_VARIAVEL: ["VARIABLE_REST_PATTERN_FIXED"],
  FOLGAS_SEGUIDAS: ["CONSECUTIVE_REST_LIMIT"],
  TRABALHO_SEGUIDO: ["WORK_STREAK"],
  DOMINGOS_SEGUIDOS: ["SUNDAY_ROTATION"],
  DOMINGOS_OCUPADOS: ["SUNDAY_ROTATION"],
  INTERJORNADA: ["INTER_SHIFT_REST"],
  DESCANSO_SEMANAL: ["WEEKLY_REST"],
  TURNO_SOBRE_FOLGA: ["OFF_OCCUPIED"],
  CONSECUTIVA: ["CONSECUTIVE_OFF", "CONSECUTIVE_OFF_ISOLATED"],
  CONSECUTIVA_FRONTEIRA: ["CONSECUTIVE_OFF"],
  COBERTURA_MINIMA: ["COVERAGE_DEFICIT"],
  TURNO_FECHAMENTO: ["STORE_CLOSING_EXCEEDED"],
  TURNO_BLOCO_MAIOR_QUE_5H: ["TURNO_WORK_BLOCK_LIMIT"],
  TURNO_MISTA42_DURACAO: ["MIXED_42_SHIFT"],
  TURNO_LIMITE_DIARIO: ["DAILY_LIMIT", "DISTRIBUTION_DAILY_LIMIT"],
  TURNO_COMPENSACAO: ["COMPENSATION_REQUIRED"],
  TURNO_INTERVALO_EXCESSIVO: ["MEAL_INTERVAL_EXCESSIVE"],
  TURNO_INTERVALO_CURTO: ["MEAL_INTERVAL"],
  TURNO_MANUAL: ["MANUAL_SHIFT_MISMATCH", "SELECAO_MANUAL"],
  TURNO_NAO_PERMITIDO: ["SHIFT_NOT_ALLOWED"],
  TURNO_REFERENCIA_FIXA: ["REST_ONLY_CHANGED"],
  TURNO_PRESERVADO: ["HOURS_ONLY_CHANGED", "REST_ONLY_CHANGED"],
};

/** Restrições auxiliares do modelo (variáveis de apoio à otimização), sem regra própria. */
const AUXILIARY = new Set(["AUXILIAR", "ABSENCE_AUX", "FIM_DE_SEMANA_AUX", "GUARDA_OTIMIZACAO"]);

const only = (values, ...allowed) => values.length > 0 && values.every(value => allowed.includes(value));
/** O modelo recusa (só por estas regras) e o verificador aceita. */
const solverStricter = ({ roster, codes }, ...rules) => !roster.accepted && !codes.length && only(roster.rules, ...rules);
/** O modelo aceita e o verificador recusa (só por estes códigos). */
const verifierStricter = ({ roster, codes }, ...allowed) => roster.accepted && only(codes, ...allowed);
const approvedHolidayRest = input =>
  [...input.assignments, ...input.employees.flatMap(person => [...(person.planningHistory ?? []), ...(person.planningFuture ?? [])])].some(
    day => day.holidayRestApproved,
  );

/** Histórico com turno que vira o dia sobre um afastamento salvo: conflito dos dados de entrada. */
const overnightHistoryOverAbsence = input => {
  const overnight = new Set(input.shifts.filter(shift => shift.segments.at(-1).end > 1440).map(shift => shift.id));
  const absent = new Set(input.assignments.filter(day => day.kind === "ABSENCE").map(day => `${day.employeeId}\0${day.date}`));
  return input.employees.some(person =>
    [...(person.planningHistory ?? []), ...person.history].some(
      day => overnight.has(day.shiftId) && absent.has(`${person.id}\0${new Date(Date.parse(day.date) + 86_400_000).toISOString().slice(0, 10)}`),
    ),
  );
};

const nextTo = (date, days) => new Date(Date.parse(date) + days * 86_400_000).toISOString().slice(0, 10);

/** Folga na borda do período ao lado de um dia ainda não informado: o verificador não afirma que ela está sozinha. */
const restBesideUnknownDay = ({ record, roster }) =>
  record.input.employees.some(person => {
    if (person.offPattern !== "CONSECUTIVE") return false;
    const known = new Map([...(person.planningHistory ?? []), ...person.history, ...(person.planningFuture ?? [])].map(day => [day.date, day.kind]));
    const current = new Map(roster.assignments.filter(([id]) => id === person.id).map(([, date, kind]) => [date, kind]));
    const rest = date => ["OFF", "HOLIDAY"].includes(current.get(date) ?? known.get(date));
    const unknown = date => (date < record.input.startDate || date > record.input.endDate) && !known.has(date);
    return [...current.keys()].some(date => {
      const beside = [nextTo(date, -1), nextTo(date, 1)];
      return rest(date) && beside.some(unknown) && !beside.some(rest);
    });
  });

/**
 * Diferenças conhecidas, cada uma num único sentido e com condição estreita. Qualquer outra faz o
 * teste falhar. Todas dependem de decisão do dono; estão em linguagem simples no relatório (linha 83).
 */
const KNOWN_DIFFERENCES = {
  // O modelo exige folga vizinha em toda folga comum; o verificador só bloqueia em semana completa com duas
  // e nas demais apenas avisa. Na borda do período, ao lado de um dia não informado, ele nem avisa.
  // O par com o período seguinte é outra regra (CONSECUTIVA_FRONTEIRA): nela qualquer diferença deve falhar.
  CONSECUTIVA_MAIS_ESTRITA: found =>
    (found.warnings.includes("CONSECUTIVE_OFF_ISOLATED") || restBesideUnknownDay(found)) && solverStricter(found, "CONSECUTIVA"),
  // Semana de 13 a 19/12 com seis dias de 8h24: o verificador aceita com aviso; o modelo nunca a monta.
  TRANSICAO_DEZEMBRO_COM_EXCEDENTE: found =>
    found.warnings.includes("DECEMBER_TRANSITION_EXTRA_HOURS") && solverStricter(found, "SEMANA_CARGA_EXATA", "SEMANA_CARGA_MAXIMA"),
  // Folga aprovada no feriado em semana que cruza o período: o modelo só usa a folga a mais quando dias
  // publicados ou bloqueados obrigam; o verificador também a aceita numa data que estava livre.
  FOLGA_A_MAIS_DE_FERIADO_APROVADO: found =>
    approvedHolidayRest(found.record.input) &&
    found.warnings.includes("HOLIDAY_WEEK") &&
    solverStricter(found, "SEMANA_DIAS_TRABALHO", "SEMANA_FOLGAS", "SEMANA_CARGA_EXATA", "SEMANA_CORTADA_FOLGAS"),
  // Três folgas na virada do mês: o período mensal corta a semana no dia 1 só para o verificador.
  TRES_FOLGAS_NA_VIRADA_DO_MES: found =>
    found.warnings.includes("CONSECUTIVE_REST_WEEK_BOUNDARY") && solverStricter(found, "FOLGAS_SEGUIDAS"),
  // Fora de simulação (o aplicativo sempre envia simulação), o modelo descarta o turno que o verificador só avisa.
  COMPENSACAO_FORA_DE_SIMULACAO: found =>
    !found.record.input.simulation && found.warnings.includes("COMPENSATION_REQUIRED") && solverStricter(found, "TURNO_COMPENSACAO"),
  // O modelo não revê o histórico; o verificador recusa o conflito entre o turno noturno e o afastamento.
  HISTORICO_NOTURNO_SOBRE_AFASTAMENTO: found => overnightHistoryOverAbsence(found.record.input) && verifierStricter(found, "ABSENCE_OCCUPIED"),
};

/**
 * Regras que a execução do CI (90 sementes ou mais) precisa ver recusadas pelos dois lados.
 * Ficam fora as raras demais para exigir: excedente de compensação, transição de dezembro com uma folga,
 * turno sobre folga (só com virada de dia), par de folgas na fronteira do período seguinte e a estrutura
 * de turno (o oráculo nunca a quebra sozinha).
 */
const RARE = new Set(["TURNO_COMPENSACAO", "TRANSICAO_UMA_FOLGA", "TURNO_SOBRE_FOLGA", "ESTRUTURA_TURNO", "CONSECUTIVA_FRONTEIRA"]);

export const uncovered = rules => Object.keys(RULE_CODES).filter(rule => !RARE.has(rule) && !rules[rule]);

export function createTally() {
  return { instances: 0, prechecks: 0, feasible: 0, rosters: 0, solverAccepted: 0, known: {}, rules: {}, groups: new Map() };
}

function add(tally, kind, record, roster, codes, detail) {
  const key = JSON.stringify([kind, detail ?? [roster.accepted, roster.rules, codes]]);
  const group = tally.groups.get(key);
  if (group) {
    group.count++;
    if (group.seeds.length < 20 && !group.seeds.includes(record.seed)) group.seeds.push(record.seed);
  } else
    tally.groups.set(key, { kind, detail, solverOk: roster.accepted, rules: roster.rules, codes, count: 1, seeds: [record.seed], source: roster.source });
}

export function compareRoster(tally, record, roster, found, warnings) {
  tally.rosters++;
  // Contrato acima do limite semanal é erro de cadastro, não da grade: o modelo monta dentro do limite
  // e o verificador recusa qualquer grade da pessoa. Também é diferença conhecida.
  const codes = found.filter(code => code !== "CONTRACT_LIMIT");
  if (roster.accepted && codes.length !== found.length) tally.known.CONTRATO_ACIMA_DO_LIMITE = (tally.known.CONTRATO_ACIMA_DO_LIMITE ?? 0) + 1;
  const solverOk = roster.accepted;
  if (solverOk) tally.solverAccepted++;
  const verifierOk = !codes.length;
  if (solverOk !== verifierOk) {
    const known = Object.entries(KNOWN_DIFFERENCES).find(([, matches]) => matches({ record, roster, codes, warnings }));
    if (known) tally.known[known[0]] = (tally.known[known[0]] ?? 0) + 1;
    else add(tally, "veredito", record, roster, codes);
    return;
  }
  if (solverOk) return;
  const rules = roster.rules.filter(rule => !AUXILIARY.has(rule));
  const seen = new Set([...codes, ...warnings]);
  for (const rule of rules) {
    if (!RULE_CODES[rule]) add(tally, "regra sem correspondência", record, roster, codes, rule);
    else if (RULE_CODES[rule].some(code => seen.has(code))) tally.rules[rule] = (tally.rules[rule] ?? 0) + 1;
    // Só conta como falha quando é a única regra quebrada: com várias, uma pode encobrir a outra.
    else if (rules.length === 1 && !roster.partial) add(tally, "regra não apontada pelo verificador", record, roster, codes, rule);
  }
  // No sentido inverso: um código sozinho precisa corresponder a alguma regra quebrada no modelo.
  if (codes.length === 1 && !roster.partial && !rules.some(rule => RULE_CODES[rule]?.includes(codes[0])))
    add(tally, "código sem regra no modelo", record, roster, codes, codes[0]);
}

export function summarize(tally) {
  const { instances, prechecks, feasible, rosters, solverAccepted, known, rules } = tally;
  const divergences = [...tally.groups.values()].sort((a, b) => b.count - a.count);
  return { counts: { instances, prechecks, feasible, rosters, solverAccepted }, known, rules, divergences };
}
