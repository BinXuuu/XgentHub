import crypto from "node:crypto";

// 企业微信回调消息的加解密（和官方 WXBizMsgCrypt 一样的算法）：
// - 签名：token、timestamp、nonce、密文 四个字符串按字典序排好拼起来做 sha1
// - 加密：AES-256-CBC，key = Base64(EncodingAESKey + "=")，iv = key 前 16 字节，按 32 字节补位
// - 明文：16 字节随机串 + 4 字节消息长度（大端）+ 消息 + CorpID

export function wecomSignature(token: string, timestamp: string, nonce: string, encrypted: string): string {
  return crypto.createHash("sha1").update([token, timestamp, nonce, encrypted].sort().join("")).digest("hex");
}

function aesKey(encodingAesKey: string): Buffer {
  const key = Buffer.from(`${encodingAesKey}=`, "base64");
  if (key.length !== 32) throw new Error("EncodingAESKey 不对：应该是企业微信给的 43 位字符");
  return key;
}

function pkcs7Pad(data: Buffer): Buffer {
  const pad = 32 - (data.length % 32);
  return Buffer.concat([data, Buffer.alloc(pad, pad)]);
}

function pkcs7Unpad(data: Buffer): Buffer {
  const pad = data[data.length - 1];
  if (pad < 1 || pad > 32) return data;
  return data.subarray(0, data.length - pad);
}

export function wecomEncrypt(encodingAesKey: string, corpId: string, message: string, random = crypto.randomBytes(16)): string {
  const key = aesKey(encodingAesKey);
  const body = Buffer.from(message, "utf8");
  const length = Buffer.alloc(4);
  length.writeUInt32BE(body.length, 0);
  const plain = pkcs7Pad(Buffer.concat([random, length, body, Buffer.from(corpId, "utf8")]));
  const cipher = crypto.createCipheriv("aes-256-cbc", key, key.subarray(0, 16));
  cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(plain), cipher.final()]).toString("base64");
}

/** 解密并核对 CorpID，返回消息原文。 */
export function wecomDecrypt(encodingAesKey: string, corpId: string, encrypted: string): string {
  const key = aesKey(encodingAesKey);
  const decipher = crypto.createDecipheriv("aes-256-cbc", key, key.subarray(0, 16));
  decipher.setAutoPadding(false);
  let plain: Buffer;
  try {
    plain = pkcs7Unpad(Buffer.concat([decipher.update(Buffer.from(encrypted, "base64")), decipher.final()]));
  } catch {
    throw new Error("解密失败：EncodingAESKey 可能填错了");
  }
  if (plain.length < 20) throw new Error("解密失败：内容太短");
  const length = plain.readUInt32BE(16);
  const message = plain.subarray(20, 20 + length).toString("utf8");
  const receiver = plain.subarray(20 + length).toString("utf8");
  if (receiver !== corpId) throw new Error("解密出来的企业 ID 和设置里的不一致：CorpID 可能填错了");
  return message;
}

/** 取 XML 里某个标签的文字（企业微信的消息就是一层扁平的 XML，用不着完整的解析器）。 */
export function xmlField(xml: string, tag: string): string {
  const match = new RegExp(`<${tag}>(?:<!\\[CDATA\\[([\\s\\S]*?)\\]\\]>|([\\s\\S]*?))</${tag}>`).exec(xml);
  if (!match) return "";
  return match[1] ?? (match[2] ?? "").trim();
}
