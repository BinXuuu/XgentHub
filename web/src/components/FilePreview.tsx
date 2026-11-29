import { useEffect, useState } from "react";
import { Download, ExternalLink, X } from "lucide-react";
import { api } from "../api/client";
import type { PreviewLink } from "../api/types";
import { AgentText } from "./AgentText";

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

/**
 * Agent 产出文件的预览：图片、网页（沙箱里运行）、PDF、Markdown、代码 / 文本、音视频。
 * 打不开的格式给「下载」和「新窗口打开」。
 */
export function FilePreview({ taskId, path, onClose }: { taskId: string; path: string; onClose: () => void }) {
  const [link, setLink] = useState<PreviewLink | null>(null);
  const [text, setText] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [mdSource, setMdSource] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setLink(null);
    setText(null);
    setError(null);
    api
      .previewLink(taskId, path)
      .then(async (result) => {
        if (cancelled) return;
        setLink(result);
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
  }, [taskId, path]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const name = link?.name ?? path.split(/[\\/]/).pop() ?? path;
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
      <div className="file-preview-image">
        <img src={link.url} alt={link.name} />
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
      <div className="file-preview-card" role="dialog" aria-modal="true" aria-label={`预览 ${name}`}>
        <div className="file-preview-head">
          <div className="file-preview-title">
            <strong title={name}>{name}</strong>
            <span title={link?.path ?? path}>
              {link?.path ?? path}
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
      </div>
    </div>
  );
}
