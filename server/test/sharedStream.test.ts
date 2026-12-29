import test, { mock } from "node:test";
import assert from "node:assert/strict";

// 网页端的实时推送：同一个地址共用一条连接。用假的 EventSource 测，不连服务。
class FakeSource extends EventTarget {
  static readonly CLOSED = 2;
  static made: FakeSource[] = [];
  readyState = 0;
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  readonly url: string;
  constructor(url: string) {
    super();
    this.url = url;
    FakeSource.made.push(this);
  }
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
  /** 服务重启期间收到错误响应：浏览器直接放弃 */
  giveUp() {
    this.readyState = FakeSource.CLOSED;
    this.onerror?.();
  }
  push(name: string, data: unknown) {
    this.dispatchEvent(new MessageEvent(name, { data: typeof data === "string" ? data : JSON.stringify(data) }));
  }
  close() {
    this.readyState = FakeSource.CLOSED;
  }
}
(globalThis as { EventSource?: unknown }).EventSource = FakeSource;
const { subscribeStream } = await import("../../web/src/utils/sharedStream.ts");

function listen(url: string, name = "update") {
  const got: unknown[] = [];
  let reconnects = 0;
  const stop = subscribeStream(url, name, (data) => got.push(data), () => void reconnects++);
  return { got, stop, reconnects: () => reconnects };
}

test("everyone listening to one address shares a single connection", () => {
  FakeSource.made = [];
  const first = listen("/shared");
  const second = listen("/shared", "other");
  const elsewhere = listen("/elsewhere");
  assert.deepEqual(FakeSource.made.map((source) => source.url), ["/shared", "/elsewhere"]);
  const [shared, separate] = FakeSource.made as [FakeSource, FakeSource];
  shared.push("update", { id: 1 });
  shared.push("other", { id: 2 });
  shared.push("update", "不是 JSON");
  assert.deepEqual([first.got, second.got, elsewhere.got], [[{ id: 1 }], [{ id: 2 }], []]);

  // 走了一个，另一个还在用；都走了才断开
  first.stop();
  shared.push("update", { id: 3 });
  shared.push("other", { id: 4 });
  assert.deepEqual([first.got.length, second.got.length, shared.readyState === FakeSource.CLOSED], [1, 2, false]);
  second.stop();
  assert.equal(shared.readyState, FakeSource.CLOSED);
  assert.notEqual(separate.readyState, FakeSource.CLOSED);
  elsewhere.stop();

  // 断开后再来，开一条新的
  const again = listen("/shared");
  assert.equal(FakeSource.made.length, 3);
  again.stop();
});

test("a reconnect is announced to everyone, the first connection is not", () => {
  FakeSource.made = [];
  const first = listen("/reconnect");
  const source = FakeSource.made[0]!;
  source.open();
  const late = listen("/reconnect");
  assert.deepEqual([first.reconnects(), late.reconnects()], [0, 0]);
  source.open();
  assert.deepEqual([first.reconnects(), late.reconnects()], [1, 1]);
  first.stop();
  late.stop();
});

test("a connection the browser gave up on is rebuilt, waiting longer each time", () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    FakeSource.made = [];
    const listener = listen("/rebuild");
    FakeSource.made[0]!.open();
    FakeSource.made[0]!.giveUp();
    // 重建之前加入的也要能收到
    const late = listen("/rebuild");
    mock.timers.tick(2999);
    assert.equal(FakeSource.made.length, 1);
    mock.timers.tick(1);
    assert.equal(FakeSource.made.length, 2);
    FakeSource.made[1]!.giveUp();
    mock.timers.tick(5999);
    assert.equal(FakeSource.made.length, 2);
    mock.timers.tick(1);
    assert.equal(FakeSource.made.length, 3);
    FakeSource.made[2]!.open();
    FakeSource.made[2]!.push("update", 1);
    assert.deepEqual([listener.reconnects(), listener.got, late.got], [1, [1], [1]]);

    // 等着重建时都走了，就不再连
    FakeSource.made[2]!.giveUp();
    listener.stop();
    late.stop();
    mock.timers.tick(60_000);
    assert.equal(FakeSource.made.length, 3);
  } finally {
    mock.timers.reset();
  }
});
