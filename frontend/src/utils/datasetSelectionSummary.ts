import type { ProjectDatasetRow, ProjectRow } from "../api/client";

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

// Deleting one member severs the whole merge relation. The other datasets survive.
export function withoutDeletedDatasets(projects: ProjectRow[], deletedIds: ReadonlySet<number>): ProjectRow[] {
  const restored = new Map<number, ProjectDatasetRow[]>();
  const detached = new Set<number>();
  for (const project of projects) {
    for (const row of project.datasets) {
      if (!deletedIds.has(row.id) && !row.source_datasets.some(source => deletedIds.has(source.id))) continue;
      detached.add(row.id);
      for (const source of row.source_datasets) {
        if (deletedIds.has(source.id)) continue;
        const rows = restored.get(source.project_id) ?? [];
        rows.push({ ...source, source_datasets: [] });
        restored.set(source.project_id, rows);
      }
    }
  }
  return projects.map(project => {
    const originals = restored.get(project.id) ?? [];
    if (!originals.length && !project.datasets.some(row => detached.has(row.id))) return project;
    const datasets = project.datasets.filter(row => !deletedIds.has(row.id))
      .map(row => detached.has(row.id) ? { ...row, source_datasets: [] } : row)
      .concat(originals);
    return { ...project, datasets, dataset_count: datasets.length,
      image_count: datasets.reduce((total, row) => total + row.image_count, 0),
      annotation_count: datasets.reduce((total, row) => total + row.annotation_count, 0) };
  });
}
