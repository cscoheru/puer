import { NextRequest } from "next/server";
import { checkRateLimit, rateLimitKey, getClientIP } from "@/lib/rate-limit";
import { logSecurityEvent } from "@/lib/security-events";
import {
  collectCspViolations,
  isSameOriginDocument,
} from "@/lib/csp-violation";

/**
 * CSP 违规上报（2026-12-02 XSS 事故）。
 *
 * proxy.ts 的所有页面响应都带 `report-uri /api/csp-report`。默认是
 * Report-Only 模式，所以这里收到的每一条都是「如果开启执行模式，会被拦掉的
 * 行为」—— 既包括攻击者注入的 `<img onerror>`，也包括我们自己漏配的第三方脚本。
 *
 * 这个端点是**完全匿名**的，任何字段都能伪造。因此：
 * - 单条上报 → severity=warn，不参与每日告警（告警看写入侧的 markup_risk）；
 * - 只接受本站文档的上报（document-uri 不同源直接丢）；
 * - 请求体限 16KB、单次最多 10 条，避免被用来放大写库。
 *
 * 处理原则：**永远 204，永远不抛**。上报端点报错会让浏览器重试并放大流量。
 */

export const dynamic = "force-dynamic";

/** 每个 IP 每分钟最多 60 条；超过就丢弃（不写库、不回错误）。 */
const REPORT_LIMIT = { max: 60, windowMs: 60_000 } as const;

/** 上报体上限。浏览器实际只发几百字节；超出的一律不解析。 */
const MAX_BODY_BYTES = 16 * 1024;

/** 只接受本站文档的违规上报。 */
const ALLOWED_ORIGINS = ["https://puer.im", "https://www.puer.im"] as const;

/** 两种浏览器上报格式的 Content-Type。 */
const ALLOWED_CONTENT_TYPES = ["application/csp-report", "application/reports+json"] as const;

function contentTypeAllowed(value: string | null): boolean {
  if (!value) return false;
  return ALLOWED_CONTENT_TYPES.some((t) => value.toLowerCase().includes(t));
}

/**
 * 流式读取并在超限时**立刻停止**。
 *
 * ⚠️ 不能先 `await req.text()` 再量长度：chunked 请求没有 Content-Length，
 * 这个端点又完全匿名，先把 200MB 读进内存再拒绝等于给了 OOM 开关
 * （2026-12-03 复核）。读到第 MAX_BODY_BYTES+1 个字节就 cancel。
 *
 * 另注：Next 16 的 proxy 会为命中 matcher 的请求克隆并缓冲请求体（默认上限
 * 10MB，发生在本函数之前）。所以这个路径已被排除出 src/proxy.ts 的 matcher，
 * 由路由自己的流式上限做进程内第一道闸；nginx 再用 16k 的
 * `client_max_body_size` 在边缘直接拒绝（deploy/nginx/puer.conf）。
 * 三处缺一不可：框架层、路由层、边缘层。
 *
 * 返回 null = 超限或读取失败。
 */
async function readBoundedBody(req: NextRequest): Promise<string | null> {
  const reader = req.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > MAX_BODY_BYTES) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } catch {
    return null;
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString("utf8");
}

export async function POST(req: NextRequest) {
  const ip = getClientIP(req);
  const rate = checkRateLimit(rateLimitKey(ip, "csp-report"), REPORT_LIMIT);
  if (!rate.allowed) return new Response(null, { status: 204 });

  if (!contentTypeAllowed(req.headers.get("content-type"))) {
    return new Response(null, { status: 204 });
  }

  // Content-Length 可以被伪造，但声明超限时能省一次读取。没有该头
  // （chunked）时只能靠 readBoundedBody 的流式上限兜底。
  const declared = Number(req.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
    return new Response(null, { status: 204 });
  }

  const raw = await readBoundedBody(req);
  if (raw === null) return new Response(null, { status: 204 });

  let payload: unknown;
  try {
    payload = JSON.parse(raw);
  } catch {
    return new Response(null, { status: 204 });
  }

  for (const violation of collectCspViolations(payload)) {
    if (!isSameOriginDocument(violation.documentUri, ALLOWED_ORIGINS)) continue;
    void logSecurityEvent({
      kind: "csp_report",
      // 匿名可伪造 → 一律 warn。真正的攻击证据看写入侧的 markup_risk 事件。
      severity: "warn",
      ip,
      route: "/api/csp-report",
      detail: {
        directive: violation.directive,
        blockedUri: violation.blockedUri,
        documentUri: violation.documentUri,
        disposition: violation.disposition,
        sample: violation.sample,
        sourceFile: violation.sourceFile,
        lineNumber: violation.lineNumber,
      },
    });
  }

  return new Response(null, { status: 204 });
}
