import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { setupIsolatedDb } from "./helpers/testEnv.ts";

// 豆包 CLI、Grok 的登录要联网核对几秒：打开页面先给上次核对的结果，核对在后台做。
const env = setupIsolatedDb("agent-list");
function fakeCli(name: string, fixtureName: string, windowsExt: string): string {
  const fixture = path.resolve(import.meta.dirname, "fixtures", fixtureName);
  const windows = process.platform === "win32";
  const file = path.join(env.root, `${name}${windows ? windowsExt : ".sh"}`);
  const text = !windows ? `#!/bin/sh\nexec "${process.execPath}" "${fixture}" "$@"\n`
    : windowsExt === ".cmd" ? `@"${process.execPath}" "${fixture}" %*\r\n`
      : `$basedir = Split-Path $MyInvocation.MyCommand.Definition -Parent\r\n& "${process.execPath}" "${fixture}" $args\r\n`;
  fs.writeFileSync(file, text, { mode: 0o755 });
  return file;
}
process.env.GROK_BUILD_BIN = process.env.GROK_BOT_BIN = fakeCli("grok", "fake-grok.cjs", ".ps1");
process.env.DOUBAO_CLI_BIN = fakeCli("doubao", "fake-doubao.cjs", ".cmd");
process.env.FAKE_GROK_LOG = path.join(env.root, "grok.jsonl");

const { db } = await import("../src/db/index.ts");
const Fastify = (await import("fastify")).default;
const cookie = (await import("@fastify/cookie")).default;
const { registerAuthRoutes } = await import("../src/routes/auth.ts");
const { registerAgentRoutes } = await import("../src/routes/agents.ts");
const { refreshGrokLogin } = await import("../src/adapters/grokCli.ts");

const app = Fastify({ logger: false });
await app.register(cookie);
registerAuthRoutes(app);
registerAgentRoutes(app);
after(async () => { await app.close(); db.close(); env.cleanup(); });

const login = await app.inject({ method: "POST", url: "/api/login", payload: { token: "test-token" } });
const headers = { cookie: String(login.headers["set-cookie"]).split(";")[0] };
async function accounts(url: string) {
  const agents = (await app.inject({ method: "GET", url, headers })).json() as { id: string; account: { loggedIn: boolean; checking?: boolean } | null }[];
  return ["grok-build", "doubao-cli"].map((id) => {
    const account = agents.find((agent) => agent.id === id)!.account!;
    return account.checking ? "正在核对" : account.loggedIn ? "已登录" : "未登录";
  });
}

test("opening the page does not wait for the online login checks, and never shows a guess", async () => {
  // 服务刚启动，还没核对过
  assert.deepEqual(await accounts("/api/agents?quick=1"), ["正在核对", "正在核对"]);
  // 不带 quick 的照旧等核对完
  assert.deepEqual(await accounts("/api/agents"), ["已登录", "已登录"]);

  // 再次核对的时候照旧显示上次的结果，查出来真的退出了才变
  process.env.FAKE_GROK_AUTH = "0";
  const checking = refreshGrokLogin("grok-build", true);
  assert.deepEqual(await accounts("/api/agents?quick=1"), ["已登录", "已登录"]);
  await checking;
  assert.deepEqual(await accounts("/api/agents?quick=1"), ["未登录", "已登录"]);
});
