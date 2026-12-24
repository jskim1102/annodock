import type { DatasetProgressSummary } from "../api/client";

export interface ProjectSummary {
  total: number;
  empty: number;
  incomplete: number;
  done: number;
}

export type ProjectStatus = keyof ProjectSummary;
export type ProjectLabelState = Exclude<ProjectStatus, "total">;

interface SummaryDataset {
  progress: DatasetProgressSummary;
  labeling_confirmed_at?: string | null;
}

interface SummaryRow {
  datasets: ReadonlyArray<SummaryDataset>;
}

export function isDatasetLabelingDone({ labeling_confirmed_at }: SummaryDataset): boolean {
  return Boolean(labeling_confirmed_at);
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

export function getProjectLabelState({ datasets }: SummaryRow): ProjectLabelState {
  if (!datasets.length) return "empty";
  return datasets.every(isDatasetLabelingDone) ? "done" : "incomplete";
}

export function matchesProjectStatus(row: SummaryRow, status: ProjectStatus): boolean {
  return status === "total" || getProjectLabelState(row) === status;
}

export function getProjectSummary(rows: readonly SummaryRow[]): ProjectSummary {
  const summary = { total: rows.length, empty: 0, incomplete: 0, done: 0 };
  for (const row of rows) {
    summary[getProjectLabelState(row)] += 1;
  }
  return summary;
}
