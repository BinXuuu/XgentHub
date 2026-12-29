import test from "node:test";
import assert from "node:assert/strict";
import { takeTurns } from "../../web/src/utils/takeTurns.ts";

// 网页端查各账号用量时排队，不把浏览器的连接占满。

/** 可以在外面决定什么时候办完的一件事 */
function job(started: string[], name: string) {
  let finish!: (value: string) => void;
  let fail!: (error: Error) => void;
  const ended = new Promise<string>((resolve, reject) => {
    finish = resolve;
    fail = reject;
  });
  return { ended, work: () => { started.push(name); return ended; }, finish: () => finish(name), fail: () => fail(new Error(name)) };
}
const settle = () => new Promise((resolve) => setImmediate(resolve));

test("同时最多办两件，其余的按先来后到", async () => {
  const started: string[] = [];
  const run = takeTurns(2);
  const jobs = ["a", "b", "c", "d"].map((name) => job(started, name));
  const results = jobs.map(({ work }) => run(work));
  await settle();
  assert.deepEqual(started, ["a", "b"]);
  jobs[1]!.finish();
  await settle();
  assert.deepEqual(started, ["a", "b", "c"], "办完一件才轮到下一件");
  jobs[0]!.finish();
  jobs[2]!.finish();
  await settle();
  assert.deepEqual(started, ["a", "b", "c", "d"]);
  jobs[3]!.finish();
  assert.deepEqual(await Promise.all(results), ["a", "b", "c", "d"]);
});

test("办砸了的也让出位子，错误照样交给来办事的", async () => {
  const started: string[] = [];
  const run = takeTurns(1);
  const [bad, good] = [job(started, "bad"), job(started, "good")];
  const failed = run(bad.work);
  const fine = run(good.work);
  bad.fail();
  await assert.rejects(failed, /bad/);
  await settle();
  assert.deepEqual(started, ["bad", "good"]);
  good.finish();
  assert.equal(await fine, "good");
  // 当场就出错的（不是等一会儿才失败）也一样
  await assert.rejects(run(() => { throw new Error("当场出错"); }), /当场出错/);
  assert.equal(await run(async () => "还能接着办"), "还能接着办");
});

test("让位子的空当里又来一件，也不会超过上限", async () => {
  const started: string[] = [];
  const run = takeTurns(1);
  const [a, b, c] = ["a", "b", "c"].map((name) => job(started, name)) as [ReturnType<typeof job>, ReturnType<typeof job>, ReturnType<typeof job>];
  void run(a.work);
  const second = run(b.work);
  // a 刚办完、位子让给了 b，b 还没来得及动手，c 就来了
  const third = a.ended.then(() => run(c.work));
  a.finish();
  await settle();
  assert.deepEqual(started, ["a", "b"], "c 要等 b 办完");
  b.finish();
  await second;
  await settle();
  assert.deepEqual(started, ["a", "b", "c"]);
  c.finish();
  await third;
});
