import { useCallback, useState, type SyntheticEvent } from "react";
import { hiddenOn, SAMPLE_SIZE, type ImageBackdrop } from "../utils/imageBackdrop";

/** 量过的图不再量：图片墙和大图用的是同一个地址 */
const measured = new Map<string, ImageBackdrop | null>();

async function measure(image: HTMLImageElement): Promise<ImageBackdrop | null> {
  // 照片类的图在后台缩小，几十张一起显示时页面不会卡；没写尺寸的 SVG 这样缩出来是空的，只能直接画（它本来就快）
  const vector = /\.svg(\?|$)/i.test(image.src);
  const source = vector ? image : await createImageBitmap(image, { resizeWidth: SAMPLE_SIZE, resizeHeight: SAMPLE_SIZE });
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = SAMPLE_SIZE;
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (!context) return null;
  context.drawImage(source, 0, 0, SAMPLE_SIZE, SAMPLE_SIZE);
  return hiddenOn(context.getImageData(0, 0, SAMPLE_SIZE, SAMPLE_SIZE).data);
}

/** 这张图在哪种底色上看不见；图片显示出来之后才量得到，所以要把第二个返回值接到 <img onLoad>。 */
export function useHiddenOn(url: string | undefined): [ImageBackdrop | null, (event: SyntheticEvent<HTMLImageElement>) => void] {
  const [, redraw] = useState(0);
  const onLoad = useCallback(
    (event: SyntheticEvent<HTMLImageElement>) => {
      if (!url || measured.has(url)) return;
      measure(event.currentTarget)
        // 量不了（浏览器太旧）就按选的底色显示
        .catch(() => null)
        .then((value) => {
          measured.set(url, value);
          if (value) redraw((count) => count + 1);
        });
    },
    [url]
  );
  return [(url && measured.get(url)) || null, onLoad];
}
