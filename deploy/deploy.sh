#!/usr/bin/env bash
# 部署脚本（在本机 Git Bash 里运行）：
#   bash deploy/deploy.sh sync    只同步代码并准备配置文件
#   bash deploy/deploy.sh smoke   同步后在服务器上跑一次性冒烟测试（不碰正式数据）
#   bash deploy/deploy.sh up      同步后构建并启动/更新正式服务
#   bash deploy/deploy.sh all     sync -> smoke -> up（默认）
#   bash deploy/deploy.sh check   只用服务器上当前的镜像试开一份数据库快照副本（不同步、不切换）
# 服务器地址等写在 deploy/deploy.local.env 里（照 deploy.local.env.example 填，不进仓库，也不会传到服务器），
# 也可以用环境变量：SERVER（必填，例如 root@203.0.113.10）、SSH_KEY、REMOTE_DIR、BIND_ADDR
set -euo pipefail

ACTION="${1:-all}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
if [ -f "$ROOT/deploy/deploy.local.env" ]; then
  # shellcheck disable=SC1091
  . "$ROOT/deploy/deploy.local.env"
fi
SERVER="${SERVER:-}"
SSH_KEY="${SSH_KEY:-$HOME/.ssh/id_ed25519}"
REMOTE_DIR="${REMOTE_DIR:-/opt/imgsite}"
if [ -z "$SERVER" ]; then
  echo "还没有设置服务器地址：把 deploy/deploy.local.env.example 复制为 deploy/deploy.local.env 并填写 SERVER，或者运行时带上 SERVER=root@你的服务器" >&2
  exit 2
fi

# 本机开着代理 TUN（Meta 隧道）时 22 端口会被代理节点掐断，
# 所以把 SSH 绑定到真实网卡的地址直连。BIND_ADDR 可手动指定。
if [ -z "${BIND_ADDR:-}" ]; then
  BIND_ADDR="$(powershell.exe -NoProfile -Command \
    "(Get-NetIPConfiguration | Where-Object { \$_.IPv4DefaultGateway -and \$_.InterfaceAlias -ne 'Meta' } | Select-Object -First 1).IPv4Address.IPAddress" \
    2>/dev/null | tr -d '\r\n' || true)"
fi
SSH_OPTS=(-i "$SSH_KEY" -o IdentitiesOnly=yes -o BatchMode=yes -o ConnectTimeout=15 -o ServerAliveInterval=30)
[ -n "${BIND_ADDR:-}" ] && SSH_OPTS+=(-b "$BIND_ADDR")
remote() { ssh "${SSH_OPTS[@]}" "$SERVER" "$@"; }

sync_code() {
  # SKIP_SYNC=1：不重新上传，直接用服务器上已同步的那份代码（本地正在改下一批时用）
  if [ "${SKIP_SYNC:-}" = 1 ]; then
    echo "==> 跳过同步，使用服务器上已有的代码"
    return 0
  fi
  echo "==> 检查服务器连接（绑定地址：${BIND_ADDR:-默认}）"
  remote 'echo ok: $(hostname)'

  echo "==> 同步代码到 $REMOTE_DIR"
  # 先清掉旧的源码目录（数据在 deploy/data，密钥在 deploy/.env 与 deploy/gateway.env，都不会被动到）
  remote "mkdir -p '$REMOTE_DIR/deploy' && rm -rf '$REMOTE_DIR/app' '$REMOTE_DIR/gateway'"
  tar -C "$ROOT" \
    --exclude='.git' --exclude='node_modules' --exclude='.next' --exclude='.next.*' --exclude='.venv' \
    --exclude='__pycache__' --exclude='.pytest_cache' --exclude='*.pyc' --exclude='*.log' \
    --exclude='app/data/images/*' --exclude='app/data/*.db' --exclude='app/data/*.db-*' \
    --exclude='app/backups' --exclude='app/.env' --exclude='app/.env.local' \
    --exclude='gateway/.env' \
    --exclude='deploy/data' --exclude='deploy/.env' --exclude='deploy/gateway.env' --exclude='deploy/deploy.local.env' \
    -czf - app gateway deploy | remote "tar --no-same-owner -xzf - -C '$REMOTE_DIR'"

  echo "==> 准备配置文件（已存在的不覆盖）"
  remote "bash -s" <<EOF
set -euo pipefail
cd '$REMOTE_DIR'
# 源码是从 Windows 传上来的，把脚本和配置的行尾统一成 LF，避免容器里脚本无法执行、变量带上 \r
find app gateway deploy -type f \( -name '*.sh' -o -name 'Dockerfile' -o -name '*.py' -o -name '*.yml' -o -name '*.yaml' -o -name '*.env' -o -name '.env.example' -o -name '*.toml' \) \
  -not -path '*/node_modules/*' -not -path 'deploy/data/*' -exec sed -i 's/\r\$//' {} +
cd deploy
if [ ! -f .env ]; then
  cp .env.example .env
  key="sk-\$(openssl rand -hex 24)"
  boot="\$(openssl rand -hex 16)"
  sed -i "s|^LITELLM_MASTER_KEY=.*|LITELLM_MASTER_KEY=\$key|" .env
  sed -i "s|^ADMIN_BOOTSTRAP_TOKEN=.*|ADMIN_BOOTSTRAP_TOKEN=\$boot|" .env
  chmod 600 .env
  echo "已生成 deploy/.env（含随机内部密钥与管理员初始化口令）"
fi
if [ ! -f gateway.env ]; then
  # 渠道密钥文件：从网关的示例生成，去掉内部密钥一项（它由 deploy/.env 统一提供）
  grep -v '^LITELLM_MASTER_KEY=' ../gateway/.env.example > gateway.env
  chmod 600 gateway.env
  echo "已生成 deploy/gateway.env（渠道密钥留空，待填写）"
fi
mkdir -p data
EOF
}

