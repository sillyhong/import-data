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
  backup_root="$DEPLOY_TEST_ROOT/backups"
  webroot="$DEPLOY_TEST_ROOT/wwwroot"
  lock="$DEPLOY_TEST_ROOT/deploy.lock"
  migration_manifest="$DEPLOY_TEST_ROOT/migration.sha256"
else
  [[ "$stage" =~ ^/tmp/import-data-deploy\.[A-Za-z0-9]+$ ]] || { echo '无效的部署目录。' >&2; exit 1; }
  project=/root/project/import-data
  nginx_conf=/www/server/nginx/conf/nginx.conf
  backup_root=/root/import-data-deploy-backups
  webroot=/www/wwwroot
  lock=/tmp/import-data-deploy.lock
  migration_manifest=/root/import-data-deploy-backups/node24-migration-20261201/import-data-migration.sha256
  export PATH="/opt/node-v24.23.0-linux-x64/bin:$PATH"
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
backup="$backup_root/$deploy_id"
release="$release_root/$deploy_id"
mkdir "$lock" 2>/dev/null || { echo "已有部署正在运行（或遗留锁 ${lock}），请核查。" >&2; exit 1; }
stopped=0 merged=0 dependencies_swapped=0 nginx_changed=0 completed=0 old_commit= migration_cleaned=0

