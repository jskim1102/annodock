import assert from "node:assert/strict";
import { readFile, stat } from "node:fs/promises";
import test from "node:test";
import { loadConfigFromFile } from "vite";

test("index icons point to brand marks in the public directory", async () => {
  const html = await readFile(new URL("../index.html", import.meta.url), "utf8");
  const icons = html.match(/<link\b[^>]*\brel="icon"[^>]*>/g) ?? [];
  assert.ok(icons.length > 0, "index.html must declare a favicon");
  for (const icon of icons) {
    const href = icon.match(/\bhref="([^"]+)"/)?.[1];
    assert.match(href, /^\/assets\/annodock-mark-on-(light|dark)\.svg$/);
    assert.ok((await stat(new URL(`../public${href}`, import.meta.url))).isFile());
  }
});

test("Vite serves the callback and reset pages and proxies auth endpoints", async () => {
  const authTarget = "http://auth.test/";
  Object.assign(process.env, {
    FRONTEND_PORT: "5173", BACKEND_PORT: "8000", AUTH_BASE_URL: authTarget,
  });
  const { config } = await loadConfigFromFile({ command: "serve", mode: "test" });
  const rules = Object.entries(config.server.proxy);
  for (const [url, target] of [
    ["/auth/callback", undefined],
    ["/auth/callback?code=x&state=y", undefined],
    ["/reset", undefined],
    ["/reset?token=x", undefined],
    ["/auth/login", authTarget],
    ["/auth/refresh", authTarget],
    ["/auth/callback/extra", authTarget],
  ]) {
    const match = rules.find(([key]) =>
      key.startsWith("^") ? new RegExp(key).test(url) : url.startsWith(key),
    );
    assert.equal(match?.[1].target, target, url);
  }
});
