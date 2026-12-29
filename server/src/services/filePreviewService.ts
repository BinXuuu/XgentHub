import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { config } from "../config.ts";

// 产出文件预览：任务页点「预览」时先（登录后）要一个临时地址 /api/preview/<token>/<相对路径>，
// 之后图片、网页、PDF 都按这个地址加载。地址里带 token 而不靠登录 Cookie，是因为网页预览放在
// 沙箱 iframe 里（拿不到 Cookie、也碰不到 Xgent 的接口），网页里的相对路径（style.css、img/a.png）
// 照样能按目录找到。token 只能读这个工作区里的文件、只读、2 小时后失效。

export type PreviewKind = "image" | "html" | "pdf" | "markdown" | "text" | "video" | "audio" | "binary";

export const PREVIEW_TTL_MS = 2 * 60 * 60 * 1000;
/** 文本类预览最多读这么大，再大只给下载。 */
export const PREVIEW_TEXT_LIMIT = 2 * 1024 * 1024;

const MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
  ".ico": "image/x-icon",
  ".svg": "image/svg+xml",
  ".avif": "image/avif",
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".pdf": "application/pdf",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".m4a": "audio/mp4",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".wasm": "application/wasm",
  ".xml": "application/xml; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
};

export const IMAGE_EXT = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".ico", ".svg", ".avif"]);
const VIDEO_EXT = new Set([".mp4", ".webm", ".mov"]);
const AUDIO_EXT = new Set([".mp3", ".wav", ".ogg", ".m4a"]);
const MARKDOWN_EXT = new Set([".md", ".markdown", ".mdx"]);

interface PreviewGrant {
  root: string;
  expiresAt: number;
}

const grants = new Map<string, PreviewGrant>();

function realRoot(workspacePath: string): string {
  const resolved = path.resolve(workspacePath);
  // 文件夹被改名、挪走、移动硬盘拔了：说清楚是哪个文件夹，别抛一串英文报错
  if (!fs.existsSync(resolved)) throw new Error(`工作区文件夹找不到了：${resolved}`);
  return fs.realpathSync.native(resolved);
}

