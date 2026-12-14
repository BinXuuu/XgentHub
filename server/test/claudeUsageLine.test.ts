import test from "node:test";
import assert from "node:assert/strict";
import { setupIsolatedDb } from "./helpers/testEnv.ts";

const env = setupIsolatedDb("claude-usage-line");
const { translateUsageLine } = await import("../src/adapters/claudeCode.ts");
test.after(() => env.cleanup());

test("Claude /usage lines: old format and the newer one with progress in the middle", () => {
  assert.equal(translateUsageLine("Current session: 19% used · resets Dec 12, 2:20pm (Asia/Shanghai)"), "当前会话：剩余 81%，12月12日 14:20（Asia/Shanghai） 重置");
  assert.equal(
    translateUsageLine("Current session: 44% used · 1h 21m of 5h · resets Dec 12, 2:20pm (Asia/Shanghai)"),
    "当前会话：剩余 56%，12月12日 14:20（Asia/Shanghai） 重置"
  );
  assert.equal(
    translateUsageLine("Current week (all models): 82% used · day 5 of 7 · resets Dec 14, 1pm (Asia/Shanghai)"),
    "本周额度（全部模型）：剩余 18%，12月14日 13:00（Asia/Shanghai） 重置"
  );
  assert.equal(translateUsageLine("Current week (Opus): 3% used"), "本周额度（Opus）：剩余 97%");
});
