import test from "node:test";
import assert from "node:assert/strict";
import type { FileChange, TaskMessage } from "../../web/src/api/types.ts";

// 网页端「文件」页的图片墙，不依赖浏览器的部分在这里测。
const { collectImages, formatImagePicks, groupImagesByRequest, isImagePath, neighborImage, sameNameFolders, togglePick } = await import("../../web/src/utils/imageWall.ts");

const at = (minute: number) => new Date(Date.UTC(2026, 0, 1, 8, minute)).toISOString();
let nextId = 0;
const change = (path: string, action: FileChange["action"], minute: number): FileChange => ({ id: `c${++nextId}`, taskId: "t", path, action, diff: null, createdAt: at(minute) });
const message = (id: string, role: TaskMessage["role"], content: string, minute: number): TaskMessage => ({ id, taskId: "t", role, content, images: [], createdAt: at(minute) });

test("only real image extensions count as images", () => {
  // 和服务端认的格式是不是一致，在 filePreview.test.ts 里对
  assert.equal(isImagePath("out/logo.PNG"), true);
  assert.equal(isImagePath("out/logo.png.txt"), false);
  assert.equal(isImagePath("png"), false);
});

test("collectImages keeps one entry per image, counts later edits and drops deleted ones", () => {
  const images = collectImages([
    change("out/logo.svg", "created", 0),
    change("notes.md", "created", 1),
    change("out/logo.svg", "modified", 2),
    change("out/old.png", "created", 3),
    change("out/logo.svg", "modified", 4),
    change("out/old.png", "deleted", 5),
  ]);
  assert.deepEqual(images.map(({ path, name, edits, changedAt }) => ({ path, name, edits, changedAt })), [{ path: "out/logo.svg", name: "logo.svg", edits: 2, changedAt: at(4) }]);
});

test("an image deleted and drawn again shows up again", () => {
  const images = collectImages([change("a.png", "created", 0), change("a.png", "deleted", 1), change("a.png", "created", 2)]);
  assert.deepEqual(images.map((image) => [image.path, image.changedAt]), [["a.png", at(2)]]);
});

test("the same image written with backslashes and with slashes is one image", () => {
  const images = collectImages([change("out\\logo.svg", "created", 0), change("out/logo.svg", "modified", 1)]);
  assert.deepEqual(images.map(({ path, name, edits }) => ({ path, name, edits })), [{ path: "out/logo.svg", name: "logo.svg", edits: 1 }]);
});

test("a late record of an older change does not replace the newer one", () => {
  const newer = change("a.png", "modified", 5);
  const images = collectImages([newer, change("a.png", "modified", 3)]);
  assert.equal(images[0]!.lastChangeId, newer.id);
  assert.equal(images[0]!.changedAt, at(5));
  assert.equal(images[0]!.edits, 2);
});

test("images are grouped under the request they came from, newest request first, names in natural order", () => {
  const images = collectImages([
    change("seed.png", "created", 0),
    change("logo-10.png", "created", 3),
    change("logo-2.png", "created", 4),
    change("logo-3-blue.png", "created", 12),
  ]);
  const groups = groupImagesByRequest(images, [
    message("m1", "user", "\n  画几个图标\n要简单", 1),
    message("a1", "agent", "画好了", 5),
    message("m2", "user", "第 3 个改成蓝色", 10),
    message("m3", "user", "谢谢", 20),
  ]);
  assert.deepEqual(
    groups.map((group) => ({ title: group.title, at: group.at, names: group.images.map((image) => image.name) })),
    [
      { title: "第 3 个改成蓝色", at: at(12), names: ["logo-3-blue.png"] },
      { title: "画几个图标", at: at(4), names: ["logo-2.png", "logo-10.png"] },
      // 第一条消息之前就有的图：没有标题，排在最后
      { title: "", at: at(0), names: ["seed.png"] },
    ]
  );
});

test("a redrawn image moves to the request that changed it", () => {
  const images = collectImages([change("logo.png", "created", 2), change("logo.png", "modified", 12)]);
  const groups = groupImagesByRequest(images, [message("m1", "user", "画一个", 1), message("m2", "user", "", 10)]);
  assert.deepEqual(groups.map((group) => [group.title, group.images.length]), [["（只发了图片）", 1]]);
});

test("picks keep the order they were chosen in and renumber when one is dropped", () => {
  let picked: string[] = [];
  for (const path of ["b.png", "a.png", "c.png", "b.png"]) picked = togglePick(picked, path);
  assert.deepEqual(picked, ["a.png", "c.png"]);
  assert.equal(formatImagePicks(picked), "选中的图片：\n1. a.png\n2. c.png\n");
  assert.equal(formatImagePicks(["out/only one.png"]), "选中的图片：out/only one.png\n");
  assert.equal(formatImagePicks([]), "");
});

test("paging stops at both ends", () => {
  const paths = ["a", "b", "c"];
  assert.equal(neighborImage(paths, "a", 1), "b");
  assert.equal(neighborImage(paths, "c", 1), null);
  assert.equal(neighborImage(paths, "a", -1), null);
  assert.equal(neighborImage(paths, "missing", 1), null);
});

test("pictures with the same file name are told apart by the nearest folder that differs", () => {
  const folders = sameNameFolders(
    collectImages([
      change("brand/favicon.svg", "created", 0),
      change("brand/variants/v1/favicon.svg", "created", 1),
      change("brand/variants/v2/Favicon.svg", "created", 2),
      // 最近的一层都叫 assets：往上再加，加到不同为止
      change("app/assets/favicon.svg", "created", 3),
      change("backup/app/assets/favicon.svg", "created", 4),
      change("logo.png", "created", 5),
      change("out/logo.png", "created", 6),
      change("out/only-one.png", "created", 7),
    ])
  );
  assert.deepEqual([...folders], [
    ["brand/favicon.svg", "brand"],
    ["brand/variants/v1/favicon.svg", "v1"],
    ["brand/variants/v2/Favicon.svg", "v2"],
    ["app/assets/favicon.svg", "app/assets"],
    ["backup/app/assets/favicon.svg", "backup/app/assets"],
    ["logo.png", "最外层"],
    ["out/logo.png", "out"],
  ]);
});
