import { memo, useMemo } from "react";
import { Check, Folder, ImageOff } from "lucide-react";
import type { PreviewLink } from "../../api/types";
import { useHiddenOn } from "../../hooks/useHiddenOn";
import { backdropFor, type ImageBackdrop } from "../../utils/imageBackdrop";
import { LOAD_NOW } from "../../utils/imagePriority";
import { sameNameFolders, type WallGroup, type WallImage } from "../../utils/imageWall";

interface Props {
  groups: WallGroup[];
  links: ReadonlyMap<string, PreviewLink>;
  brokenUrls: ReadonlySet<string>;
  picked: string[];
  backdrop: ImageBackdrop;
  onOpen: (path: string) => void;
  onTogglePick: (path: string) => void;
  onBroken: (url: string) => void;
}

const formatTime = (at: string) =>
  new Date(at).toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false });

interface TileProps {
  image: WallImage;
  link: PreviewLink;
  broken: boolean;
  /** 有重名的图时才有：在哪个文件夹 */
  folder: string | undefined;
  backdrop: ImageBackdrop;
  /** 选中的第几张，从 1 开始；0 = 没选 */
  order: number;
  onOpen: (path: string) => void;
  onTogglePick: (path: string) => void;
  onBroken: (url: string) => void;
}

const ImageTile = memo(function ImageTile({ image, link, broken, folder, backdrop, order, onOpen, onTogglePick, onBroken }: TileProps) {
  const where = link.fullPath ?? image.path;
  const label = folder ? `${folder}/${image.name}` : image.name;
  const [hidden, onLoad] = useHiddenOn(link.url);
  return (
    <figure className={`image-tile${order ? " picked" : ""}`}>
      <button type="button" className="image-tile-view" data-backdrop={backdropFor(backdrop, hidden)} onClick={() => onOpen(image.path)} title={`${where}（点击放大）`} aria-label={`放大 ${label}`}>
        {broken ? (
          <span className="image-tile-broken">
            <ImageOff size={18} aria-hidden="true" />
            打不开
          </span>
        ) : (
          <img
            {...LOAD_NOW}
            src={link.url}
            alt=""
            loading="lazy"
            decoding="async"
            // 矢量图放多大都清楚，铺满格子；位图比格子小就按原大小，不硬拉糊
            className={/\.svg$/i.test(image.path) ? "fill" : undefined}
            onLoad={onLoad}
            onError={() => onBroken(link.url)}
          />
        )}
      </button>
      <button
        type="button"
        role="checkbox"
        aria-checked={order > 0}
        aria-label={`选 ${label}`}
        title={order ? `第 ${order} 张，再点一次取消` : "选上这张"}
        className="image-tile-pick"
        onClick={() => onTogglePick(image.path)}
      >
        {order || <Check size={14} strokeWidth={2.6} aria-hidden="true" />}
      </button>
      <figcaption title={where}>
        <span className="image-tile-name">{image.name}</span>
        {image.edits > 0 && <span className="image-tile-note">改过 {image.edits} 次</span>}
        {folder && (
          <span className="image-tile-folder">
            <Folder size={12} aria-hidden="true" />
            <span>{folder}</span>
          </span>
        )}
      </figcaption>
    </figure>
  );
});

/** 任务里的图片，按你每次提的要求分组，最新的在最上面。 */
export const ImageWall = memo(function ImageWall({ groups, links, brokenUrls, picked, backdrop, onOpen, onTogglePick, onBroken }: Props) {
  const shown = useMemo(
    () => groups.map((group) => ({ ...group, images: group.images.filter((image) => links.has(image.path)) })).filter((group) => group.images.length > 0),
    [groups, links]
  );
  const folders = useMemo(() => sameNameFolders(shown.flatMap((group) => group.images)), [shown]);
  return (
    <div className="image-wall">
      {shown.map((group) => (
        <section key={group.key} className="image-wall-group">
          {shown.length > 1 && (
            <header>
              <strong title={group.title}>{group.title || "更早做的"}</strong>
              <span>
                {group.images.length} 张 · {formatTime(group.at)}
              </span>
            </header>
          )}
          <div className="image-wall-grid">
            {group.images.map((image) => {
              const link = links.get(image.path)!;
              return (
                <ImageTile
                  key={image.path}
                  image={image}
                  link={link}
                  broken={brokenUrls.has(link.url)}
                  folder={folders.get(image.path)}
                  backdrop={backdrop}
                  order={picked.indexOf(image.path) + 1}
                  onOpen={onOpen}
                  onTogglePick={onTogglePick}
                  onBroken={onBroken}
                />
              );
            })}
          </div>
        </section>
      ))}
    </div>
  );
});
