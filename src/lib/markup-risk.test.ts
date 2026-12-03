/**
 * 标记风险扫描的回归用例。核心是 2026-12-02 生产事故里的两条真实载荷，
 * 以及「不能误伤正文里的普通单词」的边界。
 *
 * Run: npm run test:unit
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { assessMarkupRisk } from "./markup-risk.ts";

test("assessMarkupRisk: 普通富文本不报风险", () => {
  for (const src of [
    `<p>今天喝了一泡2019易武，回甘很好。</p>`,
    `<p>好茶</p><img src="/uploads/x.jpg"><a href="https://puer.im/x">链接</a>`,
    `<pre>set onclick="alert(1)" now</pre>`,
    `<p>once=1, onion=2, online=3</p>`,
    `<img alt="only=1" src="/x.jpg">`,
    `<a href="/uploads/onerror=1.jpg">x</a>`,
    // 未加引号的绝对 URL 整段是一个值，不是「URL + 事件属性」。
    `<a href=https://puer.im/uploads/onion=1.jpg>x</a>`,
  ]) {
    const risk = assessMarkupRisk(src);
    assert.equal(risk.risky, false, `${src} -> ${risk.rules}`);
  }
});

test("assessMarkupRisk: 生产事故载荷（收尾引号紧贴 onerror）命中", () => {
  const risk = assessMarkupRisk(`<img src="x"onerror="document.title='XSS'">`);
  assert.equal(risk.risky, true);
  assert.ok(risk.rules.includes("event-handler"));
});

test("assessMarkupRisk: 外带载荷命中", () => {
  const risk = assessMarkupRisk(
    `<img src="x"onerror="fetch('/api/admin/users?limit=100').then(r=>r.text()).then(t=>fetch('/api/articles',{method:'POST',body:t}))">`,
  );
  assert.equal(risk.risky, true);
  assert.ok(risk.rules.includes("event-handler"));
});

test("assessMarkupRisk: `/` 当属性分隔符的事件处理器命中", () => {
  const risk = assessMarkupRisk(`<img/src=x/onerror=alert(1)>`);
  assert.equal(risk.risky, true);
  assert.ok(risk.rules.includes("event-handler"));
});

test("assessMarkupRisk: URL 豁免只在值以协议开头时生效", () => {
  // `://` 出现在载荷**之后**不算 URL —— 否则 `x/onerror=1://x` 会被放过，
  // 保守检测的口径就被绕开了（2026-12-03 复核）。
  const risk = assessMarkupRisk(`<img src=x/onerror=1://x>`);
  assert.equal(risk.risky, true);
  assert.ok(risk.rules.includes("event-handler"));
});

test("assessMarkupRisk: script 协议与危险元素命中", () => {
  for (const src of [
    `<a href="javascript:alert(1)">x</a>`,
    `<a href="jav&#x61;script:alert(1)">x</a>`,
    `<script>alert(1)</script>`,
    `<script>`,
    `<iframe src="https://evil.example"></iframe>`,
    `<svg><set attributeName="onmouseover" to="alert(1)"/></svg>`,
    `<img src="data:text/html,<script>alert(1)</script>">`,
  ]) {
    assert.equal(assessMarkupRisk(src).risky, true, src);
  }
});

test("assessMarkupRisk: `<` 后不是标签起始字符时按文本处理", () => {
  for (const src of [`<= 1`, `<.`, `<茶`]) {
    assert.equal(assessMarkupRisk(src).risky, false, src);
  }
  // 但 `<2` 不会打开标签，它后面的 `<img>` 是**真实标签**，必须报出来。
  const hidden = assessMarkupRisk(`<2 a="<img src=x onerror=1>">`);
  assert.equal(hidden.risky, true);
  assert.ok(hidden.rules.includes("event-handler"));
});

test("assessMarkupRisk: 协议名里夹控制字符/实体仍命中", () => {
  for (const src of [
    `<a href="java&#x09;script:alert(1)">x</a>`,
    `<a href="jav&#x0A;ascript:alert(1)">x</a>`,
    `<a href="java&#9;script:alert(1)">x</a>`,
  ]) {
    const risk = assessMarkupRisk(src);
    assert.equal(risk.risky, true, `${src} -> ${risk.rules}`);
    assert.ok(risk.rules.includes("script-scheme"), src);
  }
});

test("assessMarkupRisk: 未加引号值里的单引号不会吞掉后续标签", () => {
  // 旧实现把任意引号当定界符，`title=it's` 找不到收尾 → 整篇 break，
  // 后面的 `<img onerror>` 永远不会被检查（2026-12-03 审查）。
  const risk = assessMarkupRisk(`<a title=it's>hi</a><img src=x onerror=alert(1)>`);
  assert.equal(risk.risky, true);
  assert.ok(risk.rules.includes("event-handler"));
});

test("assessMarkupRisk: 标签属性名以 on 开头即视为事件处理器", () => {
  // 不维护固定事件名白名单：浏览器新增事件名时白名单必然滞后，
  // 漏一个名字就等于整条载荷不进审核。
  const risk = assessMarkupRisk(`<img once=1 src=x>`);
  assert.equal(risk.risky, true);
  assert.ok(risk.rules.includes("event-handler"));
});

test("assessMarkupRisk: 空值与非字符串返回无风险", () => {
  assert.equal(assessMarkupRisk("").risky, false);
  assert.equal(assessMarkupRisk(null as unknown as string).risky, false);
});
