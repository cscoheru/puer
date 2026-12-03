/**
 * 标记风险扫描：在「消毒之前」判断一段用户正文是否带有攻击性结构。
 *
 * 为什么需要它：`sanitizeHtml` 负责**无害化**，但它是静默的 —— 2026-12-02 的
 * 两篇存储型 XSS 帖子被消毒器漏掉后直接发布，没有任何日志或待审记录。内容
 * 审核（screenContent）看的是语义，这段茶评读起来完全正常，LLM 必然放行。
 * 所以异常必须靠**确定性结构扫描**发现：事件处理器、脚本协议、危险元素。
 *
 * 这个函数只回答「要不要人工看一眼」，不做删除、不做拒绝。命中后调用方应
 * 把内容强制送审（`status = "pending_review"`）并写安全事件。
 *
 * 判定口径刻意保守（宁可多送审，不可漏放行）：
 * - 只扫描标签内部，正文里的 `once=1`、`onion=2` 不会误报；
 * - 标签边界的引号按「任意引号」处理（浏览器只在 `=` 后认引号，但这里用于
 *   找 `>`，放宽只会把更多内容并进同一段标签文本，方向是更安全）；
 * - `<` 后不是 ASCII 字母 / `/` / `!` / `?` 时按文本处理，与 sanitize.ts 一致。
 */

export interface MarkupRisk {
  risky: boolean;
  /** 命中的规则名（去重）。写安全事件与审核备注用。 */
  rules: string[];
}

/**
 * 浏览器认的事件处理器属性名。
 *
 * 判定口径：标签里任何 `on` + 字母的属性名都算事件处理器。**不能用固定
 * 事件名白名单** —— Chrome 每年新增 `onpointerrawupdate`、
 * `oncontentvisibilityautostatechange` 这类候选事件，白名单必然滞后；
 * 而漏掉一个名字就等于整条载荷不进审核（2026-12-03 审查）。
 * 正文里的 `once=1`、`onion=2` 不在标签内部，不受影响。
 */
const HANDLER_NAME_RE = /^on[a-z]+$/i;

/** 未加引号值里的 `/on*=` 分隔（`<img/src=x/onerror=…>`）。 */
const HANDLER_AT_RE = /\/(on[a-z]+)\s*=/i;

/**
 * 按属性位置判定事件处理器（与浏览器读取属性的方式一致）。
 *
 * 不能用裸正则扫整段标签：`<a href="/uploads/onerror=1.jpg">` 里的
 * `/onerror=` 是 URL 的一部分，不是属性；误报会让正常帖子频繁进审核。
 * 同时要覆盖 `<img src="x"onerror=…>`（收尾引号紧贴下一个属性）与
 * `<img/src=x/onerror=…>`（`/` 当分隔符）两种真实绕过。
 */
function hasEventHandler(tagText: string): boolean {
  const len = tagText.length;
  let i = 1; // 跳过 `<`
  if (tagText[i] === "/") i++;
  // 标签名
  while (i < len && !/[\s/>]/.test(tagText[i])) i++;

  while (i < len) {
    while (i < len && /[\s/]/.test(tagText[i])) i++;
    if (i >= len || tagText[i] === ">") break;

    const nameStart = i;
    // 引号并入属性名（浏览器同样按字面字符处理）。
    while (i < len && !/[\s/>=]/.test(tagText[i])) i++;
    const attrName = tagText.slice(nameStart, i).toLowerCase();

    // 可选 `= value`
    let j = i;
    while (j < len && /\s/.test(tagText[j])) j++;
    let unquotedValue = "";
    if (tagText[j] === "=") {
      j++;
      while (j < len && /\s/.test(tagText[j])) j++;
      if (tagText[j] === '"' || tagText[j] === "'") {
        const quote = tagText[j];
        const close = tagText.indexOf(quote, j + 1);
        i = close === -1 ? len : close + 1;
      } else {
        // 与 sanitize.ts 同口径：值以 `/` 开头时（`/uploads/onerror=1.jpg`
        // 这类路径）不做 `/on*=` 切分，否则正常 URL 会被误报。
        const valueStartsWithSlash = tagText[j] === "/";
        const valueStart = j;
        while (j < len && !/[\s>]/.test(tagText[j])) j++;
        unquotedValue = valueStartsWithSlash ? "" : tagText.slice(valueStart, j);
        i = j;
      }
    }

    if (HANDLER_NAME_RE.test(attrName)) return true;

    // 未加引号的值里用 `/` 分隔属性：`src=x/onerror=alert(1)`。
    // 只有**整段看起来就是一个 URL**（`https://…`、`//host/…`）时才不切分，
    // 否则正常链接会被误报成事件处理器。
    // 不能用 `includes("://")`：`x/onerror=1://x` 里协议串出现在载荷**之后**，
    // 那样会放过真实的分隔形态（2026-12-03 复核）。
    const looksLikeUrl = /^(?:[a-z][a-z0-9+.-]*:)?\/\//i.test(unquotedValue);
    if (
      unquotedValue &&
      !looksLikeUrl &&
      HANDLER_AT_RE.test(unquotedValue)
    ) {
      return true;
    }
  }
  return false;
}

