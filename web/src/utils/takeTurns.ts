/**
 * 排队办事：同时最多办 max 件，其余的按先来后到等着，前面的办完（失败也算办完）才开始。
 * 不依赖 React，测试在 server/test/takeTurns.test.ts。
 */
export function takeTurns(max: number) {
  const waiting: (() => void)[] = [];
  let running = 0;
  return async function run<T>(work: () => Promise<T>): Promise<T> {
    if (running < max) running++;
    // 前一件办完时直接把位子让过来，所以这里不用再加一
    else await new Promise<void>((start) => waiting.push(start));
    try {
      return await work();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else running--;
    }
  };
}
