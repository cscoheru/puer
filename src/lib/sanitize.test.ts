/**
 * 渲染层 HTML 消毒（src/lib/sanitize.ts）—— 帖子/评论/后台内容共用这一道。
 *
 * 2026-11-06：「AI 创作」接入发帖正文时实测发现两个可绕过的载荷
 * （<style> 包 <img/src=x/onerror=…>、`/` 当属性分隔符），补了成对删除
 * 与分隔符边界之后钉在这里，避免以后改正则时回退。
 *
 * Run: npm run test:unit
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { sanitizeHtml } from "./sanitize.ts";

test("sanitizeHtml: 空值与非字符串返回空串", () => {
  assert.equal(sanitizeHtml(""), "");
  assert.equal(sanitizeHtml(null as unknown as string), "");
  assert.equal(sanitizeHtml(undefined as unknown as string), "");
});

test("sanitizeHtml: 保留普通富文本", () => {
  const src = `<p>好茶</p><h2>冲泡</h2><b>浓</b><a href="https://puer.im/x">链接</a>`;
  assert.equal(sanitizeHtml(src), src);
});

test("sanitizeHtml: <script> 连内容一起删除", () => {
  const out = sanitizeHtml(`<p>好茶</p><script>alert(1)</script><p>回甘</p>`);
  assert.equal(out, `<p>好茶</p><p>回甘</p>`);
  assert.ok(!/script|alert/i.test(out));
});

test("sanitizeHtml: <style> 连内容一起删除（img/onerror 载荷不漏出来）", () => {
  const out = sanitizeHtml(`<p>好茶。</p><style><img/src=x/onerror=alert(1)></style>`);
  assert.equal(out, `<p>好茶。</p>`);
  assert.ok(!/style|onerror|<img/i.test(out));
});

test("sanitizeHtml: 未闭合的 <style> 也不能让载荷漏出", () => {
  const out = sanitizeHtml(`<p>x</p><style><img/src=x/onerror=alert(1)>`);
  assert.ok(!/style/i.test(out), "style 标签必须去掉");
  assert.ok(!/onerror/i.test(out), "onerror 必须去掉");
});

test("sanitizeHtml: `/` 当属性分隔符时事件处理器照样被剥离", () => {
  const out = sanitizeHtml(`<img/src=x/onerror=alert(1)>`);
  assert.ok(!/onerror/i.test(out), `onerror survived: ${out}`);
  assert.ok(out.includes("<img"), "普通 img 本身保留");
});

test("sanitizeHtml: 带空白的事件处理器依然被剥离", () => {
  const out = sanitizeHtml(`<img src="/uploads/x.jpg" onerror="alert(1)" onload=evil()>`);
  assert.ok(!/onerror|onload/i.test(out));
  assert.ok(out.includes("/uploads/x.jpg"));
});

// 2026-12-02 生产事故：`src="x"` 的收尾引号直接贴着 onerror，浏览器把它解析成
// 两个属性并执行。旧正则只认空白和 `/` 前缀，漏掉这一种，帖子页实机执行成功。
test("sanitizeHtml: 紧贴属性值收尾引号的事件处理器被剥离（双引号）", () => {
  const out = sanitizeHtml(`<img src="x"onerror="document.title='XSS'">`);
  assert.ok(!/onerror/i.test(out), `onerror survived: ${out}`);
  assert.ok(out.includes(`src="x"`), "前一个属性的引号必须完整保留");
});

test("sanitizeHtml: 紧贴属性值收尾引号的事件处理器被剥离（单引号）", () => {
  const out = sanitizeHtml(`<img src='x'onerror='alert(1)'>`);
  assert.ok(!/onerror/i.test(out), `onerror survived: ${out}`);
  assert.ok(out.includes(`src='x'`), "前一个属性的引号必须完整保留");
});

test("sanitizeHtml: 正文里的引号正常保留（不误伤普通文本）", () => {
  const src = `<p>他说"这泡茶回甘很好"</p>`;
  assert.equal(sanitizeHtml(src), src);
});

test("sanitizeHtml: 未闭合的标签尾巴也要消毒（不能被后续拼接补成标签）", () => {
  const out = sanitizeHtml(`<p>x</p><img src=x/onerror=alert(1)`);
  assert.ok(!/onerror/i.test(out), `tail survived: ${out}`);
  assert.ok(out.includes("<p>x</p>"));
});

// 2026-12-02 审查：消毒结果嵌在 SSR 文档里，后面还接着页面其他受信标记。
// 未闭合到结尾的标签（尤其是未闭合的引号/注释）原样吐出去会把后面的标记
// 吞进属性值或注释里；innerHTML 片段解析本来就会丢弃它，这里让两端一致。
test("sanitizeHtml: 未闭合到结尾的标签整段丢弃", () => {
  assert.equal(sanitizeHtml(`<p>x</p><img alt="`), `<p>x</p>`);
  assert.equal(sanitizeHtml(`<p>x</p><img alt=abc`), `<p>x</p>`);
  assert.equal(sanitizeHtml(`<p>x</p><!weird`), `<p>x</p>`);
});

// 2026-12-02 对抗审查：引号只有在 `=` 之后才是属性值的定界符。未加引号的
// 值里出现散引号时，浏览器按字面字符处理，后面的 on*= 仍是真实属性。
test("sanitizeHtml: 未加引号值里的散引号不能藏住事件处理器", () => {
  for (const src of [
    `<img alt=it's onerror=alert(1)>`,
    `<img alt=a"b onclick=alert(1)>`,
    `<img alt=a'b src=x onerror=alert(1)>`,
  ]) {
    const out = sanitizeHtml(src);
    assert.ok(!/on(error|click)/i.test(out), `${src} -> ${out}`);
  }
});

// 2026-12-02 对抗审查：noscript/xmp/title 等是 RAWTEXT/RCDATA，浏览器把内容
// 当纯文本、在第一个结束标签处恢复标记解析。普通属性扫描器不知道这个边界，
// 会把跨边界的结束标签当引号里的文字放行 → 后面的 img 在浏览器里真实执行。
test("sanitizeHtml: RAWTEXT/RCDATA 元素整段删除，结束标签不能成为解析边界", () => {
  for (const tag of ["noscript", "xmp", "noembed", "noframes", "title", "textarea", "template"]) {
    const src = `<${tag}><img alt="</${tag}><img src=x onerror=alert(1)>">`;
    const out = sanitizeHtml(src);
    assert.ok(!/onerror/i.test(out), `${tag}: ${out}`);
  }
});

// 2026-12-02 审查：防御性 `/on*=` 切分不能误伤以 `/` 开头的正常路径。
test("sanitizeHtml: 以 / 开头的未加引号 URL 不被防御性切分截断", () => {
  const src = `<a href=/uploads/onerror=1.jpg>x</a>`;
  assert.equal(sanitizeHtml(src), src);
});

// 2026-12-02 对抗审查：HTML tokenizer 里 `<` 后面不是 ASCII 字母、`/`、`!`、`?`
// 时就是普通文本（invalid-first-character-of-tag-name）。把它当标签开始，会用
// 一个引号值把后面的真标签整段吞掉 —— `<2 a="<img src=x onerror=alert(1)>">`
// 在浏览器里先渲染文本、再执行 img，写入端和渲染端都会放行。
test("sanitizeHtml: `<` 后不是标签名字母时按文本处理（不能吞掉后面的真标签）", () => {
  for (const src of [
    `<2 a="<img src=x onerror=alert(1)>">`,
    `<= a='<img src=x onerror=alert(1)>'>`,
    `<" a="<img src=x onerror=alert(1)>">`,
    `<. a="<img src=x onerror=alert(1)>">`,
    `<茶 a="<img src=x onerror=alert(1)>">`,
  ]) {
    const out = sanitizeHtml(src);
    assert.ok(!/onerror/i.test(out), `${src} -> ${out}`);
  }
});

// 2026-12-02 扩展 fuzz：消毒输出还会被浏览器重新解析。裸 `<`（invalid first
// character 那段输出的）紧跟被删掉、又找不到闭合标签的 `<noscript>` 之后，
// 会与被删标签后面的正文拼成一个从未走过属性消毒的标签（实测出现 onclick）。
test("sanitizeHtml: 文本态的 `<` 不能和后面的正文拼成新标签", () => {
  const out = sanitizeHtml(`<<noscript>xonclick=onload=/onclick=<=/>`);
  assert.ok(!out.includes("<"), `reassembled tag: ${out}`);
});

// 2026-12-02 审查：正文长度没有上限，几千个未闭合的 `<script` 曾让正则实现
// 平方级回扫（70KB 要 2 秒，140KB 要 8 秒），渲染与写入都会同步卡住。
// 时间线放得很宽，只用来钉住「实现不能退回回溯正则」。
test("sanitizeHtml: 大量未闭合危险标签保持线性扫描（不超时）", () => {
  const src = "<script".repeat(30000); // ~210 KB
  const startedAt = Date.now();
  const out = sanitizeHtml(src);
  const elapsed = Date.now() - startedAt;
  assert.equal(typeof out, "string");
  assert.ok(elapsed < 4000, `took ${elapsed}ms`);
});

test("sanitizeHtml: javascript: 链接被替换", () => {
  const out = sanitizeHtml(`<a href="javascript:alert(1)">x</a>`);
  assert.ok(!out.includes("javascript:"));
  assert.ok(out.includes("/_blocked_js/"));
});

test("sanitizeHtml: iframe/object 等标签被移除", () => {
  const out = sanitizeHtml(`<p>x</p><iframe src="https://evil.example"></iframe><object data="x"></object>`);
  assert.ok(!/<iframe|<object/i.test(out));
});

// 2026-12-02 对抗审查：链式处理器（每个事件的收尾引号同时是下一个事件的边界）
// 单轮正则只能删掉一半 —— 交替的 onload/onmouseover 被删、onclick/onerror 存活。
test("sanitizeHtml: 多个紧贴的事件处理器链被全部剥离（2/3/4 段）", () => {
  const chains = [
    `<img src="x"onload="a"onerror="alert(1)">`,
    `<img src="x"onload="a"onclick="b"onerror="alert(1)">`,
    `<img src="x"onload="a"onclick="c"onmouseover="d"onerror="alert(1)">`,
    `<img/src=x/onload=a/onclick=c/onerror=alert(1)>`,
  ];
  for (const src of chains) {
    const out = sanitizeHtml(src);
    assert.ok(!/\bon(load|click|mouseover|error)\b/i.test(out), `handler survived: ${out}`);
    assert.ok(out.includes("<img"), `img preserved: ${out}`);
  }
});

// 2026-12-02 对抗审查（mutation XSS）：先删内层危险标签会让外层碎片重新拼成
// 完整标签 —— 只跑一遍删除时 `<scr<script>ipt>` 落库后就是可执行的 `<script>`。
test("sanitizeHtml: 嵌套危险标签不能被先删后拼回可执行标签", () => {
  for (const src of [
    `<scr<script>ipt>alert(document.title)</scr<script>ipt>`,
    `<sty<script>le>x</sty<script>le>`,
  ]) {
    const out = sanitizeHtml(src);
    assert.ok(!/<script|<style/i.test(out), `tag reassembled: ${out}`);
    assert.equal(sanitizeHtml(out), out, "must be idempotent");
  }
});

test("sanitizeHtml: 消毒是幂等的（反复消毒结果不变）", () => {
  const corpus = [
    `<img src="x"onload="a"onclick="c"onerror="alert(1)">`,
    `<a href="javascript:alert(1)">x</a>`,
    `<p>好茶</p><b>浓</b>`,
    `<img alt="only=1" src="/x.jpg">`,
  ];
  for (const src of corpus) {
    const once = sanitizeHtml(src);
    assert.equal(sanitizeHtml(once), once, `not idempotent: ${src} -> ${once}`);
  }
});

// 2026-12-02 对抗审查：写入端消毒会把正文/代码块里的 `only=1`、`once=1`、
// `<pre>onclick="…"</pre>` 当成属性删掉 —— 落库后就是永久数据损坏。
test("sanitizeHtml: 属性值里的普通文字不被误删", () => {
  const src = `<img alt="only=1" src="/x.jpg">`;
  assert.equal(sanitizeHtml(src), src);
  const title = `<a href="/y" title="online editing">x</a>`;
  assert.equal(sanitizeHtml(title), title);
});

test("sanitizeHtml: 标签之外的正文不做属性消毒（代码片段原样保留）", () => {
  assert.equal(sanitizeHtml(`<p>once=1, onion=2, online=3</p>`), `<p>once=1, onion=2, online=3</p>`);
  assert.equal(
    sanitizeHtml(`<pre>set onclick="alert(1)" now</pre>`),
    `<pre>set onclick="alert(1)" now</pre>`,
  );
});

test("sanitizeHtml: javascript: 的引号变体、实体混淆与空白混淆都被拦截", () => {
  const payloads = [
    `<a/href="javascript:alert(1)">x</a>`,
    `<a href='javascript:alert(1)'>x</a>`,
    `<a href=javascript:alert(1)>x</a>`,
    `<a href="jav&#x61;script:alert(1)">x</a>`,
    `<a href="javascript&colon;alert(1)">x</a>`,
    `<a href="java\tscript:alert(1)">x</a>`,
    `<a href="  JAVASCRIPT:alert(1)">x</a>`,
    `<a href="vbscript:msgbox(1)">x</a>`,
    `<img src="data:text/html,<script>alert(1)</script>">`,
  ];
  for (const src of payloads) {
    const out = sanitizeHtml(src);
    assert.ok(out.includes("/_blocked_js/"), `payload not blocked: ${src} -> ${out}`);
    assert.ok(!/javascript|vbscript|data:text\/html/i.test(out), `payload survived: ${out}`);
  }
});

test("sanitizeHtml: 正常 URL 原样保留", () => {
  const src = `<a href="https://puer.im/x?a=1&amp;b=2">a</a><a href="/forum">b</a><a href="#top">c</a><a href="mailto:a@b.c">d</a>`;
  assert.equal(sanitizeHtml(src), src);
  assert.equal(sanitizeHtml(`<img src="/uploads/a.jpg">`), `<img src="/uploads/a.jpg">`);
});

// SVG/MathML 里的 SMIL 元素能用 attributeName 在运行时装上事件处理器，
// 属性名不在 on*= 的位置上，靠属性正则拦不住 —— 与 server 端 sanitizeNoteHtml
// 的口径一致，直接把这类外来内容整棵标签去掉。
test("sanitizeHtml: SVG/MathML 与 SMIL 元素被移除", () => {
  const out = sanitizeHtml(
    `<p>x</p><svg><set attributeName="onmouseover" to="alert(1)"/><circle r="9"/></svg>` +
      `<math><maction actiontype="statusline">y</maction></math>`,
  );
  assert.ok(!/<svg|<set|\bset\b|attributeName|<math/i.test(out), `foreign content survived: ${out}`);
  assert.ok(out.includes("<p>x</p>"));
});
