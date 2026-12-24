"use client";

import { useState } from "react";
import { isEscalaAdministrator, useEscalaClientAccess } from "../access-context";
import { SidePanel } from "@/components/admin/side-panel";
import permissionsStyles from "./permission-table.module.css";
import { CatalogScope } from "../shift-catalog/use-catalog-task";
import { EscalaCompanyImports } from "../workforce/workforce-panel";
import { PayrollCodesImport } from "./payroll-codes-import";
import { Button } from "@/components/ui/button";

const reports = [
  { id: "EMPLOYEES", name: "Colaboradores", code: "FPRE136", use: "Cria e atualiza a equipe e os horários" },
  { id: "ABSENCES", name: "Afastamentos", code: "FPHI105", use: "Lança férias, licenças e atestados" },
  { id: "DEMOGRAPHICS", name: "Sexo cadastral", code: "FPRE129", use: "Completa o cadastro da equipe" },
  { id: "CODES", name: "Códigos da folha", code: "FPRE113", use: "Traz os códigos de horário da folha" },
] as const;

export function CompanyImports() {
  const access = useEscalaClientAccess();
  const [open, setOpen] = useState<(typeof reports)[number]["id"] | null>(null);
  const [busy, setBusy] = useState(false);
  const report = reports.find(item => item.id === open);
  return (
    <>
      <div className={permissionsStyles.permissionScroller}>
        <table className={`${permissionsStyles.permissionTable} ${permissionsStyles.fitTable}`}>
          <thead>
            <tr>
              <th scope="col">Arquivo</th>
              <th scope="col">Para que serve</th>
              <th scope="col">Ação</th>
            </tr>
          </thead>
          <tbody>
            {reports.map((item, index) => (
              <tr key={item.id}>
                <th scope="row">
                  {item.name} ({item.code})
                </th>
                <td>{item.use}</td>
                <td>
                  <Button
                    type="button"
                    variant={index ? "default" : "primary"}
                    aria-haspopup="dialog"
                    aria-label={`Importar ${item.name} (${item.code})`}
                    onClick={() => setOpen(item.id)}
                  >
                    Importar
                  </Button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {report && (
        <SidePanel
          key={report.id}
          title={`Importar ${report.name.toLowerCase()}`}
          subtitle={`Arquivo ${report.code}`}
          onClose={() => setOpen(null)}
          locked={busy}
        >
          {report.id === "CODES" ? (
            <CatalogScope allowed={isEscalaAdministrator(access)}>
              <PayrollCodesImport onBusyChange={setBusy} />
            </CatalogScope>
          ) : (
            <EscalaCompanyImports purpose={report.id} onBusyChange={setBusy} />
          )}
        </SidePanel>
      )}
    </>
  );
}
