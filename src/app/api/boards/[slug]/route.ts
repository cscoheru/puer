import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { screenContent } from "@/lib/moderation";
import { visibleArticleWhere } from "@/lib/article-visibility";
import { syncTastingNoteForArticle } from "@/lib/tasting-note-sync";
import { sanitizeHtml } from "@/lib/sanitize";
import { getClientIP } from "@/lib/rate-limit";
import { screenMarkupRisk } from "@/lib/markup-risk-screen";
import { requiresNewAccountReview } from "@/lib/new-account-gate";
import type { Prisma } from "@/generated/prisma/client";

export async function GET(req: NextRequest, { params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const { searchParams } = new URL(req.url);
  const page = Math.max(1, parseInt(searchParams.get("page") || "1"));
  const sort = searchParams.get("sort") || "latest"; // latest | essence
  const limit = 20;

  const board = await prisma.board.findUnique({ where: { slug } });
  if (!board) {
    return NextResponse.json({ error: "版块不存在" }, { status: 404 });
  }

  const session = await auth();
  const where: Prisma.ArticleWhereInput = {
    boardId: board.id,
    ...visibleArticleWhere(session?.user?.id),
  };
  const orderBy: Record<string, string>[] = [{ isPinned: "desc" }];

  if (sort === "essence") {
    where["isEssence"] = true as const;
  }
  orderBy.push({ lastRepliedAt: "desc" }, { createdAt: "desc" });

  const [threads, total] = await Promise.all([
    prisma.article.findMany({
      where,
      orderBy,
      skip: (page - 1) * limit,
      take: limit,
      select: {
        id: true,
        title: true,
        type: true,
        isPinned: true,
        isEssence: true,
        replyCount: true,
        viewCount: true,
        lastRepliedAt: true,
        createdAt: true,
        author: { select: { id: true, username: true, avatar: true, level: true } },
        _count: { select: { likes: true } },
      },
    }),
    prisma.article.count({ where }),
  ]);

  return NextResponse.json({ board, threads, total, page, limit });
}

export async function POST(req: NextRequest, { params }: { params: Promise<{ slug: string }> }) {
  const session = await auth();
  if (!session?.user) {
    return NextResponse.json({ error: "请先登录后发帖" }, { status: 401 });
  }

  const { slug } = await params;
  const board = await prisma.board.findUnique({ where: { slug } });
  if (!board) {
    return NextResponse.json({ error: "版块不存在" }, { status: 404 });
  }

  const { title, content, flair, videoUrl, teaId, images, visibility } = await req.json();
  if (!title || !title.trim()) {
    return NextResponse.json({ error: "请输入标题" }, { status: 400 });
  }
  if ((!content || !content.trim()) && !videoUrl) {
    return NextResponse.json({ error: "请输入内容" }, { status: 400 });
  }

  // Karma threshold check
  const user = await prisma.user.findUnique({
    where: { id: session.user.id },
    select: { karma: true },
  });
  if (!user) {
    return NextResponse.json({ error: "用户不存在" }, { status: 404 });
  }
  if (user.karma < board.minKarma) {
    return NextResponse.json(
      { error: `需要 ${board.minKarma} 社区声望才能在此版块发帖，当前 ${user.karma}` },
      { status: 403 },
    );
  }

  // 内容审核:敏感词命中→拒绝;AI 放行→发布;可疑/故障→送审
  const mod = await screenContent(`${title} ${content || ""}`);
  if (mod.decision === "reject") {
    return NextResponse.json({ error: "内容含违规信息,无法发布" }, { status: 400 });
  }

  // 结构扫描（事件处理器/脚本协议）+ 新账号首帖送审，口径与 /api/articles 一致。
  const risk = screenMarkupRisk(`${title}\n${content || ""}`, {
    userId: session.user.id,
    ip: getClientIP(req),
    route: `/api/boards/${slug}`,
  });
  const newAuthor = await requiresNewAccountReview(session.user.id);

  const isPublish = mod.decision === "publish" && !risk.risky && !newAuthor;

  const now = new Date();
  const article = await prisma.article.create({
    data: {
      type: "discussion",
      title: title.trim().slice(0, 200),
      content: sanitizeHtml((content || "").trim()),
      videoUrl: videoUrl || null,
      images: images || [],
      flair: flair || null,
      teaId: teaId || null,
      boardId: board.id,
      authorId: session.user.id,
      // F0 来源标注：**人工发帖就是 human**。
      // 不写这一行 → origin 为 NULL → `isHumanOrigin(null)` 为 false →
      // 镜像成品鉴笔记的流程直接跳过 → 这条跟进帖**永远进不了数据层**
      // （2026-10-24 站长实测：茶品页底部看得见帖子，站长线里没有）。
      origin: "human",
      status: isPublish ? "published" : "pending_review",
      visibility: visibility === "private" ? "private" : "public",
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
      lastRepliedAt: now,
      createdAt: now,
      updatedAt: now,
    },
  });

  // 仅已发布帖计入版块计数;待审帖通过后由审核队列补发
  if (isPublish) {
    await prisma.board.update({
      where: { id: board.id },
      data: {
        threadCount: { increment: 1 },
        postCount: { increment: 1 },
        lastPostedAt: now,
      },
    });
    // 跟进帖 = 一篇独立的品鉴笔记（只是关联了具体茶品）→ 发布时同步建笔记。
    // 送审的帖在这里**不建**，等审核通过由 /api/admin/reviews 补建。
    await syncTastingNoteForArticle(article.id);
  }

  return NextResponse.json({ ...article, pendingReview: !isPublish }, { status: 201 });
}
