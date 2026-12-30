import test, { after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { setupIsolatedDb } from "./helpers/testEnv.ts";

const env = setupIsolatedDb("local-service");
const { db } = await import("../src/db/index.ts");
const { config } = await import("../src/config.ts");
const { ensureLocalServicesChecked, isServiceOffline } = await import("../src/services/localServiceStatus.ts");

const fake = http.createServer((req, res) => {
  res.writeHead(req.url === "/v1/models" ? 200 : 404, { "content-type": "application/json" });
  res.end("{}");
});
await new Promise<void>((resolve) => fake.listen(0, "127.0.0.1", resolve));

after(() => {
  fake.close();
  db.close();
  env.cleanup();
});

test("a local service counts as offline only when nothing answers", async () => {
  config.hermes.baseUrl = `http://127.0.0.1:${(fake.address() as { port: number }).port}/`;
  config.ollama.baseUrl = "http://127.0.0.1:1";
  const adapter = (kind: string, extra: object = {}) => ({ kind, isConfigured: () => true, ...extra }) as never;

  await ensureLocalServicesChecked([adapter("hermes"), adapter("ollama"), adapter("claude-code"), adapter("ollama", { id: "role-1", roleInfo: {} })]);

  assert.equal(isServiceOffline("hermes"), false);
  assert.equal(isServiceOffline("ollama"), true);
  // 不靠本地服务的、还有自己建的 Agent（跟着底座走）都不单独标。
  assert.equal(isServiceOffline("claude-code"), false);
  assert.equal(isServiceOffline("role-1"), false);
});
