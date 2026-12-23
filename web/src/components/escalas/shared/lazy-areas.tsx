"use client";

import dynamic from "next/dynamic";
import { panelLoading } from "./lazy-panels";

// Áreas inteiras sob demanda, em arquivo próprio porque elas usam os painéis de lazy-panels.
export const AdjustmentsArea = dynamic(() => import("../areas/adjustments-area").then(module => module.AdjustmentsArea), { loading: panelLoading });
export const FilesSection = dynamic(() => import("../areas/files-section").then(module => module.FilesSection), { loading: panelLoading });
export const ReviewArea = dynamic(() => import("../areas/review-area").then(module => module.ReviewArea), { loading: panelLoading });
export const RosterArea = dynamic(() => import("../areas/roster-area").then(module => module.RosterArea), { loading: panelLoading });
export const ShiftSwap = dynamic(() => import("../shift-catalog/shift-swap").then(module => module.ShiftSwap), { loading: panelLoading });
