import { useMemo } from "react";
import ReactMarkdown, { defaultUrlTransform, type Components, type UrlTransform } from "react-markdown";
import remarkBreaks from "remark-breaks";
import remarkGfm from "remark-gfm";
import { ChatImage } from "./ChatImage";

/** 链接地址以它开头的，点了在 Xgent 里预览工作区文件（不跳网页）。 */
export const PREVIEW_LINK_PREFIX = "xgent-preview:";

export interface MarkdownFilePreview {
  open: (path: string) => void;
  /** 行内代码像不像这个任务改过的文件：是的话返回文件路径，点了预览。 */
  matchCode?: (text: string) => string | null;
}

function textOf(children: unknown): string {
  if (typeof children === "string") return children;
  if (Array.isArray(children)) return children.map(textOf).join("");
  return "";
}

// Agent 的回复大多是 Markdown（加粗、列表、代码块、表格）。
// remark-breaks：保留单个换行——Agent 经常一行一条地写，按标准 Markdown 会被挤成一段。
// react-markdown 默认不渲染原始 HTML，回复里的 <script> 之类只会当文字显示。
function buildComponents(preview?: MarkdownFilePreview): Components {
  return {
    a: ({ node: _node, href, children, ...props }) => {
      if (preview && typeof href === "string" && href.startsWith(PREVIEW_LINK_PREFIX)) {
        const path = decodeURIComponent(href.slice(PREVIEW_LINK_PREFIX.length));
        return (
          <a
            {...props}
            href="#"
            className="md-file-link"
            title={`在 Xgent 里预览 ${path}`}
            onClick={(event) => {
              event.preventDefault();
              preview.open(path);
            }}
          >
            {children}
          </a>
        );
      }
      if (typeof href === "string" && href.startsWith(PREVIEW_LINK_PREFIX)) return <span>{children}</span>;
      return (
        <a {...props} href={href} target="_blank" rel="noreferrer noopener">
          {children}
        </a>
      );
    },
    code: ({ node: _node, className, children, ...props }) => {
      const text = textOf(children);
      const path = preview?.matchCode && !className && !text.includes("\n") ? preview.matchCode(text) : null;
      if (path && preview) {
        return (
          <code
            {...props}
            className="md-file-link"
            role="button"
            tabIndex={0}
            title={`在 Xgent 里预览 ${path}`}
            onClick={() => preview.open(path)}
            onKeyDown={(event) => {
              if (event.key === "Enter") preview.open(path);
            }}
          >
            {children}
          </code>
        );
      }
      return (
        <code {...props} className={className}>
          {children}
        </code>
      );
    },
    img: ({ node: _node, src, alt, title }) => (typeof src === "string" && src ? <ChatImage src={src} alt={alt || undefined} title={title} /> : null),
    table: ({ node: _node, ...props }) => (
      <div className="md-table-wrap">
        <table {...props} />
      </div>
    ),
  };
}

/**
 * resolveLocal：把回复里的本机文件路径（file:///C:/…、/C:/…、C:\…）换成页面能打开的地址，换不了返回 null。
 * 不传的话按默认规则处理（file: 链接会被去掉）。返回 PREVIEW_LINK_PREFIX 开头的地址时，点了交给 filePreview 预览。
 */
export function Markdown({ text, resolveLocal, filePreview }: { text: string; resolveLocal?: (url: string) => string | null; filePreview?: MarkdownFilePreview }) {
  const urlTransform: UrlTransform = (url) => resolveLocal?.(url) ?? defaultUrlTransform(url);
  const components = useMemo(() => buildComponents(filePreview), [filePreview]);
  return (
    <div className="md">
      <ReactMarkdown remarkPlugins={[remarkGfm, remarkBreaks]} components={components} urlTransform={urlTransform}>
        {text}
      </ReactMarkdown>
    </div>
  );
}
