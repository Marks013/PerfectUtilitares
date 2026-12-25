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

describe("linhas de pessoa que pareciam título", () => {
  const anterior = row({ matricula: "1", nome: "ANA SILVA", cargo: "CAIXA", horas: ["08:00", "12:00", "14:00", "18:00"] });
  const sabado = row({ marcador: "Sábado", horas: ["09:00", "13:00", "", ""] });
  const nomes = (linhas: ReturnType<typeof lerLinhasParaValidacao>) => linhas.map(linha => [linha.matricula, linha.nome]);

  it.each([
    ["nome com mais de 40 caracteres e sem cargo", "MARIA APARECIDA DOS SANTOS OLIVEIRA FERREIRA LIMA"],
    ["SETOR dentro de um sobrenome", "JOSE ROSETORRES"],
    ["PLANALTO como sobrenome", "CARLOS DO PLANALTO"],
    ["DIVISÃO no sobrenome", "PAULO DA DIVISÃO"],
    ["LTDA dentro de um nome", "ALTDARIO SOUZA"],
  ])("mantém a pessoa e o sábado dela: %s", (_caso, nome) => {
    const linhas = lerLinhasParaValidacao([anterior, row({ matricula: "2", nome, horas: ["09:00", "12:00", "13:00", "18:00"] }), sabado], config);
    expect(nomes(linhas)).toEqual([
      ["1", "ANA SILVA"],
      ["2", nome],
      ["2", nome],
    ]);
  });

  it("mantém o nome longo sem horário quando há matrícula, apontando o horário vazio", () => {
    const nome = "MARIA APARECIDA DOS SANTOS OLIVEIRA FERREIRA LIMA";
    const [linha] = lerLinhasParaValidacao([row({ matricula: "2", nome })], config);
    expect(linha).toMatchObject({ nome, erroEntrada: "Horário não preenchido para este colaborador." });
  });

  it.each([
    ["empresa", { nome: "SUPERMERCADOS PLANALTO LTDA" }],
    ["empresa com código", { matricula: "0001", nome: "SUPERMERCADOS PLANALTO LTDA" }],
    ["sociedade anônima", { nome: "COMERCIAL EXEMPLO S.A." }],
    ["setor", { nome: "SETOR: AÇOUGUE" }],
    ["setores", { nome: "SETORES DA LOJA" }],
    ["seção", { nome: "SEÇÃO PADARIA" }],
    ["departamento", { matricula: "3", nome: "DEPARTAMENTO PESSOAL" }],
    ["título longo", { nome: "RELAÇÃO GERAL DE JORNADAS DA LOJA CENTRAL DE DOURADOS" }],
    ["título com número solto numa coluna de horário", { nome: "SUPERMERCADOS PLANALTO LTDA", horas: ["", "", "", "1"] }],
  ])("continua ignorando o título de %s sem deslocar o sábado", (_caso, titulo) => {
    const linhas = lerLinhasParaValidacao([anterior, row(titulo), sabado], config);
    expect(nomes(linhas)).toEqual([
      ["1", "ANA SILVA"],
      ["1", "ANA SILVA"],
    ]);
  });
});

it("não descarta o sábado incompleto de uma pessoa com PLANALTO no sobrenome", () => {
  const linhas = lerLinhasParaValidacao(
    [
      row({ matricula: "2", nome: "CARLOS DO PLANALTO", horas: ["09:00", "12:00", "13:00", "18:00"] }),
      row({ marcador: "Sábado", horas: ["09:00", "", "", ""] }),
    ],
    config,
  );
  expect(linhas.map(linha => [linha.matricula, Boolean(linha.linhaSabado), linha.erroEntrada?.split(".")[0]])).toEqual([
    ["2", false, undefined],
    ["2", true, "Marcação incompleta"],
  ]);
});
