"use client";

import type { ComponentProps } from "react";
import { canDisplayEscalaAction, isEscalaAdministrator, useEscalaClientAccess } from "../access-context";
import { Employees } from "./employees";
import { useBranchWorkforce } from "../workforce/use-branch-workforce";
import type { BaseTeam } from "../workforce/workforce-record";

type Props = Omit<ComponentProps<typeof Employees>, "base"> & { refreshKey?: number; onBaseChanged?: () => void } & Pick<
    BaseTeam,
    "onTrainingStatus" | "trainingWritePending"
  >;

/** Lista da equipe; em rascunho ligado à Base Global, a lista e a ficha lateral usam a mesma leitura da base. */
export function TeamEmployees({ linked, refreshKey, onBaseChanged, ...props }: Props & { linked: boolean }) {
  return linked ? <LinkedEmployees key={props.input.branchCode} refreshKey={refreshKey} onBaseChanged={onBaseChanged} {...props} /> : <Employees {...props} />;
}

function LinkedEmployees({ refreshKey, onBaseChanged, onTrainingStatus, trainingWritePending, ...props }: Props) {
  const access = useEscalaClientAccess();
  const branchCode = props.input.branchCode;
  const canChangeShift = canDisplayEscalaAction(access, "shift.manage", branchCode);
  const canEditSex = isEscalaAdministrator(access) && canDisplayEscalaAction(access, "settings.manage", branchCode);
  const canAddShifts = isEscalaAdministrator(access) && canChangeShift;
  const base = useBranchWorkforce(branchCode, { refreshKey, onChanged: onBaseChanged, canChangeShift, canAddBranchShifts: canAddShifts });
  return <Employees {...props} base={{ ...base, branchCode, canChangeShift, canAddShifts, canEditSex, onTrainingStatus, trainingWritePending }} />;
}
