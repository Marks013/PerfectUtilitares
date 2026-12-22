import { JORNADA_CONFIG } from "./default-rules";
import {
  calcularDuracaoMinutos,
  formatarDuracao,
  formatarDuracaoLegivel,
  formatarIntervalo,
  parseHorario,
} from "./time";
import type {
  DiaValido,
  JornadaExceptionInput,
  JornadaRuleInput,
  JornadaValidationResult,
} from "./types";

function sameDuration(ruleDuration: number, duration: number): boolean {
  return ruleDuration === duration;
}

export function getRule(
  rules: JornadaRuleInput[],
  duracaoMinutos: number,
  tipoDia: DiaValido,
) {
  return rules.find(
    (rule) =>
      rule.active !== false &&
      sameDuration(rule.duracaoMinutos, duracaoMinutos) &&
      rule.diasValidos.includes(tipoDia),
  );
}

export function createUnmatchedDurationMessages(
  rules: JornadaRuleInput[],
  duracaoMinutos: number,
  tipoDia: DiaValido,
  periodos: readonly [number] | readonly [number, number],
): string[] {
  const ativas = rules.filter(
    (rule) => rule.active !== false && rule.diasValidos.includes(tipoDia),
  );
  const duracoes = [...new Set(ativas.map((rule) => rule.duracaoMinutos))]
    .sort((a, b) => a - b);
  const messages = [
    `Total informado: ${formatarDuracao(duracaoMinutos)}. Não existe regra ativa para esta duração neste tipo de dia.`,
  ];
  if (!duracoes.length) return messages;

  const distance = Math.min(...duracoes.map((total) => Math.abs(total - duracaoMinutos)));
  const nearestRules = ativas.filter((rule) => Math.abs(rule.duracaoMinutos - duracaoMinutos) === distance);
  if (nearestRules.length === 1) {
    const [reference] = nearestRules;
    const limite = reference.limitePeriodoMinutos;
    const nomes = periodos.length === 1 ? ["Período único"] : ["Primeiro período", "Segundo período"];
    messages.push(
      `Regra mais próxima, apenas como referência: ${formatarDuracao(reference.duracaoMinutos)} de trabalho, com limite de ${formatarDuracao(limite)} por período. O total informado está ${distance} min ${duracaoMinutos > reference.duracaoMinutos ? "acima" : "abaixo"} dessa duração.`,
    );
    periodos.forEach((minutos, index) => {
      if (minutos > limite) {
        messages.push(`${nomes[index]}: ${formatarDuracao(minutos)}, ${minutos - limite} min acima do limite de ${formatarDuracao(limite)} dessa referência.`);
      }
    });
  }
  messages.push(`Jornadas ativas: ${duracoes.map(formatarDuracao).join(", ")}.`);
  return messages;
}

export function createError(
  mensagem: string,
  tipoDia: DiaValido,
  horariosNormalizado: string,
): JornadaValidationResult {
  return {
    valido: false,
    mensagem,
    tipoDia,
    horariosNormalizado,
  };
}

export function extractFirstAndLast(horariosNormalizado: string) {
  const parsed = horariosNormalizado.split(" ").map(parseHorario);

  if (parsed.length < 2 || parsed.some((value) => value == null)) {
    return null;
  }

  return {
    first: parsed[0] as number,
    last: parsed[parsed.length - 1] as number,
  };
}

/** As duas jornadas são de dias seguidos: a segunda sempre começa no dia depois da primeira. */
export function calcularInterjornadaMinutos(
  primeira: { first: number; last: number },
  segunda: { first: number },
) {
  const viraMeiaNoite = primeira.last < primeira.first;
  const descanso = segunda.first - primeira.last + (viraMeiaNoite ? 0 : 24 * 60);
  return Math.max(0, descanso);
}

export function createInterjornadaMessage(intervaloMinutos: number, prefix = "Interjornada") {
  const minimoHoras = JORNADA_CONFIG.interjornadaMinimaMinutos / 60;

  if (intervaloMinutos >= JORNADA_CONFIG.interjornadaMinimaMinutos) {
    return `${prefix} válida: ${formatarDuracaoLegivel(intervaloMinutos)} entre a saída da primeira jornada e a entrada da próxima.`;
  }

  return `${prefix} insuficiente: ${formatarDuracaoLegivel(intervaloMinutos)} entre uma jornada e outra. O mínimo exigido é ${minimoHoras}h.`;
}

