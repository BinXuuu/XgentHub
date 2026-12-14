import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { setupIsolatedDb } from "./helpers/testEnv.ts";
const env = setupIsolatedDb("antigravity-access");
process.env.ANTIGRAVITY_GEMINI_DIR = path.join(env.root, "gemini");
const { parseAccessIssue, readAntigravityAccessIssue, recordAntigravityAccessProbe } = await import("../src/services/antigravityAccessService.ts");
after(() => env.cleanup());

test("validation links are limited to Google's HTTPS account host", () => {
  const entry = (url: string) => JSON.stringify({ reason: "VALIDATION_REQUIRED", metadata: { validation_url: url } });
  assert.equal(parseAccessIssue(entry("https://accounts.google.com/v3/signin/continue?example=1"))?.verificationUrl, "https://accounts.google.com/v3/signin/continue?example=1");
  assert.equal(parseAccessIssue(entry("https://accounts.google.com.evil.example/"))?.verificationUrl, null);
  assert.equal(parseAccessIssue(entry("javascript:alert(1)"))?.verificationUrl, null);
  assert.equal(parseAccessIssue("ordinary successful response"), null);
});

test("account-specific failure stays visible until a successful explicit probe, without reusing another account's link", () => {
  const dir = path.join(process.env.ANTIGRAVITY_GEMINI_DIR!, "antigravity-cli", "log");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "cli-test.log"), 'OAuth: authenticated successfully as one@example.com\n' + JSON.stringify({reason: "VALIDATION_REQUIRED", validation_url: "https://accounts.google.com/v3/signin/continue?test=1"}));
  assert.equal(readAntigravityAccessIssue("one@example.com")?.code, "VALIDATION_REQUIRED");
  assert.equal(readAntigravityAccessIssue("two@example.com"), null);
  recordAntigravityAccessProbe("one@example.com", "Verification Required");
  assert.equal(readAntigravityAccessIssue("one@example.com")?.code, "VALIDATION_REQUIRED");
  recordAntigravityAccessProbe("one@example.com", null);
  assert.equal(readAntigravityAccessIssue("one@example.com"), null, "old failure logs cannot override a successful connection check");
});
