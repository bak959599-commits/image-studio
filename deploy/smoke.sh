#!/usr/bin/env bash
# 在服务器上起一套一次性测试环境（网站 -> 网关 -> 模拟上游），跑冒烟测试，然后全部清掉。
# 不接触正式数据和任何真实渠道。用法（在服务器上）： bash /opt/imgsite/deploy/smoke.sh
set -uo pipefail
cd "$(dirname "$0")"

export TEST_BOOTSTRAP_TOKEN="$(openssl rand -hex 8)"
export MOCK_MODEL_INFO="${MOCK_MODEL_INFO:-}"
C=(docker compose -f docker-compose.test.yml)

cleanup() { "${C[@]}" --profile smoke down -v --remove-orphans >/dev/null 2>&1 || true; }
trap cleanup EXIT
cleanup

echo "==> 构建测试镜像"
"${C[@]}" build 2>&1 | tail -4

echo "==> 启动 模拟上游 / 假发信服务器 / 网关 / 网站"
"${C[@]}" up -d mock epay smtp gateway app 2>&1 | tail -6

status=starting
for _ in $(seq 1 60); do
  status="$(docker inspect -f '{{.State.Health.Status}}' imgsite-test-app-1 2>/dev/null || echo missing)"
  [ "$status" = healthy ] && break
  sleep 3
done
echo "网站健康状态: $status"

echo "==> 冒烟测试"
"${C[@]}" --profile smoke run --rm smoke
code=$?

if [ "$code" -ne 0 ] || [ "$status" != healthy ]; then
  echo "==> 失败，输出日志尾部"
  "${C[@]}" logs --tail 40 app
  "${C[@]}" logs --tail 40 gateway
  [ "$code" -eq 0 ] && code=1
fi
exit "$code"
