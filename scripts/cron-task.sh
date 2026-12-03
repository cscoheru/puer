#!/bin/bash
# cron-task.sh — run content-pipeline scripts on the HOST (2026-09-09)
#
# Background: the 20260901 app image lacks `pg` in node_modules and
# auto-boost-new.mjs was never bind-mounted into the container, so the
# container-side crons for auto-reply / auto-vote / auto-boost-new all failed
# with MODULE_NOT_FOUND (0 comments in the 7 days prior to the fix). The host
# /opt/puer-hub/node_modules has pg + tsx, and the postgres container is only
# reachable via its docker-network IP (no host port published), which we
# resolve dynamically here — replacing the fragile hardcoded 172.18.0.2 in
# auto-post-cron.sh.
#
# Usage: cron-task.sh <auto-reply|auto-vote|auto-boost-new|auto-post|llm-health|ai-news-draft|rag-post|baseline-report|cellar-reminders|security-scan>
# On failure an [ALERT] line is appended to backups/health-alerts.log
# (same file the site-down check writes to).

set -uo pipefail
cd /opt/puer-hub

TASK="${1:?usage: cron-task.sh <auto-reply|auto-vote|auto-boost-new|auto-post|llm-health|ai-news-draft|rag-post|baseline-report|cellar-reminders|security-scan>}"

log_alert() {
  echo "[ALERT] $(date -Is) cron-task($TASK): $1" >> /opt/puer-hub/backups/health-alerts.log
}

# ── env from .env ────────────────────────────────────────────────────
DB_PWD=$(grep -E "^DB_PASSWORD=" .env | head -1 | cut -d= -f2- | tr -d '"')
# 2026-11-06:AI 自动任务由 MiniMax 切到 DeepSeek(与容器内 src/lib 同一 key)。
# 2026-11-12:Ark Agent Plan 成为第二供应商(DeepSeek → Ark)，
# 两把 key 同等待遇;ARK_MODEL 可选(套餐内 output_name 与默认值不同才需要)。
# 同日按站长要求收敛为两家，GLM 兜底下线。
DEEPSEEK_KEY=$(grep -E "^DEEPSEEK_API_KEY=" .env | head -1 | cut -d= -f2- | tr -d '"')
ARK_KEY=$(grep -E "^ARK_API_KEY=" .env | head -1 | cut -d= -f2- | tr -d '"')
ARK_MODEL_OVERRIDE=$(grep -E "^ARK_MODEL=" .env | head -1 | cut -d= -f2- | tr -d '"')
# 茶仓可见性(与容器内同一份口径)。cellar-reminders 要用 cellarVisibleTo 判定
# 「这个人能不能看见茶仓」—— 少了这三个变量,脚本会以为谁都看不见而一条不发。
FEATURE_CELLAR=$(grep -E "^FEATURE_CELLAR=" .env | head -1 | cut -d= -f2- | tr -d '"')
CELLAR_UIDS=$(grep -E "^CELLAR_UIDS=" .env | head -1 | cut -d= -f2- | tr -d '"')
EDITOR_AUTHOR_UIDS=$(grep -E "^EDITOR_AUTHOR_UIDS=" .env | head -1 | cut -d= -f2- | tr -d '"')
# 复饮提醒的开关与上限。**脚本读的每一个 env 都必须在这里 export** ——
# 漏一个,脚本就永远拿不到默认值(比如暂停开关写在 .env 里却没传下去,
# 「一键暂停」就成了死的,站长以为按下去了其实还在发提醒)。
CELLAR_REMINDERS_PAUSED=$(grep -E "^CELLAR_REMINDERS_PAUSED=" .env | head -1 | cut -d= -f2- | tr -d '"')
CELLAR_REMINDERS_MAX_PER_RUN=$(grep -E "^CELLAR_REMINDERS_MAX_PER_RUN=" .env | head -1 | cut -d= -f2- | tr -d '"')
CELLAR_REMINDERS_MAX_PER_USER=$(grep -E "^CELLAR_REMINDERS_MAX_PER_USER=" .env | head -1 | cut -d= -f2- | tr -d '"')
# 两个「一键暂停」开关（auto-post / ai-news-draft）。它们**必须**由包装层
# 传下去 —— 脚本里读的是 `=== "1"`，没有默认值；不传就等于「开关是死的」，
# 站长在 .env 里写了却停不下来，而且没有任何报错。
AUTO_DRAFT_PAUSED=$(grep -E "^AUTO_DRAFT_PAUSED=" .env | head -1 | cut -d= -f2- | tr -d '"')
AUTO_NEWS_DRAFT_PAUSED=$(grep -E "^AUTO_NEWS_DRAFT_PAUSED=" .env | head -1 | cut -d= -f2- | tr -d '"')
# AI 回复的开关（2026-11-03 恢复运行）。**同样必须由包装层传下去** ——
# 脚本里读的是 `=== "1"`，没有默认值；不 export 的话，站长在 .env 里写了
# AUTO_REPLY_ENABLED=1，脚本也看不到 —— 开关是死的，而且**没有任何报错**
# （脚本会打印「已停用」然后退出 0，看起来像「它自己判断不用跑」）。
AUTO_REPLY_ENABLED=$(grep -E "^AUTO_REPLY_ENABLED=" .env | head -1 | cut -d= -f2- | tr -d '"')
# 每次运行的回复条数（2026-11-13，默认 12；站长反馈量太少后加的覆盖口）。
# 与开关同理：脚本有默认值所以不传也能跑，但 .env 里的覆盖值必须 export
# 下去才生效 —— 漏了就是「改了 .env 没反应」。
AUTO_REPLY_PER_RUN=$(grep -E "^AUTO_REPLY_PER_RUN=" .env | head -1 | cut -d= -f2- | tr -d '"')

