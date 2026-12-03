#!/usr/bin/env node
/**
 * 剥离历史文章里的 BBS 内联事件属性（2026-12-03）。
 *
 * 背景：2025 年从老论坛导入的帖子带着 `onload="attachimg(this,'load')"` /
 * `onmouseout="attachimginfo(...)"` / `onclick="zoom(...)"` 这类属性。这些函数
 * 在现站根本不存在（旧 BBS 的 JS），属性是死代码，但它们是 CSP 会持续上报的
 * 内联 handler，写入侧的新闸门（markup-risk）也会在下次编辑时把它们判成载荷。
 * 巡检因此每天报「旧文里有载体特征」—— 告警疲劳会掩盖真事件。
 *
 * 用法（在服务器 /opt/puer-hub 下，DATABASE_URL 由 cron-task 同款方式解析）：
 *
 *   node --import tsx scripts/fix-legacy-inline-handlers.mjs <articleId> [moreIds...]           # dry-run
 *   node --import tsx scripts/fix-legacy-inline-handlers.mjs --apply <articleId> [moreIds...]   # 写库
 *
 * 只改正文里的**属性**，不动标签结构与文字；不改 updatedAt（避免前台显示
 * 「已编辑」）。写库前把原文存到 backups/legacy-inline-handlers/。
 */

import fs from "node:fs";
import path from "node:path";
import pg from "pg";

const APPLY = process.argv.includes("--apply");
const IDS = process.argv.slice(2).filter((a) => !a.startsWith("--"));

/**
 * 显式白名单而不是 `on[a-z]+`：这四类是导入内容里实际出现的死代码。
 * 用宽松正则会把「only=」「onion=」这类普通属性名一起削掉。
 */
const HANDLER_ATTR_RE = /\s+(onclick|onload|onmouseout|onmouseover)="[^"]*"/gi;
const TARGET_NAMES = new Set(["onclick", "onload", "onmouseout", "onmouseover"]);

/** 剥完之后再做一次体检用的宽松匹配（只报告，不在这里删）。 */
const ANY_HANDLER_RE = /\s(on[a-z]+)\s*=\s*["']/gi;

function stripHandlers(html) {
  const removed = [];
  HANDLER_ATTR_RE.lastIndex = 0;
  const out = html.replace(HANDLER_ATTR_RE, (_m, name) => {
    removed.push(name.toLowerCase());
    return "";
  });
  return { out, removed };
}

function remainingHandlers(html) {
  const names = new Set();
  ANY_HANDLER_RE.lastIndex = 0;
  let m;
  while ((m = ANY_HANDLER_RE.exec(html))) names.add(m[1].toLowerCase());
  return [...names];
}

function backupDir() {
  return path.resolve(process.env.BACKUP_DIR || "backups/legacy-inline-handlers");
}

async function main() {
  if (IDS.length === 0) {
    console.error("usage: fix-legacy-inline-handlers.mjs [--apply] <articleId> [moreIds...]");
    process.exit(64);
  }
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error("missing DATABASE_URL（用 scripts/cron-task.sh 的解析方式导出）");
    process.exit(64);
  }

  const client = new pg.Client({ connectionString: url });
  await client.connect();
  let failures = 0;
  try {
    for (const id of IDS) {
      const { rows } = await client.query(
        `SELECT id, title, status, content FROM articles WHERE id = $1`,
        [id],
      );
      if (rows.length === 0) {
        console.error(`[skip] ${id} 不存在`);
        failures++;
        continue;
      }
      const row = rows[0];
      const { out, removed } = stripHandlers(row.content ?? "");
      const left = remainingHandlers(out);
      const label = `article ${row.id} (${row.status}) ${String(row.title).slice(0, 60)}`;
      console.log(`\n${label}`);
      console.log(`  内联 handler: ${removed.length} 个 [${[...new Set(removed)].join(", ")}]`);
      console.log(`  正文长度: ${row.content.length} -> ${out.length}`);
      if (left.length > 0) console.log(`  ! 仍有其它事件属性（未删除，需人工确认）: ${left.join(", ")}`);

      if (removed.length === 0) {
        console.log("  无需修改");
        continue;
      }
      if (!APPLY) {
        console.log("  [dry-run] 未写库；加 --apply 执行");
        continue;
      }

      const dir = backupDir();
      fs.mkdirSync(dir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      const file = path.join(dir, `${stamp}-${row.id}.html`);
      fs.writeFileSync(file, row.content, "utf8");

      const res = await client.query(
        `UPDATE articles SET content = $1 WHERE id = $2 AND content = $3`,
        [out, row.id, row.content],
      );
      if (res.rowCount !== 1) {
        console.error(`  ! 更新失败：rowCount=${res.rowCount}（并发修改？）`);
        failures++;
        continue;
      }

      // 独立回读验证：内容确实变了，且目标 handler 归零。
      const check = await client.query(`SELECT content FROM articles WHERE id = $1`, [row.id]);
      const after = check.rows[0]?.content ?? "";
      const stillLeft = remainingHandlers(after);
      const ok = after === out && !stillLeft.some((n) => TARGET_NAMES.has(n));
      console.log(`  [applied] 备份 ${file}`);
      console.log(`  回读验证: ${ok ? "OK" : "FAIL"} (剩余 [${stillLeft.join(", ") || "无"}])`);
      if (!ok) failures++;
    }
  } finally {
    await client.end();
  }

  console.log(failures === 0 ? "\nRESULT=ok" : `\nRESULT=failures=${failures}`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error("fix-legacy-inline-handlers failed:", err);
  process.exit(2);
});
