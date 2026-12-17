import type { ProjectMergeClassSource, ProjectRow } from "../api/client";

export interface ClassSource extends ProjectMergeClassSource {
  project_name: string;
  class_name: string;
}

export interface ProjectMergeDraftClass {
  key: string;
  name: string;
  color: string;
  sources: ClassSource[];
}

export function groupProjectClasses(projects: Pick<ProjectRow, "id" | "name" | "classes">[]) {
  const rowsByName = new Map<string, ProjectMergeDraftClass>();
  for (const project of projects) {
    for (const item of project.classes) {
      const key = `${project.id}:${item.class_id}`;
      const row = rowsByName.get(item.name) ?? { key: "", name: item.name, color: item.color, sources: [] };
      row.key = row.key ? `${row.key}|${key}` : key;
      row.sources.push({
        project_id: project.id, project_name: project.name,
        class_id: item.class_id, class_name: item.name,
      });
      rowsByName.set(item.name, row);
    }
  }
  return [...rowsByName.values()];
}
