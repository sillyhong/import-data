#!/usr/bin/env bash
set -Eeuo pipefail
umask 077

stage=${1:?missing stage directory}
target=${2:?missing commit}
[[ "$target" =~ ^[a-f0-9]{40}$ ]] || { echo '无效的部署提交。' >&2; exit 1; }
if [[ -n "${DEPLOY_TEST_ROOT:-}" ]]; then
  [[ "$DEPLOY_TEST_ROOT" =~ ^/tmp/import-data-deploy-test\.[A-Za-z0-9]+$ && -f "$DEPLOY_TEST_ROOT/.isolated-test" && "$stage" == "$DEPLOY_TEST_ROOT/stage" ]] || { echo '无效的隔离测试目录。' >&2; exit 1; }
  project="$DEPLOY_TEST_ROOT/project"
  nginx_conf="$DEPLOY_TEST_ROOT/nginx.conf"
  webroot="$DEPLOY_TEST_ROOT/wwwroot"
  lock="$DEPLOY_TEST_ROOT/deploy.lock"
else
  [[ "$stage" =~ ^/tmp/import-data-deploy\.[A-Za-z0-9]+$ ]] || { echo '无效的部署目录。' >&2; exit 1; }
  project=/root/project/import-data
  nginx_conf=/www/server/nginx/conf/nginx.conf
  webroot=/www/wwwroot
  lock=/tmp/import-data-deploy.lock
  export PATH="/root/.nvm/versions/node/v24.23.0/bin:$PATH"
fi
[[ -d "$stage" && ! -L "$stage" ]] || { echo '部署目录不存在或是符号链接。' >&2; exit 1; }
if [[ -z "${DEPLOY_TEST_ROOT:-}" ]]; then
  python3 - "$stage" <<'PY'
import os, pathlib, stat, sys
p = pathlib.Path(sys.argv[1]); info = p.lstat()
if not stat.S_ISDIR(info.st_mode) or info.st_uid != 0 or stat.S_IMODE(info.st_mode) != 0o700:
    raise SystemExit('部署目录必须是 root 所有的私有目录。')
PY
fi
release_root="$webroot/import-desk-releases"
deploy_id="$(date +%Y%m%d-%H%M%S)-${target:0:12}-$$"
release="$release_root/$deploy_id"
mkdir "$lock" 2>/dev/null || { echo "已有部署正在运行（或遗留锁 ${lock}），请核查。" >&2; exit 1; }
stopped=0 completed=0 old_commit=

# Refuse dirty worktrees and hidden Git flags before changing a production service.
tree_state() {
  python3 - "$project" <<'PYCODE'
import subprocess, sys
root = sys.argv[1]
for entry in subprocess.check_output(['git', 'ls-files', '-v', '-z'], cwd=root).split(b'\0'):
    if entry and (entry[0:1] == b'S' or b'a' <= entry[0:1] <= b'z'):
        raise SystemExit('生产仓库存在隐藏跟踪文件变更的 Git 标记，部署已停止。')
if subprocess.check_output(['git', 'status', '--porcelain=v1', '--untracked-files=normal'], cwd=root):
    raise SystemExit('生产工作区存在未提交更改，部署已停止。')
print('clean')
PYCODE
}

