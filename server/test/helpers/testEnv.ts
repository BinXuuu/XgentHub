import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface IsolatedDbEnv {
  root: string;
  dbPath: string;
  cleanup(): void;
}

export function setupIsolatedDb(prefix: string): IsolatedDbEnv {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `agenthub-${prefix}-`));
  const dbPath = path.join(root, "agenthub.sqlite");

  process.env.DB_PATH = dbPath;
  process.env.ADMIN_TOKEN = "test-token";
  process.env.HOST = "127.0.0.1";
  process.env.PORT = "0";
  process.env.LOG_LEVEL = "silent";
  // 本机 .env 里可能配了内置商店，测试里默认没有（dotenv 不会覆盖已经存在的变量）；要测商店的自己再设。
  process.env.XGENT_STORE_URL = "";
  // 测试不能碰真实的模型：连上本机 Ollama 会把模型加载进显卡，用 .env 里的 Key 会花钱（没选模型时 API 底座会自动挑一个）。
  process.env.OLLAMA_BASE_URL = "http://127.0.0.1:1";
  for (const key of ["TOKENEZGO_API_KEY", "DOUBAO_API_KEY", "ARK_API_KEY", "ARK_CLI_API_KEY"]) process.env[key] = "";

  return {
    root,
    dbPath,
    cleanup() {
      // Windows 上刚停掉的子进程会再占着文件夹一小会儿：多试几次再算失败
      // （rmSync 自带的 maxRetries 在 Windows 上碰到 EPERM 不会重试）
      for (let left = 50; ; left--) {
        try {
          fs.rmSync(root, { recursive: true, force: true });
          return;
        } catch (err) {
          if (left === 0) throw err;
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
        }
      }
    },
  };
}

export async function waitFor<T>(
  read: () => T | null | undefined,
  options: { timeoutMs?: number; intervalMs?: number; description?: string } = {}
): Promise<T> {
  // GitHub 的测试机（带 CI 标记）比开发机慢得多，有时同一个测试要两三倍时间：在那里统一放宽到 3 倍。
  // 只影响出错时等多久，测试正常通过时不会多等。
  const timeoutMs = (options.timeoutMs ?? 5000) * (process.env.CI ? 3 : 1);
  const intervalMs = options.intervalMs ?? 25;
  const startedAt = Date.now();

  while (Date.now() - startedAt < timeoutMs) {
    const value = read();
    if (value != null) return value;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }

  throw new Error(`Timed out waiting for ${options.description ?? "condition"}`);
}
