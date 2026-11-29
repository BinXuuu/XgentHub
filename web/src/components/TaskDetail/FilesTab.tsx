import { Eye } from "lucide-react";
import type { FileChange } from "../../api/types";

const ACTION_LABEL: Record<FileChange["action"], string> = {
  created: "新建",
  modified: "修改",
  deleted: "删除",
};

export function FilesTab({ files, onOpenDiff, onPreview }: { files: FileChange[]; onOpenDiff: () => void; onPreview: (path: string) => void }) {
  return (
    <div>
      {files.length === 0 && <div className="empty-state">agent 尚未修改任何文件</div>}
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
