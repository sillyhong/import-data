#!/usr/bin/env bash
set -Eeuo pipefail
umask 077
root=$(cd "$(dirname "$0")/.." && pwd)
host=${DEPLOY_HOST:-43.156.33.21}
user=${DEPLOY_USER:-root}
port=${DEPLOY_PORT:-22}
key=${DEPLOY_KEY_PATH:-/Users/liangweihong/ssh/mac.pem}
ref=HEAD
prepare_only=0
while (( $# )); do
  case "$1" in
    --) shift ;;
    --ref) [[ $# -ge 2 ]] || { echo '--ref 缺少提交。' >&2; exit 2; }; ref=$2; shift 2 ;;
    --prepare-only) prepare_only=1; shift ;;
    -h|--help) echo '用法：pnpm run deploy:production -- [--ref <提交>] [--prepare-only]'; exit 0 ;;
    *) echo "未知参数：$1" >&2; exit 2 ;;
  esac
done
[[ "$host" =~ ^[A-Za-z0-9.-]+$ && "$user" =~ ^[A-Za-z_][A-Za-z0-9_-]*$ && "$port" =~ ^[0-9]+$ && "$port" -ge 1 && "$port" -le 65535 ]] || { echo 'SSH 参数无效。' >&2; exit 2; }
commit=$(git -C "$root" rev-parse --verify "$ref^{commit}")
tmp=$(mktemp -d "${TMPDIR:-/tmp}/import-data-deploy-local.XXXXXXXX")
remote_stage=''
remote_started=0
cleanup() {
  rc=$?
  trap - EXIT
  if (( ! remote_started )) && [[ -n "$remote_stage" && "$remote_stage" =~ ^/tmp/import-data-deploy\.[A-Za-z0-9]+$ && -f "$tmp/key" ]]; then
    ssh -i "$tmp/key" -p "$port" -o BatchMode=yes -o ConnectTimeout=10 -o StrictHostKeyChecking=yes "$user@$host" "rm -rf '$remote_stage'" >/dev/null 2>&1 || true
  fi
  rm -rf "$tmp"
  exit "$rc"
}
trap cleanup EXIT
control_dir="$root/scripts"
if (( ! prepare_only )); then
  control_commit=$(git -C "$root" rev-parse --verify HEAD^{commit})
  mkdir -p "$tmp/control/scripts"
  for tool in deploy.sh deploy-remote.sh deploy-db-backup.js deploy-prepare-merge.sh deploy-check-builds.js; do
    if ! git -C "$root" show "$control_commit:scripts/$tool" > "$tmp/control/scripts/$tool" 2>/dev/null ||
       ! cmp -s "$tmp/control/scripts/$tool" "$root/scripts/$tool"; then
      echo "部署工具 scripts/$tool 未提交或与当前提交不一致，已在连接服务器前停止。" >&2
      exit 1
    fi
  done
  control_dir="$tmp/control/scripts"
fi
echo "准备提交 ${commit}（不会包含工作区未提交内容）。"
git clone --quiet --shared --no-checkout "$root" "$tmp/source"
git -C "$tmp/source" checkout --quiet --detach "$commit"
if (( prepare_only )) && [[ ! -f "$tmp/source/pnpm-lock.yaml" || ! -f "$tmp/source/pnpm-workspace.yaml" ]]; then
  echo '目标提交缺少 pnpm 迁移文件，使用本地已验证的迁移历史准备构建；不会连接服务器。'
  bash "$control_dir/deploy-prepare-merge.sh" "$tmp/source" --known-pnpm-migration
  commit=$(git -C "$tmp/source" rev-parse HEAD)
fi
if (( ! prepare_only )); then
  test -f "$key" || { echo "SSH 密钥不存在：$key" >&2; exit 1; }
  cp "$key" "$tmp/key"
  chmod 600 "$tmp/key"
  ssh_opts=(-i "$tmp/key" -o BatchMode=yes -o ConnectTimeout=15 -o StrictHostKeyChecking=yes)
  cat > "$tmp/git-ssh" <<'SH'
#!/bin/sh
exec ssh -i "$DEPLOY_SSH_KEY" -o BatchMode=yes -o ConnectTimeout=15 -o StrictHostKeyChecking=yes "$@"
SH
  chmod 700 "$tmp/git-ssh"
  DEPLOY_SSH_KEY="$tmp/key" GIT_SSH="$tmp/git-ssh" GIT_TERMINAL_PROMPT=0 \
    bash "$control_dir/deploy-prepare-merge.sh" "$tmp/source" "ssh://${user}@${host}:${port}/root/project/import-data"
  production_commit=$(git -C "$tmp/source" rev-parse FETCH_HEAD)
  commit=$(git -C "$tmp/source" rev-parse HEAD)
  echo "实际构建与发布的提交：${commit}。"
  if [[ "$commit" == "$production_commit" ]]; then
    git -C "$tmp/source" bundle create "$tmp/source.bundle" HEAD
  else
    git -C "$tmp/source" bundle create "$tmp/source.bundle" HEAD "^$production_commit"
  fi
fi
echo '在本机独立目录安装 pnpm 锁文件依赖并构建前端。'
(
  cd "$tmp/source"
  source_real=$(pwd -P)
  node "$control_dir/deploy-check-builds.js" "$tmp/source" --preflight
  node -e 'const p=require("./package.json");if(p.engines?.node!==process.versions.node || !/^\d+\.\d+\.\d+$/.test(p.engines?.pnpm||"") || p.packageManager!=="pnpm@"+p.engines.pnpm) {console.error("请先切换到提交声明的 Node.js 和 pnpm 版本。\n建议执行 nvm use。");process.exit(1)}'
  export PNPM_CONFIG_IGNORE_PNPMFILE=true
  expected_pnpm=$(node -p 'require("./package.json").engines.pnpm')
  [[ "$(pnpm --version)" == "$expected_pnpm" ]] || { echo 'pnpm 版本不匹配。' >&2; exit 1; }
  pnpm install --filter . --registry=https://registry.npmjs.org/ --frozen-lockfile --ignore-scripts --ignore-pnpmfile \
    --store-dir "$source_real/.pnpm-store" --cache-dir "$source_real/.pnpm-cache/pnpm" \
    --modules-dir "$source_real/node_modules" --virtual-store-dir "$source_real/node_modules/.pnpm" --lockfile-dir "$source_real" --node-linker=isolated
  node "$control_dir/deploy-check-builds.js" "$tmp/source"
  CI=false pnpm run build
)
test -s "$tmp/source/build/index.html"
COPYFILE_DISABLE=1 tar -czf "$tmp/build.tar.gz" -C "$tmp/source/build" .
if (( prepare_only )); then echo "构建检查成功：${commit}；未连接生产服务器。"; exit 0; fi
remote_stage=$(ssh "${ssh_opts[@]}" -p "$port" "$user@$host" 'umask 077; mktemp -d /tmp/import-data-deploy.XXXXXXXX')
[[ "$remote_stage" =~ ^/tmp/import-data-deploy\.[A-Za-z0-9]+$ ]] || { echo '无法创建安全的服务器临时目录。' >&2; exit 1; }
scp "${ssh_opts[@]}" -P "$port" "$tmp/source.bundle" "$tmp/build.tar.gz" "$control_dir/deploy-db-backup.js" "$control_dir/deploy-check-builds.js" "$user@$host:$remote_stage/"
remote_started=1
ssh "${ssh_opts[@]}" -p "$port" "$user@$host" "bash -s -- '$remote_stage' '$commit'" < "$control_dir/deploy-remote.sh"
remote_stage=''
