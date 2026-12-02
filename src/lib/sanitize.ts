/**
 * HTML 消毒,防止存储型 XSS。
 *
 * 剥离已知的攻击向量,同时保留安全的富文本标签(b/i/a/img/p/blockquote/table 等)。
 *
 * 两处边界都跑：**渲染时**（forum-content 等客户端组件）和**写入时**
 * （/api/articles、/api/boards、/api/drafts、/api/import、后台编辑、云喝茶发布）。
 * 写入时调用意味着消毒结果会**不可逆地落库**，所以这里宁可保守：误伤只影响显示，
 * 漏网就是存储型 XSS。
 *
 * 这个文件也运行在客户端组件里（`forum-content.tsx` 是 "use client"），所以不能
 * 引 cheerio/DOMPurify 这类解析器。做法是：按 HTML tokenizer 的状态（标签名 →
 * 属性名 → `=` → 属性值）逐字符扫描，只对**标签内部**做属性消毒，标签外的正文
 * 一个字都不碰。整个实现是单遍线性扫描——正文长度没有上限，几千个未闭合的
 * `<script` 不能把消毒变成平方级的 CPU 开销（2026-12-02 审查实测：旧正则实现
 * 70KB 输入要 2 秒，140KB 要 8 秒，而消毒在每次渲染和每次写入都会同步执行）。
 */

// 事件处理器：属性名位置上任何 `on*=` 都删掉 —— 不设白名单，冷门事件名
// （onbeforecopy 之类）照样覆盖。属性名按浏览器规则读取（见 sanitizeTagAt），
// 所以不会误删正文/属性值里的 `once=1`、`only=1`。
const HANDLER_NAME_RE = /^on[a-z]+$/i;

// 与上面的属性名判定同构，但用 sticky 定位到指定下标：未加引号值里的防御性
// 切分要用它。不能写成 `EVENT_ATTR_RE.test(html.slice(i))` —— slice 会复制
// 整个剩余文档，`/` 很多的值会退化成平方级拷贝。
const HANDLER_AT_RE = /on[a-z]+\s*=\s*/iy;

// URL 属性：值由属性解析器读取，双引号 / 单引号 / 无引号都覆盖。
const URL_ATTRS = new Set([
  "href", "src", "action", "formaction", "data", "xlink:href", "poster",
]);

const DANGEROUS_SCHEMES = new Set([
  "javascript", "vbscript", "livescript", "mocha", "data", "file", "about", "blob",
]);

// 开标签和内容必须连坐删除的元素。只删开标签会把里面的标记漏出来：
// `<style><img/src=x/onerror=alert(1)></style>` 删掉 <style> 标签后，剩下的
// <img/src=...> 会被浏览器当成正常标签解析 —— 2026-11-06 实测过的存储型 XSS
// 载荷（当时渲染层是唯一一道闸门；现在写入端也会调用本文件）。
//
// noscript/xmp/noembed/noframes/title/textarea 是 RAWTEXT/RCDATA：浏览器把
// 它们的内容当纯文本，解析边界与普通标签不同。内容里若出现 `</noscript>`
// 这类结束标签，浏览器会在那里结束 raw 区、把后面的标记当真实元素执行，而
// 普通属性扫描会把它当成引号里的文字整段放行（2026-12-02 对抗审查实测）。
// 直接整段删除，让两边的解析边界不再有分歧。
const BLOCK_TAGS = new Set([
  "script", "style", "noscript", "xmp", "noembed", "noframes", "title", "template", "textarea",
]);

// 其余危险标签：只删标签本身，内容留在原地继续按标记扫描。覆盖 SVG/MathML
// 与 SMIL（set/animate 能用 attributeName 在运行时装上事件处理器）以及会被
// 浏览器特殊对待的 form/plaintext 等。
const DANGEROUS_TAGS = new Set([
  "script", "iframe", "object", "embed", "applet", "base", "meta", "link", "style",
  "form", "input", "button", "textarea", "select", "option", "svg", "math", "set",
  "animate", "animatemotion", "animatetransform", "foreignobject", "use", "discard",
  "handler", "noscript", "xmp", "noembed", "noframes", "title", "template", "plaintext",
]);

