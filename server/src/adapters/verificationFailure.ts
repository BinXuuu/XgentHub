/** A provider verification gate is not a completed answer, even with end_turn/SUCCESS. */
export function verificationFailure(text: string, label = "Antigravity"): string | null {
  const heading = text.trim().replace(/^[#*\s⚠️]+/u, "");
  if (!/^Verification Required(?:\s|[.!:：]|$)/i.test(heading)) return null;
  if (label !== "Antigravity") return `${label} 要求完成账号验证（Verification Required），本轮没有完成任务。请在该平台完成验证后重试。`;
  return `${label} 被 Google 要求完成账号验证（HTTP 403 / VALIDATION_REQUIRED；Verification Required），本轮没有完成任务。已登录不代表已完成验证。请到 Agent → Antigravity 的账号区点击“打开验证页面”，使用同一 Google 账号完成验证，再点“检查连接”。若平台仍拒绝，请按验证页面给出的具体原因处理，或改派其他可用 Agent；调整 Xgent 的命令审批权限不能解决账号验证问题。`;
}