health() {
  for p in /app/tasks /app/importgenius /app/importyeti /api/tasks; do
    curl -fsSk --max-time 20 -H 'Host: xyglassaccessories.com' "https://127.0.0.1$p" -o /dev/null || return 1
  done
  for p in /api/getImportgenius /api/getImportyeti/summary; do
    curl -fsSk --max-time 20 -H 'Host: xyglassaccessories.com' "https://127.0.0.1$p" | node -e 'let s="";process.stdin.on("data",x=>s+=x).on("end",()=>{let p=JSON.parse(s);if(p.error||(!Object.prototype.hasOwnProperty.call(p,"data")&&!Object.prototype.hasOwnProperty.call(p,"shipments")))process.exit(1)})' || return 1
  done
  curl -fsS --max-time 15 http://127.0.0.1:8081/tasks | node -e 'let s="";process.stdin.on("data",x=>s+=x).on("end",()=>{let p=JSON.parse(s);if(p.environment!=="production")process.exit(1)})'
}
wait_api() {
  for i in $(seq 1 40); do curl -fsS --max-time 2 http://127.0.0.1:8081/tasks >/dev/null 2>&1 && return 0; sleep 1; done
  return 1
}
no_active_tasks() {
  curl -fsS --max-time 10 http://127.0.0.1:8081/tasks | node -e 'let s="";process.stdin.on("data",x=>s+=x).on("end",()=>{let p=JSON.parse(s);if(p.activeRunId||(p.schedulers||[]).some(x=>x.running)){console.error("存在运行中的任务，部署已停止。");process.exit(1)}})'
}
finish() {
  local rc=$?
  trap - EXIT
  if (( completed == 0 && stopped )); then
    echo '部署未完成，尝试启动当前代码版本的 API；请检查代码、依赖和 Nginx。' >&2
    pm2 restart import-data-api --update-env || true
  fi
  rm -rf "$lock" "$stage"
  exit "$rc"
}
trap finish EXIT

cd "$project"
[[ -f "$stage/source.bundle" && -f "$stage/build.tar.gz" && -f "$stage/deploy-check-builds.js" ]] || { echo '部署文件不完整。' >&2; exit 1; }
initial_tree=$(tree_state) || { echo '服务器工作区检查失败，部署已停止。' >&2; exit 1; }
[[ -d node_modules ]] || { echo '服务器依赖目录不存在。' >&2; exit 1; }
systemctl is-active --quiet mysqld
pm2 jlist | node -e 'let s="";process.stdin.on("data",x=>s+=x).on("end",()=>{let p=JSON.parse(s).find(x=>x.name==="import-data-api");if(!p||p.pm2_env.status!=="online")process.exit(1)})'
no_active_tasks
old_commit=$(git rev-parse HEAD)
mkdir -p "$release/app"
chmod 755 "$release_root" "$release" "$release/app"
echo '准备新版本。'
git fetch "$stage/source.bundle" HEAD
git cat-file -e "$target^{commit}"
git merge-base --is-ancestor "$old_commit" "$target" || { echo '目标提交不是服务器当前版本的后代，禁止覆盖。' >&2; exit 1; }
tar -xzf "$stage/build.tar.gz" -C "$release/app"
chmod -R a+rX "$release/app"
test -s "$release/app/index.html"
git archive "$target" | tar -xf - -C "$stage"
stage_real=$(cd "$stage" && pwd -P)
project_real=$(cd "$project" && pwd -P)
node "$stage/deploy-check-builds.js" "$stage" --preflight
node - "$stage/package.json" <<'JS'
const p = require(process.argv[2]);
if (p.engines?.node !== process.versions.node || !/^\d+\.\d+\.\d+$/.test(p.engines?.pnpm || '') || p.packageManager !== `pnpm@${p.engines.pnpm}`) {
  console.error('目标提交声明的 Node.js 或 pnpm 版本与服务器不一致。'); process.exit(1);
}
JS
expected_pnpm=$(node -p 'require(process.argv[1]).engines.pnpm' "$stage/package.json")
export PNPM_CONFIG_IGNORE_PNPMFILE=true
[[ "$(pnpm --version)" == "$expected_pnpm" ]] || { echo '服务器 pnpm 版本不匹配。' >&2; exit 1; }
test -f "$stage/pnpm-lock.yaml" && test -f "$stage/pnpm-workspace.yaml"

