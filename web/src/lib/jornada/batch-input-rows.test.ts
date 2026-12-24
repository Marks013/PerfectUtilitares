import { describe, expect, it } from "vitest";
import { lerLinhasParaValidacao } from "./batch-input";
import { DEFAULT_JORNADA_BATCH_CONFIG } from "./batch-validation";

const config = { ...DEFAULT_JORNADA_BATCH_CONFIG, usarHorariosAgrupados: false, linhaInicio: 1 };

// Colunas do relatório: matrícula (A), nome (C), cargo (E), marcador (H) e marcações (I, K, L, N).
function row({ matricula = "", nome = "", cargo = "", marcador = "", horas = ["", "", "", ""] }) {
  const cells: unknown[] = Array.from({ length: 14 }, () => "");
  cells[0] = matricula;
  cells[2] = nome;
  cells[4] = cargo;
  cells[7] = marcador;
  [8, 10, 11, 13].forEach((column, index) => {
    cells[column] = horas[index];
  });
  return cells;
}

describe("linhas individuais da validação em lote", () => {
  it("não confunde o sobrenome Quadros com o cabeçalho e mantém o sábado da própria pessoa", () => {
    const linhas = lerLinhasParaValidacao(
      [
        row({ matricula: "1", nome: "ANA SILVA", cargo: "CAIXA", horas: ["08:00", "12:00", "14:00", "18:00"] }),
        row({ matricula: "2", nome: "JOSE DE QUADROS", cargo: "REPOSITOR", horas: ["09:00", "12:00", "13:00", "18:00"] }),
        row({ marcador: "Sábado", horas: ["09:00", "13:00", "", ""] }),
      ],
      config,
    );
    expect(linhas.map(linha => [linha.matricula, linha.nome])).toEqual([
      ["1", "ANA SILVA"],
      ["2", "JOSE DE QUADROS"],
      ["2", "JOSE DE QUADROS"],
    ]);
  });

  it.each(["Nome", "NOME DO FUNCIONÁRIO", "Quadro de Horários", "QUADRO", "Funcionários", "Horários"])("continua ignorando o cabeçalho %s", nome => {
    expect(lerLinhasParaValidacao([row({ nome, horas: ["08:00", "12:00", "", ""] })], config)).toEqual([]);
  });

  it.each([
    ["saídas vazias", ["08:00", "", "12:00", ""]],
    ["segunda saída vazia", ["08:00", "12:00", "14:00", ""]],
    ["primeira entrada vazia", ["", "12:00", "14:00", "18:00"]],
  ])("aponta marcação faltando: %s", (_label, horas) => {
    const [linha] = lerLinhasParaValidacao([row({ matricula: "3", nome: "BIA", horas })], config);
    expect(linha.erroEntrada).toContain("Marcação incompleta");
  });

  it.each([
    ["um período só", ["08:00", "12:00", "", ""], ["08:00", "12:00"]],
    ["segundo período zerado", ["08:00", "12:00", "00:00", "00:00"], ["08:00", "12:00"]],
    ["primeiro período zerado", ["00:00", "00:00", "13:00", "17:00"], ["13:00", "17:00"]],
  ])("aceita %s", (_label, horas, esperado) => {
    const [linha] = lerLinhasParaValidacao([row({ matricula: "4", nome: "CAIO", horas })], config);
    expect(linha.erroEntrada).toBeUndefined();
    expect(linha.horarios).toEqual(esperado);
  });
});