function inside(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

/**
 * 把（相对工作区或绝对的）路径解析成工作区里的真实文件。不在工作区里、经链接跳出工作区、
 * 在 Xgent 自己的数据目录里（数据库、密钥）、路径里有以「.」开头的文件夹或文件（.git、.env 之类）都不给看。
 */
export function resolvePreviewFile(root: string, requested: string): string {
  const raw = String(requested ?? "").trim();
  if (!raw) throw new Error("没有指定文件");
  let candidate = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(root, raw);
  // root 是真实路径；绝对路径的写法可能经过链接或短文件名（C:\PROGRA~1、macOS 的 /var → /private/var），
  // 字面上对不上时按它的真实路径再比一次（在工作区外的照样拦下）。
  if (!inside(root, candidate) && path.isAbsolute(raw) && fs.existsSync(candidate)) candidate = fs.realpathSync.native(candidate);
  if (!inside(root, candidate)) throw new Error("只能预览工作区里的文件");
  const relative = path.relative(root, candidate);
  if (relative.split(/[\\/]/).some((part) => part.startsWith("."))) throw new Error("隐藏文件（以 . 开头）不能预览");
  if (!fs.existsSync(candidate)) throw new Error("文件不存在，可能已经被删除或改名");
  const real = fs.realpathSync.native(candidate);
  if (!inside(root, real)) throw new Error("只能预览工作区里的文件");
  const dataDir = fs.existsSync(config.dataDir) ? fs.realpathSync.native(config.dataDir) : path.resolve(config.dataDir);
  // 工作区包含了 Xgent 的数据目录（比如把整个 Xgent 文件夹当工作区）时，数据目录里的东西不给看。
  if (inside(root, dataDir) && inside(dataDir, real)) throw new Error("Xgent 自己的数据文件不能预览");
  if (!fs.statSync(real).isFile()) throw new Error("这不是一个文件");
  return real;
}

function looksBinary(file: string): boolean {
  const fd = fs.openSync(file, "r");
  try {
    const buffer = Buffer.alloc(8000);
    const read = fs.readSync(fd, buffer, 0, buffer.length, 0);
    return buffer.subarray(0, read).includes(0);
  } finally {
    fs.closeSync(fd);
  }
}

export function isImageFile(file: string): boolean {
  return IMAGE_EXT.has(path.extname(file).toLowerCase());
}

export function previewKindOf(file: string): PreviewKind {
  const ext = path.extname(file).toLowerCase();
  if (isImageFile(file)) return "image";
  if (ext === ".html" || ext === ".htm") return "html";
  if (ext === ".pdf") return "pdf";
  if (VIDEO_EXT.has(ext)) return "video";
  if (AUDIO_EXT.has(ext)) return "audio";
  if (MARKDOWN_EXT.has(ext)) return "markdown";
  return looksBinary(file) ? "binary" : "text";
}

export interface PreviewLink {
  url: string;
  /** 同一目录下文件的地址前缀（Markdown 里的相对图片用）。 */
  baseUrl: string;
  name: string;
  path: string;
  kind: PreviewKind;
  size: number;
  modifiedAt: string;
  /** 文件不在任务现在的文件夹里时（换过工作区）才有：完整路径 */
  fullPath?: string;
}

/** 一个任务的文件可能在哪。换过工作区的任务，之前做的文件还留在原来的文件夹里。 */
export interface PreviewFolders {
  /** 任务现在干活的文件夹 */
  current: string;
  /** 以前待过的，最近的在前 */
  earlier: string[];
  /** 这个文件最后一次改动时，任务在哪个文件夹；没有记录就是 undefined */
  madeIn: (file: string) => string | undefined;
}

function pruneGrants(now = Date.now()): void {
  for (const [token, grant] of grants) if (grant.expiresAt <= now) grants.delete(token);
}

function encodeRelative(relative: string): string {
  return relative.split(/[\\/]/).map(encodeURIComponent).join("/");
}

/** 这个工作区的临时凭证：同一个工作区 2 小时内复用同一个 token。 */
function grantTokenFor(root: string): string {
  pruneGrants();
  const existing = [...grants.entries()].find(([, grant]) => grant.root === root && grant.expiresAt - Date.now() > PREVIEW_TTL_MS / 2)?.[0];
  if (existing) return existing;
  const token = crypto.randomBytes(24).toString("base64url");
  grants.set(token, { root, expiresAt: Date.now() + PREVIEW_TTL_MS });
  return token;
}

/** file 必须是 resolvePreviewFile 检查过的真实路径。 */
function linkFor(root: string, token: string, file: string): PreviewLink {
  const relative = path.relative(root, file);
  const encoded = encodeRelative(relative);
  const dir = path.dirname(relative);
  const stat = fs.statSync(file);
  return {
    url: `/api/preview/${token}/${encoded}`,
    baseUrl: `/api/preview/${token}/${dir === "." ? "" : `${encodeRelative(dir)}/`}`,
    name: path.basename(file),
    path: relative.split(path.sep).join("/"),
    kind: previewKindOf(file),
    size: stat.size,
    modifiedAt: stat.mtime.toISOString(),
  };
}

const asFolders = (folders: string | PreviewFolders): PreviewFolders =>
  typeof folders === "string" ? { current: folders, earlier: [], madeIn: () => undefined } : folders;

/** 登录后调用：检查文件、发一个临时地址。不同工作区里可能有同名文件，所以先去做它的那个文件夹找，再找现在的（整个文件夹搬过去了）。 */
export function createPreviewLink(folders: string | PreviewFolders, requested: string): PreviewLink {
  const { current, earlier, madeIn } = asFolders(folders);
  let reason: unknown;
  for (const folder of new Set([madeIn(requested) ?? current, current, ...earlier])) {
    try {
      const root = realRoot(folder);
      const file = resolvePreviewFile(root, requested);
      const link = linkFor(root, grantTokenFor(root), file);
      return folder === current ? link : { ...link, fullPath: file };
    } catch (err) {
      reason ??= err;
    }
  }
  throw reason;
}

/** 一次最多要这么多个文件的地址，再多由网页分几次要。 */
export const PREVIEW_BATCH_LIMIT = 500;

export interface PreviewLinkBatch {
  /** requested 是请求里原来的写法，网页按它对回去 */
  links: (PreviewLink & { requested: string })[];
  /** 看不了的（被删、改名、挪走、不在工作区里……），不影响其它文件 */
  missing: { path: string; reason: string }[];
}

/** 图片墙用：一次要一批文件的临时地址。每个文件的检查和单个预览完全一样。 */
export function createPreviewLinks(folders: string | PreviewFolders, requested: string[]): PreviewLinkBatch {
  const { current, earlier } = asFolders(folders);
  // 文件夹一个都不在了：说清楚是哪个，别说成图片没了
  if (![current, ...earlier].some((folder) => fs.existsSync(folder))) realRoot(current);
  const batch: PreviewLinkBatch = { links: [], missing: [] };
  for (const item of new Set(requested)) {
    try {
      batch.links.push({ ...createPreviewLink(folders, item), requested: item });
    } catch (err) {
      batch.missing.push({ path: item, reason: (err as Error).message });
    }
  }
  return batch;
}

/** 按临时地址找文件。token 不对或过期返回 null。 */
export function resolvePreviewRequest(token: string, requested: string): { file: string; contentType: string; kind: PreviewKind } | null {
  const grant = grants.get(token);
  if (!grant || grant.expiresAt <= Date.now()) {
    grants.delete(token);
    return null;
  }
  const file = resolvePreviewFile(grant.root, requested);
  const ext = path.extname(file).toLowerCase();
  const kind = previewKindOf(file);
  const contentType = MIME[ext] ?? (kind === "markdown" || kind === "text" ? "text/plain; charset=utf-8" : "application/octet-stream");
  return { file, contentType, kind };
}

/** 网页、SVG 放进沙箱：脚本能跑，但页面是「无来源」的，拿不到 Xgent 的 Cookie、调不了接口。 */
export function previewSecurityHeaders(contentType: string): Record<string, string> {
  const headers: Record<string, string> = {
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
  };
  if (/^(text\/html|image\/svg\+xml|application\/xml|text\/xml)/.test(contentType)) {
    headers["Content-Security-Policy"] = "sandbox allow-scripts allow-forms allow-popups allow-modals allow-downloads";
  }
  return headers;
}

export function resetPreviewGrantsForTest(): void {
  grants.clear();
}
