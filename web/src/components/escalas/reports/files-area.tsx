"use client";

import { Download, Upload } from "lucide-react";
import type { ReactNode } from "react";
import styles from "./files-area.module.css";
import { Button } from "@/components/ui/button";

export type FilesTab = "download" | "import";

const tabs = [
  { id: "download", label: "Baixar arquivos", icon: Download },
  { id: "import", label: "Importar planilha", icon: Upload },
] as const;

/** Aba Arquivos em coluna estreita, separando o que sai do que entra. Os dois lados ficam
 *  montados para que trocar de lado não perca a planilha em conferência. */
export function FilesArea({ tab, onTab, downloads, importer }: { tab: FilesTab; onTab: (tab: FilesTab) => void; downloads: ReactNode; importer: ReactNode }) {
  const active = importer ? tab : "download";
  return (
    <div className={styles.column}>
      {importer && (
        <fieldset className={styles.tabs}>
          <legend className="sr-only">O que fazer com os arquivos</legend>
          {tabs.map(({ id, label, icon: Icon }) => (
            <Button key={id} type="button" aria-pressed={active === id} onClick={() => onTab(id)}>
              <Icon size={18} aria-hidden="true" />
              {label}
            </Button>
          ))}
        </fieldset>
      )}
      <div className={styles.stack} hidden={active !== "download"}>
        {downloads}
      </div>
      {importer && <div hidden={active !== "import"}>{importer}</div>}
    </div>
  );
}