smoke_test() {
  echo "==> 服务器上跑一次性冒烟测试（网站 -> 网关 -> 模拟上游）"
  remote "bash '$REMOTE_DIR/deploy/smoke.sh'"
}

trial_open_db() {
  # 新版本的升级脚本如果打不开现有数据库，网站和后台进程都会起不来。
  # 所以切换之前先用服务器上当前的镜像（部署时是刚构建的新镜像）打开一份最近的快照副本：
  # 打不开就停在这里，线上还是旧版本。只读写副本，不碰正式的 app.db。
  echo "==> 用镜像试开数据库副本"
  remote "bash -s" <<EOF
set -u
cd '$REMOTE_DIR/deploy'
snap="\$(ls -t data/app.db.bak-deploy-* 2>/dev/null | head -n 1)"
if [ -z "\$snap" ]; then
  echo "还没有数据库快照（首次部署），跳过"
  exit 0
fi
rm -f data/migrate-check.db data/migrate-check.db-wal data/migrate-check.db-shm
cp -p "\$snap" data/migrate-check.db
docker compose run --rm --no-deps -T -u node -e DATABASE_URL=file:/app/data/migrate-check.db app \
  node --import tsx scripts/init-db.ts < /dev/null 2>&1 | grep -vE 'ExperimentalWarning|trace-warnings' | tail -n 5
code="\${PIPESTATUS[0]}"
rm -f data/migrate-check.db data/migrate-check.db-wal data/migrate-check.db-shm
if [ "\$code" != 0 ]; then
  echo "这个版本打不开现有数据库（退出码 \$code），中止，线上没有改动"
  exit 1
fi
echo "试开通过（用的是 \$snap 的副本）"
EOF
}

start_stack() {
  echo "==> 构建正式镜像"
  remote "cd '$REMOTE_DIR/deploy' && docker compose build 2>&1 | tail -6"

  # 重建网站容器会打断正在出图的任务（上游可能已经计费），所以先等它们跑完，再留一份数据库快照
  echo "==> 等待进行中的任务结束，并给数据库留快照"
  remote "bash -s" <<'EOF'
if docker ps --format '{{.Names}}' | grep -qx imgsite-app; then
  docker exec -u node imgsite-app node -e "
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync('/app/data/app.db');
const busy = () => db.prepare(\"SELECT count(*) AS n FROM generation_tasks WHERE status IN ('queued','pending','processing')\").get().n;
const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(4, 12);
(async () => {
  for (let i = 0; i < 100 && busy() > 0; i += 1) {
    if (i % 10 === 0) console.log('进行中的任务: ' + busy() + '，等待…');
    await new Promise((resolve) => setTimeout(resolve, 3000));
  }
  if (busy() > 0) { console.log('等了 5 分钟仍有任务在跑，中止部署'); process.exit(1); }
  db.exec(\"VACUUM INTO '/app/data/app.db.bak-deploy-\" + stamp + \"'\");
  console.log('数据库快照: app.db.bak-deploy-' + stamp);
})();
" 2>&1 | grep -vE 'ExperimentalWarning|trace-warnings'
  exit "${PIPESTATUS[0]}"
else
  echo "网站容器还没运行，跳过"
fi
EOF

  trial_open_db

  echo "==> 启动/更新正式服务"
  remote "cd '$REMOTE_DIR/deploy' && docker compose up -d 2>&1 | tail -8"

  echo "==> 等待服务就绪"
  remote "bash -s" <<EOF
cd '$REMOTE_DIR/deploy'
port="\$(grep -E '^APP_PORT=' .env | cut -d= -f2)"; port="\${port:-3180}"
ok=no
for i in \$(seq 1 60); do
  code="\$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:\$port/api/health" || true)"
  if [ "\$code" = 200 ]; then ok=yes; break; fi
  sleep 3
done
echo "健康检查: \$ok (http://127.0.0.1:\$port/api/health)"
docker compose ps --format 'table {{.Name}}\t{{.Status}}\t{{.Ports}}'
[ "\$ok" = yes ]
EOF
}

case "$ACTION" in
  sync)  sync_code ;;
  smoke) sync_code; smoke_test ;;
  up)    sync_code; start_stack ;;
  all)   sync_code; smoke_test; start_stack ;;
  check) trial_open_db ;;
  *) echo "未知操作: $ACTION（可用: sync | smoke | up | all | check）" >&2; exit 2 ;;
esac
