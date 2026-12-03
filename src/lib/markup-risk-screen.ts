import { assessMarkupRisk, type MarkupRisk } from "./markup-risk.ts";
import { logSecurityEvent, type SecurityEventKind } from "./security-events.ts";

/**
 * 写入侧的统一入口：扫描 + 记录安全事件。
 *
 * 调用方拿 `risk.risky` 决定是否强制送审；写事件是异步的（不 await），
 * 失败不影响请求。`sample` 截断 300 字符，只用于人工复查，不存全文。
 */
export function screenMarkupRisk(
  content: string,
  ctx: {
    userId?: string | null;
    ip?: string | null;
    route: string;
    kind?: Extract<
      SecurityEventKind,
      "markup_risk" | "admin_edit_markup_risk" | "admin_create_markup_risk"
    >;
  },
): MarkupRisk {
  const risk = assessMarkupRisk(content);
  if (risk.risky) {
    void logSecurityEvent({
      kind: ctx.kind ?? "markup_risk",
      severity: "high",
      userId: ctx.userId ?? null,
      ip: ctx.ip ?? null,
      route: ctx.route,
      detail: { rules: risk.rules, sample: content.slice(0, 300) },
    });
  }
  return risk;
}
