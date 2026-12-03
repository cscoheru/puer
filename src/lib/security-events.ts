import { Prisma } from "../generated/prisma/client.js";
import { prisma } from "./prisma.ts";

/**
 * 安全事件写入（2026-12-02 存储型 XSS 事故后的可观测层）。
 *
 * 约定：
 * - 调用方一律 `void logSecurityEvent(...)`，不要 await —— 安全日志失败
 *   绝不能挡住发帖/登录等业务请求；
 * - 写失败只打 console.error（容器日志里能查到），不抛异常；
 * - `detail` 只放判定所需的短片段，调用方负责截断（建议 ≤300 字符）。
 */
export type SecurityEventKind =
  | "markup_risk"
  | "admin_edit_markup_risk"
  | "admin_create_markup_risk"
  | "admin_bulk_users"
  | "register_cluster"
  | "csp_report";

export interface SecurityEventInput {
  kind: SecurityEventKind;
  severity?: "info" | "warn" | "high";
  userId?: string | null;
  ip?: string | null;
  route?: string | null;
  detail?: Record<string, unknown>;
}

export async function logSecurityEvent(input: SecurityEventInput): Promise<void> {
  try {
    await prisma.securityEvent.create({
      data: {
        kind: input.kind,
        severity: input.severity ?? "warn",
        userId: input.userId ?? null,
        ip: input.ip ?? null,
        route: input.route ?? null,
        detail: (input.detail ?? undefined) as Prisma.InputJsonValue | undefined,
      },
    });
  } catch (err) {
    // 日志层自身故障不能影响业务；保留足够定位的信息即可，不打印正文。
    console.error("[security-event] write failed:", input.kind, err);
  }
}
