#!/usr/bin/env node

/**
 * security-scan.mjs — 每日安全巡检（2026-12-02 存储型 XSS 事故后的观测层）
 *
 * 事故复盘里最贵的一条不是「没防住」，而是「防不住的时候没人知道」：
 * 载荷在库里躺了几个小时，没有任何一处在看。这个脚本每天把「昨天有没有
 * 人试图写入载荷 / 批量注册 / 批量拉用户表」摊到一张报告里，有高危项就
 * 让 cron-task.sh 写 health-alerts.log。
 *
 * 检查项（窗口默认 24h，`--hours N` 可改）：
 *  1. security_events 汇总：写入侧结构扫描、CSP 违规、注册簇、后台批量读取。
 *  2. 同 IP 注册簇：一个出口 IP 一天开了几个号（事故里是 2 个）。
 *  3. 新号速发：注册 24h 内就发布、且注册到发帖 <10 分钟的帖子。
 *  4. 正文残留载荷特征：onerror= / javascript: / <script 出现在最近写入的
 *     帖子与评论里（写入侧消毒后这里应该恒为 0；非 0 说明有别的写入路径
 *     绕过了 sanitizeHtml）。另单列纯文本标记 `/api/admin/`（事故第二步的
 *     外带证据，它不是 markup，tag 扫描器判不出来）。
 *
 * 输出：stdout 人类可读报告 + 末尾 SECURITY_SCAN_RESULT=ok|alert。
 * 退出码：0 = 无高危项；1 = 有高危项（cron 据此告警）。
 *
 * Run:
 *   node --import tsx scripts/security-scan.mjs [--hours 24]
 */

import { PrismaClient } from "../src/generated/prisma/client.js";
import { assessMarkupRisk } from "../src/lib/markup-risk.ts";

const prisma = new PrismaClient();

const HOURS = (() => {
  const i = process.argv.indexOf("--hours");
  const n = i >= 0 ? parseInt(process.argv[i + 1], 10) : 24;
  return Number.isInteger(n) && n > 0 ? n : 24;
})();

/** `--legacy`：全量扫描历史内容（dry-run，只报告不修改）。周任务用。 */
const LEGACY = process.argv.includes("--legacy");

const since = new Date(Date.now() - HOURS * 60 * 60 * 1000);

/** markup 特征：ILIKE 粗筛后必须再用 assessMarkupRisk 精确判定。 */
const MARKUP_PATTERNS = ["onerror=", "onload=", "javascript:", "<script"];

/**
 * 纯文本外带标记（2026-12-02 事故第二步：把 `/api/admin/users` 的响应
 * 写回公开帖子）。它不是 markup，assessMarkupRisk 只会扫标签内部，永远判
 * 不出来 —— 但出现在正文里就值得人工看一眼（2026-12-03 复核）。
 */
const TEXT_PATTERNS = ["/api/admin/"];

function line(...parts) {
  console.log(...parts);
}

function fmt(date) {
  return date instanceof Date ? date.toISOString().replace("T", " ").slice(0, 19) : String(date);
}

async function tableExists(name) {
  // ⚠️ 必须 `::text`：`to_regclass()` 返回 regclass，Prisma 的 $queryRaw 反序列化
  // 不了这个类型（P2010 "Failed to deserialize column of type 'regclass'"），
  // 整次巡检会在第一步就退出 —— 而单测/本地 tsc 都发现不了（2026-12-03 生产实测）。
  const rows = await prisma.$queryRawUnsafe(
    `SELECT to_regclass($1::text)::text AS reg`,
    `public.${name}`,
  );
  return Boolean(rows[0]?.reg);
}

