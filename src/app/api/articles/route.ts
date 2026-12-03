import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { checkUserCanPost } from "@/lib/check-mute";
import { prisma } from "@/lib/prisma";
import { grantExp } from "@/lib/exp";
import { pingSearchEngines } from "@/lib/sitemap-ping";
import { z } from "zod";
import { checkRateLimit, rateLimitKey, getClientIP, LIMIT_POST, LIMIT_LIST_READ } from "@/lib/rate-limit";
import { clampListLimit, clampListPage, paginationCapped, parseRequestedPage } from "@/lib/pagination-limits";
import { can } from "@/lib/permissions";
import { screenContent } from "@/lib/moderation";
import { visibleArticleWhere } from "@/lib/article-visibility";
import { syncTastingNoteForArticle } from "@/lib/tasting-note-sync";
import { sanitizeHtml } from "@/lib/sanitize";
import { screenMarkupRisk } from "@/lib/markup-risk-screen";
import { requiresNewAccountReview } from "@/lib/new-account-gate";

const articleSchema = z.object({
  type: z.enum(["article", "tasting", "discussion"]),
  title: z.string().min(1).max(200),
  content: z.string().min(1),
  summary: z.string().max(500).optional(),
  teaId: z.string().optional(),
  tastingScores: z.record(z.string(), z.number()).optional(),
  brewMethod: z.string().optional(),
  waterTemp: z.number().optional(),
  teaWeight: z.string().optional(),
  steepCount: z.number().optional(),
  tags: z.array(z.string()).default([]),
  visibility: z.enum(["public", "private"]).default("public"),
});

export async function GET(req: NextRequest) {
  const { searchParams } = new URL(req.url);
  const type = searchParams.get("type");

  const session = await auth();
  // 限速豁免与翻页不设上限都看这个（见 src/lib/permissions.ts）。
  const isAdmin = can(session?.user, "admin:access");

  // F0 反滥用：账号级限速（IP 级在 proxy 层，见 src/proxy.ts）。
  // 管理员不受限 —— 后台要一次拉全量。
  if (!isAdmin && session?.user?.id) {
    const ip = getClientIP(req);
    const { allowed, resetIn } = checkRateLimit(
      rateLimitKey(ip, `list:articles:${session.user.id}`),
      LIMIT_LIST_READ,
    );
    if (!allowed) {
      return NextResponse.json(
        { error: "请求过于频繁，请稍后再试" },
        { status: 429, headers: { "Retry-After": String(Math.ceil(resetIn / 1000)) } },
      );
    }
  }

  // F0 反滥用：翻页深度与单页条数封顶（管理员不受限 —— 后台要一次拉全量）。
  // 越界是「收敛」不是报错：公开 URL 应当降级而不是失败。
  const requestedPage = parseRequestedPage(searchParams.get("page"));
  const page = clampListPage(requestedPage, { isAdmin });
  const limit = clampListLimit(searchParams.get("limit"), { isAdmin });

  const where: Record<string, unknown> = { ...visibleArticleWhere(session?.user?.id) };
  if (type) where.type = type;

  const [articles, total] = await Promise.all([
    prisma.article.findMany({
      where,
      select: {
        id: true,
        type: true,
        title: true,
        summary: true,
        createdAt: true,
        replyCount: true,
        upvotes: true,
        downvotes: true,
        viewCount: true,
        isPinned: true,
        lastRepliedAt: true,
        author: { select: { id: true, username: true, avatar: true, level: true } },
        tea: { select: { id: true, name: true, brand: true, year: true } },
      },
      orderBy: { createdAt: "desc" },
      skip: (page - 1) * limit,
      take: limit,
    }),
    prisma.article.count({ where }),
  ]);

  return NextResponse.json({
    articles,
    total,
    page,
    limit,
    // 客户端请求的页被封顶时告知它「已经到底」，而不是假装还有更多。
    capped: paginationCapped(requestedPage, page),
  });
}

export async function POST(req: NextRequest) {
  const session = await auth();
  if (!session?.user) {
    return NextResponse.json({ error: "请先登录" }, { status: 401 });
  }

  const { canPost, reason } = await checkUserCanPost(session.user.id);
  if (!canPost) {
    return NextResponse.json({ error: reason }, { status: 403 });
  }

  // Rate limit: 10 posts per hour per IP
  const ip = getClientIP(req);
  const { allowed } = checkRateLimit(rateLimitKey(ip, `post:${session.user.id}`), LIMIT_POST);
  if (!allowed) {
    return NextResponse.json({ error: "发帖过于频繁，请稍后再试" }, { status: 429 });
  }

  const body = await req.json();
  const data = articleSchema.parse(body);

  // 写入即消毒（不只靠渲染层）：正文是用户可控 HTML，任何新读取位（RSS、搜索
  // 摘要、喂给 LLM）都可能跳过 sanitizeHtml。2026-12-02 的两条 XSS 载荷就是
  // 直接 POST 本接口落库的，渲染层正则漏掉「收尾引号贴 onerror」后在生产执行。
  const safeContent = sanitizeHtml(data.content);

  // 消毒之外还要**识别**：结构扫描命中事件处理器/脚本协议 → 强制送审 + 安全事件。
  // 内容审核看语义，这类载荷的正文读起来完全正常，LLM 一定会放行。
  const risk = screenMarkupRisk(`${data.title}\n${data.content}`, {
    userId: session.user.id,
    ip,
    route: "/api/articles",
  });

  // 新账号（Lv.0 且注册 <24h）首帖一律送审：事故账号注册 5 分钟就发了载荷。
  const newAuthor = await requiresNewAccountReview(session.user.id);

  // 内容审核:敏感词命中→拒绝;AI 放行→发布;可疑/故障→送审
  const mod = await screenContent(`${data.title} ${data.content}`);
  if (mod.decision === "reject") {
    return NextResponse.json({ error: "内容含违规信息,无法发布" }, { status: 400 });
  }
  const isPublish = mod.decision === "publish" && !risk.risky && !newAuthor;

  const article = await prisma.article.create({
    data: {
      ...data,
      content: safeContent,
      authorId: session.user.id,
      // F0 来源标注：人工发帖就是 human（见 /api/boards/[slug] 的同款注释 ——
      // 不标 origin，镜像流程会跳过这条帖子，它就进不了数据层）。
      origin: "human",
      status: isPublish ? "published" : "pending_review",
      // 内联字面量:满足 Prisma Json 字段的索引签名要求
      moderation: isPublish
        ? undefined
        : {
            decision: mod.decision,
            categories: mod.categories,
            confidence: mod.confidence,
            reason: mod.reason,
            source: mod.source,
            markupRisk: risk.risky ? risk.rules : undefined,
            newAccountHold: newAuthor || undefined,
          },
    },
  });

  // 待审帖不立即计经验/推搜索引擎;通过后由审核队列补发
  if (isPublish) {
    const expType = data.type === "tasting" ? "post_tasting" : "post_article";
    await grantExp(session.user.id, expType, article.id);
    pingSearchEngines();
    // 关联了茶品的帖子 = 该茶的一篇品鉴笔记，发布时同步建档
    await syncTastingNoteForArticle(article.id);
  }

  return NextResponse.json({ ...article, pendingReview: !isPublish }, { status: 201 });
}
