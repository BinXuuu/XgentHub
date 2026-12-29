import test from "node:test";
import assert from "node:assert/strict";

// 图片墙给透明底的 logo 挑底色，不依赖浏览器的部分在这里测。
const { backdropFor, hiddenOn } = await import("../../web/src/utils/imageBackdrop.ts");

const SIZE = 64;
type Color = [number, number, number];
const WHITE: Color = [255, 255, 255];
const BLACK: Color = [10, 10, 10];
const BLUE: Color = [26, 98, 214];
const GREY: Color = [138, 143, 152];

/** 透明底上画几个色块：[左, 上, 宽, 高, 颜色]，后画的盖住先画的 */
function draw(...blocks: [number, number, number, number, Color][]): Uint8ClampedArray {
  const pixels = new Uint8ClampedArray(SIZE * SIZE * 4);
  for (const [left, top, width, height, color] of blocks) {
    for (let y = top; y < top + height; y++) for (let x = left; x < left + width; x++) pixels.set([...color, 255], (y * SIZE + x) * 4);
  }
  return pixels;
}

test("a white logo is hidden on the light backdrop and a black one on the dark backdrop", () => {
  assert.equal(hiddenOn(draw([10, 20, 40, 12, WHITE])), "light");
  assert.equal(hiddenOn(draw([10, 20, 40, 12, BLACK])), "dark");
  assert.equal(hiddenOn(draw([10, 20, 40, 12, BLUE])), null);
});

test("a coloured mark with a white name next to it still needs the dark backdrop", () => {
  const name = Array.from({ length: 6 }, (_, index) => [26 + index * 6, 26, 3, 12, WHITE] as [number, number, number, number, Color]);
  assert.equal(hiddenOn(draw([4, 24, 16, 16, BLUE], ...name)), "light");
  // 下面再带一行看得见的灰色小字：名字还是看不见，照样要换
  const tagline = Array.from({ length: 14 }, (_, index) => [4 + index * 4, 46, 2, 3, GREY] as [number, number, number, number, Color]);
  assert.equal(hiddenOn(draw([4, 24, 16, 16, BLUE], ...name, ...tagline)), "light");
  // 彩色的图上只有一小点白：不用换
  assert.equal(hiddenOn(draw([8, 8, 48, 40, BLUE], [30, 48, 3, 3, WHITE])), null);
});

test("pictures that bring their own background are left alone", () => {
  // 蓝底图标里的白字：白字不挨着透明的地方，在浅底上照样看得见
  assert.equal(hiddenOn(draw([12, 12, 40, 40, BLUE], [24, 24, 16, 16, WHITE])), null);
  // 照片、白底图：没有透明的地方
  assert.equal(hiddenOn(draw([0, 0, SIZE, SIZE, WHITE], [20, 20, 20, 20, BLACK])), null);
  // 整张都是透明的
  assert.equal(hiddenOn(draw()), null);
});

test("half black and half white stays on the backdrop you chose", () => {
  assert.equal(hiddenOn(draw([4, 20, 24, 20, WHITE], [36, 20, 24, 20, BLACK])), null);
});

test("only a picture you could not see is moved to the other backdrop", () => {
  assert.equal(backdropFor("light", "light"), "dark");
  assert.equal(backdropFor("dark", "dark"), "light");
  assert.equal(backdropFor("dark", "light"), "dark");
  assert.equal(backdropFor("light", null), "light");
  assert.equal(backdropFor("dark", null), "dark");
});
