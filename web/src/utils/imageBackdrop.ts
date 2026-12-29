// 透明底的 logo 垫什么底色才看得见。不依赖浏览器，测试在 server/test/imageBackdrop.test.ts。

/** 图片垫什么底色看 */
export type ImageBackdrop = "light" | "dark";

/** 量颜色时把图缩成多大（边长，像素） */
export const SAMPLE_SIZE = 64;

/** 透明的地方不到这么多，说明图自己带底（照片、白底图标、圆形头像），垫什么都看得见 */
const MIN_CLEAR = 0.25;
/** 边缘有这么多和底色混在一起，就算看不见。量过四百多张真实的图：给深底做的 logo 最少占三成，别的图几乎是零 */
const MIN_HIDDEN = 0.15;
/** 和底色的对比度不到这么多算混在一起（完全一样是 1） */
const MIN_CONTRAST = 1.35;
/** 深底 #1b1b1b 的亮度，和 redesign.css 里图片墙的深底一致 */
const DARK_LUMINANCE = 0.0109;

function luminance(r: number, g: number, b: number): number {
  const linear = (value: number) => {
    const v = value / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
}

/**
 * 这张图在哪种底色上看不见：白 logo 是 "light"，黑 logo 是 "dark"，两种底都行（或图自己带底）是 null。
 * 只看挨着透明处的那一圈：蓝底图标里的白字不挨着透明处，在浅底上照样看得见，不用换。
 * pixels 是缩成 SAMPLE_SIZE × SAMPLE_SIZE 之后的 RGBA。
 */
export function hiddenOn(pixels: Uint8ClampedArray, size = SAMPLE_SIZE): ImageBackdrop | null {
  const solid = (x: number, y: number) => x >= 0 && y >= 0 && x < size && y < size && pixels[(y * size + x) * 4 + 3]! > 40;
  let clear = 0;
  let edge = 0;
  let light = 0;
  let dark = 0;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      if (!solid(x, y)) {
        clear++;
        continue;
      }
      const at = (y * size + x) * 4;
      // 细笔画缩小以后整条都是半透明的，也算边缘
      const inside = pixels[at + 3]! > 215 && solid(x - 1, y) && solid(x + 1, y) && solid(x, y - 1) && solid(x, y + 1);
      if (inside) continue;
      edge++;
      const value = luminance(pixels[at]!, pixels[at + 1]!, pixels[at + 2]!);
      if (1.05 / (value + 0.05) < MIN_CONTRAST) light++;
      else if ((value + 0.05) / (DARK_LUMINANCE + 0.05) < MIN_CONTRAST) dark++;
    }
  }
  if (!edge || clear / (size * size) < MIN_CLEAR) return null;
  const [name, more, less] = light >= dark ? (["light", light, dark] as const) : (["dark", dark, light] as const);
  // 黑白各一半的图换哪种底都有一半看不见，听你选的
  return more / edge >= MIN_HIDDEN && less <= more / 2 ? name : null;
}

/** 选了 chosen，但这张图在上面看不见，就换另一种 */
export function backdropFor(chosen: ImageBackdrop, hidden: ImageBackdrop | null): ImageBackdrop {
  return hidden !== chosen ? chosen : chosen === "light" ? "dark" : "light";
}
