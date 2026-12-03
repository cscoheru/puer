-- 安全事件表（2026-12-02 存储型 XSS 事故后的可观测层）。
--
-- 幂等：可重复执行。
-- 写入方只走 src/lib/security-events.ts::logSecurityEvent；失败只打日志，
-- 不影响业务请求。detail 只存判定所需的短片段（截断 300 字符）。
CREATE TABLE IF NOT EXISTS "security_events" (
    "id"        TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "kind"      VARCHAR(40) NOT NULL,
    "severity"  VARCHAR(10) NOT NULL DEFAULT 'warn',
    "userId"    VARCHAR(40),
    "ip"        VARCHAR(45),
    "route"     VARCHAR(120),
    "detail"    JSONB,
    CONSTRAINT "security_events_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "security_events_kind_createdAt_idx"
    ON "security_events" ("kind", "createdAt");
CREATE INDEX IF NOT EXISTS "security_events_createdAt_idx"
    ON "security_events" ("createdAt");
