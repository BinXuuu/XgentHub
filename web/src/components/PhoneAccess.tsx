import { useEffect, useMemo, useState } from "react";
import { Copy, RefreshCw } from "lucide-react";
import { api } from "../api/client";
import type { PhoneAccessStatus } from "../api/types";
import { alertDialog, confirmDialog, errorDialog } from "../utils/dialog";
import { toSvg } from "../utils/qrCode";
import { pairUrl } from "../utils/phoneAccess";

function minutesLeft(expiresAt: string, now: number): number {
  return Math.max(0, Math.ceil((Date.parse(expiresAt) - now) / 60_000));
}

/**
 * 设置页「手机访问」：局域网开着就显示二维码，手机扫一下直接登录（一次性、10 分钟有效）；
 * 没开就给「开启局域网访问」（写 .env，重启后生效）。
 */
export function PhoneAccess() {
  const [status, setStatus] = useState<PhoneAccessStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [address, setAddress] = useState("");
  const [pair, setPair] = useState<{ code: string; expiresAt: string } | null>(null);
  const [now, setNow] = useState(Date.now());
  const [enabling, setEnabling] = useState(false);
  const [restartPending, setRestartPending] = useState(false);
  const [copied, setCopied] = useState(false);

  async function load() {
    try {
      const next = await api.getPhoneAccess();
      setStatus(next);
      setError(null);
      setAddress((current) => (current && next.addresses.some((item) => item.address === current) ? current : next.addresses[0]?.address ?? ""));
      if (next.lanEnabled && next.tokenReady) await newCode();
    } catch (err) {
      setError((err as Error).message);
    }
  }

  async function newCode() {
    try {
      setPair(await api.createPhonePairCode());
      setNow(Date.now());
    } catch (err) {
      void errorDialog(err, "没能生成二维码");
    }
  }

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 15_000);
    return () => window.clearInterval(timer);
  }, []);

  async function enable() {
    const ok = await confirmDialog(
      "会在 .env 里写上 HOST=0.0.0.0 和 ALLOW_LAN_BIND=true，重启 Xgent 后，同一个网络（同一个 Wi-Fi）里的手机、电脑都能打开 Xgent，打开时要登录。只建议在家里、公司这类信得过的网络里开。",
      { title: "开启局域网访问？", confirmText: "开启" }
    );
    if (!ok) return;
    setEnabling(true);
    try {
      await api.enableLanAccess();
      setRestartPending(true);
      await alertDialog("已经写进 .env。重启 Xgent（关掉再启动）后回到这里，就能看到扫码登录的二维码。", { title: "重启后生效" });
    } catch (err) {
      void errorDialog(err, "没能开启");
    } finally {
      setEnabling(false);
    }
  }

  const expired = pair ? Date.parse(pair.expiresAt) <= now : false;
  const url = status && address ? pairUrl(address, status.tokenReady ? pair?.code ?? null : null, window.location) : "";
  const svg = useMemo(() => {
    if (!url) return "";
    try {
      return toSvg(url);
    } catch {
      return "";
    }
  }, [url]);

  async function copy() {
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      void alertDialog(url, { title: "复制下面这个地址" });
    }
  }

  if (error) return <div className="settings-error">读取失败：{error}</div>;
  if (!status) return <div className="settings-row">读取中…</div>;

  if (!status.lanEnabled) {
    return (
      <div className="settings-row">
        <div>
          <strong>{restartPending ? "重启 Xgent 后生效" : "现在只有这台电脑能打开 Xgent"}</strong>
          <span>
            {restartPending
              ? "已经写进 .env，关掉 Xgent 再启动，回到这里扫码。"
              : status.tokenReady
                ? "开启局域网访问后，手机连同一个 Wi-Fi，扫这里的二维码就能直接登录。"
                : "要先在 .env 里设置访问令牌 ADMIN_TOKEN（设一串别人猜不到的字），重启后再来开启局域网访问。"}
          </span>
        </div>
        {status.tokenReady && !restartPending && (
          <div className="settings-actions">
            <button className="btn btn-primary btn-sm" type="button" disabled={enabling} onClick={() => void enable()}>
              {enabling ? "开启中…" : "开启局域网访问"}
            </button>
          </div>
        )}
      </div>
    );
  }

  if (!status.addresses.length) {
    return (
      <div className="settings-row">
        <div>
          <strong>没找到这台电脑的局域网地址</strong>
          <span>确认电脑连着 Wi-Fi 或网线，再点刷新。</span>
        </div>
        <button className="btn btn-sm" type="button" onClick={() => void load()}>
          <RefreshCw size={13} />
          刷新
        </button>
      </div>
    );
  }

  return (
    <div className="phone-access">
      <div className="phone-access-qr" aria-label="扫码登录二维码">
        {svg && !expired ? <div dangerouslySetInnerHTML={{ __html: svg }} /> : <div className="phone-access-expired">{expired ? "二维码过期了" : "生成中…"}</div>}
      </div>
      <div className="phone-access-info">
        <strong>{status.tokenReady ? "用手机相机扫一扫，直接登录" : "用手机扫一扫打开 Xgent"}</strong>
        <span>
          手机要和这台电脑连同一个 Wi-Fi。
          {status.tokenReady
            ? pair && !expired
              ? `二维码只能用一次，${minutesLeft(pair.expiresAt, now)} 分钟内有效；换手机再扫就点「换一个」。`
              : "点「换一个」生成新的二维码。"
            : ""}
        </span>
        {!status.tokenReady && <span className="settings-error">没设访问令牌（ADMIN_TOKEN），同一个网络里谁都能打开 Xgent。建议在 .env 里设一个再重启。</span>}
        {status.addresses.length > 1 && (
          <label className="phone-access-address">
            <span>用哪个地址</span>
            <select className="field" value={address} onChange={(event) => setAddress(event.target.value)}>
              {status.addresses.map((item) => (
                <option key={item.address} value={item.address}>
                  {item.address}（{item.name}）
                </option>
              ))}
            </select>
          </label>
        )}
        <code className="phone-access-url">{url}</code>
        <div className="settings-actions">
          {status.tokenReady && (
            <button className="btn btn-sm" type="button" onClick={() => void newCode()}>
              <RefreshCw size={13} />
              换一个
            </button>
          )}
          <button className="btn btn-sm" type="button" onClick={() => void copy()}>
            <Copy size={13} />
            {copied ? "已复制" : "复制地址"}
          </button>
        </div>
        <span className="phone-access-tip">扫不开时：电脑的防火墙可能拦住了，在 Windows 弹出的提示里允许 Node.js 访问「专用网络」。</span>
      </div>
    </div>
  );
}
