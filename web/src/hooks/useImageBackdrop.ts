import { useCallback, useState } from "react";

/** 图片垫什么底色看：白色的 logo 在浅底上看不见，换成深底 */
export type ImageBackdrop = "light" | "dark";

const STORAGE_KEY = "xgent-hub:image-backdrop";

function readStored(): ImageBackdrop {
  try {
    return window.localStorage.getItem(STORAGE_KEY) === "dark" ? "dark" : "light";
  } catch {
    return "light";
  }
}

/** 选过的底色记在这台设备的浏览器里，下次打开还是它。 */
export function useImageBackdrop(): [ImageBackdrop, (value: ImageBackdrop) => void] {
  const [value, setValue] = useState(readStored);
  const update = useCallback((next: ImageBackdrop) => {
    setValue(next);
    try {
      window.localStorage.setItem(STORAGE_KEY, next);
    } catch {
      // 浏览器不让存（隐私模式等）：只在这次打开时有效
    }
  }, []);
  return [value, update];
}