/** 解 HTML 实体，至少覆盖能拼出协议名的那些（`&#x61;`、`&colon;` 等）。 */
function decodeEntities(value: string): string {
  return value.replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]*);?/gi, (match, body: string) => {
    if (body[0] === "#") {
      const hex = body[1] === "x" || body[1] === "X";
      const code = parseInt(body.slice(hex ? 2 : 1), hex ? 16 : 10);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : match;
    }
    const named: Record<string, string> = {
      colon: ":", tab: "\t", newline: "\n", amp: "&", nbsp: " ", quest: "?", sol: "/",
    };
    return named[body.toLowerCase()] ?? match;
  });
}

/**
 * 判定 URL 是否用了危险协议。先解实体、再去掉协议名里的空白/控制字符
 * （`java&#x9;script:` / `jav&#x61;script:` 都要能认出来），最后比较协议名。
 */
function isDangerousUrl(raw: string): boolean {
  const decoded = decodeEntities(raw);
  const colon = decoded.indexOf(":");
  if (colon === -1) return false;
  const scheme = decoded.slice(0, colon).replace(/[\u0000- ]/g, "").toLowerCase();
  return DANGEROUS_SCHEMES.has(scheme);
}

type TagKind = "open" | "end" | "other";

interface SanitizedTag {
  /** 已消毒的标签文本（危险属性已剥离）。 */
  out: string;
  /** 标签结束后（`>` 之后）的下标。 */
  end: number;
  /** 小写标签名；注释、doctype、`<` 后接非字母时为空串。 */
  name: string;
  kind: TagKind;
}

/**
 * 解析并消毒从 start 开始的一个标签（html[start] === "<"）。
 *
 * 按 HTML tokenizer 的状态顺序读取：标签名 → 属性名 → `=` → 属性值。
 * 引号**只在属性值位置**才是定界符；出现在未加引号的值或属性名里的引号
 * 是普通字符（浏览器也是这么解析的）。旧实现把任何引号都当成值起点，
 * `<img alt=it's onerror=…>` 这类写法会让它把 `onerror` 整段当引号内容
 * 放行 —— 2026-12-02 对抗审查实测的存储型 XSS。
 *
 * 始终返回已消毒的输出和标签结束位置；找不到 `>` 时输出为空、end 为字符串
 * 末尾（未闭合的尾巴整段丢弃，不能留给页面后续标记去「补完」）。
 */
