/** 扫码登录的网址：用电脑的局域网地址 + 现在打开 Xgent 的端口（开发时是网页端口，正式运行是服务端口）。 */
export function pairUrl(address: string, code: string | null, location: { protocol: string; port: string }): string {
  const port = location.port ? `:${location.port}` : "";
  const base = `${location.protocol}//${address}${port}`;
  return code ? `${base}/api/pair?c=${encodeURIComponent(code)}` : `${base}/`;
}
