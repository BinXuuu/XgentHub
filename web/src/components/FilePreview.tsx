import { useEffect, useRef, useState, type TouchEvent } from "react";
import { ChevronLeft, ChevronRight, Download, ExternalLink, X } from "lucide-react";
import { api } from "../api/client";
import type { PreviewLink } from "../api/types";
import { neighborImage } from "../utils/imageWall";
import { AgentText } from "./AgentText";
import { useHiddenOn } from "../hooks/useHiddenOn";
import { backdropFor, type ImageBackdrop } from "../utils/imageBackdrop";
import { LOAD_NOW } from "../utils/imagePriority";
import { ImageBackdropToggle } from "./ImageBackdropToggle";

/** 文本类文件最多显示这么大，再大只给下载 / 新窗口打开。 */
const TEXT_LIMIT = 2 * 1024 * 1024;

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** Markdown 里的相对图片 / 链接：按这个文件所在目录换成预览地址。 */
function relativeResolver(baseUrl: string) {
  return (url: string): string | null => {
    if (!url || /^[a-z][a-z0-9+.-]*:/i.test(url) || url.startsWith("/") || url.startsWith("#")) return null;
    return `${baseUrl}${url.split("/").map((part) => (part === "." || part === ".." ? part : encodeURIComponent(decodeURIComponentSafe(part)))).join("/")}`;
  };
}

