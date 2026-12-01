#!/usr/bin/env bash
# Merge the production commit into the isolated release checkout when needed.
set -Eeuo pipefail
source_dir=${1:?missing isolated checkout}
production_remote=${2:?missing production repository}
cd "$source_dir"
[[ -z "$(git status --porcelain --untracked-files=normal)" ]] || { echo '隔离构建目录不是干净的提交。' >&2; exit 1; }
if [[ "$production_remote" == --known-pnpm-migration ]]; then
  production=3108bbd56932498dcb560a6d3bfcaff1efbce45f
  git cat-file -e "$production^{commit}" || { echo '缺少本地已验证的迁移提交。' >&2; exit 1; }
else
  git fetch --quiet --no-tags "$production_remote" HEAD
  production=$(git rev-parse FETCH_HEAD)
fi
target=$(git rev-parse HEAD)
if git merge-base --is-ancestor "$production" "$target"; then
  echo '目标提交已包含服务器版本。'
elif git merge-base --is-ancestor "$target" "$production"; then
  echo '目标提交早于服务器版本，拒绝回退。' >&2; exit 1
else
  echo '在隔离目录合并服务器已提交版本与目标提交。'
  merge_one() {
    if ! git -c user.name='Import Desk Deployment' -c user.email='deployment@localhost' merge --no-ff --no-edit "$1"; then
      git merge --abort >/dev/null 2>&1 || true
      echo '提交存在合并冲突；未修改生产环境或本机工作区。' >&2; exit 1
    fi
  }
  # This reviewed merge reconciles the one-time Node 24 migration hotfix with
  # the already-committed local history. Later production descendants are
  # merged separately, so none of their committed changes are discarded.
  handoff=564af994662f9141da836143b7be16a0366fe970
  if git cat-file -e "$handoff^{commit}" 2>/dev/null &&
     git merge-base --is-ancestor "$handoff^2" "$production" &&
     git merge-base --is-ancestor "$handoff^1" "$target"; then
    echo '使用已验证的迁移历史合并提交。'
    if ! git merge-base --is-ancestor "$handoff" HEAD; then merge_one "$handoff"; fi
  fi
  if ! git merge-base --is-ancestor "$production" HEAD; then merge_one "$production"; fi
fi
