import type { ReviewTarget } from "./validation-guidance";

type RuleGuidance = { title: string; instruction: string; target?: ReviewTarget; action?: string };

/** Orientation for the independent validators: what happened, who is affected, until when and where to fix it. */
export const RULE_GUIDANCE: Record<string, RuleGuidance> = {
  CCT_HOLIDAY_REST: {
    title: "Folga em feriado não compensa o DSR",
    instruction:
      "A cláusula 29 da convenção veda compensar o descanso semanal em feriado. Desative a permissão de folga em feriado nas regras do planejamento ou use a aprovação por pessoa e data, que continua com o administrador.",
    target: "rules",
    action: "Conferir as regras de feriado",
  },
  CCT_HOLIDAY_CERTIFICATE: {
    title: "Certidão sindical do feriado",
    instruction: "O trabalho em feriado depende da certidão sindical conferida. Registre-a nas regras antes do uso definitivo; o rascunho pode continuar.",
    target: "rules",
    action: "Conferir a certidão",
  },
  CCT_SUNDAY_CERTIFICATE: {
    title: "Certidão sindical do domingo",
    instruction: "O trabalho aos domingos depende da certidão sindical conferida. Registre-a nas regras antes do uso definitivo; o rascunho pode continuar.",
    target: "rules",
    action: "Conferir a certidão",
  },
  CCT_NIGHT_CERTIFICATE: {
    title: "Certidão sindical do trabalho noturno",
    instruction: "O horário noturno depende da certidão sindical conferida. Registre-a nas regras ou ajuste o horário da pessoa indicada.",
    target: "rules",
    action: "Conferir a certidão",
  },
  CCT_PUBLIC_SERVICE_PENDING: {
    title: "Atendimento ao público vedado na data",
    instruction:
      "A convenção veda atendimento ao público em 25/12, 01/01 e 01/05. Mantenha a loja fechada nessa data ou confira com a administração a atividade interna da pessoa indicada.",
    target: "rules",
    action: "Conferir a data",
  },
  COLLECTIVE_AGREEMENT_REQUIRED: {
    title: "Acordo coletivo necessário",
    instruction: "O horário indicado só vale com acordo comprovado. Registre o acordo nas regras ou ajuste o horário antes do uso definitivo.",
    target: "rules",
    action: "Conferir o acordo",
  },
  CIVIL_TIME_INVALID: {
    title: "Horário inválido",
    instruction:
      "A entrada, o intervalo ou a saída da pessoa indicada não formam um horário válido naquele dia. Corrija as marcações no horário dela ou escolha outro turno.",
    target: "team",
    action: "Conferir o horário da pessoa",
  },
  CLOSED_DATE: {
    title: "Trabalho em dia de loja fechada",
    instruction:
      "A pessoa indicada tem trabalho em um dia de fechamento da filial. Troque o dia por folga ou retire o fechamento no calendário, se ele estiver errado.",
    target: "roster",
    action: "Conferir o dia fechado",
  },
  CONSECUTIVE_OFF: {
    title: "Folgas consecutivas não respeitadas",
    instruction:
      "A pessoa indicada precisa das folgas seguidas definidas no cadastro. Reponha o par de folgas na grade ou revise as folgas fixas dela em Colaboradores.",
    target: "roster",
    action: "Conferir as folgas",
  },
  CONSECUTIVE_OFF_ISOLATED: {
    title: "Folga isolada",
    instruction:
      "A pessoa indicada tem folgas consecutivas obrigatórias e ficou com uma folga sozinha em semana com feriado ou afastamento. O ajuste é aceito; se preferir, junte a folga a outra na grade.",
    target: "roster",
    action: "Conferir a folga",
  },
  CONSECUTIVE_PENDING: {
    title: "Folga consecutiva depende do mês vizinho",
    instruction:
      "A folga na virada do período depende de um descanso do mês adjacente que ainda não foi informado. Publique ou importe o mês vizinho; não preencha a folga por suposição.",
    target: "team",
    action: "Conferir o mês vizinho",
  },
  CONTRACT_LIMIT: {
    title: "Carga contratual acima do limite",
    instruction: "A carga semanal cadastrada da pessoa indicada supera o limite das regras. Corrija a carga em Colaboradores ou o limite nas regras.",
    target: "team",
    action: "Conferir a carga da pessoa",
  },
  DISABLED_ASSIGNMENT: {
    title: "Dia atribuído a quem está fora da geração",
    instruction: "A pessoa indicada não participa da proposta, mas ainda tem dias na grade. Remova esses dias ou inclua a pessoa na geração em Colaboradores.",
    target: "team",
    action: "Conferir quem entra na geração",
  },
  DISTRIBUTION_DAILY_LIMIT: {
    title: "Jornada diária acima de 8h24",
    instruction: "O horário do dia indicado passa de 8h24 no regime de 42 horas. Escolha um turno de até 8h24 para esse dia.",
    target: "roster",
    action: "Conferir o horário do dia",
  },
  EMPLOYEE_SHIFT_PENDING: {
    title: "Pessoa sem horário de referência",
    instruction:
      "A pessoa indicada não tem horário para planejar ou exportar. Importe o FPRE136 da filial ou informe o horário em Colaboradores; sem isso ela fica fora da contagem por hora.",
    target: "team",
    action: "Conferir horários da equipe",
  },
  ABSENCE_WEEK_REST: {
    title: "Folgas demais na semana com afastamento",
    instruction:
      "O afastamento ocupa o lugar de um dia de trabalho ou de folga. Troque uma folga por trabalho ou peça uma nova proposta. Este aviso não impede a publicação.",
    target: "roster",
    action: "Conferir a semana",
  },
  FIVE_BY_TWO: {
    title: "Semana fora do regime 5×2",
    instruction: "A pessoa indicada não tem cinco dias de trabalho e dois de folga na semana. Ajuste os dias dessa semana na grade ou peça uma nova proposta.",
    target: "roster",
    action: "Conferir a semana",
  },
  HOLIDAY_INVALID: {
    title: "Feriado fechado fora do calendário",
    instruction:
      "Há um feriado fechado marcado em uma data que não consta como fechamento. Confira a data em Conferir feriados do rascunho e refaça a marcação.",
    target: "rules",
    action: "Conferir feriados",
  },
  HOLIDAY_OCCUPIED: {
    title: "Jornada anterior entra no feriado fechado",
    instruction: "O turno do dia anterior termina dentro do feriado fechado. Antecipe a saída desse turno para antes da meia-noite.",
    target: "roster",
    action: "Conferir o dia anterior ao feriado",
  },
  HOLIDAY_REST: {
    title: "Folga em feriado aberto",
    instruction:
      "Este feriado aberto não deve substituir a folga semanal. Escolha outro dia de folga; domingos continuam permitidos. Folga em feriado fechado só vale com aprovação do administrador.",
    target: "roster",
    action: "Conferir a folga",
  },
  HOLIDAY_WEEK: {
    title: "Semana com feriado fechado",
    instruction:
      "O feriado não vira falta nem horas a repor e não substitui a folga semanal sem aprovação do administrador. Nenhuma correção é necessária; a ferramenta não calcula folha.",
    target: "roster",
    action: "Consultar a semana",
  },
  HOLIDAY_WORK: {
    title: "Trabalho em feriado",
    instruction:
      "A pessoa indicada trabalha em feriado. Confira o instrumento coletivo aplicável antes do uso definitivo ou troque o dia por folga aprovada pelo administrador.",
    target: "rules",
    action: "Conferir o feriado",
  },
  INPUT_INVALID: {
    title: "Dados do rascunho inválidos",
    instruction: "O rascunho tem um campo fora do formato aceito. Recarregue a escala; se persistir, volte à última revisão salva e refaça a última alteração.",
    target: "roster",
    action: "Conferir o rascunho",
  },
  MISSING_SCHEDULE: {
    title: "Horário não informado",
    instruction:
      "A pessoa indicada entra nas folgas, mas horas, intervalos e cobertura por hora não foram verificados. Informe o horário ou confirme o modo sem controle de horário antes de publicar.",
    target: "team",
    action: "Conferir horários da equipe",
  },
  NIGHT_CREDIT_PENDING: {
    title: "Crédito noturno a conferir",
    instruction:
      "O horário noturno da pessoa indicada exige conferência do crédito de hora noturna na folha. O sistema não calcula folha; confirme com o departamento pessoal.",
    target: "rules",
    action: "Conferir o horário noturno",
  },
  NIGHT_RULE_PENDING: {
    title: "Regra noturna a conferir",
    instruction: "Há trabalho noturno sem a regra aplicável conferida. Confirme a regra nas regras do planejamento antes do uso definitivo.",
    target: "rules",
    action: "Conferir a regra noturna",
  },
  ORGANIZATION_PENDING: {
    title: "Setor ou cargo em branco",
    instruction: "A pessoa indicada está sem setor ou sem cargo. Preencha os dois em Colaboradores antes de publicar.",
    target: "team",
    action: "Conferir setor e cargo",
  },
  SUNDAY_ROTATION: {
    title: "Domingos seguidos acima do permitido",
    instruction:
      "A pessoa indicada trabalha mais domingos seguidos do que o cadastro permite (padrão: 2 para M e 1 para F). Troque o domingo apontado por folga. A exceção de dois domingos só vale para quem o administrador marcou, e o terceiro seguido continua bloqueado.",
    target: "roster",
    action: "Conferir os domingos",
  },
  SUNDAY_RULE_PENDING: {
    title: "Regra de domingos sem conferência",
    instruction:
      "Dois domingos seguidos exigem o enquadramento conferido na regra do comércio. Informe o sexo cadastral e a regra da pessoa indicada em Colaboradores.",
    target: "team",
    action: "Conferir a regra de domingos",
  },
  UNTIMED_REST_UNVERIFIED: {
    title: "Sem horário fixo: horas não apuradas",
    instruction:
      "O rodízio confere dias, folgas e domingos, mas horas e intervalos entre jornadas não foram apurados nem presumidos. Nenhuma correção é necessária se a pessoa realmente não tem horário fixo.",
    target: "team",
    action: "Consultar a pessoa",
  },
  WEEKLY_LIMIT: {
    title: "Semana acima da carga semanal",
    instruction:
      "A semana da pessoa indicada soma mais horas do que a carga dela. Troque o horário de um dia da semana por um mais curto ou transforme um dia em folga.",
    target: "roster",
    action: "Conferir a semana",
  },
  MANUAL_SHIFT_MISMATCH: {
    title: "Dia fora do horário manual escolhido",
    instruction:
      "Há um dia da pessoa indicada com horário diferente do horário manual definido para o período. Atualize esse dia na grade para o horário escolhido ou refaça a vigência do horário manual.",
    target: "roster",
    action: "Conferir o dia",
  },
  MANUAL_SHIFT_LOCK_CREATED: {
    title: "Horário manual conflita com dia bloqueado",
    instruction: "O horário manual atingiria um dia bloqueado da pessoa indicada. Desbloqueie o dia (administrador) ou escolha uma vigência que não o inclua.",
    target: "roster",
    action: "Conferir o dia bloqueado",
  },
  MANUAL_SHIFT_OUTSIDE_RANGE: {
    title: "Horário manual fora do período",
    instruction: "A vigência do horário manual da pessoa indicada sai do período do planejamento ou do vínculo. Escolha datas dentro do mês e do vínculo.",
    target: "team",
    action: "Conferir a vigência",
  },
  HOURS_REFERENCE_PENDING: {
    title: "Sem horários reais para exportar",
    instruction: "Nenhuma pessoa com jornada controlada tem horário preparado. Importe o FPRE136 da filial ou informe a referência em Colaboradores.",
    target: "team",
    action: "Conferir horários da equipe",
  },
  HOURS_REFERENCES_ONLY: {
    title: "Horários sem folgas",
    instruction: "Este modo gera só os horários e não distribui folgas. Para gerar folgas, escolha o modo de dias e horários em Montar escala.",
    target: "generate",
    action: "Abrir Montar escala",
  },
  HOURS_WEEKLY_REFERENCE_INCOMPATIBLE: {
    title: "Horário não fecha a carga semanal",
    instruction: "O horário de referência da pessoa indicada não resulta na carga semanal dela. Ajuste o horário em Colaboradores ou a carga da pessoa.",
    target: "team",
    action: "Conferir o horário da pessoa",
  },
  ESTIMATED_SECTOR_EMPTY: {
    title: "Setor sem presença estimada",
    instruction:
      "Em algum horário o setor indicado fica sem ninguém pela estimativa. É um aviso: confira com a operação e informe um mínimo se for necessário.",
    target: "coverage",
    action: "Conferir cobertura por setor",
  },
  MIXED_42_SIMULATION: {
    title: "Semana mista de 42h em simulação",
    instruction: "A semana mista de 8h e 9h está só em simulação neste rascunho. Confirme a regra com a administração antes de publicar.",
    target: "rules",
    action: "Conferir a semana mista",
  },
  DAILY_LIMIT: {
    title: "Horário acima do limite diário",
    instruction:
      "O horário do dia indicado soma mais do que o limite diário aprovado nas regras. Escolha um turno mais curto para esse dia ou revise o limite nas regras.",
    target: "roster",
    action: "Conferir o horário do dia",
  },
  FIXED_OFF: {
    title: "Trabalho em dia de folga fixa",
    instruction:
      "A pessoa indicada tem trabalho em um dia de folga fixa aprovada. Troque o dia por folga ou, se a folga fixa mudou, atualize em Colaboradores, Editar colaborador, Folgas semanais deste colaborador.",
    target: "roster",
    action: "Conferir a folga fixa",
  },
  FIXED_WEEKEND_WEEKDAY_REST: {
    title: "Folga comum fora do fim de semana",
    instruction: "Neste planejamento a folga comum precisa cair no sábado ou no domingo. Mova a folga da pessoa indicada para o fim de semana.",
    target: "roster",
    action: "Conferir a folga",
  },
  HOLIDAY_CLOSURE: {
    title: "Feriado fechado sem marcação",
    instruction: "A loja fecha neste feriado. Gere a proposta para marcar FE; o feriado não usa a folga semanal nem vira horas trabalhadas.",
    target: "generate",
    action: "Abrir Montar escala",
  },
  INTER_SHIFT_REST: {
    title: "Descanso entre jornadas insuficiente",
    instruction:
      "A pessoa indicada tem menos descanso entre o fim de um turno e o início do próximo do que o mínimo configurado. Atrase a entrada do dia seguinte ou antecipe a saída do dia anterior.",
    target: "roster",
    action: "Conferir os dois dias",
  },
  MANUAL_SHIFT_DATES: {
    title: "Vigência do horário manual inválida",
    instruction: "A vigência do horário manual precisa estar dentro do planejamento e do vínculo da pessoa indicada. Refaça a escolha com datas dentro do mês.",
    target: "team",
    action: "Conferir a vigência",
  },
  MANUAL_SHIFT_LOCK_CONFLICT: {
    title: "Horário manual atinge trabalho bloqueado",
    instruction:
      "Há um dia bloqueado da pessoa indicada com outro turno dentro da vigência. Revise o bloqueio (administrador) ou escolha outra vigência; a seleção não foi aplicada.",
    target: "roster",
    action: "Conferir o dia bloqueado",
  },
  MANUAL_SHIFT_MISSING: {
    title: "Horário manual não encontrado na revisão",
    instruction: "O turno manual da pessoa indicada não está nesta revisão. Escolha o horário de novo em Colaboradores; os dados já salvos foram preservados.",
    target: "team",
    action: "Escolher o horário de novo",
  },
  MANUAL_SHIFT_SCHEDULE_MODE: {
    title: "Pessoa sem horário controlado",
    instruction:
      "Horário manual exige uma referência de horário controlado. Pessoas ENC ou sem horário não recebem horário inventado: cadastre o horário em Colaboradores primeiro.",
    target: "team",
    action: "Conferir o cadastro da pessoa",
  },
  MANUAL_SHIFT_WEEKLY_HOURS: {
    title: "Horário manual muda a jornada reduzida",
    instruction: "O novo horário da pessoa indicada não mantém a duração da jornada reduzida cadastrada. Mude as marcações sem alterar a duração.",
    target: "team",
    action: "Conferir o horário",
  },
  MIXED_42_SHIFT: {
    title: "Turno fora do cenário misto de 42h",
    instruction: "No cenário misto use 8h ou 9h de trabalho; o dia de 9h tem dois blocos de 4h30 e intervalo de 3h. Troque o turno do dia indicado.",
    target: "roster",
    action: "Conferir o turno",
  },
  MIXED_42_WEEK: {
    title: "Mais de dois dias de 9h na semana",
    instruction: "A jornada mista permite até dois dias de 9h na mesma semana. Troque um dos dias de 9h por 8h.",
    target: "roster",
    action: "Conferir a semana",
  },
  OFF_OCCUPIED: {
    title: "Turno anterior invade a folga",
    instruction: "O turno do dia anterior termina dentro do dia de folga da pessoa indicada. Antecipe a saída desse turno para antes da meia-noite.",
    target: "roster",
    action: "Conferir o dia anterior à folga",
  },
  OUTSIDE_EMPLOYMENT: {
    title: "Dia fora do vínculo",
    instruction:
      "A pessoa indicada tem dia na grade fora do período de vínculo (admissão ou desligamento). Remova o dia ou corrija as datas do vínculo em Colaboradores.",
    target: "team",
    action: "Conferir as datas do vínculo",
  },
  SCHEDULE_MODE: {
    title: "Dia incompatível com o modo de horário",
    instruction: "O tipo do dia não combina com o modo de horário da pessoa indicada (com ou sem horário fixo). Ajuste o dia ou o modo dela em Colaboradores.",
    target: "team",
    action: "Conferir o modo de horário",
  },
  SHIFT_NOT_ALLOWED: {
    title: "Turno não autorizado para a pessoa",
    instruction:
      "O turno do dia indicado não está entre os horários da pessoa. Escolha um dos horários dela ou inclua o turno nos horários dela em Colaboradores.",
    target: "team",
    action: "Conferir os horários da pessoa",
  },
  SHORT_REFERENCE_PRESERVED: {
    title: "Horário reduzido mantido",
    instruction: "A sugestão ajusta as folgas e mantém o horário reduzido da pessoa indicada. Para trocar o horário, use a edição manual ou a importação.",
    target: "team",
    action: "Consultar o horário",
  },
  TURNO_WORK_BLOCK_LIMIT: {
    title: "Período de trabalho longo demais",
    instruction: "Cada período de trabalho de um horário tem limite de duração. Divida o horário da pessoa indicada em dois períodos com intervalo.",
    target: "team",
    action: "Conferir o horário",
  },
  WEEKLY_MINUTES: {
    title: "Semana diferente da carga cadastrada",
    instruction:
      "Os horários desta semana não fecham a carga semanal da pessoa. Em Colaboradores, troque o horário dela por um que feche a carga, ou corrija a carga se o horário estiver certo.",
    target: "roster",
    action: "Conferir a semana",
  },
  WEEKLY_REST: {
    title: "Descanso semanal insuficiente",
    instruction: "O descanso com folga da pessoa indicada ficou abaixo do mínimo configurado. Antecipe a saída antes da folga ou atrase a entrada depois dela.",
    target: "roster",
    action: "Conferir os dias da folga",
  },
};
