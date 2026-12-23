import type { EscalaEmployee } from "@/lib/escalas/types";

function searchText(value: string) {
  return value.normalize("NFD").replace(/\p{M}/gu, "").toLocaleLowerCase("pt-BR").trim();
}
type Searchable = Pick<EscalaEmployee, "id" | "name" | "registration" | "sector" | "role">;
export function indexEmployees<T extends Searchable>(employees: readonly T[]) {
  return employees.map(employee => ({ employee,
    text: searchText(`${employee.name} ${employee.registration} ${employee.sector} ${employee.role}`),
  }));
}
export function searchEmployees<T>(index: readonly { employee: T; text: string }[], query: string) {
  const words = searchText(query).split(/\s+/u).filter(Boolean);
  return index.filter(item => words.every(word => item.text.includes(word))).map(item => item.employee);
}
