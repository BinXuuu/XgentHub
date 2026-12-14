import test from "node:test";
import assert from "node:assert/strict";
import { parseDeepSeekWallets, parseCodeBuddyCredits, readDeepSeekGrant, deepSeekQuota } from "../src/adapters/providerQuota.ts";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

test("DeepSeek account wallets combine paid and gifted balances by currency, including real zero", () => {
  assert.equal(parseDeepSeekWallets({ code: 0, data: { biz_code: 0, biz_data: {
    normal_wallets: [{ currency: "CNY", balance: "2.5" }, { currency: "USD", balance: "0E-16" }],
    bonus_wallets: [{ currency: "CNY", balance: "1.25" }],
  } } }, true), "余额：3.75 CNY / 0 USD");
  assert.equal(parseDeepSeekWallets({ code: 0, data: { biz_code: 401 } }, true), null);
  assert.equal(parseDeepSeekWallets({ normal_wallets: [{ currency: "CNY", balance: null }], bonus_wallets: [] }, true), null);
});

test("CodeBuddy credits keep zero balances and do not invent percentages for incomplete packages", () => {
  assert.match(parseCodeBuddyCredits({ Accounts: [{ CycleCapacitySize: 100, CycleCapacityRemain: 0 }] })!, /点数余额：0 Credits\n套餐额度：剩余 0%/);
  const partial = parseCodeBuddyCredits({ Accounts: [{ CapacitySize: 100, CapacityRemain: 20 }, { CapacityRemain: 10 }] });
  assert.equal(partial, "点数余额：30 Credits");
  assert.equal(parseCodeBuddyCredits({ Accounts: [{ CapacitySize: 100 }] }), null);
  assert.equal(parseCodeBuddyCredits({ error: "missing data" }), null);
});

test("DeepSeek grants are selected by account directory and the fixed official issuer", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "xgent-grant-test-"));
  try {
    const file = path.join(root, ".credentials.yaml");
    fs.writeFileSync(file, 'records:\n  another-provider/default:\n    payload:\n      token: wrong\n  deepseek-account-platform/default:\n    kind: grant\n    payload:\n      token: "test-token"\n      issuer: https://platform.deepseek.com\n');
    assert.equal(readDeepSeekGrant(root), "test-token");
    fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace("https://platform.deepseek.com", "https://example.com"));
    assert.equal(readDeepSeekGrant(root), null);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("insufficient quota permissions are distinct from an expired login", async () => {
  const original = globalThis.fetch;
  try {
    globalThis.fetch = async () => new Response("", { status: 403 });
    const forbidden = await deepSeekQuota("test-permissions", "fake-key-403", true);
    assert.equal(forbidden.authenticated, null);
    assert.match(forbidden.text, /没有额度查询权限/);
    globalThis.fetch = async () => new Response("", { status: 401 });
    const expired = await deepSeekQuota("test-expired", "fake-key-401", true);
    assert.equal(expired.authenticated, false);
    assert.match(expired.text, /登录已失效/);
  } finally { globalThis.fetch = original; }
});
