"use client";

import { useState } from "react";
import textStyles from "../styles/text.module.css";
import { PersonDrawer } from "./person-drawer";
import { PersonForm } from "../workforce/workforce-person-forms";
import type { BaseTeam } from "../workforce/workforce-record";
import { Button } from "@/components/ui/button";

/** Cadastro de pessoa nova na Base Global, na mesma ficha lateral das demais. */
export function NewPerson({ base, onCreated }: { base: BaseTeam; onCreated: (registration: string) => void }) {
  const [open, setOpen] = useState(false);
  const unknownBranch = Boolean(base.snapshot && !base.snapshot.catalogs.length);
  return (
    <>
      <Button
        type="button"
        variant="primary"
        aria-haspopup="dialog"
        disabled={!base.snapshot || unknownBranch}
        onClick={() => {
          base.setNotice("");
          setOpen(true);
        }}
      >
        Incluir pessoa
      </Button>
      {unknownBranch && <p className={textStyles.muted}>A filial precisa constar na base global antes do cadastro manual.</p>}
      {open && (
        <PersonDrawer
          title="Incluir pessoa"
          subtitle={`Filial ${base.branchCode}`}
          active="record"
          onTab={() => {}}
          onClose={() => setOpen(false)}
          tabs={[
            {
              id: "record",
              label: "Cadastro",
              content: () => (
                <>
                  {base.error && (
                    <p role="alert" className={textStyles.errorText}>
                      {base.error}
                    </p>
                  )}
                  <PersonForm
                    disabled={base.disabled}
                    mutate={base.mutate}
                    onCreated={registration => {
                      setOpen(false);
                      onCreated(registration);
                    }}
                  />
                </>
              ),
            },
          ]}
        />
      )}
    </>
  );
}
