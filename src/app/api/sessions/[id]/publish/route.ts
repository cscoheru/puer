import { NextRequest } from "next/server";
import { prisma } from "@/lib/prisma";
import { auth } from "@/lib/auth";
import { screenContent } from "@/lib/moderation";
import { sanitizeHtml } from "@/lib/sanitize";
import { getClientIP } from "@/lib/rate-limit";
import { screenMarkupRisk } from "@/lib/markup-risk-screen";
import { requiresNewAccountReview } from "@/lib/new-account-gate";

export const dynamic = "force-dynamic";

/** Publish ended session as forum article */
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const sessionUser = await auth();
  if (!sessionUser?.user) {
    return Response.json({ error: "未登录" }, { status: 401 });
  }

  const session = await prisma.teaSession.findUnique({
    where: { id },
    select: { hostId: true, status: true, title: true, description: true, images: true,
      teaName: true, brewMethod: true, waterTemp: true, teaWeight: true, scheduledAt: true,
      duration: true, startedAt: true, endedAt: true, publishedArticleId: true },
  });
  if (!session) return Response.json({ error: "茶席不存在" }, { status: 404 });
  if (session.hostId !== sessionUser.user.id)
    return Response.json({ error: "只有室主可以发布" }, { status: 403 });
  if (session.status !== "ended")
    return Response.json({ error: "只有已结束的茶席可以发布" }, { status: 400 });
  if (session.publishedArticleId)
    return Response.json({ error: "已发布到论坛" }, { status: 400 });

  // Build article content
  const timeStr = session.scheduledAt
    ? new Date(session.scheduledAt).toLocaleString("zh-CN")
    : "";
  const durationStr = session.duration ? `${session.duration}分钟` : "";
  const brewInfo = [session.teaName, session.brewMethod, session.waterTemp ? `${session.waterTemp}°C` : "", session.teaWeight].filter(Boolean).join(" · ");

  const content = sanitizeHtml([
    `## 茶会信息`,
    ``,
    `**茶品：** ${session.teaName}`,
    `**时间：** ${timeStr}`,
    durationStr ? `**时长：** ${durationStr}` : "",
    brewInfo ? `**冲泡：** ${brewInfo}` : "",
    ``,
    session.description || "",
    ``,
    `---`,
    `[查看茶会详情](/sessions/${id})`,
  ].filter(Boolean).join("\n"));

  // 内容审核:敏感词命中→拒绝;AI 放行→发布;可疑/故障→送审
  const mod = await screenContent(`${session.title} ${session.description || ""}`);
  if (mod.decision === "reject") {
    return Response.json({ error: "内容含违规信息,无法发布" }, { status: 400 });
  }
  // 茶会描述也是用户可写内容：结构扫描命中 → 送审，与普通发帖同口径。
  // 扫原始标题/描述；composed `content` 已消毒，扫它看不到载荷。
  const risk = screenMarkupRisk(`${session.title}\n${session.description ?? ""}`, {
    userId: sessionUser.user.id,
    ip: getClientIP(req),
    route: `/api/sessions/${id}/publish`,
  });
  // 新账号闸门：与主帖/评论同一口径，注册当天的账号发布也先送审。
  const newAuthor = await requiresNewAccountReview(sessionUser.user.id);
  const isPublish = mod.decision === "publish" && !risk.risky && !newAuthor;

  // R33：论坛首页/版块页/论坛搜索全都只收「有版块」的帖子
  // （`forum-feed-server.ts` 的 `boardId: { not: null }`）。这里原来不写
  // boardId，于是「发布到论坛」的云喝茶帖发布成功、个人主页看得见，论坛首页
  // 永远不出现 —— 静默孤儿帖。茶会帖归「茶水人生」（茶人茶事、以茶会友）；
  // 该版被改名或删除时退到排序最前的版块，宁可归错也绝不产出无版块的帖子。
  const board =
    (await prisma.board.findUnique({ where: { slug: "water" }, select: { id: true } })) ??
    (await prisma.board.findFirst({ orderBy: { sortOrder: "asc" }, select: { id: true } }));
  if (!board) {
    return Response.json({ error: "站点还没有任何版块，无法发布到论坛" }, { status: 409 });
  }

  const article = await prisma.article.create({
    data: {
      type: "tasting",
      title: `🍵 云喝茶: ${session.title}`,
      content,
      summary: `${session.teaName} · ${timeStr}`,
      status: isPublish ? "published" : "pending_review",
      boardId: board.id,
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
      images: session.images || [],
      authorId: sessionUser.user.id,
      // F0 来源标注：人工发布的茶会帖就是 human。
      origin: "human",
    },
  });

  // Link back
  await prisma.teaSession.update({
    where: { id },
    data: { publishedArticleId: article.id },
  });

  return Response.json(article, { status: 201 });
}
