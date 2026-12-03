/**
 * CSP 违规上报的解析与归一化（2026-12-02 XSS 事故后的观测层）。
 *
 * 浏览器会发两种格式：
 * - `application/csp-report`（旧版）：`{ "csp-report": { "document-uri": ..., "blocked-uri": ... } }`
 * - `application/reports+json`（Reporting API）：`[{ "type": "csp-violation", "body": { documentURL, blockedURL, ... } }]`
 *
 * ⚠️ 第二种的字段是 **camelCase**（`documentURL` / `blockedURL` /
 * `effectiveDirective` / `sample` / `sourceFile` / `lineNumber`）。2026-12-03
 * 审查发现原实现只读了旧格式的连字符键，Reporting API 的详情被整段丢掉。
 *
 * 上报体完全是客户端可控内容：这里只做「取值 + 截断 + 形状归一」，不做信任判断。
 */

export interface CspViolation {
  directive?: string;
  blockedUri?: string;
  documentUri?: string;
  disposition?: string;
  sample?: string;
  sourceFile?: string;
  lineNumber?: number;
}

/** 单字段保留上限，防止攻击者用超长字符串撑大事件表。 */
export const CSP_FIELD_LIMIT = 300;
/** 单次上报最多处理多少条（Reporting API 是数组，攻击者可塞任意长度）。 */
export const CSP_MAX_VIOLATIONS = 10;

function clip(value: unknown): string | undefined {
  return typeof value === "string" ? value.slice(0, CSP_FIELD_LIMIT) : undefined;
}

/** 归一化一条违规；形状不像违规时返回 null。 */
export function normalizeCspViolation(body: unknown): CspViolation | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const b = body as Record<string, unknown>;

  const directive = clip(
    b["effective-directive"] ??
      b.effectiveDirective ??
      b["violated-directive"] ??
      b.violatedDirective,
  );
  const blockedUri = clip(b["blocked-uri"] ?? b.blockedURL ?? b.blockedUri);
  const documentUri = clip(b["document-uri"] ?? b.documentURL ?? b.documentUri);
  // 两种格式都必然带 directive + document-uri；缺了就不是违规报告。
  if (!directive && !documentUri) return null;

  const rawLine = b["line-number"] ?? b.lineNumber;
  return {
    directive,
    blockedUri,
    documentUri,
    disposition: clip(b.disposition),
    sample: clip(b["script-sample"] ?? b.sample),
    sourceFile: clip(b["source-file"] ?? b.sourceFile),
    lineNumber:
      typeof rawLine === "number" && Number.isFinite(rawLine) ? rawLine : undefined,
  };
}

/** 从任意上报体里取出违规列表（旧格式 1 条，Reporting API 最多 10 条）。 */
export function collectCspViolations(payload: unknown): CspViolation[] {
  if (!payload || typeof payload !== "object") return [];

  if (!Array.isArray(payload)) {
    const report = (payload as Record<string, unknown>)["csp-report"];
    const one = normalizeCspViolation(report);
    return one ? [one] : [];
  }

  const out: CspViolation[] = [];
  for (const entry of payload) {
    if (out.length >= CSP_MAX_VIOLATIONS) break;
    if (!entry || typeof entry !== "object") continue;
    const record = entry as { type?: unknown; body?: unknown };
    if (record.type !== "csp-violation") continue;
    const one = normalizeCspViolation(record.body);
    if (one) out.push(one);
  }
  return out;
}

/** 上报的 document-uri 是否属于本站（伪造项直接丢弃，避免污染事件表）。 */
export function isSameOriginDocument(
  uri: string | undefined,
  allowedOrigins: readonly string[],
): boolean {
  if (!uri) return false;
  try {
    return allowedOrigins.includes(new URL(uri).origin);
  } catch {
    return false;
  }
}
