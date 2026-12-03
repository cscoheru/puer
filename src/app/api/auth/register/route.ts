import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import bcrypt from "bcryptjs";
import { z } from "zod";
import { checkRateLimit, rateLimitKey, getClientIP, LIMIT_REGISTER } from "@/lib/rate-limit";
import { verifyTurnstile } from "@/lib/verify-turnstile";
import { logSecurityEvent } from "@/lib/security-events";
// 密码规则只有一份（注册与自助重置共用）—— src/lib/password-policy.ts
import { passwordSchema } from "@/lib/password-policy";

/** 同一 IP 24h 内的注册数上限。3 个/小时太松：攻击者能批量囤号，正常用户不会。 */
const REGISTRATIONS_PER_IP_PER_DAY = 3;
const REGISTRATION_CLUSTER_WINDOW_MS = 24 * 60 * 60 * 1000;

const registerSchema = z.object({
  username: z
    .string()
    .min(2, "用户名至少2个字符")
    .max(50, "用户名最多50个字符")
    .regex(/^[a-zA-Z0-9_一-鿿]+$/, "用户名只能包含字母、数字、下划线和中文"),
  nickname: z
    .string()
    .min(1, "昵称不能为空")
    .max(50, "昵称最多50个字符")
    .optional()
    .default(""),
  password: passwordSchema,
  hp: z.string().optional(), // honeypot — should be empty
  turnstileToken: z.string().optional(),
});

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();

    // Rate limit: 3 registrations per hour per IP
    const ip = getClientIP(req);
    const { allowed } = checkRateLimit(rateLimitKey(ip, "register"), LIMIT_REGISTER);
    if (!allowed) {
      return NextResponse.json({ error: "注册过于频繁，请稍后再试" }, { status: 429 });
    }
    const data = registerSchema.parse(body);

    // Honeypot check — if hidden field is filled, reject silently
    if (data.hp) {
      return NextResponse.json({ error: "注册失败" }, { status: 400 });
    }

    // Turnstile：密钥配了就强制校验（缺 token 直接拒）；未配密钥时保持
    // verifyTurnstile 的向后兼容行为（本地开发）。
    if (process.env.TURNSTILE_SECRET_KEY) {
      if (!data.turnstileToken) {
        return NextResponse.json({ error: "请先完成人机验证" }, { status: 400 });
      }
      if (!(await verifyTurnstile(data.turnstileToken))) {
        return NextResponse.json({ error: "验证码验证失败，请刷新后重试" }, { status: 400 });
      }
    }

    // 同 IP 注册簇检测（2026-12-02 事故：攻击者一个 IP 连开两个号，5 分钟内发载荷）。
    // ≥2 个 → 记事件（供人工看）；≥3 个/24h → 直接拒绝（正常用户不会一天开三个号）。
    const since = new Date(Date.now() - REGISTRATION_CLUSTER_WINDOW_MS);
    const recentFromIp = await prisma.user.count({
      where: { registrationIp: ip, createdAt: { gte: since } },
    });
    if (recentFromIp >= REGISTRATIONS_PER_IP_PER_DAY) {
      void logSecurityEvent({
        kind: "register_cluster",
        severity: "high",
        ip,
        route: "/api/auth/register",
        detail: { recentFromIp, windowHours: 24, action: "rejected" },
      });
      return NextResponse.json(
        { error: "同一网络注册过于频繁，请稍后再试" },
        { status: 429 },
      );
    }
    if (recentFromIp >= 1) {
      void logSecurityEvent({
        kind: "register_cluster",
        severity: "warn",
        ip,
        route: "/api/auth/register",
        detail: { recentFromIp, windowHours: 24, username: data.username },
      });
    }

    // Check username uniqueness
    const existing = await prisma.user.findUnique({
      where: { username: data.username },
    });
    if (existing) {
      return NextResponse.json({ error: "用户名已被占用" }, { status: 400 });
    }

    const passwordHash = await bcrypt.hash(data.password, 12);

    const user = await prisma.$transaction(async (tx) => {
      const maxResult = await tx.user.aggregate({ _max: { uid: true } });
      const nextUid = Math.max((maxResult._max.uid ?? 1000) + 1, 1001);
      if (nextUid > 9999) throw new Error("UID range exhausted");

      return tx.user.create({
        data: {
          uid: nextUid,
          username: data.username,
          nickname: data.nickname || data.username,
          email: `uid${nextUid}@puer.local`,
          passwordHash,
          registrationIp: ip,
          level: 0,
          exp: 0,
        },
      });
    });

    return NextResponse.json({
      id: user.id,
      uid: user.uid,
      username: user.username,
      nickname: user.nickname,
    });
  } catch (err) {
    if (err instanceof z.ZodError) {
      return NextResponse.json({ error: err.issues[0].message }, { status: 400 });
    }
    return NextResponse.json({ error: "注册失败" }, { status: 500 });
  }
}