async function reportEvents() {
  line(`\n## 1. security_events（近 ${HOURS}h）`);
  if (!(await tableExists("security_events"))) {
    // 表不存在 = 观测层根本没上线。必须报警，不能像以前那样安静返回 0
    // （2026-12-03 审查：迁移漏跑时巡检会显示全绿）。
    line("  ! security_events 表不存在（迁移未应用？）—— 按高危处理");
    return { high: 0, missing: true };
  }
  const rows = await prisma.$queryRawUnsafe(
    `SELECT kind, severity, count(*)::int AS n
       FROM security_events
      WHERE "createdAt" >= $1
      GROUP BY kind, severity
      ORDER BY n DESC`,
    since,
  );
  if (rows.length === 0) {
    line("  无记录");
    return { high: 0, missing: false };
  }
  for (const r of rows) line(`  ${r.kind}/${r.severity}: ${r.n}`);

  // 高危事件逐条列出关键上下文（IP / 路由 / 用户），最多 20 条。
  // csp_report 匿名可伪造且一律 warn，不参与告警（只做观测）。
  const high = await prisma.$queryRawUnsafe(
    `SELECT "createdAt", kind, ip, route, "userId", detail
       FROM security_events
      WHERE "createdAt" >= $1 AND severity = 'high' AND kind <> 'csp_report'
      ORDER BY "createdAt" DESC
      LIMIT 20`,
    since,
  );
  for (const e of high) {
    line(`  ! ${fmt(e.createdAt)} ${e.kind} ip=${e.ip ?? "-"} route=${e.route ?? "-"} user=${e.userId ?? "-"}`);
    line(`    ${JSON.stringify(e.detail).slice(0, 500)}`);
  }
  return { high: high.length, missing: false };
}

/**
 * csp_report 是匿名可伪造的噪声，只保留 30 天，防止无界增长
 * （2026-12-03 审查）。清理失败不影响巡检结果。
 */
async function pruneCspReports() {
  if (!(await tableExists("security_events"))) return;
  try {
    const deleted = await prisma.$executeRawUnsafe(
      `DELETE FROM security_events
        WHERE kind = 'csp_report' AND "createdAt" < now() - interval '30 days'`,
    );
    if (deleted > 0) line(`\n[retention] 清理 30 天前的 csp_report：${deleted} 条`);
  } catch (err) {
    line(`\n[retention] csp_report 清理失败（非致命）：${err.message}`);
  }
}

async function reportRegisterClusters() {
  line(`\n## 2. 同 IP 注册簇（近 ${HOURS}h）`);
  const rows = await prisma.$queryRawUnsafe(
    `SELECT "registrationIp" AS ip, count(*)::int AS n, min("createdAt") AS first, max("createdAt") AS last
       FROM users
      WHERE "createdAt" >= $1 AND "registrationIp" IS NOT NULL
      GROUP BY "registrationIp"
     HAVING count(*) >= 2
      ORDER BY n DESC
      LIMIT 20`,
    since,
  );
  if (rows.length === 0) {
    line("  无（没有同一 IP 开多号）");
    return 0;
  }
  for (const r of rows) line(`  ! ${r.ip}: ${r.n} 个 (${fmt(r.first)} → ${fmt(r.last)})`);
  return rows.length;
}

async function reportFastFirstPosts() {
  line(`\n## 3. 新号速发（注册 <24h 且 10 分钟内发布）`);
  const rows = await prisma.$queryRawUnsafe(
    `SELECT u.uid, u.username, u.id AS "userId", a.id AS "articleId", a.title, a.status,
            u."createdAt" AS "userCreatedAt", a."createdAt" AS "articleCreatedAt"
       FROM users u
       JOIN articles a ON a."authorId" = u.id
      WHERE u."createdAt" >= $1
        AND a."createdAt" - u."createdAt" < interval '10 minutes'
      ORDER BY a."createdAt" DESC
      LIMIT 30`,
    since,
  );
  if (rows.length === 0) {
    line("  无");
    return 0;
  }
  for (const r of rows) {
    line(`  ! uid=${r.uid} ${r.username} 发帖 ${fmt(r.articleCreatedAt)}（注册 ${fmt(r.userCreatedAt)}）status=${r.status}`);
    line(`    ${String(r.title).slice(0, 120)} [${r.articleId}]`);
  }
  return rows.length;
}

/**
 * 取窗口内标题/正文匹配的帖子与评论（含编辑过的行）。
 *
 * 只看**公开可见**的内容（status=published）。archived / rejected / draft /
 * pending_review 是已经处置或尚未发布的行 —— 站长「下线两帖、保留数据」之后
 * 它们不该每天再触发一次告警（2026-12-03：那两篇 archived 攻击帖会让巡检
 * 天天变红，真出新攻击时反而没人看）。隔离内容的命中数由
 * `reportContainedPayloads()` 单独列一行，不丢可见性。
 */
