import { useCallback, useEffect, useState } from "react";

import { listAutoLabels, type AutoLabelJob } from "../api/autoLabel";

export function autoLabelState(job: AutoLabelJob): string {
  if (job.status === "queued") return "추론 대기";
  if (job.status === "running") return "추론 미완료";
  if (job.reviewed === job.total) return "완료 대기";
  return job.reviewed || job.cursor ? "검수 중" : "검수 대기";
}

export function useAutoLabels(enabled: boolean) {
  const [jobs, setJobs] = useState<AutoLabelJob[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const refresh = useCallback(() => setAttempt(value => value + 1), []);

  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    const { signal } = controller;
    const load = async () => {
      try {
        const { items } = await listAutoLabels(signal);
        if (signal.aborted) return;
        setJobs(items);
        setError(null);
      } catch (reason) {
        if (!signal.aborted) setError(reason instanceof Error ? reason.message : "검수 목록을 불러오지 못했습니다.");
      }
    };
    void load();
    window.addEventListener("focus", refresh);
    return () => {
      controller.abort();
      window.removeEventListener("focus", refresh);
    };
  }, [enabled, attempt, refresh]);

  return { jobs: enabled ? jobs : null, error: enabled ? error : null, refresh };
}
