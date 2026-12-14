import test from "node:test";
import assert from "node:assert/strict";
import { decodeEntities, handleMessage, htmlToText, parseBingResults, unwrapBingUrl } from "../src/mcp/webTools.ts";

test("Bing 跳转链接还原成真实地址，普通链接原样返回", () => {
  const real = "https://example.com/a?b=1";
  const encoded = Buffer.from(real).toString("base64url");
  assert.equal(unwrapBingUrl(`https://www.bing.com/ck/a?!&amp;&amp;p=abc&amp;u=a1${encoded}&amp;ntb=1`), real);
  assert.equal(unwrapBingUrl("https://example.org/x"), "https://example.org/x");
  assert.equal(decodeEntities("a &amp; b &#x4e2d;&#25991; &lt;tag&gt;"), "a & b 中文 <tag>");
});

test("解析 Bing 结果页：标题、地址、摘要，去掉「阅读更多」", () => {
  const html = `<ol id="b_results">
    <li class="b_algo"><h2><a href="https://a.example.com/1" h="ID=1">第一条 <strong>结果</strong></a></h2>
      <div class="b_caption"><p>网页 这是 &quot;摘要&quot; 一 …阅读更多</p></div></li>
    <li class="b_algo"><h2><a href="https://b.example.com/2">Second</a></h2><p>snippet two</p></li>
    <li class="b_ad"><h2><a href="https://ad.example.com">广告</a></h2></li>
  </ol>`;
  const results = parseBingResults(html);
  assert.equal(results.length, 2);
  assert.deepEqual(results[0], { title: "第一条 结果", url: "https://a.example.com/1", snippet: '这是 "摘要" 一…' });
  assert.equal(results[1]!.url, "https://b.example.com/2");
  assert.equal(results[1]!.snippet, "snippet two");
});

test("网页转纯文字：留标题和正文，去掉脚本、样式、导航", () => {
  const page = htmlToText(`<html><head><title>测试 &amp; 页面</title><style>.x{}</style><script>alert(1)</script></head>
    <body><nav>菜单</nav><h1>大标题</h1><p>第一段</p><p>第二段</p><footer>页脚</footer></body></html>`);
  assert.equal(page.title, "测试 & 页面");
  assert.match(page.text, /大标题/);
  assert.match(page.text, /第一段\s*\n+\s*第二段/);
  assert.doesNotMatch(page.text, /alert|菜单|页脚|\.x\{\}/);
});

test("MCP 握手、列工具、通知不回、未知方法报错、空关键词报错", async () => {
  const init: any = await handleMessage({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } });
  assert.equal(init.result.protocolVersion, "2025-03-26");
  assert.equal(init.result.serverInfo.name, "xgent-web");
  const list: any = await handleMessage({ jsonrpc: "2.0", id: 2, method: "tools/list" });
  assert.deepEqual(list.result.tools.map((tool: { name: string }) => tool.name), ["web_search", "fetch_url"]);
  assert.equal(await handleMessage({ jsonrpc: "2.0", method: "notifications/initialized" }), null);
  const unknown: any = await handleMessage({ jsonrpc: "2.0", id: 3, method: "resources/list" });
  assert.equal(unknown.error.code, -32601);
  const empty: any = await handleMessage({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "web_search", arguments: { query: " " } } });
  assert.equal(empty.result.isError, true);
});