# Only the previously verified Node/pnpm migration overlay may be reconciled.
# Any other dirty or staged file stops the deployment before services are touched.
tree_state() {
  python3 - "$project" "$migration_manifest" <<'PY'
import hashlib, pathlib, subprocess, sys
root, manifest = map(pathlib.Path, sys.argv[1:])
flags = subprocess.check_output(['git', 'ls-files', '-v', '-z'], cwd=root)
for entry in flags.split(b'\0'):
    if entry and (entry[0:1] == b'S' or b'a' <= entry[0:1] <= b'z'):
        raise SystemExit('生产仓库存在隐藏跟踪文件变更的 Git 标记，部署已停止。')
raw = subprocess.check_output(['git', 'status', '--porcelain=v1', '-z', '--untracked-files=normal'], cwd=root)
if not raw:
    print('clean'); raise SystemExit(0)
expected = {'.gitignore': ' M', 'package.json': ' M', 'pnpm-lock.yaml': '??', 'pnpm-workspace.yaml': '??'}
entries = raw.rstrip(b'\0').split(b'\0')
try:
    actual = {x[3:].decode(): x[:2].decode() for x in entries}
    if len(actual) != len(entries) or actual != expected: raise ValueError('生产工作区含有非迁移文件或暂存修改')
    lines = manifest.read_text().splitlines()
    hashes = {}
    for line in lines:
        digest, name = line.split('  ', 1)
        if name not in expected or name in hashes or len(digest) != 64: raise ValueError('迁移清单无效')
        hashes[name] = digest
    if set(hashes) != set(expected): raise ValueError('迁移清单不完整')
    for name, digest in hashes.items():
        p = root / name
        if p.is_symlink() or not p.is_file() or hashlib.sha256(p.read_bytes()).hexdigest() != digest:
            raise ValueError('迁移文件与已验证备份不一致：' + name)
except (OSError, ValueError, UnicodeError) as exc:
    print(str(exc), file=sys.stderr); raise SystemExit(1)
print('migration')
PY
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
restore_migration() {
  python3 - "$project" "$backup/migration" "$old_commit" <<'PY'
import os, pathlib, shutil, subprocess, sys, tempfile
project, saved, old = pathlib.Path(sys.argv[1]), pathlib.Path(sys.argv[2]), sys.argv[3]
names = ('.gitignore', 'package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml')
for name in names:
    destination, previous = project / name, (saved / name).read_bytes()
    if destination.is_symlink(): raise SystemExit('回滚目标变成符号链接，拒绝覆盖：' + name)
    if destination.exists():
        allowed = [previous]
        if name in ('.gitignore', 'package.json'):
            allowed.append(subprocess.check_output(['git', 'show', old + ':' + name], cwd=project))
        if not destination.is_file() or destination.read_bytes() not in allowed:
            raise SystemExit('回滚目标已被其他操作修改，拒绝覆盖：' + name)
for name in names:
    fd, tmp = tempfile.mkstemp(prefix='.restore-migration-', dir=project)
    os.close(fd)
    try:
        shutil.copy2(saved / name, tmp)
        os.replace(tmp, project / name)
    finally:
        if os.path.exists(tmp): os.unlink(tmp)
PY
}
rollback() {
  local rc=$?
  trap - EXIT
  if (( completed == 0 && (stopped || merged || dependencies_swapped || nginx_changed || migration_cleaned) )); then
    echo '部署失败，正在回滚代码、依赖、Nginx 和 API。' >&2
    set +e
    local rollback_ok=1 git_check_ok=1 current_head= current_status=
    if (( nginx_changed )); then cp -p "$backup/nginx.conf" "$nginx_conf" && nginx -t && nginx -s reload || rollback_ok=0; fi
    if (( dependencies_swapped )); then
      mkdir -p "$backup/failed-dependencies" || rollback_ok=0
      while IFS= read -r item; do
        if [[ -e "$project/$item" || -L "$project/$item" ]]; then mv "$project/$item" "$backup/failed-dependencies/$item" || rollback_ok=0; fi
        if [[ -e "$backup/dependencies/$item" || -L "$backup/dependencies/$item" ]]; then mv "$backup/dependencies/$item" "$project/$item" || rollback_ok=0; fi
      done < "$backup/dependencies-changed"
    fi
    if (( merged )); then
      current_head=$(git -C "$project" rev-parse HEAD) || { rollback_ok=0; git_check_ok=0; }
      current_status=$(git -C "$project" status --porcelain --untracked-files=normal) || { rollback_ok=0; git_check_ok=0; }
      if (( git_check_ok )) && [[ "$current_head" == "$target" ]] && [[ -z "$current_status" ]]; then
        git -C "$project" reset --hard "$old_commit" || rollback_ok=0
      elif (( git_check_ok )) && [[ "$current_head" == "$old_commit" ]] && git -C "$project" diff --quiet && git -C "$project" diff --cached --quiet; then
        # A failed merge may leave pnpm caches untracked under the old ignore rules.
        # No reset is needed while HEAD and all tracked files still match the old commit.
        :
      else
        echo '回滚时发现代码或提交发生意外变化，已停止自动重置，请人工核对备份。' >&2
        rollback_ok=0
      fi
    fi
    if (( migration_cleaned )); then
      if [[ "$(git -C "$project" rev-parse HEAD)" == "$old_commit" ]]; then
        restore_migration || rollback_ok=0
      else
        echo '当前提交不是回滚前版本，未覆盖迁移文件。' >&2
        rollback_ok=0
      fi
    fi
    if (( stopped && rollback_ok )); then pm2 restart import-data-api --update-env && wait_api || rollback_ok=0; fi
    if (( rollback_ok )); then health || rollback_ok=0; fi
    if (( ! rollback_ok )); then echo '自动回滚未完全验证；已保留备份，请人工检查服务和文件。' >&2; fi
    set -e
  fi
  rm -rf "$lock" "$stage"
  if (( completed == 0 )); then echo "部署未完成；备份目录：$backup" >&2; fi
  exit "$rc"
}
trap rollback EXIT

cd "$project"
[[ -f "$stage/source.bundle" && -f "$stage/build.tar.gz" && -f "$stage/deploy-db-backup.js" && -f "$stage/deploy-check-builds.js" ]] || { echo '部署文件不完整。' >&2; exit 1; }
initial_tree=$(tree_state) || { echo '服务器工作区检查失败，部署已停止。' >&2; exit 1; }
[[ -d node_modules ]] || { echo '服务器依赖目录不存在。' >&2; exit 1; }
systemctl is-active --quiet mysqld
pm2 jlist | node -e 'let s="";process.stdin.on("data",x=>s+=x).on("end",()=>{let p=JSON.parse(s).find(x=>x.name==="import-data-api");if(!p||p.pm2_env.status!=="online")process.exit(1)})'
no_active_tasks
old_commit=$(git rev-parse HEAD)
mkdir -p "$backup" "$release/app"
chmod 755 "$release_root" "$release" "$release/app"
echo "备份服务器到 $backup"
printf '%s\n' "$old_commit" > "$backup/commit.txt"
git archive "$old_commit" | gzip -1 > "$backup/source.tar.gz"
if [[ "$initial_tree" == migration ]]; then
  mkdir -p "$backup/migration"
  for item in .gitignore package.json pnpm-lock.yaml pnpm-workspace.yaml; do cp -p "$project/$item" "$backup/migration/$item"; done
  cp -p "$migration_manifest" "$backup/migration.sha256"
fi
tar -czf "$backup/config.tar.gz" config
cp -p "$nginx_conf" "$backup/nginx.conf"
pm2 jlist > "$backup/pm2.json"
DEPLOY_PROJECT="$project" TASK_ENV=production node "$stage/deploy-db-backup.js" | gzip -1 > "$backup/mysql-all.sql.gz"
gzip -t "$backup/mysql-all.sql.gz"
gzip -t "$backup/source.tar.gz"
tar -tzf "$backup/config.tar.gz" >/dev/null
echo '备份完成，准备新版本。'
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
if [[ "$initial_tree" == migration ]]; then
  for item in .gitignore package.json pnpm-lock.yaml pnpm-workspace.yaml; do
    cmp -s "$project/$item" "$stage/$item" || { echo "目标提交没有保留已验证的迁移文件：$item" >&2; exit 1; }
  done
fi
if ! cmp -s package.json "$stage/package.json" || ! cmp -s pnpm-lock.yaml "$stage/pnpm-lock.yaml" || ! cmp -s pnpm-workspace.yaml "$stage/pnpm-workspace.yaml"; then
  echo '依赖配置发生变化，先在独立目录安装依赖。'
  (cd "$stage" && pnpm install --filter . --registry=https://registry.npmjs.org/ --frozen-lockfile --ignore-scripts --ignore-pnpmfile \
    --store-dir "$stage_real/.pnpm-store" --cache-dir "$stage_real/.pnpm-cache/pnpm" --modules-dir "$stage_real/node_modules" \
    --virtual-store-dir "$stage_real/node_modules/.pnpm" --lockfile-dir "$stage_real" --node-linker=isolated)
  node "$stage/deploy-check-builds.js" "$stage"
  test -d "$stage/node_modules"
  if find "$stage" -path "$stage/node_modules" -prune -o -type d -name node_modules -print -quit | grep -q .; then
    echo '检测到工作区嵌套依赖目录；请先为这些目录增加备份与切换支持，部署已停止。' >&2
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
if [[ "$initial_tree" == migration ]]; then
  migration_cleaned=1
  git restore --source=HEAD -- .gitignore package.json
  mv pnpm-lock.yaml pnpm-workspace.yaml "$backup/migration/"
fi
merged=1
git merge --ff-only "$target"
if (( dependencies_needed )); then
  mkdir -p "$backup/dependencies"
  : > "$backup/dependencies-changed"
  dependencies_swapped=1
  for item in node_modules .pnpm-store .pnpm-cache; do
    if [[ -e "$project/$item" || -L "$project/$item" ]]; then mv "$project/$item" "$backup/dependencies/$item"; fi
    printf '%s\n' "$item" >> "$backup/dependencies-changed"
    if [[ -e "$stage/$item" || -L "$stage/$item" ]]; then mv "$stage/$item" "$project/$item"; fi
  done
  pnpm install --filter . --registry=https://registry.npmjs.org/ --offline --frozen-lockfile --ignore-scripts --ignore-pnpmfile \
    --store-dir "$project_real/.pnpm-store" --cache-dir "$project_real/.pnpm-cache/pnpm" --modules-dir "$project_real/node_modules" \
    --virtual-store-dir "$project_real/node_modules/.pnpm" --lockfile-dir "$project_real" --node-linker=isolated
fi
nginx_changed=1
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
echo "部署成功：${target}；静态目录：${release}；备份：${backup}"
