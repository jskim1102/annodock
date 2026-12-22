import type { DatasetProgressSummary } from "../api/client";

export interface ProjectSummary {
  total: number;
  needsLabeling: number;
  working: number;
  done: number;
}

export type ProjectStatus = keyof ProjectSummary;
export type ProjectLabelState = Exclude<ProjectStatus, "total">;

interface SummaryRow {
  datasets: ReadonlyArray<{ progress: DatasetProgressSummary }>;
}

// A project's labelling progress is the sum of the datasets its row lists.
export function getProjectProgress(row: SummaryRow): DatasetProgressSummary {
  const sum = { total: 0, unlabeled: 0, in_progress: 0, labeled: 0 };
  for (const { progress } of row.datasets) {
    sum.total += progress.total;
    sum.unlabeled += progress.unlabeled;
    sum.in_progress += progress.in_progress;
    sum.labeled += progress.labeled;
  }
  return sum;
}

// One rule for the row's state word and the list filter. A project without images has no state.
export function getProjectLabelState(progress: DatasetProgressSummary): ProjectLabelState | null {
  if (progress.total === 0) return null;
  if (progress.labeled >= progress.total) return "done";
  return progress.unlabeled > 0 ? "needsLabeling" : "working";
}

export function matchesProjectStatus(row: SummaryRow, status: ProjectStatus): boolean {
  return status === "total" || getProjectLabelState(getProjectProgress(row)) === status;
}

export function getProjectSummary(rows: readonly SummaryRow[]): ProjectSummary {
  const summary = { total: rows.length, needsLabeling: 0, working: 0, done: 0 };
  for (const row of rows) {
    const state = getProjectLabelState(getProjectProgress(row));
    if (state) summary[state] += 1;
  }
  return summary;
}
