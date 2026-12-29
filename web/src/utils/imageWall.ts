// 「文件」页的图片墙：哪些文件算图片、同一张改过几次只留一张、按你每次提的要求分组、
// 选中的图片带进输入框时写成什么。都不依赖浏览器，测试在 server/test/imageWall.test.ts。
import type { FileChange, TaskMessage } from "../api/types";

/** 和服务端 filePreviewService.ts 的 IMAGE_EXT 保持一致 */
const IMAGE_RE = /\.(png|jpe?g|gif|webp|bmp|ico|svg|avif)$/i;

export function isImagePath(path: string): boolean {
  return IMAGE_RE.test(path);
}

export interface WallImage {
  path: string;
  /** 只有文件名 */
  name: string;
  /** 最后一次改动的时间 */
  changedAt: string;
  /** 最后一次改动记录的编号：变了说明这张图又改过，地址要重新取 */
  lastChangeId: string;
  /** 做出来之后又改过几次 */
  edits: number;
}

/** 任务里的图片，每张只留一份；最后一次是「删除」的不算。 */
export function collectImages(files: FileChange[]): WallImage[] {
  const byPath = new Map<string, { image: WallImage; deleted: boolean }>();
  for (const file of files) {
    if (!isImagePath(file.path)) continue;
    // Windows 上以前的 Codex 记录用反斜杠，别的都用斜杠：统一了才不会把同一张当成两张
    const path = file.path.replaceAll("\\", "/");
    const previous = byPath.get(path)?.image;
    const edits = (previous?.edits ?? 0) + (file.action === "modified" ? 1 : 0);
    // 记录按时间排好；万一有晚到的旧记录，只数次数，不覆盖更新的那次
    if (previous && Date.parse(previous.changedAt) > Date.parse(file.createdAt)) {
      previous.edits = edits;
      continue;
    }
    byPath.set(path, {
      image: { path, name: path.split("/").pop() || path, changedAt: file.createdAt, lastChangeId: file.id, edits },
      deleted: file.action === "deleted",
    });
  }
  return [...byPath.values()].filter((item) => !item.deleted).map((item) => item.image);
}

export interface WallGroup {
  key: string;
  /** 你那次说的话（第一行）；这些图片之前没有你的消息时是空的 */
  title: string;
  /** 这一组里最晚的改动时间 */
  at: string;
  images: WallImage[];
}

// 数字按大小比：logo-2 排在 logo-10 前面
const byName = new Intl.Collator("zh-CN", { numeric: true });

function firstLine(text: string): string {
  return text.split("\n").map((line) => line.trim()).find(Boolean) ?? "";
}

/** 按「你的哪一次要求之后做出来的」分组，最新的一组在最前面；组里按文件名排。 */
export function groupImagesByRequest(images: WallImage[], messages: Pick<TaskMessage, "id" | "role" | "content" | "createdAt">[]): WallGroup[] {
  const requests = messages
    .filter((message) => message.role === "user")
    .map((message) => ({ id: message.id, title: firstLine(message.content) || "（只发了图片）", time: Date.parse(message.createdAt) }))
    .sort((a, b) => a.time - b.time);
  const groups = new Map<string, WallGroup & { time: number }>();
  for (const image of images) {
    const changed = Date.parse(image.changedAt);
    const request = requests.findLast((item) => item.time <= changed);
    const key = request?.id ?? "earlier";
    const group = groups.get(key) ?? { key, title: request?.title ?? "", at: image.changedAt, time: request?.time ?? Number.NEGATIVE_INFINITY, images: [] };
    group.images.push(image);
    if (Date.parse(group.at) < changed) group.at = image.changedAt;
    groups.set(key, group);
  }
  return [...groups.values()]
    .sort((a, b) => b.time - a.time)
    .map(({ time: _time, ...group }) => ({ ...group, images: group.images.sort((a, b) => byName.compare(a.path, b.path)) }));
}

/**
 * 重名的图（每个版本的文件夹里都有一张 favicon.svg）要写上文件夹才分得清：从最靠近文件名的一层往上加，加到彼此不同为止。
 * 返回 路径 → 文件夹；不重名的不在里面。
 */
export function sameNameFolders(images: WallImage[]): Map<string, string> {
  const byFileName = new Map<string, WallImage[]>();
  for (const image of images) {
    const key = image.name.toLowerCase();
    byFileName.set(key, [...(byFileName.get(key) ?? []), image]);
  }
  const result = new Map<string, string>();
  for (const twins of byFileName.values()) {
    if (twins.length < 2) continue;
    const folders = twins.map((image) => image.path.split("/").slice(0, -1));
    twins.forEach((image, index) => {
      const own = folders[index]!;
      let depth = 1;
      const last = (parts: string[]) => parts.slice(-depth).join("/");
      while (depth < own.length && folders.some((other, i) => i !== index && last(other) === last(own))) depth++;
      result.set(image.path, last(own) || "最外层");
    });
  }
  return result;
}

/** 选上就排到最后，再点一次取消；顺序就是图片上显示的编号。 */
export function togglePick(picked: string[], path: string): string[] {
  return picked.includes(path) ? picked.filter((item) => item !== path) : [...picked, path];
}

/** 左右翻：到头就停（返回 null），不绕回去。 */
export function neighborImage(paths: string[], current: string, step: 1 | -1): string | null {
  const index = paths.indexOf(current);
  return index < 0 ? null : paths[index + step] ?? null;
}

/** 选中的图片写进输入框的文字。编号和图片上的一致，方便接着说「第 2 张改成蓝色」。 */
export function formatImagePicks(paths: string[]): string {
  if (paths.length === 0) return "";
  if (paths.length === 1) return `选中的图片：${paths[0]}\n`;
  return `选中的图片：\n${paths.map((path, index) => `${index + 1}. ${path}`).join("\n")}\n`;
}
