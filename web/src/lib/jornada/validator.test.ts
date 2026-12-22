import { describe, expect, it } from "vitest";
import { DEFAULT_JORNADA_RULES } from "./default-rules";
import {
  validarJornadaComInterjornada,
  validarJornadaManual,
} from "./validator";

const regra42h = {
  nome: "Jornada de 08:24",
  duracaoMinutos: 504,
  horasSemanais: 42,
  horasMensais: 210,
  intervaloMin: 60,
  intervaloMax: 120,
  limitePeriodoMinutos: 270,
  diasValidos: ["util"],
};

describe("validarJornadaManual", () => {
  it("valida jornada simples de 4 horas", () => {
    const result = validarJornadaManual({ horarios: "08:00 12:00" });

    expect(result.valido).toBe(true);
    expect(result.duracaoCalculada).toBe("04:00");
    expect(result.horasSemanais).toBe(24);
    expect(result.horasMensais).toBe(120);
  });

  it("rejeita jornada de 4 horas com intervalo", () => {
    const result = validarJornadaManual({
      horarios: "08:00 10:00 11:00 13:00",
    });

    expect(result.valido).toBe(false);
    expect(result.mensagem).toContain("04:00 não deve ter intervalo");
    expect(result.mensagem).toContain("Informe apenas 2 horários");
  });

  it("rejeita jornada de 6 horas como segunda a sexta", () => {
    const result = validarJornadaManual({
      horarios: "08:00 12:00 14:00 16:00",
    });

    expect(result.valido).toBe(false);
    expect(result.mensagem).toContain("Total informado: 06:00");
  });

  it("valida jornada de 5h50 com intervalo de 15 minutos", () => {
    const result = validarJornadaManual({
      horarios: "08:00 11:00 11:15 14:05",
    });

    expect(result.valido).toBe(true);
    expect(result.duracaoCalculada).toBe("05:50");
    expect(result.intervalo).toBe("00:15");
  });

  it("rejeita jornada de 5h50 com intervalo diferente de 15 minutos", () => {
    const result = validarJornadaManual({
      horarios: "08:00 11:00 11:30 14:20",
    });

    expect(result.valido).toBe(false);
    expect(result.mensagem).toContain("Intervalo excessivo");
  });

  it("valida jornada de 7h20 com almoço de 1 hora", () => {
    const result = validarJornadaManual({
      horarios: "08:00 12:00 13:00 16:20",
    });

    expect(result.valido).toBe(true);
    expect(result.duracaoCalculada).toBe("07:20");
    expect(result.intervalo).toBe("01:00");
  });

  it("valida jornada de 8 horas com intervalo", () => {
    const result = validarJornadaManual({
      horarios: "08:00 12:00 13:00 17:00",
    });

    expect(result.valido).toBe(true);
    expect(result.duracaoCalculada).toBe("08:00");
    expect(result.horasSemanais).toBe(44);
    expect(result.intervalo).toBe("01:00");
  });

  it("rejeita formato inválido", () => {
    const result = validarJornadaManual({ horarios: "08:00 25:00" });

    expect(result.valido).toBe(false);
    expect(result.mensagem).toContain("Horário incompleto ou inválido: 25:00");
    expect(result.mensagem).toContain("Use o formato HH:MM");
  });

  it("detalha quando falta horario para fechar os pares", () => {
    const result = validarJornadaManual({
      horarios: "08:00 12:00 15:00",
    });

    expect(result.valido).toBe(false);
    expect(result.mensagem).toContain("Horários recebidos: 3");
    expect(result.mensagem).toContain("Primeiro período trabalhado: 4h");
  });

  it("detalha horario incompleto ou com digitos a mais", () => {
    const incompleto = validarJornadaManual({
      horarios: "08:00 12:00 15:00 16:0",
    });
    const excesso = validarJornadaManual({
      horarios: "08:000 12:00 15:00 18:00",
    });

    expect(incompleto.valido).toBe(false);
    expect(incompleto.mensagem).toContain("16:0");
    expect(excesso.valido).toBe(false);
    expect(excesso.mensagem).toContain("08:000");
  });

  it("rejeita intervalo insuficiente", () => {
    const result = validarJornadaManual({
      horarios: "08:00 12:00 12:10 16:10",
    });

    expect(result.valido).toBe(false);
    expect(result.mensagem).toContain("Intervalo insuficiente");
  });

  it("rejeita periodos antes ou depois do almoco acima de 4 horas", () => {
    const result = validarJornadaManual({
      horarios: "07:00 11:30 12:30 16:00",
    });

    expect(result.valido).toBe(false);
    expect(result.mensagem).toContain("Primeiro período");
    expect(result.mensagem).toContain("excede 4h");
    expect(result.mensagem).toContain("limite de 04:00");
  });

  it("aceita limite configurado de 5 horas antes do intervalo", () => {
    const rules = DEFAULT_JORNADA_RULES.map((rule) =>
      rule.duracaoMinutos === 480 && rule.diasValidos.includes("util")
        ? { ...rule, limitePeriodoMinutos: 300 }
        : rule,
    );
    const result = validarJornadaManual(
      { horarios: "07:00 12:00 13:00 16:00" },
      rules,
    );

    expect(result.valido).toBe(true);
    expect(result.duracaoCalculada).toBe("08:00");
  });

  it("aceita uma nova jornada de 5 horas sem lista fixa de durações", () => {
    const result = validarJornadaManual(
      { horarios: "07:00 12:00" },
      [
        ...DEFAULT_JORNADA_RULES,
        {
          nome: "Jornada de 05:00",
          duracaoMinutos: 300,
          horasSemanais: 30,
          horasMensais: 150,
          intervaloMin: 0,
          intervaloMax: 0,
          limitePeriodoMinutos: 300,
          diasValidos: ["util"],
          active: true,
        },
      ],
    );

    expect(result.valido).toBe(true);
    expect(result.duracaoCalculada).toBe("05:00");
  });

  it("aceita jornada fora da regra quando existe exceção autorizada", () => {
    const result = validarJornadaManual(
      {
        horarios: "08:00 11:30 13:30 18:01",
      },
      undefined,
      undefined,
      [
        {
          id: "exc_001",
          nome: "Acordo gerência",
          horariosNormalizado: "08:00 11:30 13:30 18:01",
          active: true,
        },
      ],
    );

    expect(result.valido).toBe(true);
    expect(result.excecaoId).toBe("exc_001");
    expect(result.mensagem).toContain("exceção autorizada");
  });

  it.each([
    ["08:00 13:00 14:00 19:00", true],
    ["08:00 13:00 14:00 19:01", false],
    ["07:00 17:01", false],
  ])("faz o teto de 10h valer na validação manual mesmo com exceção para %s", (horarios, valido) => {
    const result = validarJornadaManual({ horarios }, [], undefined, [
      { id: "exc_teto", nome: "Horário autorizado", horariosNormalizado: horarios, active: true },
    ]);
    expect(result.valido).toBe(valido);
    if (valido) expect(result.excecaoId).toBe("exc_teto");
    else expect(result.mensagem).toContain("excede o limite diário de 10h");
  });

  it.each([
    ["08:00 12:12 12:42 16:54", false],
    ["08:00 12:12 13:12 17:24", true],
  ])("mantém o intervalo mínimo de 08:24 com exceção de horário: %s", (horarios, valido) => {
    const result = validarJornadaManual({ horarios }, [regra42h], undefined, [
      { id: "exc_42h", nome: "Horário específico", horariosNormalizado: horarios, active: true },
    ]);
    expect(result.valido).toBe(valido);
    if (valido) expect(result.excecaoId).toBe("exc_42h");
    else expect(result.mensagem).toContain("Mínimo exigido: 1h");
  });

  it("rejeita exceção de 08:00 com sábado quando validada sem complemento", () => {
    const result = validarJornadaManual(
      {
        horarios: "08:00 12:00 12:30 16:30",
        exigirSabadoComplementar: true,
      },
      undefined,
      undefined,
      [
        {
          id: "exc_001",
          nome: "Acordo gerência",
          horariosNormalizado: "08:00 12:00 12:30 16:30",
          sabadoNormalizado: "08:00 12:00",
          active: true,
        },
      ],
    );

    expect(result.valido).toBe(false);
    expect(result.mensagem).toContain("exige complemento de sábado");
    expect(result.mensagem).toContain("44h semanais");
  });

  it("separa a duração sem regra da comparação dos períodos", () => {
    const result = validarJornadaManual({
      horarios: "06:00 12:00 13:00 19:30",
    });

    expect(result.valido).toBe(false);
    expect(result.mensagem.split("\n")[0]).toContain("Total informado: 12:30");
    expect(result.mensagem).toContain("Primeiro período: 06:00, 120 min acima do limite de 04:00 dessa referência.");
    expect(result.mensagem).toContain("Segundo período: 06:30, 150 min acima do limite de 04:00 dessa referência.");
    expect(result.mensagem).not.toContain("Tempo total dentro da mesma jornada");
    expect(result.mensagem).not.toContain("interjornada");
  });

  it("diagnostica 08:34 comparando com a regra ativa de 08:24 e teto de 04:30", () => {
    const result = validarJornadaManual({ horarios: "07:50 11:00 13:00 18:24" }, [
      ...DEFAULT_JORNADA_RULES,
      regra42h,
      { ...regra42h, duracaoMinutos: 514, limitePeriodoMinutos: 240, active: false },
      { ...regra42h, duracaoMinutos: 514, limitePeriodoMinutos: 240, diasValidos: ["domingo"] },
    ]);

    expect(result.valido).toBe(false);
    expect(result.mensagem.split("\n")[0]).toBe("Total informado: 08:34. Não existe regra ativa para esta duração neste tipo de dia.");
    expect(result.mensagem).toContain("08:24 de trabalho, com limite de 04:30 por período");
    expect(result.mensagem).toContain("10 min acima dessa duração");
    expect(result.mensagem).toContain("Segundo período: 05:24, 54 min acima do limite de 04:30 dessa referência.");
    expect(result.mensagem).not.toContain("limite de 04:00");
  });

  it("não indica uma regra de referência quando há empate na duração", () => {
    const result = validarJornadaManual({ horarios: "07:50 11:00 13:00 18:24" }, [
      regra42h,
      { ...regra42h, nome: "Jornada de 08:44", duracaoMinutos: 524 },
    ]);

    expect(result.valido).toBe(false);
    expect(result.mensagem).toContain("Jornadas ativas: 08:24, 08:44.");
    expect(result.mensagem).not.toContain("Regra mais próxima");
    expect(result.mensagem).not.toContain("limite por período");
  });

  it("aceita 08:24 com trecho de 04:30 e recusa a mesma duração com trecho de 04:34", () => {
    const noLimite = validarJornadaManual({ horarios: "07:50 11:44 13:00 17:30" }, [regra42h]);
    const excedente = validarJornadaManual({ horarios: "07:50 11:40 13:00 17:34" }, [regra42h]);

    expect(noLimite).toMatchObject({ valido: true, duracaoCalculada: "08:24", horasSemanais: 42 });
    expect(excedente.valido).toBe(false);
    expect(excedente.mensagem).toContain("limite de 04:30 configurado na regra");
    expect(excedente.mensagem).not.toContain("apenas como referência");
  });
});

