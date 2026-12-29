import { useCallback, useEffect, useRef, useState } from "react";
import { api, ApiError } from "../api/client";
import type { PreviewLink } from "../api/types";
import type { WallImage } from "../utils/imageWall";

/** 和服务端的 PREVIEW_BATCH_LIMIT 一致 */
const BATCH = 500;
/** 已经有图了，要重新取时等一下：Agent 一口气写几十张、几十张图同时打不开，都合成一次请求 */
const REFRESH_DELAY_MS = 400;
/** 同一个地址打不开几次才算文件坏了。第一次可能只是地址失效（两小时过期、服务重启过）或网断了一下，重新取地址再试 */
const MAX_TRIES = 2;

export interface ImageLinks {
  /** 还在文件夹里、能看的图片；null = 还没取到 */
  links: ReadonlyMap<string, PreviewLink> | null;
  /** 任务做过、但现在不在文件夹里（或不能看）的图片 */
  missing: string[];
  error: string | null;
  /** 地址拿到了、图片却显示不出来的（文件坏了） */
  brokenUrls: ReadonlySet<string>;
  retry: () => void;
  reportBroken: (url: string) => void;
}

/**
 * 图片墙和大图用的临时地址，一次取一批。每次打开（enabled 变成 true）、图片又改过或任务换了工作区时重新取，
 * 平时不看图就不请求。
 */
export function useImageLinks(taskId: string, workspaceId: string | undefined, images: WallImage[], enabled: boolean): ImageLinks {
  const [links, setLinks] = useState<ReadonlyMap<string, PreviewLink> | null>(null);
  const [missing, setMissing] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [brokenUrls, setBrokenUrls] = useState<ReadonlySet<string>>(new Set());
  const [generation, setGeneration] = useState(0);
  const loadedRef = useRef(false);
  const failuresRef = useRef(new Map<string, number>());

  // 重新打开这一页时，之前打不开的再试一遍
  useEffect(() => {
    if (enabled) failuresRef.current.clear();
  }, [enabled]);

  const signature = images.map((image) => `${image.path}\n${image.lastChangeId}`).join("\n");

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    const paths = images.map((image) => image.path);
    const load = async () => {
      const found = new Map<string, PreviewLink>();
      const gone: string[] = [];
      for (let from = 0; from < paths.length; from += BATCH) {
        const batch = await api.previewLinks(taskId, paths.slice(from, from + BATCH));
        if (cancelled) return;
        // 带上修改时间：同一个文件名改过之后，浏览器不会拿旧图顶着
        for (const { requested, ...link } of batch.links) found.set(requested, { ...link, url: `${link.url}?v=${Date.parse(link.modifiedAt)}` });
        gone.push(...batch.missing.map((item) => item.path));
      }
      if (cancelled) return;
      loadedRef.current = true;
      setLinks(found);
      setMissing(gone);
      setBrokenUrls(new Set([...failuresRef.current].filter(([, times]) => times >= MAX_TRIES).map(([url]) => url)));
      setError(null);
    };
    const start = () => {
      load().catch((err) => {
        if (!cancelled) setError(err instanceof ApiError ? err.message : "连不上 Xgent 服务");
      });
    };
    const timer = loadedRef.current ? window.setTimeout(start, REFRESH_DELAY_MS) : null;
    if (timer === null) start();
    return () => {
      cancelled = true;
      if (timer !== null) window.clearTimeout(timer);
    };
    // signature 已经包含 images 的内容；直接依赖 images 会在每次收到无关消息时重新请求
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [taskId, workspaceId, signature, enabled, generation]);

  const retry = useCallback(() => {
    failuresRef.current.clear();
    setError(null);
    setGeneration((value) => value + 1);
  }, []);

  const reportBroken = useCallback((url: string) => {
    const times = (failuresRef.current.get(url) ?? 0) + 1;
    failuresRef.current.set(url, times);
    setBrokenUrls((current) => new Set(current).add(url));
    if (times < MAX_TRIES) setGeneration((value) => value + 1);
  }, []);

  return { links, missing, error, brokenUrls, retry, reportBroken };
}
