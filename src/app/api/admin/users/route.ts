import { NextRequest } from "next/server";
import { prisma } from "@/lib/prisma";
import { requireAdmin } from "@/lib/admin-auth";
import { getClientIP } from "@/lib/rate-limit";
import { logSecurityEvent } from "@/lib/security-events";

export const dynamic = "force-dynamic";

/**
 * 批量读取上限。2026-12-02 的 XSS 载荷就是抓这个接口（?limit=100）再转发出去的
 * —— 一次调用就把整页用户表（含邮箱）打走。列表页只需要 20~50 行。
 */
const MAX_LIST_LIMIT = 50;
/**
 * 单次请求累计翻到的行数超过这个值就留痕（含深翻页与宽 limit）。
 *
 * ⚠️ 不能按「带 keyword 就免审计」豁免：`keyword=%` / `keyword=_` 是 LIKE
 * 通配符，会退化成整表扫描；攻击者抓的正是这个接口（2026-12-03 审查）。
 */
const BULK_READ_THRESHOLD = 20;

/** 邮箱脱敏：列表页不需要完整地址，要精确匹配请带 keyword 搜索。 */
function maskEmail(email: string): string {
  const at = email.indexOf("@");
  if (at <= 0) return "***";
  return `${email.slice(0, 1)}***${email.slice(at)}`;
}

/**
 * 转义 LIKE 通配符（PostgreSQL 默认转义符是反斜杠）。`keyword=%` 若不转义
 * 会退化成整表扫描，正是批量导出想要的（2026-12-03 审查）。
 */
function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, "\\$&");
}

export async function GET(req: NextRequest) {
  const { session, error } = await requireAdmin();
  if (error) return error;

  const { searchParams } = req.nextUrl;
  const keyword = searchParams.get("keyword");
  const level = searchParams.get("level");
  const banStatus = searchParams.get("banStatus");
  const page = Math.max(1, parseInt(searchParams.get("page") || "1", 10));
  const limit = Math.min(MAX_LIST_LIMIT, Math.max(1, parseInt(searchParams.get("limit") || "20", 10)));

  const rowsReached = (page - 1) * limit + limit;
  if (rowsReached > BULK_READ_THRESHOLD) {
    void logSecurityEvent({
      kind: "admin_bulk_users",
      severity: "warn",
      userId: session.user.id,
      ip: getClientIP(req),
      route: "/api/admin/users",
      detail: { limit, page, keyword: keyword ? keyword.slice(0, 50) : null },
    });
  }

  const where: Record<string, unknown> = {};
  if (keyword) {
    const isUidSearch = /^\d+$/.test(keyword);
    const like = escapeLike(keyword);
    where.OR = [
      { username: { contains: like, mode: "insensitive" } },
      { email: { contains: like, mode: "insensitive" } },
      ...(isUidSearch ? [{ uid: parseInt(keyword, 10) }] : []),
    ];
  }
  if (level) where.level = parseInt(level, 10);
  if (banStatus) where.banStatus = banStatus;
  if (searchParams.get("synthetic") === "1") where.isSynthetic = true;
  if (searchParams.get("synthetic") === "0") where.isSynthetic = false;

  const [users, total] = await Promise.all([
    prisma.user.findMany({
      where,
      select: {
        id: true, uid: true, username: true, email: true, avatar: true,
        level: true, karma: true, creditScore: true, noShowCount: true,
        followerCount: true, onlineStatus: true, banStatus: true,
        muteStatus: true, mutedUntil: true, warningCount: true,
        isSynthetic: true,
        role: true,
        createdAt: true,
        _count: { select: { articles: true, comments: true } },
      },
      orderBy: { createdAt: "desc" },
      skip: (page - 1) * limit,
      take: limit,
    }),
    prisma.user.count({ where }),
  ]);

  return Response.json({
    users: users.map((u) => ({
      ...u,
      // 列表一律脱敏。需要完整邮箱的场景走详情接口
      // （/api/admin/users/[id] 仍在语义上限定单账号），否则一次抓取就能把
      // 全表邮箱带走 —— 2026-12-02 载荷正是这么做的（2026-12-03 审查）。
      email: maskEmail(u.email),
      createdAt: u.createdAt.toISOString(),
    })),
    total, page, limit,
  });
}
