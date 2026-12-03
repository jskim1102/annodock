import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { access } from "node:fs/promises";
import test from "node:test";

test("the mark comparison preview is preserved outside Vite public assets", {
  skip: !existsSync(new URL("../design-previews/", import.meta.url)) && "frontend/design-previews/ is absent",
}, async () => {
  await assert.rejects(access(new URL("../public/_mark-variants.html", import.meta.url)));
  await access(new URL("../design-previews/_mark-variants.html", import.meta.url));
});