function decodeURIComponentSafe(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function CodeView({ text }: { text: string }) {
  // 末尾的换行不多算一行
  const lines = text.replace(/\r?\n$/, "").split(/\r?\n/);
  return (
    <div className="file-preview-code">
      <pre className="file-preview-gutter" aria-hidden="true">
        {lines.map((_, index) => `${index + 1}\n`).join("")}
      </pre>
      <pre className="file-preview-lines">{text}</pre>
    </div>
  );
}

/** 任务里的图片能左右翻、能勾选；看别的文件时用不到。 */
export interface PreviewGallery {
  /** 能翻到的图片，和图片墙上的顺序一样 */
  paths: string[];
  links: ReadonlyMap<string, PreviewLink>;
  brokenUrls: ReadonlySet<string>;
  picked: string[];
  backdrop: ImageBackdrop;
  onBackdrop: (value: ImageBackdrop) => void;
  onNavigate: (path: string) => void;
  onTogglePick: (path: string) => void;
  /** 带进输入框 */
  onUse: (paths: string[]) => void;
  onBroken: (url: string) => void;
}

/** 手指横着划过这么远才算翻页 */
const SWIPE_PX = 48;

/**
 * Agent 产出文件的预览：图片、网页（沙箱里运行）、PDF、Markdown、代码 / 文本、音视频。
 * 打不开的格式给「下载」和「新窗口打开」。
 */
export function FilePreview({ taskId, path, gallery, onClose }: { taskId: string; path: string; gallery?: PreviewGallery; onClose: () => void }) {
  const [fetched, setFetched] = useState<{ path: string; link: PreviewLink } | null>(null);
  // 图片墙已经有地址的直接用，左右翻时不用等
  const link = (fetched?.path === path ? fetched.link : null) ?? gallery?.links.get(path) ?? null;
  // 从对话里点开时写的可能是完整路径，再按服务端认出来的相对路径对一次
  const current = gallery ? [path, link?.path].find((item) => item !== undefined && gallery.paths.includes(item)) ?? null : null;
  const [text, setText] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [mdSource, setMdSource] = useState(false);

  const inGallery = Boolean(gallery?.links.has(path));
  useEffect(() => {
    let cancelled = false;
    setText(null);
    setError(null);
    // 图片墙有地址就不用再问。正看着的图被删了，它会变成 false，这时去问一次服务端，好说清楚为什么打不开；
    // 反过来，自己先取到了、图片墙的地址后到：接着用自己取的那个，不把已经显示的图再换一遍。
    if (inGallery) return;
    setFetched(null);
    api
      .previewLink(taskId, path)
      .then(async (result) => {
        if (cancelled) return;
        setFetched({ path, link: result });
        if ((result.kind === "text" || result.kind === "markdown") && result.size <= TEXT_LIMIT) {
          const res = await fetch(result.url);
          if (!res.ok) throw new Error(await res.text());
          const body = await res.text();
          if (!cancelled) setText(body);
        }
      })
      .catch((err) => {
        if (!cancelled) setError((err as Error).message || "打不开这个文件");
      });
    return () => {
      cancelled = true;
    };
  }, [taskId, path, inGallery]);

  const previous = gallery && current ? neighborImage(gallery.paths, current, -1) : null;
  const next = gallery && current ? neighborImage(gallery.paths, current, 1) : null;

  // 打开时把键盘焦点移进来，关掉再放回去：不然焦点还在背后的缩略图上，按空格又会点它一次
  const cardRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const before = document.activeElement;
    cardRef.current?.focus();
    return () => {
      if (before instanceof HTMLElement && before.isConnected) before.focus({ preventScroll: true });
    };
  }, []);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
      // Alt+← 是浏览器的「后退」，带组合键的都不管
      if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      const target = event.key === "ArrowLeft" ? previous : event.key === "ArrowRight" ? next : null;
      if (!target || !gallery) return;
      event.preventDefault();
      gallery.onNavigate(target);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, previous, next, gallery]);

  // 手机上左右划翻图；两根手指是在放大，放大以后一根手指是在挪着看，都不算
  const touchRef = useRef<{ x: number; y: number } | null>(null);
  const onTouchStart = (event: TouchEvent) => {
    const zoomed = (window.visualViewport?.scale ?? 1) > 1.05;
    const touch = event.touches.length === 1 && !zoomed ? event.touches[0]! : null;
    touchRef.current = touch ? { x: touch.clientX, y: touch.clientY } : null;
  };
  const onTouchEnd = (event: TouchEvent) => {
    const start = touchRef.current;
    const touch = event.changedTouches[0];
    touchRef.current = null;
    if (!start || !touch || !gallery) return;
    const dx = touch.clientX - start.x;
    if (Math.abs(dx) < SWIPE_PX || Math.abs(dx) < Math.abs(touch.clientY - start.y) * 1.5) return;
    const target = dx > 0 ? previous : next;
    if (target) gallery.onNavigate(target);
  };

  // 白 logo 在浅底上看不见，自动换成深底；看着这张时自己又换了，就听你的
  const [hidden, onImageLoad] = useHiddenOn(link?.kind === "image" ? link.url : undefined);
  const [chosen, setChosen] = useState<{ url: string; value: ImageBackdrop } | null>(null);
  const backdrop = gallery && (chosen && chosen.url === link?.url ? chosen.value : backdropFor(gallery.backdrop, hidden));
  const changeBackdrop = (value: ImageBackdrop) => {
    if (link) setChosen({ url: link.url, value });
    // 会自动换底的图（纯白、纯黑的 logo）只改这一张，别的图还按原来选的
    if (!hidden) gallery?.onBackdrop(value);
  };

  const name = link?.name ?? path.split(/[\\/]/).pop() ?? path;
  const where = link?.fullPath ?? link?.path ?? path;
  const order = gallery && current ? gallery.picked.indexOf(current) + 1 : 0;
  const tooBig = Boolean(link && (link.kind === "text" || link.kind === "markdown") && link.size > TEXT_LIMIT);

  let body: JSX.Element;
  if (error) {
    body = (
      <div className="file-preview-empty">
        <strong>打不开这个文件</strong>
        <span>{error}</span>
      </div>
    );
  } else if (!link) {
    body = <div className="file-preview-empty">正在打开…</div>;
  } else if (link.kind === "image") {
    body = (
      <div className="file-preview-image" data-backdrop={backdrop} onTouchStart={onTouchStart} onTouchEnd={onTouchEnd}>
        {gallery?.brokenUrls.has(link.url) ? (
          <span className="file-preview-image-broken">这张图片打不开，可能文件本身坏了。可以下载下来看看。</span>
        ) : (
          <img key={link.url} {...LOAD_NOW} src={link.url} alt={link.name} className={/\.svg$/i.test(link.name) ? "fill" : undefined} onLoad={onImageLoad} onError={() => gallery?.onBroken(link.url)} />
        )}
        {gallery && current && gallery.paths.length > 1 && (
          <>
            <button className="file-preview-nav previous" type="button" disabled={!previous} onClick={() => previous && gallery.onNavigate(previous)} aria-label="上一张" title="上一张（←）">
              <ChevronLeft size={22} aria-hidden="true" />
            </button>
            <button className="file-preview-nav next" type="button" disabled={!next} onClick={() => next && gallery.onNavigate(next)} aria-label="下一张" title="下一张（→）">
              <ChevronRight size={22} aria-hidden="true" />
            </button>
          </>
        )}
      </div>
    );
  } else if (link.kind === "html") {
    // 沙箱：网页里的脚本能跑，但拿不到 Xgent 的登录状态、调不了 Xgent 的接口（服务端也加了同样的限制）。
    body = <iframe className="file-preview-frame" title={link.name} src={link.url} sandbox="allow-scripts allow-forms allow-popups allow-modals allow-downloads" />;
  } else if (link.kind === "pdf") {
    body = <iframe className="file-preview-frame" title={link.name} src={link.url} />;
  } else if (link.kind === "video") {
    body = (
      <div className="file-preview-image">
        <video src={link.url} controls />
      </div>
    );
  } else if (link.kind === "audio") {
    body = (
      <div className="file-preview-empty">
        <audio src={link.url} controls />
      </div>
    );
  } else if (tooBig) {
    body = (
      <div className="file-preview-empty">
        <strong>文件太大，这里不显示</strong>
        <span>{formatSize(link.size)}，超过 {formatSize(TEXT_LIMIT)}。可以下载或在新窗口打开。</span>
      </div>
    );
  } else if (link.kind === "binary") {
    body = (
      <div className="file-preview-empty">
        <strong>这种文件不能在这里预览</strong>
        <span>可以下载下来用对应的软件打开。</span>
      </div>
    );
  } else if (text === null) {
    body = <div className="file-preview-empty">正在读取…</div>;
  } else if (link.kind === "markdown" && !mdSource) {
    body = (
      <div className="file-preview-markdown">
        <AgentText text={text} resolveLocal={relativeResolver(link.baseUrl)} />
      </div>
    );
  } else {
    body = <CodeView text={text} />;
  }

  return (
    <div className="modal-overlay file-preview-overlay" onMouseDown={(event) => event.target === event.currentTarget && onClose()}>
      <div ref={cardRef} tabIndex={-1} className="file-preview-card" role="dialog" aria-modal="true" aria-label={`预览 ${name}`}>
        <div className="file-preview-head">
          <div className="file-preview-title">
            <strong title={name}>{name}</strong>
            <span title={where}>
              {where}
              {link ? ` · ${formatSize(link.size)}` : ""}
            </span>
          </div>
          {link?.kind === "markdown" && text !== null && !tooBig && (
            <button className="btn btn-ghost btn-sm" type="button" onClick={() => setMdSource((value) => !value)}>
              {mdSource ? "看排版" : "看源码"}
            </button>
          )}
          {link && (
            <>
              <a className="btn btn-ghost btn-sm" href={link.url} target="_blank" rel="noreferrer" title="在新窗口打开">
                <ExternalLink size={14} aria-hidden="true" />
                <span className="file-preview-btn-text">新窗口</span>
              </a>
              <a className="btn btn-ghost btn-sm" href={link.url} download={link.name} title="下载">
                <Download size={14} aria-hidden="true" />
                <span className="file-preview-btn-text">下载</span>
              </a>
            </>
          )}
          <button className="btn btn-ghost btn-sm" type="button" onClick={onClose} aria-label="关闭预览" title="关闭（Esc）">
            <X size={16} aria-hidden="true" />
          </button>
        </div>
        <div className="file-preview-body">{body}</div>
        {gallery && backdrop && link?.kind === "image" && (
          <div className="file-preview-gallery">
            {current && (
              <span className="file-preview-count">
                {gallery.paths.indexOf(current) + 1} / {gallery.paths.length}
              </span>
            )}
            <ImageBackdropToggle value={backdrop} onChange={changeBackdrop} />
            {current && (
              <button
                className={`btn btn-sm file-preview-pick${order ? " picked" : ""}`}
                type="button"
                role="checkbox"
                aria-checked={order > 0}
                onClick={() => gallery.onTogglePick(current)}
                title={order ? "再点一次取消" : "选上这张，可以接着翻、再选几张"}
              >
                {order ? `已选第 ${order} 张` : "选上这张"}
              </button>
            )}
            <button
              className="btn btn-primary btn-sm"
              type="button"
              onClick={() => gallery.onUse(gallery.picked.length ? gallery.picked : [current ?? link.path])}
              title="切到对话，把图片写进输入框，接着说要怎么改"
            >
              带进输入框{gallery.picked.length ? ` ${gallery.picked.length} 张` : ""}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
