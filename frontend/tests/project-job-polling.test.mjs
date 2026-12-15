import assert from "node:assert/strict";
import test from "node:test";
import { dataset, harness, project } from "./helpers/page-harness.mjs";

test("project polling skips image aggregates until the job changes and refreshes quota on completion", async t => {
  let running = true;
  const view = await harness(t, "ProjectsPage", "owner", {}, {
    getProjects: () => ({ items: [{ ...project, datasets: [{
      ...dataset, active_job: running ? { job_id: 42, state: "running" } : null,
    }] }] }),
    getActiveProjectJobs: () => running ? { 42: "running" } : {},
  });
  const count = name => view.context.calls.filter(([api]) => api === name).length;
  const timer = () => [...view.context.timers.values()].find(item => item.delay === 2000);
  timer().fire();
  await view.flush();
  assert.equal(count("getActiveProjectJobs"), 1);
  assert.equal(count("getProjects"), 1);
  assert.equal(count("invalidateStorageQuotaCache"), 0);
  running = false;
  timer().fire();
  await view.flush();
  assert.equal(count("getActiveProjectJobs"), 2);
  assert.equal(count("getProjects"), 2);
  assert.equal(count("invalidateStorageQuotaCache"), 1);
  assert.equal(timer(), undefined);
});
