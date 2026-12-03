# 安全事件处置手册（XSS / 账号滥用）

> 立项依据：2026-12-02 存储型 XSS 事故。攻击者在两篇正文里追加
> `<img src="x"onerror=...>`，第二段载荷把 `/api/admin/users?limit=100`
> 的响应（含用户表）POST 回 `/api/articles`，试图在管理员浏览时把数据
> 公开出去。写下这份手册的目的：下次告警响起时，**照着做**，不用现场推理。

---

## 0. 报警从哪里来（先知道看哪里）

| 信号 | 位置 | 说明 |
|------|------|------|
| 每日巡检 | `backups/security-scan/YYYYMMDD.txt` + `backups/health-alerts.log` | 有高危项时 cron 写 `[ALERT] ... security-scan` |
| 安全事件表 | `security_events`（kind/severity/ip/route/detail） | 写入侧命中、CSP 违规、注册簇、后台批量读取 |
| 站点探活 | `backups/health-alerts.log` 的 `Site down` | 每 5 分钟 |
| CSP 上报 | `security_events.kind='csp_report'` | **默认 Report-Only**，只说明「执行模式下会被拦」；匿名可伪造，必看 `document-uri` 是否本站、`sample` 是否真载荷，别单凭一条就下结论 |

排查入口（服务器上执行，**只读**）：

```bash
# 最近 24h 的高危事件
docker exec -i puer-hub-postgres psql -U puerhub -d puerhub -c \
  "select \"createdAt\", kind, ip, route, detail from security_events where severity='high' order by \"createdAt\" desc limit 50;"

# 手工跑一次巡检（不影响 cron）
cd /opt/puer-hub && node --import tsx scripts/security-scan.mjs
# 含历史内容（慢，只在怀疑旧数据时跑）
cd /opt/puer-hub && node --import tsx scripts/security-scan.mjs --legacy
```

---

## 1. 判定：这条载荷有没有执行过？

**能确认的最强证据是「它有没有被读出来」**。按顺序做：

1. **看库**：载荷帖是否 `published` 且 `visibility='public'`？管理员浏览过没有
   （`article_views` 里有没有对应记录）？
2. **看结果页**：攻击者的真实目标是「把数据变成一篇公开帖子」。查有没有
   新帖正文里出现 `MARK` / `debug` / `/api/admin/` 之类的标记：
   `SELECT id,title,content,authorId FROM articles WHERE content ILIKE '%/api/admin/%' OR content ILIKE '%MARK%' ORDER BY "createdAt" DESC;`
3. **看后台会话**：攻击者若有管理员会话，会留下 `security_events.kind='admin_edit_markup_risk'`
   或 `admin_bulk_users`。
4. **看 nginx 日志**：按源 IP `grep` 当天请求，确认有没有打过
   `/api/admin/users`（应用层 403 也会留痕）。

> 结论要写清楚「确认执行 / 确认未执行 / 无法判定」，不要用「应该没事」。

---

## 2. 止损（按顺序，10 分钟内）

1. **下线载荷内容**（保留数据，不删）：
   ```sql
   UPDATE articles SET status='archived' WHERE id IN (...);
   UPDATE comments SET status='pending_review' WHERE id IN (...);
   ```
   不要 `DELETE`：归档可回滚，删除会破坏证据链。
2. **封号**：
   ```sql
   UPDATE users SET "banStatus"='banned', "bannedAt"=now() WHERE uid IN (...);
   ```
   封号后 JWT 会话在 ≤30 秒内失效（`src/lib/auth.ts` 的 jwt 回调每 30s 复查一次）。
3. **清登录态**：如果确认是管理员会话被利用，改管理员密码并让该账号重新登录
   （后台「用户管理 → 重置密码」）。
4. **拉黑源 IP**（如果同 IP 还在刷）：优先在 Cloudflare / nginx 层封，
   不要只依赖应用层限速。

---

## 3. 恢复与复盘

1. 补一次全量巡检：`security-scan.mjs --legacy`，确认没有第二条载荷。
2. 检查攻击者是否注册了其他号：按 `registrationIp` 聚合同一天注册的账号，
   逐个看首帖（巡检报告的「同 IP 注册簇」「新号速发」两节）。
3. 复盘写进 `docs/`，至少回答：
   - 载荷是怎么绕过写入侧/渲染侧的？（这次：渲染层正则漏了「收尾引号贴 onerror」）
   - 为什么没被审核拦住？（语义审核读起来完全正常 → 需要结构扫描）
   - **谁在什么时候发现的**？告警是否晚于人工发现？晚多久？
4. 把新的特征补进 `src/lib/markup-risk.ts` 的规则 + `markup-risk.test.ts` 的
   production payload 用例（该文件里已有两条真实载荷，保持「一条事故一条测试」）。

---

## 4. 现有防线清单（改代码时对照）

| 层 | 位置 | 作用 |
|----|------|------|
| 写入消毒 | `sanitizeHtml`（所有用户写入路径） | 去掉危险标签/属性 |
| 结构扫描 | `src/lib/markup-risk.ts` + `screenMarkupRisk` | 命中 → 强制送审 + 写 `security_events` |
| 新号闸门 | `src/lib/new-account-gate.ts` | Lv.0 且注册 <24h 的帖子/评论一律送审 |
| 注册簇 | `/api/auth/register` | 同 IP 24h ≥3 个号直接拒；≥2 个记事件 |
| CSP | `src/proxy.ts`（默认 Report-Only，`CSP_ENFORCE=1` 才执行） | 执行模式下漏网载荷不执行；`connect-src 'self'` 断外带。默认只观测不阻断 |
| 批量读取审计 | `/api/admin/users` | 单次累计行数 >20（含 keyword 搜索与深翻页）→ `admin_bulk_users`；列表邮箱一律脱敏；LIKE 通配符已转义 |
| 每日巡检 | `scripts/security-scan.mjs` + crontab | 汇总事件、注册簇、新号速发、载荷残留 |

---

## 5. 明确**没有**做的事（写入后续待办时别重复讨论）

- **没有 WAF / ModSecurity**：请求体在不引入额外模块时无法检查，结构扫描
  只能在应用层做。
- **没有 2FA**：需要 schema（secret/恢复码）、登录流程改造、恢复通道；
  单独一轮做，别混在这次补丁里。
- **没有历史内容自动清洗**：`--legacy` 只报告。旧帖是站长内容，自动改写
  等于篡改，必须人工确认。