async function queryWindow(like) {
  const [articles, comments] = await Promise.all([
    prisma.$queryRawUnsafe(
      `SELECT id, title, content, "createdAt" FROM articles
        WHERE GREATEST("createdAt", "updatedAt") >= $1
          AND status = 'published'
          AND (content ILIKE $2 OR title ILIKE $2)
        ORDER BY GREATEST("createdAt", "updatedAt") DESC LIMIT 50`,
      since,
      like,
    ),
    prisma.$queryRawUnsafe(
      `SELECT id, "articleId", content, "createdAt" FROM comments
        WHERE GREATEST("createdAt", "updatedAt") >= $1
          AND status = 'published'
          AND content ILIKE $2
        ORDER BY GREATEST("createdAt", "updatedAt") DESC LIMIT 50`,
      since,
      like,
    ),
  ]);
  return { articles, comments };
}

/**
 * 非公开（已下线/未发布）内容里的载荷命中数：只计数，不告警。
 * 数字仍要露出来 —— 静默丢掉等于「不知道库里还有多少旧载荷」。
 */
async function reportContainedPayloads() {
  const seen = new Set();
  for (const pattern of [...MARKUP_PATTERNS, ...TEXT_PATTERNS]) {
    const like = `%${pattern}%`;
    const [articles, comments] = await Promise.all([
      prisma.$queryRawUnsafe(
        `SELECT id, title, content FROM articles
          WHERE GREATEST("createdAt", "updatedAt") >= $1
            AND status <> 'published'
            AND (content ILIKE $2 OR title ILIKE $2)
          LIMIT 200`,
        since,
        like,
      ),
      prisma.$queryRawUnsafe(
        `SELECT id, content FROM comments
          WHERE GREATEST("createdAt", "updatedAt") >= $1
            AND status <> 'published'
            AND content ILIKE $2
          LIMIT 200`,
        since,
        like,
      ),
    ]);
    for (const a of articles) {
      if (assessMarkupRisk(`${a.title}\n${a.content}`).risky) seen.add(`a:${a.id}`);
    }
    for (const c of comments) {
      if (assessMarkupRisk(c.content).risky) seen.add(`c:${c.id}`);
    }
  }
  if (seen.size > 0) {
    line(`  （已隔离的非公开内容另有 ${seen.size} 条命中，不计入告警）`);
  }
  return seen.size;
}

async function reportResidualPayloads() {
  line(`\n## 4. 新写入内容里的载荷特征（近 ${HOURS}h，含编辑）`);
  let hits = 0;
  const seen = new Set();

  const report = (pattern, matchedArticles, matchedComments, note = "") => {
    const freshArticles = matchedArticles.filter((a) => !seen.has(`a:${a.id}`));
    const freshComments = matchedComments.filter((c) => !seen.has(`c:${c.id}`));
    if (freshArticles.length === 0 && freshComments.length === 0) return;
    for (const a of freshArticles) seen.add(`a:${a.id}`);
    for (const c of freshComments) seen.add(`c:${c.id}`);
    hits += freshArticles.length + freshComments.length;
    line(`  ! 特征 "${pattern}"${note}: 帖子 ${freshArticles.length} / 评论 ${freshComments.length}`);
    for (const a of freshArticles) line(`    article ${a.id} ${fmt(a.createdAt)} ${String(a.title).slice(0, 80)}`);
    for (const c of freshComments) line(`    comment ${c.id} article=${c.articleId ?? "-"} ${fmt(c.createdAt)}`);
  };

  // markup 特征：ILIKE 只是粗筛，命中后仍用线上同一份 assessMarkupRisk 复判。
  // 用 GREATEST(createdAt, updatedAt)：只按创建时间会漏掉「先发干净帖、再编辑
  // 成载荷」——编辑是标准绕过路径（2026-12-03 审查）。
  for (const pattern of MARKUP_PATTERNS) {
    const { articles, comments } = await queryWindow(`%${pattern}%`);
    report(
      pattern,
      articles.filter((a) => assessMarkupRisk(`${a.title}\n${a.content}`).risky),
      comments.filter((c) => assessMarkupRisk(c.content).risky),
    );
  }

  // 纯文本外带标记：assessMarkupRisk 只扫标签内部，这类命中会全被丢掉；
  // 但它们是事故「把数据写回帖子」这一步的直接证据，必须露出来。
  for (const pattern of TEXT_PATTERNS) {
    const { articles, comments } = await queryWindow(`%${pattern}%`);
    report(pattern, articles, comments, "（纯文本标记，需人工复核）");
  }

  // 非公开内容单独计数（不告警、不静默）。
  await reportContainedPayloads();

  if (hits === 0) line("  无（写入侧消毒生效）");
  return hits;
}

