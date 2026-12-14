// 语音输入按钮用的是浏览器自带的语音识别（webkitSpeechRecognition）。
// Chrome 背后连的是 Google 的在线服务；Electron（本地桌面壳、应用版）有这个接口但没有这项服务，
// 一开始听写约 2 秒就报 network、一个字都出不来，所以桌面里直接告诉用户改用系统自带的语音输入。

export function isElectronShell(): boolean {
  return typeof navigator !== "undefined" && /\bElectron\//.test(navigator.userAgent);
}

function isMac(): boolean {
  return typeof navigator !== "undefined" && /Mac/i.test(navigator.platform || navigator.userAgent);
}

/** 系统自带的语音输入怎么打开（光标要先放在输入框里）。 */
export function systemVoiceTypingHint(): string {
  return isMac() ? "按两下 Fn 键（或「编辑 → 开始听写」）用 macOS 自带的听写" : "按 Win + H 用 Windows 自带的语音输入";
}

/** 桌面里不能用时给的说明；能用（普通浏览器）时返回 null。 */
export function speechUnavailableReason(): string | null {
  if (!isElectronShell()) return null;
  return `桌面版里用不了浏览器自带的语音识别（它要连 Google 的在线服务，桌面版里没有这项服务，开 VPN 也没用）。\n\n关掉这个提示后光标会回到输入框，这时${systemVoiceTypingHint()}，说的话会直接变成字打进输入框。`;
}

export function speechErrorMessage(error: string | undefined): string {
  if (error === "not-allowed") return "麦克风权限被拒绝，请允许浏览器使用麦克风";
  if (error === "network") return `浏览器自带的语音识别连不上在线服务（Chrome 要连 Google）。可以换 Edge 浏览器，或者${systemVoiceTypingHint()}；不影响手动输入`;
  if (error === "no-speech") return "没有检测到语音，请靠近麦克风后重试";
  if (error === "audio-capture") return "没有检测到可用麦克风";
  if (error === "aborted") return "语音输入已取消";
  return `语音输入失败：${error ?? "未知错误"}`;
}
