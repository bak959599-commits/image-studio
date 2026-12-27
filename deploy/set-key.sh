#!/usr/bin/env bash
# 在服务器上运行：把一个渠道密钥写入 deploy/gateway.env（输入不回显），重启网关并列出已启用的模型。
# 用法： bash /opt/imgsite/deploy/set-key.sh OPENAI_API_KEY
# 可用的变量名见 gateway/.env.example。想清空某个变量，手动编辑 gateway.env 后重启网关即可。
set -euo pipefail
cd "$(dirname "$0")"

var="${1:-}"
if ! [[ "$var" =~ ^[A-Z][A-Z0-9_]*$ ]]; then
  echo "用法: set-key.sh 变量名（例如 OPENAI_API_KEY）" >&2; exit 2
fi
if [ "$var" = LITELLM_MASTER_KEY ]; then
  echo "LITELLM_MASTER_KEY 是网站和网关之间的内部密钥，在 deploy/.env 里，不在这里改" >&2; exit 2
fi
if ! grep -qE "^#? ?${var}=" ../gateway/.env.example; then
  echo "网关不认识变量 ${var}，可用的变量名见 gateway/.env.example" >&2; exit 2
fi
[ -f gateway.env ] || { echo "找不到 gateway.env，请先部署一次" >&2; exit 1; }

printf '请粘贴 %s 的值后按回车（输入不会显示；直接回车取消）: ' "$var"
IFS= read -rs value || true
echo
# 去掉首尾空白
value="${value#"${value%%[![:space:]]*}"}"
value="${value%"${value##*[![:space:]]}"}"
if [ -z "$value" ]; then echo "已取消，没有做任何修改"; exit 0; fi
case "$value" in
  *$'\n'* | *$'\r'* | *"'"*) echo "值里不能包含换行或单引号，没有做任何修改" >&2; exit 1 ;;
esac
# 含特殊字符时用单引号包起来，避免被 compose 当成变量或注释解析
if ! [[ "$value" =~ ^[A-Za-z0-9_.:/+=@-]+$ ]]; then value="'${value}'"; fi

tmp="$(mktemp gateway.env.XXXXXX)"
chmod 600 "$tmp"
VAR="$var" VALUE="$value" awk '
  BEGIN { v = ENVIRON["VAR"]; val = ENVIRON["VALUE"]; done = 0 }
  {
    if ($0 ~ ("^#? ?" v "=")) { if (!done) { print v "=" val; done = 1 } }
    else print
  }
  END { if (!done) print v "=" val }
' gateway.env > "$tmp"
mv "$tmp" gateway.env
unset value
echo "已写入 ${var}，正在重启网关（约 1 分钟）…"

docker compose up -d --force-recreate gateway > /dev/null 2>&1
status=starting
for _ in $(seq 1 60); do
  status="$(docker inspect -f '{{.State.Health.Status}}' imgsite-gateway 2>/dev/null || echo missing)"
  [ "$status" = healthy ] && break
  sleep 3
done
echo "网关状态: ${status}"
if [ "$status" != healthy ]; then
  docker compose logs --tail 20 gateway
  exit 1
fi

echo "网关现在启用的模型："
docker exec imgsite-app node -e "
fetch('http://gateway:4000/v1/models', { headers: { Authorization: 'Bearer ' + process.env.IMAGE_API_KEY } })
  .then((r) => r.json())
  .then((j) => console.log((j.data || []).map((m) => '  ' + m.id).join('\n') || '  （无）'))
  .catch((e) => console.log('  读取失败: ' + e.message));
"
echo "完成。接下来到网站后台 -> 模型与接口，选「聚合网关」点「从渠道同步模型」。"
