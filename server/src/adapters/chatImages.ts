import fs from "node:fs";
import path from "node:path";

// 纯对话类 Agent（豆包、Ollama、自定义 API、推荐中转站）发图片用的公共工具：
// 读图片 → OpenAI 兼容格式（image_url 里放 data: URL）或 Ollama 格式（images 里放 base64）。
// 模型看不了图片时接口会报错：把对话里的图片换成一句说明，只发文字再试一次。

const IMAGE_MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
};

/** 单张图片上限：再大大多数接口也会拒，直接不发，免得整轮失败。 */
export const MAX_CHAT_IMAGE_BYTES = 10 * 1024 * 1024;

/** 本地账本粗估：一张图大约按 1000 个输入 token 算（真实用量以接口返回的 usage 为准）。 */
export const IMAGE_TOKEN_ESTIMATE = 1000;

export interface ChatImage {
  path: string;
  mimeType: string;
  base64: string;
}

/** 读出能发的图片；格式不认识、太大、读不到的跳过并写日志（提示词里仍有路径兜底的地方不受影响）。 */
export function readChatImages(images: string[], log: (message: string) => void, label: string): ChatImage[] {
  const result: ChatImage[] = [];
  for (const image of images) {
    const name = path.basename(image);
    const mimeType = IMAGE_MIME[path.extname(image).toLowerCase()];
    if (!mimeType) {
      log(`图片 ${name} 不是 png / jpg / gif / webp，没有发给 ${label}`);
      continue;
    }
    try {
      const size = fs.statSync(image).size;
      if (size > MAX_CHAT_IMAGE_BYTES) {
        log(`图片 ${name} 有 ${(size / 1024 / 1024).toFixed(1)} MB，超过 ${MAX_CHAT_IMAGE_BYTES / 1024 / 1024} MB，没有发给 ${label}`);
        continue;
      }
      result.push({ path: image, mimeType, base64: fs.readFileSync(image).toString("base64") });
    } catch (err) {
      log(`图片 ${name} 读不出来（${(err as Error).message}），没有发给 ${label}`);
    }
  }
  if (result.length) log(`附带 ${result.length} 张图片，直接发给 ${label}`);
  return result;
}

export type OpenAiContentPart = { type: "text"; text: string } | { type: "image_url"; image_url: { url: string } };
export type OpenAiContent = string | OpenAiContentPart[];

export interface OpenAiChatMessage {
  role: "system" | "user" | "assistant";
  content: OpenAiContent;
}

/** OpenAI 兼容接口的用户消息内容：没图就是普通字符串（老接口最稳），有图就是 文字 + image_url 列表。 */
export function openAiUserContent(text: string, images: ChatImage[]): OpenAiContent {
  if (!images.length) return text;
  return [
    { type: "text", text },
    ...images.map((image) => ({ type: "image_url" as const, image_url: { url: `data:${image.mimeType};base64,${image.base64}` } })),
  ];
}

/** 只取文字部分（本地账本估算、日志用），图片记成「[图片]」。 */
export function openAiContentText(content: OpenAiContent): string {
  if (typeof content === "string") return content;
  return content.map((part) => (part.type === "text" ? part.text : "[图片]")).join("\n");
}

export function countOpenAiImages(messages: OpenAiChatMessage[]): number {
  let count = 0;
  for (const message of messages) if (Array.isArray(message.content)) count += message.content.filter((part) => part.type === "image_url").length;
  return count;
}

const DROPPED_NOTE = (count: number) => `（这里原本附带了 ${count} 张图片，但这个模型看不了图片，已略过）`;

/** 把对话里的图片全换成一句说明。返回去掉了几张。 */
export function dropOpenAiImages(messages: OpenAiChatMessage[]): number {
  let dropped = 0;
  for (const message of messages) {
    if (!Array.isArray(message.content)) continue;
    const images = message.content.filter((part) => part.type === "image_url").length;
    if (!images) continue;
    dropped += images;
    const text = message.content.filter((part) => part.type === "text").map((part) => (part as { text: string }).text).join("\n");
    message.content = `${text}\n${DROPPED_NOTE(images)}`.trim();
  }
  return dropped;
}

export interface OllamaChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
  images?: string[];
}

/** Ollama 原生接口：图片放在消息的 images 里（纯 base64，不带 data: 前缀）。 */
export function dropOllamaImages(messages: OllamaChatMessage[]): number {
  let dropped = 0;
  for (const message of messages) {
    if (!message.images?.length) continue;
    dropped += message.images.length;
    message.content = `${message.content}\n${DROPPED_NOTE(message.images.length)}`.trim();
    delete message.images;
  }
  return dropped;
}

/**
 * 这次报错像不像「模型不收图片 / 图片太大」。只在对话里确实带了图片时才看：
 * 4xx（400 / 413 / 415 / 422）或者报错里提到 image / vision / 多模态。猜错了也只是多试一次纯文字。
 */
export function looksLikeImageRejection(message: string): boolean {
  return /返回 (400|413|415|422)\b|image|vision|multimodal|multi-modal|多模态|图片|图像|视觉/i.test(message);
}

/**
 * 发一次请求；对话里带图片又被拒时，把图片换成说明、只发文字再试一次。
 * 返回结果和去掉了几张图片（>0 时调用方在回复前加 IMAGES_DROPPED_NOTICE）。
 */
export async function withImageFallback<T>(
  opts: { countImages: () => number; dropImages: () => number; signal: AbortSignal; log: (message: string) => void; label: string },
  call: () => Promise<T>
): Promise<{ result: T; dropped: number }> {
  try {
    return { result: await call(), dropped: 0 };
  } catch (err) {
    const message = (err as Error).message ?? "";
    if (opts.signal.aborted || !opts.countImages() || !looksLikeImageRejection(message)) throw err;
    const dropped = opts.dropImages();
    opts.log(`${opts.label} 没收下图片（${message.slice(0, 200)}），去掉 ${dropped} 张图片、只发文字再试一次`);
    return { result: await call(), dropped };
  }
}

/** 告诉用户这次图片没发出去（放在回复最前面）。 */
export const IMAGES_DROPPED_NOTICE = "> 这个模型看不了图片，这次只发了文字。想让它看图，请换一个支持图片（视觉 / 多模态）的模型。\n\n";

/**
 * 聊天（一次性问答）带图片：只会对话的 Agent 读不了本地文件，图片要真的放进请求里。
 * call(images) 发一次请求；模型不收图片时去掉图片、只发文字再问一次，回答前加说明。
 */
export async function askWithImages(
  paths: string[] | undefined,
  label: string,
  call: (images: ChatImage[]) => Promise<string | null>,
  signal?: AbortSignal
): Promise<string | null> {
  const images = paths?.length ? readChatImages(paths, (message) => console.warn(`[聊天图片] ${message}`), label) : [];
  if (!images.length) return call([]);
  try {
    return await call(images);
  } catch (err) {
    const message = (err as Error).message ?? "";
    if (signal?.aborted || (!looksLikeImageRejection(message) && !/HTTP (400|413|415|422)\b/.test(message))) throw err;
    console.warn(`[聊天图片] ${label} 没收下图片（${message.slice(0, 200)}），只发文字再问一次`);
    const answer = await call([]);
    return answer == null ? null : `${IMAGES_DROPPED_NOTICE}${answer}`;
  }
}