/**
 * 历史内容 dry-run 扫描（`--legacy`）。
 *
 * 2026-12-02 事故之前落库的正文没人消毒过；渲染层与写入端现在都过了闸，
 * 但库里可能还有旧载荷（例如 2025 年导入的古道茶人帖子）。这里只读不写：
 * 用 SQL 的宽松正则在库里粗筛（省得把全表读进内存），再用与线上同一份
 * `assessMarkupRisk()` 精确判定，命中就列出来，处置由人决定。
 */
async function reportLegacyMarkup() {
  line(`\n## 5. 历史内容 markup 扫描（--legacy，只读）`);
  const coarse = `(content ~* '(on[a-z]+[[:space:]]*=|javascript:|<script)')`;
  let riskyArticles = 0;
  let riskyComments = 0;
  // 已下线/未发布的历史内容单独计数：它们是「保留的数据」，不是待处置项，
  // 不参与历史扫描的告警（否则 archived 攻击帖每周都会出现一次）。
  let contained = 0;

  let articleCursor = "";
  for (;;) {
    const rows = await prisma.$queryRawUnsafe(
      `SELECT id, title, content, status FROM articles
        WHERE ${coarse} AND id > $1
        ORDER BY id LIMIT 500`,
      articleCursor,
    );
    if (rows.length === 0) break;
    for (const r of rows) {
      const risk = assessMarkupRisk(`${r.title}\n${r.content}`);
      if (!risk.risky) continue;
      if (r.status !== "published") {
        contained++;
        continue;
      }
      riskyArticles++;
      if (riskyArticles <= 50) line(`  ! article ${r.id} ${risk.rules.join(",")} ${String(r.title).slice(0, 80)}`);
    }
    articleCursor = rows[rows.length - 1].id;
  }

  let commentCursor = "";
  for (;;) {
    const rows = await prisma.$queryRawUnsafe(
      `SELECT id, "articleId", content, status FROM comments
        WHERE ${coarse} AND id > $1
        ORDER BY id LIMIT 500`,
      commentCursor,
    );
    if (rows.length === 0) break;
    for (const r of rows) {
      const risk = assessMarkupRisk(r.content);
      if (!risk.risky) continue;
      if (r.status !== "published") {
        contained++;
        continue;
      }
      riskyComments++;
      if (riskyComments <= 50) line(`  ! comment ${r.id} article=${r.articleId ?? "-"} ${risk.rules.join(",")}`);
    }
    commentCursor = rows[rows.length - 1].id;
  }

  line(`  命中：帖子 ${riskyArticles} / 评论 ${riskyComments}（只报告，不修改）`);
  if (contained > 0) line(`  已隔离的非公开内容另有 ${contained} 条命中（不计入告警）`);
  return riskyArticles + riskyComments;
}

async function main() {
  line(`security-scan ${new Date().toISOString()} window=${HOURS}h legacy=${LEGACY}`);
  await pruneCspReports();
  const counts = {
    events: await reportEvents(),
    clusters: await reportRegisterClusters(),
    fastPosts: await reportFastFirstPosts(),
    payloads: await reportResidualPayloads(),
    legacy: LEGACY ? await reportLegacyMarkup() : 0,
  };

  // 每一项都要参与告警：此前 clusters/fastPosts/legacy 只打印不告警，
  // 「同一 IP 开多个号、注册 5 分钟就发帖」的事故形态在报告里但没人被叫醒
  // （2026-12-03 审查）。
  const alert =
    counts.events.missing ||
    counts.events.high > 0 ||
    counts.clusters > 0 ||
    counts.fastPosts > 0 ||
    counts.payloads > 0 ||
    counts.legacy > 0;
  line(`\nSECURITY_SCAN_RESULT=${alert ? "alert" : "ok"}`);
  line(
    `counts events=${counts.events.missing ? "missing" : counts.events.high}` +
      ` clusters=${counts.clusters} fastPosts=${counts.fastPosts}` +
      ` payloads=${counts.payloads}${LEGACY ? ` legacy=${counts.legacy}` : ""}`,
  );
  return alert ? 1 : 0;
}

main()
  .then(async (code) => {
    await prisma.$disconnect();
    process.exit(code);
  })
  .catch(async (err) => {
    await prisma.$disconnect().catch(() => {});
    console.error("security-scan failed:", err);
    process.exit(2);
  });
