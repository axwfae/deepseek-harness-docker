#!/bin/sh
set -e

# 启动 sshd（前台）并把它放到后台运行
echo "active ssh server... "
sudo /usr/sbin/sshd -D &

echo "wait 5 sec..."
sleep 5

# admin 变体：镜像内存在 /app/.admin-mode 标记时，改由管理服务接管
# （管理服务负责：页面安装/切换 DSH 版本、配置 npm 源、托管 DSH 进程并反向代理；
#   未安装 DSH 时访问 / 自动跳转管理员页）
if [ -f /app/.admin-mode ]; then
  echo "[admin] 检测到 admin 变体，启动 DSH 管理服务 ..."
  exec node /app/manager/index.js
fi

# 端口配置（均可通过环境变量覆盖）
#   DSH_PORT    源端口（DSH 监听，容器内 127.0.0.1），默认 3079
#   PROXY_PORT  代理端口（代理对外监听），默认 3080（必须与 DSH_PORT 不同）
DSH_PORT="${DSH_PORT:-3079}"
PROXY_PORT="${PROXY_PORT:-3080}"

# ── 0. 清除残留的凭据写锁（DSH 0.3 起）──────────────────────────────
# DSH 0.3 的 authentication-token / remote-connection 插件激活时都要写
# $DSH_HOME/.credentials.yaml，经 @deepseek-ai/dsh-atomic-write 的文件锁
# 串行化（wx 创建的 `.credentials.yaml.lock`，内容为持有者 PID）。
# 若旧 DSH 被强杀（docker rm -f / SIGKILL）时正持锁，锁文件残留在数据卷里；
# 容器重建后新 DSH 的 PID 很可能与旧锁记录相同（如都是 pid 5），上游的
# 接管逻辑会认为「持有者还活着」而拒绝接管（其文档明说这种 PID 复用须由
# 运维删除，跨 PID 命名空间共享文件亦不受支持），插件激活 30 秒超时后
# 整体不启动 → 所有请求 401，且重启多少次都一样。
# 本脚本在拉起本容器首个 DSH 之前执行，此时不可能有本容器启动的 DSH
# 在持锁，残留锁必属上一实例，安全清除（含 takeover claim 残留）。
DSH_HOME_DIR="${DSH_HOME:-$HOME/.dsh}"
CREDS_LOCK="$DSH_HOME_DIR/.credentials.yaml.lock"
if [ -f "$CREDS_LOCK" ]; then
  LOCK_PID="$(cat "$CREDS_LOCK" 2>/dev/null || true)"
  echo "[dsh] 清除残留凭据写锁 $CREDS_LOCK (记录 pid: ${LOCK_PID:-?})"
  rm -f "$CREDS_LOCK" "$CREDS_LOCK".takeover-* 2>/dev/null || true
fi

# ── 1. 启动 DSH（默认监听 127.0.0.1:3080）────────────────────────────
# DSH 输出需同时落盘到 /app/.dsh-web.log：代理的 upstream-token.js 在无法读取
# 签名密钥时，靠读该文件打捞 launch token（回退路径）。用重定向直写文件
# （立即落盘、无管道缓冲延迟），再用 tail -f 转发到容器输出保持可见。
# 注意：不能用 `| tee` 管道——那样 $! 捕获的是 tee 的 PID，cleanup 会杀错进程。

echo "[dsh] 启动 DSH (dsh web --port $DSH_PORT) ..."
dsh web --port "$DSH_PORT" > /app/.dsh-web.log 2>&1 &
DSH_PID=$!
tail -f /app/.dsh-web.log &

# ── 2. 等待 DSH 就绪（最多 120 秒）─────────────────────────────────
echo "[dsh] 等待 DSH 就绪 (127.0.0.1:$DSH_PORT) ..."
ready=0
i=0
while [ "$i" -lt 120 ]; do
  if node -e "fetch('http://127.0.0.1:$DSH_PORT/').then(()=>process.exit(0)).catch(()=>process.exit(1))" 2>/dev/null; then
    ready=1
    break
  fi
  if ! kill -0 "$DSH_PID" 2>/dev/null; then
    echo "[dsh] 错误：DSH 进程已退出"
    exit 1
  fi
  i=$((i + 1))
  sleep 1
done

if [ "$ready" != "1" ]; then
  echo "[dsh] 错误：DSH 120 秒内未就绪"
  exit 1
fi
echo "[dsh] DSH 就绪（pid $DSH_PID）"

# ── 3. 容器停止时同时关闭 DSH ──────────────────────────────────────
cleanup() {
  echo "[proxy] 收到退出信号，停止 DSH ..."
  kill "$DSH_PID" 2>/dev/null || true
  wait "$DSH_PID" 2>/dev/null || true
}
trap cleanup EXIT INT TERM

# ── 4. 启动代理（前台运行，保持容器存活）──────────────────────────
PROXY_TOOL_VERSION="$(node -p "try{require('/app/proxy/package.json').version}catch(e){'unknown'}" 2>/dev/null || echo unknown)"
echo "[proxy] 代理工具版本：v$PROXY_TOOL_VERSION"
echo "[proxy] 启动代理：0.0.0.0:$PROXY_PORT -> 127.0.0.1:$DSH_PORT"
cd /app/proxy
exec node index.js
