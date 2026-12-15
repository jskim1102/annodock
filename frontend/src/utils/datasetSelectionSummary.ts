import type { ProjectDatasetRow, ProjectRow } from "../api/client";

export interface DatasetSelectionSummary {
  datasetCount: number;
  imageCount: number;
  classCount: number;
}

type SelectionRow = Pick<ProjectDatasetRow, "image_count">;

export function getProjectSelectionRows(
  rows: readonly ProjectDatasetRow[],
): ProjectDatasetRow[] {
  return rows.flatMap((row) => [
    row,
    ...row.source_datasets.map((source) => ({
      ...source,
      source_datasets: [],
    })),
  ]);
}

export function toggleDatasetSelection(
  current: ReadonlySet<number>,
  datasetId: number,
  mutuallyExclusiveIds: readonly number[] = [],
): Set<number> {
  const next = new Set(current);
  if (next.has(datasetId)) {
    next.delete(datasetId);
    return next;
  }

  mutuallyExclusiveIds.forEach((id) => next.delete(id));
  next.add(datasetId);
  return next;
}

export function getDatasetSelectionSummary(
  rows: readonly SelectionRow[],
  projectClassCount: number,
): DatasetSelectionSummary | null {
  if (rows.length === 0) return null;

  return {
    datasetCount: rows.length,
    imageCount: rows.reduce((total, row) => total + row.image_count, 0),
    classCount: projectClassCount,
  };
}

// Deleting one member severs the whole merge relation. The other datasets survive.
export function withoutDeletedDataset(projects: ProjectRow[], deletedId: number): ProjectRow[] {
  const restored = new Map<number, ProjectDatasetRow[]>();
  const detached = new Set<number>();
  for (const project of projects) {
    for (const row of project.datasets) {
      if (row.id !== deletedId && !row.source_datasets.some(source => source.id === deletedId)) continue;
      detached.add(row.id);
      for (const source of row.source_datasets) {
        if (source.id === deletedId) continue;
        const rows = restored.get(source.project_id) ?? [];
        rows.push({ ...source, source_datasets: [] });
        restored.set(source.project_id, rows);
      }
    }
  }
  return projects.map(project => {
    const originals = restored.get(project.id) ?? [];
    if (!originals.length && !project.datasets.some(row => detached.has(row.id))) return project;
    const datasets = project.datasets.filter(row => row.id !== deletedId)
      .map(row => detached.has(row.id) ? { ...row, source_datasets: [] } : row)
      .concat(originals);
    return { ...project, datasets, dataset_count: datasets.length,
      image_count: datasets.reduce((total, row) => total + row.image_count, 0),
      annotation_count: datasets.reduce((total, row) => total + row.annotation_count, 0) };
  });
}
