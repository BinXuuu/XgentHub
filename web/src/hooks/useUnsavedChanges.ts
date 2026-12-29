import { useEffect } from "react";
import { markUnsaved } from "../utils/unsavedChanges";

/** 这一页有没保存的修改时，切到别处、关窗口或刷新之前都先问一句。 */
export function useUnsavedChanges(dirty: boolean, what: string) {
  useEffect(() => {
    if (!dirty) return;
    const forget = markUnsaved(what);
    const onUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", onUnload);
    return () => {
      forget();
      window.removeEventListener("beforeunload", onUnload);
    };
  }, [dirty, what]);
}
