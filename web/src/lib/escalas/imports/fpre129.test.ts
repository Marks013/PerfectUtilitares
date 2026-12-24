import { describe, expect, it } from "vitest";
import { parseFpre129Report } from "./fpre129";

const page = (number: number, company = "001") => [
  `${company},"Empresa sintética",02/12/2026,Pág.,${number}`,
  "Relação de Empregados",
  "",
  "Cad.,Nome,Admissão,D.Nascim.,Idade,Menor",
];
const branch = (code: string) => `Filial:,${code},-,Unidade sintética`;
const sex = (code: string) => `Sexo:,${code},-,Descrição`;
const employee = (registration: string) => `${registration},"Pessoa sintética, com vírgula",01/01/2020,01/01/1990,36,`;
const subtotal = (adults = 1, minors = 0) => [`Total de Maiores do Sexo:,${adults}`, `Total de Menores do Sexo:,${minors}`];
const pageMarker = "FPRE129.COL";
const report = (secondCompany = "1", secondRegistration = "002") =>
  [
    ...page(1),
    branch("0007"),
    sex("M"),
    employee("001"),
    pageMarker,
    ...page(2, secondCompany),
    ...subtotal(),
    "Total da Filial:,1",
    branch("8"),
    sex("F"),
    employee(secondRegistration),
    ...subtotal(0, 1),
    "Total da Filial:,1",
    "Total Geral:,2",
    pageMarker,
  ].join("\r\n");

describe("FPRE129 de Escalas", () => {
  it("keeps group context across pages and returns only identifiers and sex", () => {
    expect(parseFpre129Report(report())).toEqual({
      companyCode: "1",
      records: [
        { branchCode: "07", registration: "001", sex: "M" },
        { branchCode: "08", registration: "002", sex: "F" },
      ],
    });
  });

  it.each([
    ["second company", report("2"), /^Linha 9: .*mais de uma empresa\. Exporte uma empresa por vez\.$/],
    ["duplicate padded registration across branches", report("1", "0001"), /Matrícula repetida ou ambígua/],
    ["unknown sex", report().replace(sex("M"), sex("X")), /Código de sexo inválido/],
    ["missing group", report().replace(`${sex("M")}\r\n`, ""), /Colaborador sem filial ou sexo/],
    ["new group before closing previous one", report().replace(employee("001"), sex("F")), /grupo anterior incompleto/],
    ["malformed employee", report().replace(employee("001"), "001,Pessoa sintética"), /Linha de colaborador incompleta/],
    ["wrong group count", report().replace("Total de Maiores do Sexo:,1", "Total de Maiores do Sexo:,2"), /Subtotais de sexo divergem/],
    ["wrong branch count", report().replace("Total da Filial:,1", "Total da Filial:,2"), /Total da filial diverge/],
    ["wrong grand total", report().replace("Total Geral:,2", "Total Geral:,3"), /Total geral diverge/],
    ["missing report identifier", report().replace(pageMarker, "FPRE136.COL"), /Linha de colaborador incompleta/],
    ["missing page", report().replace("Pág.,2", "Pág.,3"), /numeração de página inválida/],
    ["truncated report", report().replace(/Total Geral:[\s\S]*$/, ""), /Relatório incompleto/],
  ])("refuses %s", (_scenario, csv, message) => {
    expect(() => parseFpre129Report(csv)).toThrow(message);
  });

  it("does not expose the malformed employee payload from a CSV parser error", () => {
    const broken = report().replace(employee("001"), '001,"Nome protegido');
    expect(() => parseFpre129Report(broken)).toThrow(/^Linha \d+: Não foi possível ler o CSV\. Exporte de novo o FPRE129 completo, sem editar o CSV\.$/);
  });
});
