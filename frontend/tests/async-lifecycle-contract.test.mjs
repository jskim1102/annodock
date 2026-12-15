import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const runsPage = await readFile(
  new URL("../src/pages/RunsPage.tsx", import.meta.url),
  "utf8",
);
const projectsPage = await readFile(
  new URL("../src/pages/ProjectsPage.tsx", import.meta.url),
  "utf8",
);

function sourceBetween(start, end) {
  const startIndex = runsPage.indexOf(start);
  const endIndex = runsPage.indexOf(end, startIndex);
  assert.notEqual(startIndex, -1, `missing source boundary: ${start}`);
  assert.notEqual(endIndex, -1, `missing source boundary: ${end}`);
  return runsPage.slice(startIndex, endIndex);
}

test("run polling cancels obsolete reads and backs off after transient failures", () => {
  const effect = sourceBetween("  useEffect(() => {\n    const controller = new AbortController();", "  const showPage =");
  assert.match(effect, /let delay = 2500/);
  assert.match(effect, /await getRuns\(chip, page \* PAGE_SIZE, PAGE_SIZE, signal\);\s*if \(signal\.aborted\) return;/);
  assert.match(effect, /setLoadError\(reason[\s\S]*?scheduleRefresh\(\);\s*delay = Math\.min\(delay \* 2, 30000\)/);
  assert.match(effect, /controller\.abort\(\);[\s\S]*?window\.clearTimeout\(timer\)/);
  assert.match(effect, /\[chip, page, revision\]/);
});

test("project polling retries after failure and preserves successful thumbnails", () => {
  const startIndex = projectsPage.indexOf("  useEffect(() => {\n    let timer: number | undefined;\n    let delay = 2000;");
  const endIndex = projectsPage.indexOf("\n\n  useEffect(() => {\n    if (!createdProject)", startIndex);
  const pollingEffect = projectsPage.slice(startIndex, endIndex);

  assert.notEqual(startIndex, -1);
  assert.notEqual(endIndex, -1);
  assert.match(
    pollingEffect,
    /const scheduleRefresh = \(\) => \{[\s\S]*?window\.setTimeout\(\(\) => void refresh\(\), delay\)/,
  );
  assert.match(
    pollingEffect,
    /catch \(reason: unknown\) \{[\s\S]*?setLoadError\([\s\S]*?scheduleRefresh\(\);/,
  );
  assert.doesNotMatch(pollingEffect.slice(pollingEffect.indexOf("catch (reason")), /setProjects\(/);
  assert.doesNotMatch(projectsPage, /getDatasetImages|loadThumbnailEntries/);
  assert.match(projectsPage, /imageResourceUrl\(dataset\.thumbnail_image_id, "thumb"\)/);
  assert.equal(projectsPage.match(/await getProjects\(/g)?.length, 1);
  assert.match(projectsPage, /listRequest\.current\?\.abort\(\)/);
  assert.match(pollingEffect, /await getProjects\(signal\);\s*if \(signal\.aborted\) return;/);
  assert.match(pollingEffect, /await getActiveProjectJobs\(signal\);\s*if \(signal\.aborted\) return;/);
  assert.match(pollingEffect, /if \(!changed && Date\.now\(\) - lastSnapshot < 30_000\)[\s\S]*?scheduleRefresh\(\);\s*return;/);
  assert.match(pollingEffect, /if \(finished\) invalidateStorageQuotaCache\(\)/);
  assert.match(pollingEffect, /delay = Math\.min\(delay \* 2, 30000\)/);
  assert.match(pollingEffect, /controller\.abort\(\);[\s\S]*?window\.clearTimeout\(timer\)/);
});

test("run cleanup and deletion keep canonical refresh but suppress state after unmount", () => {
  assert.match(
    runsPage,
    /const mountedRef = useRef\(true\);[\s\S]*?useEffect\(\(\) => \{[\s\S]*?mountedRef\.current = true;[\s\S]*?mountedRef\.current = false;[\s\S]*?\}, \[\]\);/,
  );

  const finish = sourceBetween("  const finishMutation =", "  const toggleSelected =");
  assert.match(finish, /if \(!mountedRef\.current\) return;[\s\S]*setRuns\([\s\S]*setSelected\([\s\S]*setRevision\(/);
  for (const method of ["cleanupSelected", "deleteSelectedRuns"]) {
    const handler = sourceBetween("  const " + method + " = async () => {", "\n  };");
    assert.match(handler, /listRequest\.current\?\.abort\(\);/);
    assert.match(handler, /if \(!mountedRef\.current\) break;/);
    assert.match(handler, /if \(mountedRef\.current\) \{[\s\S]*?setNotice\(/);
    assert.match(handler, /finally \{\s*finishMutation\(completedIds, (true|false)\);\s*if \(mountedRef\.current\) set(Cleaning|Deleting)\(false\)/);
  }
});