describe("validarJornadaComInterjornada", () => {
  it("valida interjornada de 11 horas", () => {
    const result = validarJornadaComInterjornada({
      modo: "interjornada",
      horarios1: "08:00 12:00 13:00 17:00",
      horarios2: "04:00 08:00 09:00 13:00",
    });

    expect(result.valido).toBe(true);
    expect(result.interjornadaMinutos).toBe(660);
    expect(result.mensagemInterjornada).toContain("Interjornada");
  });

  it("rejeita interjornada menor que 11 horas", () => {
    const result = validarJornadaComInterjornada({
      modo: "interjornada",
      horarios1: "13:00 17:00 18:00 22:00",
      horarios2: "06:00 10:00 11:00 15:00",
    });

    expect(result.jornada1.valido).toBe(true);
    expect(result.jornada2.valido).toBe(true);
    expect(result.valido).toBe(false);
    expect(result.interjornadaMinutos).toBe(8 * 60);
    expect(result.mensagemInterjornada).toContain("Interjornada");
  });

  it("conta a segunda jornada no dia seguinte mesmo quando ela começa depois da saída da primeira", () => {
    const result = validarJornadaComInterjornada({
      modo: "interjornada",
      horarios1: "06:00 10:00 11:00 14:20",
      horarios2: "15:00 19:00 20:00 23:20",
    });

    expect(result.valido).toBe(true);
    expect(result.interjornadaMinutos).toBe(24 * 60 + 40);
  });

  it("valida sexta e sabado combinado 8h + 4h", () => {
    const result = validarJornadaComInterjornada({
      modo: "sabado-combinado",
      horarios1: "08:00 12:00 13:00 17:00",
      horarios2: "08:00 12:00",
    });

    expect(result.valido).toBe(true);
    expect(result.jornada1.duracaoCalculada).toBe("08:00");
    expect(result.jornada2.duracaoCalculada).toBe("04:00");
    expect(result.jornada2.horasSemanais).toBe(44);
    expect(result.jornada2.horasMensais).toBe(220);
    expect(result.mensagemInterjornada).toContain("semanais");
  });

  it("valida sexta e sabado combinado quando a principal usa exceção autorizada", () => {
    const result = validarJornadaComInterjornada(
      {
        modo: "sabado-combinado",
        horarios1: "08:00 12:00 12:30 16:30",
        horarios2: "08:00 12:00",
        validarInterjornada: false,
      },
      undefined,
      undefined,
      [
        {
          id: "exc_002",
          nome: "Escala especial",
          horariosNormalizado: "08:00 12:00 12:30 16:30",
          sabadoNormalizado: "08:00 12:00",
          active: true,
        },
      ],
    );

    expect(result.valido).toBe(true);
    expect(result.jornada1.excecaoId).toBe("exc_002");
    expect(result.jornada1.duracaoCalculada).toBe("08:00");
    expect(result.jornada2.duracaoCalculada).toBe("04:00");
  });

  it("mantem sabado combinado valido quando a interjornada opcional esta desligada", () => {
    const result = validarJornadaComInterjornada({
      modo: "sabado-combinado",
      horarios1: "08:00 12:00 13:00 17:00",
      horarios2: "17:30 21:30",
      validarInterjornada: false,
    });

    expect(result.valido).toBe(true);
    expect(result.mensagemInterjornada).toContain("Interjornada não avaliada");
    expect(result.jornada2.horasSemanais).toBe(44);
    expect(result.jornada2.horasMensais).toBe(220);
  });

  it("conta o descanso de sexta a sábado em dias seguidos", () => {
    const folgado = validarJornadaComInterjornada({
      modo: "sabado-combinado",
      horarios1: "06:00 10:00 11:00 15:00",
      horarios2: "16:00 20:00",
    });
    expect(folgado).toMatchObject({ valido: true, interjornadaMinutos: 25 * 60 });

    const curto = validarJornadaComInterjornada({
      modo: "sabado-combinado",
      horarios1: "13:00 17:00 18:00 22:00",
      horarios2: "06:00 10:00",
    });
    expect(curto).toMatchObject({ valido: false, interjornadaMinutos: 8 * 60 });
  });

  it("detalha duracao dos periodos em erro de intervalo excessivo", () => {
    const result = validarJornadaManual({
      horarios: "08:00 12:00 15:00 18:20",
    });

    expect(result.valido).toBe(false);
    expect(result.mensagem).not.toContain("Tempo total dentro da mesma jornada");
    expect(result.mensagem).not.toContain("interjornada");
    expect(result.mensagem).toContain("Intervalo excessivo");
    expect(result.mensagem).toContain("Primeiro período trabalhado: 4h");
    expect(result.mensagem).toContain("Segundo período trabalhado: 3h20");
  });

  it("nao mistura limite de interjornada na validacao de uma unica jornada", () => {
    const result = validarJornadaManual({
      horarios: "10:40 14:00 16:00 21:00",
    });

    expect(result.valido).toBe(false);
    expect(result.mensagem).toContain("Segundo período: 05:00, 60 min acima do limite de 04:00 dessa referência.");
    expect(result.mensagem).toContain("Total informado: 08:20");
    expect(result.mensagem).not.toContain("Tempo total dentro da mesma jornada");
    expect(result.mensagem).not.toContain("interjornada");
    expect(result.mensagem).not.toContain("10h20");
  });

  it("rejeita sabado combinado sem jornada principal de 8h", () => {
    const result = validarJornadaComInterjornada({
      modo: "sabado-combinado",
      horarios1: "08:00 12:00",
      horarios2: "08:00 12:00",
    });

    expect(result.jornada1.valido).toBe(true);
    expect(result.jornada2.valido).toBe(false);
    expect(result.jornada2.mensagem).toContain("jornada válida de 08:00");
  });
});
