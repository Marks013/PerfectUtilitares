import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { EscalaValidation } from "@/lib/escalas/types";
import { EstimatedCoverageNotice } from "./coverage-notice";
import { isReviewInformation, reviewNoticeText } from "./validation-guidance";

function validation(code?: string): EscalaValidation {
  return { valid: true, readyToPublish: false, minimumCoverageMargin: code ? -1 : 0, summaries: [],
    issues: code ? [{ code, severity: code === "COVERAGE_DEFICIT" ? "ERROR" : "WARNING", message: "Resultado já calculado." }] : [] };
}

describe("compact estimated coverage warning", () => {
  it("appears for a calculated estimated gap and offers the operational review action", () => {
    const onReview = vi.fn();
    const html = renderToStaticMarkup(<EstimatedCoverageNotice validation={validation("ESTIMATED_COVERAGE_GAP")} hasRoster onReview={onReview} />);
    expect(html).toContain("presença prevista abaixo da estimativa");
    expect(html).toContain("Ver setores e horários");
    expect(html).not.toContain("<section");
    expect(html).not.toContain("<details");
    expect(onReview).not.toHaveBeenCalled();
  });

  it("keeps missing estimates informative and distinguishes them from estimated gaps", () => {
    const html = renderToStaticMarkup(<EstimatedCoverageNotice validation={validation("COVERAGE_PENDING")} hasRoster onReview={vi.fn()} />);
    expect(html).toContain("Algumas faixas estão sem estimativa de cobertura.");
    expect(html).toContain("A presença prevista vem da grade.");
    expect(html).toContain("As estimativas são calculadas automaticamente");
    expect(html).not.toContain("abaixo da estimativa");
    expect(html).toContain("Ver setores e horários");
    expect(isReviewInformation("COVERAGE_PENDING", "WARNING")).toBe(true);
    expect(reviewNoticeText("COVERAGE_PENDING")?.message).toContain("presença prevista");
    expect(isReviewInformation("COVERAGE_DEFICIT", "ERROR")).toBe(false);
  });

  it("does not invent an estimated gap from a confirmed minimum or a negative margin alone", () => {
    for (const result of [null, validation(), validation("COVERAGE_DEFICIT")]) {
      expect(renderToStaticMarkup(<EstimatedCoverageNotice validation={result} hasRoster onReview={vi.fn()} />)).toBe("");
    }
  });

  it("hides old gap information after the scenario changes until a new result is calculated", () => {
    expect(renderToStaticMarkup(<EstimatedCoverageNotice validation={validation("ESTIMATED_COVERAGE_GAP")} hasRoster={false} onReview={vi.fn()} />)).toBe("");
    const html = renderToStaticMarkup(<EstimatedCoverageNotice validation={validation("ESTIMATED_COVERAGE_GAP")} hasRoster outdated onReview={vi.fn()} />);
    expect(html).toBe("");
  });
});


describe("visible estimated zero-presence summary", () => {
  it("highlights zero hourly coverage without inventing a required minimum", () => {
    const result = validation("ESTIMATED_COVERAGE_GAP");
    result.issues.push({ code: "ESTIMATED_SECTOR_EMPTY", severity: "WARNING", date: "2026-11-04",
      message: "Setor A sem presença horária conhecida." });
    const html = renderToStaticMarkup(<EstimatedCoverageNotice validation={result} hasRoster onReview={vi.fn()} />);
    expect(html).toContain("presença prevista abaixo da estimativa");
    expect(html).toContain("Confira a referência que ficou sem presença prevista");
  });
});