/** 脚本协议 / HTML 数据 URL。 */
const SCRIPT_SCHEME_RE = /(?:javascript|vbscript|livescript)\s*:|data\s*:\s*text\/html/i;

/**
 * 需要整棵关注的元素。script/style 是执行/样式注入；iframe/object/embed 是可
 * 嵌入外部内容；svg/math 里能用 SMIL 属性在运行时装事件处理器；base/meta/link
 * 能改写文档解析上下文。命中后一律送审。
 */
const DANGEROUS_TAGS = new Set([
  "script", "style", "iframe", "object", "embed", "applet", "base", "meta", "link",
  "form", "input", "button", "textarea", "select", "option", "svg", "math", "set",
  "animate", "animatemotion", "animatetransform", "foreignobject", "use", "discard",
  "handler", "noscript", "xmp", "noembed", "noframes", "title", "template", "plaintext",
]);

/**
 * 解出能拼出协议名的实体（`&#x61;` → `a`、`&colon;` → `:`）。
 * 只用于协议判定，不做完整 HTML 实体解码 —— 这里的目标是「不漏报」。
 */
function decodeSchemeEntities(value: string): string {
  return value.replace(/&(#x[0-9a-f]+|#\d+|colon|tab|newline);?/gi, (match, body: string) => {
    if (body[0] === "#") {
      const hex = body[1] === "x" || body[1] === "X";
      const code = parseInt(body.slice(hex ? 2 : 1), hex ? 16 : 10);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : match;
    }
    const named: Record<string, string> = { colon: ":", tab: "\t", newline: "\n" };
    return named[body.toLowerCase()] ?? match;
  });
}

/** 从 `<` 之后读标签名（到空白 / `/` / `>` 为止），小写。 */
function readTagName(html: string, start: number): string {
  let i = start + 1;
  if (html[i] === "/") i++;
  const nameStart = i;
  while (i < html.length && !/[\s/>]/.test(html[i])) i++;
  return html.slice(nameStart, i).toLowerCase();
}

/**
 * 找当前标签的结束 `>`。引号只在 `=` 之后才是值定界符（浏览器规则）：
 *
 * - `<div class="a > b">` —— 引号内的 `>` 不是边界；
 * - `<a title=it's>` —— 未加引号值里的单引号是普通字符，`>` 仍是边界。
 *
 * 旧实现把任意引号都当定界符，遇到 `title=it's` 会一路找不到结束符，
 * 外层扫描随即 `break`，**后面整篇的载荷都不会被检查**（2026-12-03 审查）。
 * 找不到结束返回 -1（未闭合到结尾）。
 */
function findTagEnd(html: string, start: number): number {
  let i = start + 1;
  while (i < html.length) {
    const c = html[i];
    if (c === ">") return i;
    if (c === "=") {
      i++;
      while (i < html.length && /\s/.test(html[i])) i++;
      const quote = html[i];
      if (quote === '"' || quote === "'") {
        const close = html.indexOf(quote, i + 1);
        if (close === -1) return -1;
        i = close + 1;
      } else {
        // 未加引号的值：读到空白或 `>` 为止（`/` 允许作为属性分隔继续解析）。
        while (i < html.length && !/[\s>]/.test(html[i])) i++;
      }
      continue;
    }
    i++;
  }
  return -1;
}

/**
 * 扫描正文。返回命中的规则清单；空数组表示没有发现攻击性结构。
 */
export function assessMarkupRisk(html: string): MarkupRisk {
  if (!html || typeof html !== "string") return { risky: false, rules: [] };

  const rules = new Set<string>();

  for (let lt = html.indexOf("<"); lt !== -1; lt = html.indexOf("<", lt + 1)) {
    const next = html[lt + 1];
    // 与 sanitize.ts 相同的 tokenizer 规则：`<` 后不是标签起始字符时是文本。
    if (next === undefined || !/[A-Za-z/!?]/.test(next)) continue;

    const tagName = readTagName(html, lt);
    if (tagName && DANGEROUS_TAGS.has(tagName)) {
      rules.add(`dangerous-tag:${tagName}`);
    }

    const end = findTagEnd(html, lt);
    // 未闭合到结尾：把剩余全文当成这段标签的内容继续判定（更保守）。
    const tagText = end === -1 ? html.slice(lt) : html.slice(lt, end + 1);

    if (hasEventHandler(tagText)) rules.add("event-handler");
    // 协议名内部可能夹控制字符（`jav&#x09;ascript:`）或实体编码；先解实体，
    // 再去掉空白/控制字符再匹配 —— 否则这一类载荷会静默漏过（2026-12-03 审查）。
    const schemeText = decodeSchemeEntities(tagText).replace(
      /[\s\u0000-\u001f\u007f]+/g,
      "",
    );
    if (SCRIPT_SCHEME_RE.test(schemeText)) rules.add("script-scheme");

    if (end === -1) break;
    // 继续从标签结束后找下一个 `<`（循环头的 `lt + 1` 不影响正确性）。
    lt = end;
  }

  return { risky: rules.size > 0, rules: [...rules] };
}