function sanitizeTagAt(html: string, start: number): SanitizedTag {
  const len = html.length;

  // HTML tokenizer：`<` 后面不是 ASCII 字母、`/`、`!`、`?` 时，这个 `<` 只是
  // 普通文本（invalid-first-character-of-tag-name）。把它当作标签开始，会用一个
  // 引号值把后面的真标签整段吞掉：`<2 a="<img src=x onerror=alert(1)>">` 在
  // 浏览器里先渲染文本、再执行 img —— 2026-12-02 对抗审查实测的存储型 XSS，
  // 写入型和渲染型两道闸门都会被它穿过。
  //
  // 输出用 `&lt;` 而不是裸 `<`：消毒结果是会被浏览器重新解析的字符串，裸 `<`
  // 一旦紧跟在被删掉的标签（如无闭合的 `<noscript>`）后面，就会和后面的正文
  // 重新拼成一个**没走过属性消毒**的标签 —— 2026-12-02 扩展 fuzz 实测拼出过
  // 带 onclick 的元素。实体渲染出来同样是 `<`，但永远不再参与标签解析。
  const next = html[start + 1];
  if (next === undefined || !/[A-Za-z/!?]/.test(next)) {
    return { out: "&lt;", end: start + 1, name: "", kind: "other" };
  }

  // 注释整段丢弃：旧 IE 条件注释里的标记会被当真实元素执行，正常内容
  // 也不需要注释。
  if (html.startsWith("<!--", start)) {
    const close = html.indexOf("-->", start + 4);
    return close === -1
      ? { out: "", end: len, name: "", kind: "other" }
      : { out: "", end: close + 3, name: "", kind: "other" };
  }

  let i = start + 1;
  let out = "<";
  let kind: TagKind = "open";

  if (html[i] === "/") {
    out += "/";
    kind = "end";
    i++;
  } else if (html[i] === "!" || html[i] === "?") {
    // doctype / bogus comment：浏览器把它们当注释，原样保留到第一个 `>`。
    // 找不到 `>` 时整段丢弃：SSR 的输出后面还接着页面其他受信标记，一个
    // 未闭合的注释会把它们吞进注释里（片段解析时浏览器本来就丢弃这个尾巴）。
    const gt = html.indexOf(">", i);
    return gt === -1
      ? { out: "", end: len, name: "", kind: "other" }
      : { out: html.slice(start, gt + 1), end: gt + 1, name: "", kind: "other" };
  }

  // 标签名
  const nameStart = i;
  while (i < len && !/[\s/>]/.test(html[i])) i++;
  const rawName = html.slice(nameStart, i);
  const name = rawName.toLowerCase();
  // 标签名里不可能合法地出现 `<`。原样复制会让 `<scr<script>` 在输出里重新
  // 包含字面量 `<script`（浏览器仍会当成未知标签，但会骗过下游的字符串检查）。
  // 转成实体后不再像标签；HTML 实体在标签名里不会被解码。
  out += rawName.includes("<") ? rawName.replace(/</g, "&lt;") : rawName;

  while (i < len) {
    // 属性之间的空白
    const wsStart = i;
    while (i < len && /\s/.test(html[i])) i++;
    if (i > wsStart) out += html.slice(wsStart, i);
    if (i >= len) return { out: "", end: len, name, kind };

    if (html[i] === ">") return { out: `${out}>`, end: i + 1, name, kind };
    if (html[i] === "/") {
      // 自闭合标记 / 属性分隔符：原样复制，继续读下一个属性。
      out += "/";
      i++;
      continue;
    }

    // 属性名：直到空白、`/`、`>`、`=`。引号并入名字 —— HTML 规范同样把
    // 属性名里的引号当字面字符，所以 `<img "onerror=…>` 的属性名是
    // `"onerror`，不是事件处理器。
    const attrStart = i;
    while (i < len && !/[\s/>=]/.test(html[i])) i++;
    if (i === attrStart) {
      // 孤立字符（例如裸露的 `=`），原样跳过。
      out += html[i];
      i++;
      continue;
    }
    const attrName = html.slice(attrStart, i);

    // `=` 及其两侧空白
    while (i < len && /\s/.test(html[i])) i++;
    if (html[i] !== "=") {
      // 布尔属性：原样复制名字和它后面的空白。
      out += html.slice(attrStart, i);
      continue;
    }
    i++;
    while (i < len && /\s/.test(html[i])) i++;

    let value: string;
    let valueEnd: number;
    if (html[i] === '"' || html[i] === "'") {
      // 引号只在 `=` 之后才是值定界符。
      const quote = html[i];
      const close = html.indexOf(quote, i + 1);
      value = close === -1 ? html.slice(i + 1) : html.slice(i + 1, close);
      valueEnd = close === -1 ? len : close + 1;
    } else {
      const startsWithSlash = html[i] === "/";
      valueEnd = i;
      while (valueEnd < len && !/[\s>]/.test(html[valueEnd])) {
        // 防御性切分：未加引号的值里出现 `/on*=` 时按属性分隔符处理
        // （`<img/src=x/onerror=…>`；老解析器会把 `/` 切开）。值本身以
        // `/` 开头时（`/uploads/onerror=1.jpg` 这类路径）不切，避免把
        // 正常 URL 永久截断。
        if (!startsWithSlash && html[valueEnd] === "/") {
          HANDLER_AT_RE.lastIndex = valueEnd + 1;
          if (HANDLER_AT_RE.test(html)) break;
        }
        valueEnd++;
      }
      value = html.slice(i, valueEnd);
    }

    if (HANDLER_NAME_RE.test(attrName)) {
      // 事件处理器：连名字带值整段删除（链式写法在下一轮继续命中）。
      i = valueEnd;
      continue;
    }

    if (URL_ATTRS.has(attrName.toLowerCase()) && isDangerousUrl(value)) {
      out += `${attrName}="/_blocked_js/"`;
    } else {
      out += html.slice(attrStart, valueEnd);
    }
    i = valueEnd;
  }

  // 走到这里说明标签没有闭合到 `>`。整段丢弃而不是把已解析的部分吐出去：
  // 消毒结果会嵌进 SSR 文档，后面还接着页面其他受信标记，留一个未闭合的
  // 标签（尤其未闭合的引号）会把它们吞进属性值里；浏览器做 innerHTML
  // 片段解析时本来也会丢弃这个尾巴，丢弃让两端行为一致。
  return { out: "", end: len, name, kind };
}

