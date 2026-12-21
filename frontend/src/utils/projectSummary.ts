import type { ProjectRow } from "../api/client";

export interface ProjectSummary {
  total: number;
  inProgress: number;
  completed: number;
  archived: number;
}

export type ProjectStatus = keyof ProjectSummary;

type SummaryRow = Pick<ProjectRow, "archived" | "datasets">;

// One rule per summary tile; the project list filters with the same rule.
export function matchesProjectStatus(row: SummaryRow, status: ProjectStatus): boolean {
  if (status === "archived") return row.archived;
  if (status === "inProgress") {
    return !row.archived && row.datasets.some((dataset) =>
      dataset.active_job !== null
      || dataset.status === "pending"
      || dataset.status === "processing"
    );
  }
  if (status === "completed") {
    return !row.archived
      && row.datasets.length > 0
      && row.datasets.every((dataset) => dataset.status === "ready");
  }
  return true;
}

export function getProjectSummary(rows: readonly SummaryRow[]): ProjectSummary {
  return {
    total: rows.length,
    inProgress: rows.filter((row) => matchesProjectStatus(row, "inProgress")).length,
    completed: rows.filter((row) => matchesProjectStatus(row, "completed")).length,
    archived: rows.filter((row) => matchesProjectStatus(row, "archived")).length,
  };
}