export function createPeriodosMessage(periodo1: number, periodo2: number): string {
  return `Primeiro período trabalhado: ${formatarDuracaoLegivel(periodo1)}\nSegundo período trabalhado: ${formatarDuracaoLegivel(periodo2)}`;
}

export function createFormatoDetalhadoMessage(horariosNormalizado: string, mensagem: string) {
  const pontos = horariosNormalizado.split(" ");
  const invalido = pontos.find((ponto) => parseHorario(ponto) == null);
  const detalhes: string[] = [];

  if (pontos.length >= 2) {
    const inicio1 = parseHorario(pontos[0]);
    const fim1 = parseHorario(pontos[1]);
    detalhes.push(
      inicio1 != null && fim1 != null && inicio1 < fim1
        ? `Primeiro período trabalhado: ${formatarDuracaoLegivel(
            calcularDuracaoMinutos(inicio1, fim1),
          )}`
        : "Primeiro período: não calculado",
    );
  }

  if (pontos.length >= 4) {
    const inicio2 = parseHorario(pontos[2]);
    const fim2 = parseHorario(pontos[3]);
    detalhes.push(
      inicio2 != null && fim2 != null && inicio2 < fim2
        ? `Segundo período trabalhado: ${formatarDuracaoLegivel(
            calcularDuracaoMinutos(inicio2, fim2),
          )}`
        : "Segundo período: não calculado",
    );
  }

  const motivo = invalido
    ? `Horário incompleto ou inválido: ${invalido}. Use o formato HH:MM, entre 00:00 e 23:59.`
    : pontos.length !== 2 && pontos.length !== 4
      ? `Quantidade de horários inválida: informe 2 horários (entrada e saída) ou 4 horários (entrada, saída para intervalo, retorno e saída final). Horários recebidos: ${pontos.length}.`
      : mensagem;

  return [motivo, ...detalhes].join("\n");
}

export function addPeriodosDetalhe(erros: string[], periodosDetalhe: string): string {
  if (!periodosDetalhe) return erros.join("\n");

  return [...erros, periodosDetalhe].join("\n");
}

export function findAuthorizedException(
  exceptions: JornadaExceptionInput[],
  tipoDia: DiaValido,
  horariosNormalizado: string,
) {
  return exceptions.find((exception) => {
    if (exception.active === false) return false;

    return tipoDia === "sabado"
      ? exception.sabadoNormalizado === horariosNormalizado
      : exception.horariosNormalizado === horariosNormalizado;
  });
}

export function buildExceptionResult({
  exception,
  tipoDia,
  horariosNormalizado,
  duracaoMinutos,
  intervaloMinutos,
  buscarCodigo,
}: {
  exception: JornadaExceptionInput;
  tipoDia: DiaValido;
  horariosNormalizado: string;
  duracaoMinutos: number;
  intervaloMinutos: number | null;
  buscarCodigo?: (horariosNormalizado: string) => string | null | undefined;
}): JornadaValidationResult {
  const duracaoCalculada = formatarDuracao(duracaoMinutos);
  const nome = exception.nome?.trim() || "exceção autorizada";
  const horasSemanais =
    tipoDia === "util" && duracaoMinutos === 480 && exception.sabadoNormalizado
      ? 44
      : undefined;

  return {
    valido: true,
    mensagem: `Jornada válida por exceção autorizada: ${nome}`,
    duracaoCalculada,
    tipoDia,
    codigo: buscarCodigo?.(horariosNormalizado) ?? undefined,
    horasSemanais,
    horasMensais: horasSemanais ? horasSemanais * 5 : undefined,
    intervalo:
      intervaloMinutos == null ? undefined : formatarIntervalo(intervaloMinutos),
    horariosNormalizado,
    excecaoId: exception.id,
  };
}

export function createMissingSaturdayComplementMessage(exceptionName: string) {
  return `Esta exceção autorizada exige complemento de sábado. Informe também a jornada de sábado cadastrada para fechar 44h semanais. Exceção: ${exceptionName}.`;
}
