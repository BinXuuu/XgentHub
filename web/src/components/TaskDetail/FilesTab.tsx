import { Eye } from "lucide-react";
import type { FileChange } from "../../api/types";
import type { ImageLinks } from "../../hooks/useImageLinks";
import type { ImageBackdrop } from "../../hooks/useImageBackdrop";
import type { WallGroup } from "../../utils/imageWall";
import { ImageBackdropToggle } from "../ImageBackdropToggle";
import { ImageWall } from "./ImageWall";

const ACTION_LABEL: Record<FileChange["action"], string> = {
  created: "新建",
  modified: "修改",
  deleted: "删除",
};

/** 看图片墙，还是看每一次文件改动的列表 */
export type FilesView = "images" | "all";

interface Props {
  view: FilesView;
  onView: (view: FilesView) => void;
  files: FileChange[];
  groups: WallGroup[];
  wall: ImageLinks;
  picked: string[];
  backdrop: ImageBackdrop;
  onBackdrop: (value: ImageBackdrop) => void;
  onTogglePick: (path: string) => void;
  onClearPicks: () => void;
  onUsePicks: () => void;
  onOpenDiff: () => void;
  onPreview: (path: string) => void;
}

export function FilesTab({ view, onView, files, groups, wall, picked, backdrop, onBackdrop, onTogglePick, onClearPicks, onUsePicks, onOpenDiff, onPreview }: Props) {
  if (files.length === 0) return <div className="empty-state">agent 尚未修改任何文件</div>;
  // 没有图片的任务还是原来的列表，不多出一排切换
  if (groups.length === 0) return <FileList files={files} onOpenDiff={onOpenDiff} onPreview={onPreview} />;
  // 图都不在了的时候，换底色和勾选都用不上
  const wallTools = view === "images" && wall.links?.size !== 0;
  return (
    <div className="files-tab" data-backdrop={backdrop}>
      <div className="files-toolbar">
        <div className="files-switch" role="group" aria-label="看哪些文件">
          <button type="button" className={view === "images" ? "active" : ""} aria-pressed={view === "images"} onClick={() => onView("images")}>
            图片{wall.links ? <span>{wall.links.size}</span> : null}
          </button>
          <button type="button" className={view === "all" ? "active" : ""} aria-pressed={view === "all"} onClick={() => onView("all")}>
            全部文件
          </button>
        </div>
        {wallTools && <ImageBackdropToggle value={backdrop} onChange={onBackdrop} />}
        {wallTools && (
          <div className="files-picks" aria-live="polite">
            {picked.length > 0 ? (
              <>
                <strong>已选 {picked.length} 张</strong>
                <button className="btn btn-ghost btn-sm" type="button" onClick={onClearPicks}>
                  清空
                </button>
                <button className="btn btn-primary btn-sm" type="button" onClick={onUsePicks} title="切到对话，把选中的图片写进输入框，接着说要怎么改">
                  带进输入框
                </button>
              </>
            ) : (
              <span className="files-picks-hint">点图片放大，左上角打勾可以带进输入框</span>
            )}
          </div>
        )}
      </div>
      {view === "all" ? (
        <FileList files={files} onOpenDiff={onOpenDiff} onPreview={onPreview} />
      ) : !wall.links ? (
        wall.error ? (
          <div className="empty-state files-wall-note">
            <p>图片没读出来：{wall.error}</p>
            <button className="btn btn-sm" type="button" onClick={wall.retry}>
              再试一次
            </button>
          </div>
        ) : (
          <div className="empty-state">正在读取图片…</div>
        )
      ) : wall.links.size === 0 ? (
        <div className="empty-state files-wall-note">
          <p>这个任务做过 {wall.missing.length} 张图片，但现在都不在工作区里了（可能被移走、改名或删掉了）。</p>
          <button className="btn btn-sm" type="button" onClick={() => onView("all")}>
            看当时的文件记录
          </button>
        </div>
      ) : (
        <>
          {/* 已经显示的图留着，只说一声没刷新成 */}
          {wall.error && (
            <p className="image-wall-stale" role="status">
              刚才没能刷新图片：{wall.error}
              <button className="btn btn-ghost btn-sm" type="button" onClick={wall.retry}>
                再试一次
              </button>
            </p>
          )}
          <ImageWall groups={groups} links={wall.links} brokenUrls={wall.brokenUrls} picked={picked} onOpen={onPreview} onTogglePick={onTogglePick} onBroken={wall.reportBroken} />
          {wall.missing.length > 0 && <p className="image-wall-missing">另外 {wall.missing.length} 张现在不在工作区里了（可能被移走、改名或删掉了），没有显示。</p>}
        </>
      )}
    </div>
  );
}

function FileList({ files, onOpenDiff, onPreview }: Pick<Props, "files" | "onOpenDiff" | "onPreview">) {
  return (
    <div>
      {files.map((f) => (
        <div key={f.id} className="file-row">
          <span className={`action-tag action-${f.action}`}>{ACTION_LABEL[f.action]}</span>
          <span
            className="path"
            title={f.action === "deleted" ? f.path : `${f.path}（点击预览）`}
            onClick={f.action === "deleted" ? undefined : () => onPreview(f.path)}
            style={{ cursor: f.action === "deleted" ? "default" : "pointer" }}
          >
            {f.path}
          </span>
          {f.action !== "deleted" && (
            <button className="btn btn-ghost btn-sm file-row-btn" type="button" onClick={() => onPreview(f.path)} title="在 Xgent 里直接看这个文件">
              <Eye size={14} aria-hidden="true" />
              预览
            </button>
          )}
          {f.diff && (
            <button className="btn btn-ghost btn-sm file-row-btn" type="button" onClick={onOpenDiff} title="看这次改了哪些地方">
              改动
            </button>
          )}
        </div>
      ))}
    </div>
  );
}
