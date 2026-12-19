/** Tooltip text for a seeded Concept (sourced from git). Pure, no DOM. */
export function seededConceptTooltip(repository?: string | null): string {
  const repo = typeof repository === "string" ? repository.trim() : "";
  return repo
    ? `Seeded Concept (from git: ${repo}) — stored and edited in GitHub.`
    : "Seeded Concept (from git) — stored and edited in GitHub.";
}
