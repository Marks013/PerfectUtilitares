import type { EscalaEmployee } from "@/lib/escalas/types";

function searchText(value: string) {
  return value.normalize("NFD").replace(/\p{M}/gu, "").toLocaleLowerCase("pt-BR").trim();
}
export function indexEmployees(employees: readonly EscalaEmployee[]) {
  return employees.map(employee => ({ employee,
    text: searchText(`${employee.name} ${employee.registration} ${employee.sector} ${employee.role}`),
  }));
}
export function searchEmployees(index: ReturnType<typeof indexEmployees>, query: string) {
  const words = searchText(query).split(/\s+/u).filter(Boolean);
  return index.filter(item => words.every(word => item.text.includes(word))).map(item => item.employee);
}
