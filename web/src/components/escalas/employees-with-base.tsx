"use client";

import type { ComponentProps } from "react";
import { canDisplayEscalaAction, isEscalaAdministrator, useEscalaClientAccess } from "./access-context";
import { Employees } from "./employees";
import { useBranchWorkforce } from "./use-branch-workforce";

type Props = Omit<ComponentProps<typeof Employees>, "base"> & { refreshKey?: number; onBaseChanged?: () => void };

/** Lista da equipe; em rascunho ligado à Base Global, a lista e a ficha lateral usam a mesma leitura da base. */
export function TeamEmployees({ linked, refreshKey, onBaseChanged, ...props }: Props & { linked: boolean }) {
  return linked ? <LinkedEmployees key={props.input.branchCode} refreshKey={refreshKey} onBaseChanged={onBaseChanged} {...props} />
    : <Employees {...props} />;
}

function LinkedEmployees({ refreshKey, onBaseChanged, ...props }: Props) {
  const access = useEscalaClientAccess();
  const branchCode = props.input.branchCode;
  const canChangeShift = canDisplayEscalaAction(access, "shift.manage", branchCode);
  const canEditSex = isEscalaAdministrator(access) && canDisplayEscalaAction(access, "settings.manage", branchCode);
  const base = useBranchWorkforce(branchCode, { refreshKey, onChanged: onBaseChanged, canChangeShift });
  return <Employees {...props} base={{ ...base, branchCode, canChangeShift, canEditSex }} />;
}
