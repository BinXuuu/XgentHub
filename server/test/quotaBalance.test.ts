import test from "node:test";
import assert from "node:assert/strict";
import { parseQuotaBalance } from "../../web/src/utils/quotaBalance.ts";

test("balances keep currencies separate and round to one decimal, including zero", () => {
  const values = parseQuotaBalance("9.981891 CNY / 0 USD");
  assert.deepEqual(values.map(({ value, label }) => ({ value, label })), [
    { value: "10.0", label: "CNY" }, { value: "0.0", label: "USD" },
  ]);
  assert.equal(values[1].positive, false);
  assert.equal(parseQuotaBalance("￥1,234.56")[0].value, "1234.6");
  assert.equal(parseQuotaBalance("12 Credits")[0].label, "Credits");
  assert.equal(parseQuotaBalance("-1.25 CNY")[0].value, "-1.3");
});

test("unlimited is an infinity symbol; unknown data remains unavailable", () => {
  for (const value of ["无限额度", "无限", "unlimited", "∞"]) {
    assert.equal(parseQuotaBalance(value)[0].value, "∞");
    assert.equal(parseQuotaBalance(value)[0].unlimited, true);
  }
  assert.deepEqual(parseQuotaBalance("未知"), []);
  assert.deepEqual(parseQuotaBalance("查询失败"), []);
});
