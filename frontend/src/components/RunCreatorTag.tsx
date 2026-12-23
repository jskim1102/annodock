import { useEffect, useState } from "react";
import { getWorkspaceMembers } from "../api/workspaces";
import { useWorkspace } from "../store/workspace";
import { Icon } from "./Icon";

// Share one directory lookup across the rows, independent of status polling.
export function useRunCreators(enabled: boolean, refresh: number) {
  const { active } = useWorkspace();
  const teamId = enabled && active?.kind === "team" ? active.id : undefined;
  const [directory, setDirectory] = useState<{ teamId: number; names: Map<number, string> }>();
  useEffect(() => {
    if (!teamId) return;
    let stale = false;
    void getWorkspaceMembers(teamId).then(({ items }) => {
      if (stale) return;
      const names = new Map<number, string>();
      for (const member of items) {
        const name = member.username?.trim() || member.email?.trim();
        if (name) names.set(member.user_id, name);
      }
      setDirectory({ teamId, names });
    }).catch(() => {
      if (!stale) setDirectory({ teamId, names: new Map() });
    });
    return () => { stale = true; };
  }, [teamId, refresh]);
  return directory?.teamId === teamId ? directory?.names : undefined;
}

export function RunCreatorTag({ id, names }: { id?: number; names?: Map<number, string> }) {
  const name = id == null ? undefined : names?.get(id);
  const label = name?.split("@", 1)[0] || (id != null && !names ? "…" : "확인 불가");
  return (
    <span className="tag tag-neutral run-creator" title={`학습 실행자 · ${name ?? label}`}>
      <Icon name="user" size={13} />
      <span className="sr-only">학습 실행자 </span>
      <span>{label}</span>
    </span>
  );
}