/**
 * 从 from 起找 `</name>` 的结束位置（含 `>`）。name 来自固定的 BLOCK_TAGS
 * 集合，插进正则安全。找不到时记下起点：位置只会单调前进，比它更靠后的
 * 同名查找也一定找不到，避免几千个未闭合 `<script` 反复扫到文件尾。
 */
function findBlockEnd(
  html: string,
  name: string,
  from: number,
  noCloseAfter: Map<string, number>,
): number {
  const missingFrom = noCloseAfter.get(name);
  if (missingFrom !== undefined && from >= missingFrom) return -1;
  const closeRe = new RegExp(`</${name}\\s*>`, "gi");
  closeRe.lastIndex = from;
  const m = closeRe.exec(html);
  if (!m) {
    noCloseAfter.set(name, from);
    return -1;
  }
  return m.index + m[0].length;
}

/**
 * 逐标签扫描：只改 `< ... >` 内部，标签外的正文原样返回。
 *
 * 危险标签也在这里处理，不再先跑一遍正则：
 * - BLOCK_TAGS（script/style/RAWTEXT 类）连内容一起删；
 * - 其余危险标签只删开/闭标签，内容照常按标记扫描。
 * 单遍扫描不会出现「先删内层、外层碎片拼回标签」的 mutation XSS，也没有
 * 未闭合标签让正则回扫到文件尾的平方级开销。
 */
function sanitizeMarkup(html: string): string {
  const len = html.length;
  const noCloseAfter = new Map<string, number>();
  let out = "";
  let cursor = 0;

  while (cursor < len) {
    const lt = html.indexOf("<", cursor);
    if (lt === -1) {
      out += html.slice(cursor);
      break;
    }
    out += html.slice(cursor, lt);
    const tag = sanitizeTagAt(html, lt);
    cursor = tag.end;

    if (tag.name) {
      if (tag.kind === "open" && BLOCK_TAGS.has(tag.name)) {
        const blockEnd = findBlockEnd(html, tag.name, tag.end, noCloseAfter);
        // 有闭合标签：整段（含内容）删除。没有：只删开标签，内容继续按
        // 标记扫描——浏览器在无闭合时把内容当原始文本，消毒一遍更安全。
        if (blockEnd !== -1) cursor = blockEnd;
        continue;
      }
      if (DANGEROUS_TAGS.has(tag.name)) {
        // 开/闭标签都删；内容留在原地由后续扫描继续处理。
        continue;
      }
    }
    out += tag.out;
  }
  return out;
}

/**
 * 消毒一段 HTML 字符串。返回安全的 HTML,不可逆。
 * 幂等：`sanitizeHtml(sanitizeHtml(x)) === sanitizeHtml(x)`。
 */
export function sanitizeHtml(html: string): string {
  if (!html || typeof html !== "string") return "";
  return sanitizeMarkup(html);
}
