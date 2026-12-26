import { Moon, Sun } from "lucide-react";
import type { ImageBackdrop } from "../hooks/useImageBackdrop";

export function ImageBackdropToggle({ value, onChange }: { value: ImageBackdrop; onChange: (value: ImageBackdrop) => void }) {
  const dark = value === "dark";
  return (
    <button
      className="btn btn-ghost btn-sm image-backdrop-toggle"
      type="button"
      onClick={() => onChange(dark ? "light" : "dark")}
      title={dark ? "图片换成浅色底" : "图片换成深色底（看白色的图）"}
      aria-label={dark ? "图片换成浅色底" : "图片换成深色底"}
    >
      {dark ? <Sun size={14} aria-hidden="true" /> : <Moon size={14} aria-hidden="true" />}
      <span>{dark ? "浅底" : "深底"}</span>
    </button>
  );
}
