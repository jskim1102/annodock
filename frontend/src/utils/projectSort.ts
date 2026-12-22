export type ProjectSortOrder = "recent" | "name" | "remaining";

interface SortableProject {
  id: number;
  name: string;
  created_at: string;
  datasets: ReadonlyArray<{ progress: { total: number; labeled: number } }>;
}

// Images still to label: the project with the most work left comes first.
function remainingLabels(project: SortableProject) {
  return project.datasets.reduce((sum, { progress }) => sum + progress.total - progress.labeled, 0);
}

const koreanNameCollator = new Intl.Collator("ko", {
  numeric: true,
  sensitivity: "base",
});

function compareRecent(left: SortableProject, right: SortableProject) {
  const timestampDifference = Date.parse(right.created_at) - Date.parse(left.created_at);
  if (Number.isFinite(timestampDifference) && timestampDifference !== 0) {
    return timestampDifference;
  }
  return right.id - left.id;
}

export function sortProjects<T extends SortableProject>(
  projects: readonly T[],
  order: ProjectSortOrder,
) {
  return [...projects].sort((left, right) => {
    if (order === "recent") return compareRecent(left, right);
    if (order === "remaining") {
      return remainingLabels(right) - remainingLabels(left) || compareRecent(left, right);
    }
    return koreanNameCollator.compare(left.name, right.name)
      || compareRecent(left, right);
  });
}