# ── resolve postgres container IP (docker network) ───────────────────
PG_IP=$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' puer-hub-postgres 2>/dev/null)

case "$TASK" in
  llm-health)
    # LLM 健康探针 — 不需要 DB,对配了 key 的整条链(DeepSeek/Ark)各发一次
    # 最低 token 探针。探针自己处理 ok/fallback/alert 与 24h 去重;
    # 非零退出码视为「配了 key 的供应商全不行」。
    if [ -z "${DEEPSEEK_KEY}" ] && [ -z "${ARK_KEY}" ]; then
      log_alert "missing DEEPSEEK_API_KEY and ARK_API_KEY"
      exit 1
    fi
    export DEEPSEEK_API_KEY="${DEEPSEEK_KEY}"
    export ARK_API_KEY="${ARK_KEY}"
    [ -n "${ARK_MODEL_OVERRIDE}" ] && export ARK_MODEL="${ARK_MODEL_OVERRIDE}"
    node scripts/llm-health-check.mjs || log_alert "llm-health probe exited $?"
    ;;
  *)
    if [ -z "${PG_IP}" ] || [ -z "${DB_PWD}" ]; then
      log_alert "missing postgres IP or DB_PASSWORD"
      exit 1
    fi
    export DATABASE_URL="postgresql://puerhub:${DB_PWD}@${PG_IP}:5432/puerhub"
    export DEEPSEEK_API_KEY="${DEEPSEEK_KEY}"
    export ARK_API_KEY="${ARK_KEY}"
    [ -n "${ARK_MODEL_OVERRIDE}" ] && export ARK_MODEL="${ARK_MODEL_OVERRIDE}"
    export AUTO_REPLY_ENABLED="${AUTO_REPLY_ENABLED}"
    export AUTO_REPLY_PER_RUN="${AUTO_REPLY_PER_RUN}"

    run() {
      "$@" || { log_alert "command failed: $*"; exit 1; }
    }

    case "$TASK" in
      auto-post)
        # R26/R27:必须容器内跑 — slideshow 视频依赖容器 /app/public/uploads(宿主机无此路径)。
        # AI(茶记 adapt)2026-11-06 起走 DeepSeek,经 -e 透传两把 key
        #（DeepSeek 主力 / Ark 第二供应商，少传一个降级就是死的）。
        # AUTO_TEA_DRAFT_ADAPT=1 打开 Phase D 的 grounded 改写 —— 这个开关曾漏传,
        # 密钥透传了但 adaptOn 恒 false,于是每日草稿全是 assemble.ts 的逐字拼装,
        # 从未经模型改写。两个 env 必须成对出现,少一个改写路径就整条不跑。
        run docker exec -e DATABASE_URL -e DEEPSEEK_API_KEY \
          -e ARK_API_KEY="${ARK_KEY:-}" \
          -e ARK_MODEL="${ARK_MODEL_OVERRIDE:-}" \
          -e AUTO_DRAFT_PAUSED="${AUTO_DRAFT_PAUSED:-}" \
          -e AUTO_TEA_DRAFT_ADAPT="1" \
          -e AUTO_TEA_DRAFT_BOARD_ID="169748e7-123e-40f5-b283-b016c83f9c32" \
          puer-hub-app ./node_modules/.bin/tsx scripts/auto-post.mjs --apply
        ;;
      auto-reply|auto-vote|auto-boost-new|rag-post)
        # 宿主机直跑(仅 DB+AI 调用,无 /app 文件路径依赖;pg 模块在宿主机 node_modules)
        # rag-post 额外读宿主机 rag-data 语料(茶问 /ask 同一份知识库)
        run node "scripts/${TASK}.mjs"
        ;;
      baseline-report)
        # 每日真实读者/指标基线（PRD v0.3 §12 第 2/4 步）。两个报表都是只读的
        # 统计脚本，输出落到按日期命名的文件里，便于看趋势。
        # 保留最近 90 天的报表（够覆盖 PRD 的 90 天窗口）。
        OUT_DIR="/opt/puer-hub/backups/baselines"
        mkdir -p "$OUT_DIR"
        STAMP=$(date -u +%Y%m%d)
        {
          echo "===== 真实读者基线 ====="
          node --import tsx scripts/reader-baseline.mjs 2>&1
          echo
          echo "===== 真实用户指标基线 ====="
          node --import tsx scripts/real-metrics-baseline.mjs 2>&1
        } > "$OUT_DIR/$STAMP.txt" 2>&1 || log_alert "baseline-report failed"
        find "$OUT_DIR" -name "*.txt" -mtime +90 -delete 2>/dev/null || true
        log_msg="baseline report written: $OUT_DIR/$STAMP.txt"
        echo "$log_msg"
        ;;
      ai-news-draft)
        # R29:PentAGI 每周检索成果 → AI 忠实改写 → 草稿箱(不直接发布)。
        # 宿主机直跑:脚本从 pentagi-vps 经 ssh+rsync 拉成果包到 rag-data/news-artifacts,
        # 再查库+调DeepSeek改写+写 status=draft。需要能免密 ssh 到 pentagi-vps
        # (authorized_keys 一次性配置)。拉不到远端不致命:本地已有目录照常处理。
        # --apply 才写库;脚本默认 dry-run。
        export PENTAGI_ARTIFACT_HOST="${PENTAGI_ARTIFACT_HOST:-pentagi-vps}"
        export AUTO_NEWS_DRAFT_PAUSED="${AUTO_NEWS_DRAFT_PAUSED:-}"
        run node --import tsx scripts/ai-news-draft.mjs --apply
        ;;
      cellar-reminders)
        # F4 复饮提醒(PRD v0.3 §7 Phase 4):给到期的茶仓条目发一条站内通知。
        # 宿主机直跑(裸 pg + tsx 加载 src/lib/cellar-reminder.ts 的纯逻辑)。
        # 可见性要用**与前台同一份**口径(cellarVisibleTo)→ 茶仓开关与两个
        # 白名单必须在这里 export,否则脚本会以为谁都看不见茶仓而一条不发。
        # 暂停开关与上限同理 —— 漏传就等于「一键暂停」是死的。
        export FEATURE_CELLAR="${FEATURE_CELLAR:-}"
        export CELLAR_UIDS="${CELLAR_UIDS:-}"
        export EDITOR_AUTHOR_UIDS="${EDITOR_AUTHOR_UIDS:-}"
        export CELLAR_REMINDERS_PAUSED="${CELLAR_REMINDERS_PAUSED:-}"
        export CELLAR_REMINDERS_MAX_PER_RUN="${CELLAR_REMINDERS_MAX_PER_RUN:-}"
        export CELLAR_REMINDERS_MAX_PER_USER="${CELLAR_REMINDERS_MAX_PER_USER:-}"
        run node --import tsx scripts/cellar-reminders.mjs --apply
        ;;
      security-scan)
        # 每日安全巡检(2026-12-02 XSS 事故):security_events 汇总、同 IP 注册簇、
        # 新号速发、新写入内容里的载荷特征。有高危项时脚本退出 1 → log_alert。
        # 报告按日期落盘,便于回看「那天到底发生了什么」。
        # 第二个参数 legacy = 全量历史内容只读扫描（每周日跑一次）。
        OUT_DIR="/opt/puer-hub/backups/security-scan"
        mkdir -p "$OUT_DIR"
        SCAN_ARGS=""
        STAMP=$(date -u +%Y%m%d)
        if [ "${2:-}" = "legacy" ]; then
          SCAN_ARGS="--legacy"
          STAMP="$STAMP-legacy"
        fi
        if node --import tsx scripts/security-scan.mjs $SCAN_ARGS > "$OUT_DIR/$STAMP.txt" 2>&1; then
          echo "security scan ok: $OUT_DIR/$STAMP.txt"
        else
          log_alert "security-scan found high-risk items (see $OUT_DIR/$STAMP.txt)"
        fi
        find "$OUT_DIR" -name "*.txt" -mtime +30 -delete 2>/dev/null || true
        ;;
      *)
        echo "unknown task: $TASK" >&2
        exit 64
        ;;
    esac
    ;;
esac
