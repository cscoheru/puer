import { prisma } from "./prisma.ts";

/**
 * 新账号发帖闸门（2026-12-02 XSS 事故）。
 *
 * 事故里的账号注册 5 分钟后就发了第一发载荷。Level 0 且注册不足 24 小时的
 * 作者，内容一律先送审 —— 正常新用户的第一篇帖子晚几小时出现，代价远小于
 * 让首个载荷直接公开。
 *
 * 只依赖 `User.level` 与 `User.createdAt`，不引入新字段；审核队列复用现有的
 * `Article.status = "pending_review"`。
 */
export const NEW_ACCOUNT_REVIEW_WINDOW_MS = 24 * 60 * 60 * 1000;

export function shouldReviewNewAuthor(
  user: { level: number; createdAt: Date },
  now: number = Date.now(),
): boolean {
  return user.level === 0 && now - user.createdAt.getTime() < NEW_ACCOUNT_REVIEW_WINDOW_MS;
}

/**
 * 查库判定；用户不存在时按「需要审核」处理（失败即收紧）。
 *
 * 管理/编辑账号（role !== "user"）不受新账号闸门约束：站长的小号、运营号
 * 可能刚注册且 level=0，把它送审只会挡自己人（2026-12-03 审查）。
 */
export async function requiresNewAccountReview(
  userId: string,
  now: number = Date.now(),
): Promise<boolean> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { level: true, createdAt: true, role: true },
  });
  if (!user) return true;
  if (user.role !== "user") return false;
  return shouldReviewNewAuthor(user, now);
}
