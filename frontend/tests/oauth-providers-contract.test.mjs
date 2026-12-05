import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const read = (path) => readFile(new URL(path, import.meta.url), "utf8");

test("로그인 화면의 SNS 네 곳(Naver · Kakao · Google · GitHub)이 모두 켜져 있다", async () => {
  const source = await read("../src/pages/AuthPages.tsx");
  for (const id of ["naver", "kakao", "google", "github"]) {
    assert.match(source, new RegExp(`\\{ id: "${id}", label: "[A-Za-z]+", supported: true \\}`));
  }
});

test("OAuthProvider 형식에 github 가 있다", async () => {
  const api = await read("../src/api/auth.ts");
  assert.match(api, /export type OAuthProvider = [^;]*"github"[^;]*;/);
});

test("로그인 서버 compose 가 GitHub 키와 범위를 넘긴다", async () => {
  const compose = await read("../../docker-compose.auth.yml");
  assert.match(compose, /GITHUB_CLIENT_ID: \$\{GITHUB_CLIENT_ID:-\}/);
  assert.match(compose, /GITHUB_CLIENT_SECRET: \$\{GITHUB_CLIENT_SECRET:-\}/);
  assert.match(compose, /GITHUB_SCOPE: "\$\{GITHUB_SCOPE:-read:user user:email\}"/);
});
