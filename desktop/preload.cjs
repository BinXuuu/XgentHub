// 桌面壳的预加载脚本：只做一件事——把对话里的图片拖出窗口时，拖的是本机的图片文件
// （能直接放到桌面、文件夹、聊天软件里），而不是一串网址。
//
// 网页里显示的图片地址是 /api/tasks/<任务>/image?path=<本机路径>；拖动开始时把地址交给主进程，
// 主进程核对确实是本机存在的图片后用 webContents.startDrag 发起系统的文件拖动。
"use strict";
const { ipcRenderer } = require("electron");

const IMAGE_API = /\/api\/(?:tasks|chats)\/[^/]+\/image\?/;

document.addEventListener(
  "dragstart",
  (event) => {
    const target = event.target;
    if (!target || typeof target.closest !== "function") return;
    // 图片外面常包着链接，拖的时候 target 可能是 <a>
    const img = target.tagName === "IMG" ? target : target.querySelector && target.querySelector("img");
    const src = img && (img.currentSrc || img.src);
    if (!src || !IMAGE_API.test(src)) return;
    event.preventDefault();
    ipcRenderer.send("xgent:drag-image", src);
  },
  true
);

// ---- 标题栏（和应用版一样）----
// 窗口隐藏了系统标题栏（main.cjs 里 titleBarStyle: "hidden"），系统的最小化 / 最大化 / 关闭按钮叠在右上角。
// 这里在页面最上面放一条 36px 的标题栏：左边图标、名字、当前页面（可以拖动窗口、双击最大化），
// 右边「设置」和「…」（弹出原来菜单栏里的菜单）。颜色取侧栏的底色，和侧栏连成一体、中间不画线。
const BAR = 36;
const CONTROLS_WIDTH = 140; // 右上角系统按钮占的宽度
const ICON_GEAR = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/></svg>';
const ICON_MORE = '<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><circle cx="5" cy="12" r="1.8"/><circle cx="12" cy="12" r="1.8"/><circle cx="19" cy="12" r="1.8"/></svg>';

function titlebarCss() {
  return `
#xgent-titlebar {
  position: fixed; top: 0; left: 0; right: 0; height: ${BAR}px; z-index: 2147483000;
  display: flex; align-items: center; gap: 8px; padding: 0 ${CONTROLS_WIDTH}px 0 12px; box-sizing: border-box;
  background: var(--xgent-titlebar-bg, #f7f7f8); color: var(--xgent-titlebar-fg, #1f1f1f);
  -webkit-app-region: drag; user-select: none; -webkit-user-select: none;
  font: 12px/1 "Segoe UI", system-ui, -apple-system, "Microsoft YaHei UI", "Microsoft YaHei", sans-serif;
}
#xgent-titlebar .xgent-tb-icon { width: 16px; height: 16px; border-radius: 4px; flex-shrink: 0; }
#xgent-titlebar .xgent-tb-name { font-weight: 600; letter-spacing: .2px; }
#xgent-titlebar .xgent-tb-page { opacity: .6; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; min-width: 0; }
#xgent-titlebar .xgent-tb-spacer { flex: 1; }
#xgent-titlebar button {
  -webkit-app-region: no-drag; display: inline-flex; align-items: center; justify-content: center;
  width: 34px; height: 28px; border: 0; border-radius: 6px; background: transparent; color: inherit; opacity: .75; cursor: default;
}
#xgent-titlebar button:hover { background: rgba(127, 127, 127, .14); opacity: 1; }
html body { padding-top: ${BAR}px !important; box-sizing: border-box; }
html body .app-shell { height: calc(100vh - ${BAR}px) !important; height: calc(100dvh - ${BAR}px) !important; }
html body .login-shell { height: calc(100vh - ${BAR}px) !important; min-height: 0 !important; }
`;
}

let titlebar = null;
let lastColors = "";

function currentPageName() {
  const active = document.querySelector(".nav-rail-item.active .nav-label");
  const text = active ? active.textContent.trim() : "";
  return text && text.length <= 12 ? text : "";
}

function readTitlebarColors() {
  const root = getComputedStyle(document.documentElement);
  const rail = document.querySelector(".nav-rail");
  const railBg = rail ? getComputedStyle(rail).backgroundColor : "";
  const dark = document.documentElement.dataset.theme === "dark";
  const bg = railBg && railBg !== "rgba(0, 0, 0, 0)" ? railBg : dark ? "#171717" : "#f7f7f8";
  const fg = root.getPropertyValue("--text").trim() || (dark ? "#ececec" : "#1f1f1f");
  return { bg, fg, dark };
}

function toHex(color) {
  // 系统按钮的底色只认 #rrggbb
  const m = String(color).match(/\d+(\.\d+)?/g);
  if (!m || m.length < 3 || String(color).startsWith("#")) return String(color);
  return "#" + m.slice(0, 3).map((v) => Math.round(Number(v)).toString(16).padStart(2, "0")).join("");
}

function syncTitlebar() {
  if (!titlebar) return;
  const colors = readTitlebarColors();
  titlebar.style.setProperty("--xgent-titlebar-bg", colors.bg);
  titlebar.style.setProperty("--xgent-titlebar-fg", colors.fg);
  const payload = { bg: toHex(colors.bg), fg: toHex(colors.fg), dark: colors.dark };
  const key = JSON.stringify(payload);
  if (key !== lastColors) {
    lastColors = key;
    ipcRenderer.send("xgent:titlebar-colors", payload);
  }
  const name = currentPageName();
  titlebar.querySelector(".xgent-tb-page").textContent = name ? `· ${name}` : "";
}

function installTitlebar() {
  // 只装在 Xgent 页面上（启动画面是 data: 地址，不装）
  if (!/^https?:$/.test(location.protocol) || document.getElementById("xgent-titlebar")) return;
  const style = document.createElement("style");
  style.id = "xgent-titlebar-style";
  style.textContent = titlebarCss();
  document.head.appendChild(style);

  titlebar = document.createElement("div");
  titlebar.id = "xgent-titlebar";
  titlebar.innerHTML = `<img class="xgent-tb-icon" src="/xgent-hub.png" alt=""><span class="xgent-tb-name">Xgent Hub</span>`
    + `<span class="xgent-tb-page"></span><span class="xgent-tb-spacer"></span>`
    + `<button type="button" class="xgent-tb-settings" title="设置" aria-label="设置">${ICON_GEAR}</button>`
    + `<button type="button" class="xgent-tb-more" title="更多：刷新、缩放、重启本地服务……" aria-label="更多">${ICON_MORE}</button>`;
  document.body.appendChild(titlebar);

  titlebar.querySelector(".xgent-tb-settings").addEventListener("click", () => {
    const button = document.querySelector('.nav-rail [aria-label="设置"], .bottom-nav-theme');
    if (button) button.click();
  });
  titlebar.querySelector(".xgent-tb-more").addEventListener("click", (event) => {
    const rect = event.currentTarget.getBoundingClientRect();
    ipcRenderer.send("xgent:titlebar-menu", { x: Math.round(rect.left), y: Math.round(rect.bottom) });
  });
  titlebar.addEventListener("dblclick", (event) => {
    if (event.target.closest("button")) return;
    ipcRenderer.send("xgent:toggle-maximize");
  });

  new MutationObserver(syncTitlebar).observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "class", "style"] });
  document.addEventListener("click", () => setTimeout(syncTitlebar, 50), true);
  setTimeout(syncTitlebar, 0);
  setTimeout(syncTitlebar, 600);
}

if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", installTitlebar);
else installTitlebar();