if ! cmp -s package.json "$stage/package.json" || ! cmp -s pnpm-lock.yaml "$stage/pnpm-lock.yaml" || ! cmp -s pnpm-workspace.yaml "$stage/pnpm-workspace.yaml"; then
  echo '依赖配置发生变化，先在独立目录安装依赖。'
  (cd "$stage" && pnpm install --filter . --registry=https://registry.npmjs.org/ --frozen-lockfile --ignore-scripts --ignore-pnpmfile \
    --store-dir "$stage_real/.pnpm-store" --cache-dir "$stage_real/.pnpm-cache/pnpm" --modules-dir "$stage_real/node_modules" \
    --virtual-store-dir "$stage_real/node_modules/.pnpm" --lockfile-dir "$stage_real" --node-linker=isolated)
  node "$stage/deploy-check-builds.js" "$stage"
  test -d "$stage/node_modules"
  if find "$stage" -path "$stage/node_modules" -prune -o -type d -name node_modules -print -quit | grep -q .; then
    echo '检测到工作区嵌套依赖目录；请先处理这些目录的依赖切换，部署已停止。' >&2
    exit 1
  fi
  dependencies_needed=1
else
  dependencies_needed=0
fi
[[ "$(tree_state)" == "$initial_tree" ]] || { echo '准备期间服务器工作区发生变化，已停止。' >&2; exit 1; }
no_active_tasks
echo '切换 API、代码和静态页面。'
stopped=1
pm2 stop import-data-api
git merge --ff-only "$target"
if (( dependencies_needed )); then
  for item in node_modules .pnpm-store .pnpm-cache; do
    if [[ -e "$project/$item" || -L "$project/$item" ]]; then rm -rf -- "$project/$item"; fi
    if [[ -e "$stage/$item" || -L "$stage/$item" ]]; then mv "$stage/$item" "$project/$item"; fi
  done
  pnpm install --filter . --registry=https://registry.npmjs.org/ --offline --frozen-lockfile --ignore-scripts --ignore-pnpmfile \
    --store-dir "$project_real/.pnpm-store" --cache-dir "$project_real/.pnpm-cache/pnpm" --modules-dir "$project_real/node_modules" \
    --virtual-store-dir "$project_real/node_modules/.pnpm" --lockfile-dir "$project_real" --node-linker=isolated
fi
python3 - "$nginx_conf" "$release" "$webroot" <<'PY'
import os, re, sys
name, release, webroot = sys.argv[1:]
with open(name, encoding='utf-8') as f: source = f.read()
pattern = r'(location\s+\^~\s+/app/\s*\{\s*root\s+)([^;\s]+)(\s*;)'
def replace(match):
    root = os.path.realpath(match.group(2))
    if not root.startswith(os.path.realpath(webroot) + os.sep):
        raise SystemExit('现有静态目录不在预期的站点目录内。')
    return match.group(1) + release + match.group(3)
new, count = re.subn(pattern, replace, source)
if count != 1: raise SystemExit('无法唯一定位 /app/ 静态目录，已停止。')
stage = name + '.deploy-new'
with open(stage, 'w', encoding='utf-8') as f: f.write(new)
os.chmod(stage, os.stat(name).st_mode & 0o777)
os.replace(stage, name)
PY
nginx -t
nginx -s reload
pm2 restart import-data-api --update-env
wait_api
asset=$(node -e 'const x=require(process.argv[1]);process.stdout.write(x.files["main.js"])' "$release/app/asset-manifest.json")
[[ "$asset" =~ ^/app/static/js/[A-Za-z0-9._-]+\.js$ ]] || { echo '构建清单中的脚本地址无效。' >&2; exit 1; }
verified=0
for i in $(seq 1 20); do
  if health && curl -fsSk --max-time 20 -H 'Host: xyglassaccessories.com' "https://127.0.0.1$asset" -o "$stage/served.js" && cmp -s "$stage/served.js" "$release/app/${asset#/app/}"; then verified=1; break; fi
  sleep 1
done
(( verified )) || { echo '部署后的页面、API 或静态文件校验失败。' >&2; exit 1; }
completed=1
echo "部署成功：${target}；静态目录：${release}"
