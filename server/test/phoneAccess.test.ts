import test, { after } from "node:test";
import assert from "node:assert/strict";
import { setupIsolatedDb } from "./helpers/testEnv.ts";

const env = setupIsolatedDb("phone-access");
const { db } = await import("../src/db/index.ts");
const { config } = await import("../src/config.ts");
const pairing = await import("../src/services/pairingService.ts");
const { pairUrl } = await import("../../web/src/utils/phoneAccess.ts");
const { encode } = await import("../../web/src/utils/qrCode.ts");
const Fastify = (await import("fastify")).default;
const cookie = (await import("@fastify/cookie")).default;
const { registerAuthRoutes } = await import("../src/routes/auth.ts");
const { registerSystemRoutes } = await import("../src/routes/system.ts");

const app = Fastify();
await app.register(cookie);
registerAuthRoutes(app);
registerSystemRoutes(app);
await app.ready();

after(async () => {
  await app.close();
  db.close();
  env.cleanup();
});

test("LAN addresses put real Wi-Fi / Ethernet private addresses before virtual adapters", () => {
  const fake = {
    "vEthernet (WSL)": [{ family: "IPv4", address: "172.20.0.1", internal: false }],
    "WLAN": [{ family: "IPv4", address: "192.168.1.23", internal: false }],
    "Loopback": [{ family: "IPv4", address: "127.0.0.1", internal: true }],
    "以太网": [
      { family: "IPv6", address: "fe80::1", internal: false },
      { family: "IPv4", address: "169.254.3.4", internal: false },
    ],
    "Cellular": [{ family: "IPv4", address: "203.0.113.5", internal: false }],
  } as any;
  assert.deepEqual(
    pairing.lanAddresses(fake).map((item) => item.address),
    ["192.168.1.23", "203.0.113.5", "172.20.0.1"]
  );
});

test("pair codes work once and expire after 10 minutes", () => {
  pairing.resetPairCodesForTest();
  const start = Date.now();
  const { code, expiresAt } = pairing.createPairCode(start);
  assert.ok(code.length >= 20);
  assert.equal(Date.parse(expiresAt) - start, pairing.PAIR_TTL_MS);
  assert.equal(pairing.consumePairCode(code, start + 1000), true);
  assert.equal(pairing.consumePairCode(code, start + 2000), false, "同一个码不能用第二次");

  const late = pairing.createPairCode(start);
  assert.equal(pairing.consumePairCode(late.code, start + pairing.PAIR_TTL_MS + 1), false, "过期了不能用");
  assert.equal(pairing.consumePairCode("", start), false);
});

test("scanning the QR logs the phone in once; a reused or bad code shows an expired page", async () => {
  pairing.resetPairCodesForTest();
  const anonymous = await app.inject({ method: "POST", url: "/api/system/phone-access/pair" });
  assert.equal(anonymous.statusCode, 401, "生成配对码要先登录");

  const login = await app.inject({ method: "POST", url: "/api/login", payload: { token: "test-token" } });
  const adminCookie = { cookie: String(login.headers["set-cookie"]).split(";")[0] };
  const created = await app.inject({ method: "POST", url: "/api/system/phone-access/pair", headers: adminCookie });
  assert.equal(created.statusCode, 200);
  const { code } = created.json() as { code: string };

  const scan = await app.inject({ method: "GET", url: `/api/pair?c=${encodeURIComponent(code)}` });
  assert.equal(scan.statusCode, 302);
  assert.equal(scan.headers.location, "/");
  const phoneCookie = String(scan.headers["set-cookie"]).split(";")[0];
  assert.match(phoneCookie, /^agenthub_session=/);
  const session = await app.inject({ method: "GET", url: "/api/session", headers: { cookie: phoneCookie } });
  assert.equal(session.json().authenticated, true);

  const reuse = await app.inject({ method: "GET", url: `/api/pair?c=${encodeURIComponent(code)}` });
  assert.equal(reuse.statusCode, 410);
  assert.match(reuse.body, /二维码已经失效/);
  assert.equal(reuse.headers["set-cookie"], undefined);
  assert.equal((await app.inject({ method: "GET", url: "/api/pair?c=guess" })).statusCode, 410);
});

test("phone access status reports LAN state; enabling writes HOST and ALLOW_LAN_BIND only when a token is set", async () => {
  const login = await app.inject({ method: "POST", url: "/api/login", payload: { token: "test-token" } });
  const headers = { cookie: String(login.headers["set-cookie"]).split(";")[0] };
  const status = (await app.inject({ method: "GET", url: "/api/system/phone-access", headers })).json();
  assert.equal(status.lanEnabled, false); // 测试里 HOST=127.0.0.1
  assert.equal(status.tokenReady, true);
  assert.ok(Array.isArray(status.addresses));

  const writes: Map<string, string>[] = [];
  assert.deepEqual(pairing.enableLanAccess((updates) => writes.push(updates)), { restartRequired: true });
  assert.deepEqual(Object.fromEntries(writes[0]!), { HOST: "0.0.0.0", ALLOW_LAN_BIND: "true" });

  const saved = config.adminToken;
  try {
    config.adminToken = "";
    assert.throws(() => pairing.enableLanAccess(() => assert.fail("没令牌不该写 .env")), /访问令牌/);
    config.adminToken = "change-me-please";
    assert.throws(() => pairing.enableLanAccess(() => assert.fail("示例令牌不算")), /访问令牌/);
  } finally {
    config.adminToken = saved;
  }
});

test("the QR points at the LAN address on the port Xgent was opened with", () => {
  assert.equal(pairUrl("192.168.1.23", "abc+/", { protocol: "http:", port: "5180" }), "http://192.168.1.23:5180/api/pair?c=abc%2B%2F");
  assert.equal(pairUrl("192.168.1.23", null, { protocol: "http:", port: "" }), "http://192.168.1.23/");
  // 一个典型的扫码网址能编成二维码（版本 ≤10，边长 21~57）
  const modules = encode("http://192.168.100.200:4180/api/pair?c=" + "x".repeat(24));
  assert.ok(modules.length >= 21 && modules.length <= 57 && (modules.length - 17) % 4 === 0);
});
