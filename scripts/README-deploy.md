# Import Desk 生产部署工具

从本机仓库执行，使用 Node.js 24.23.0 与 pnpm 11.29.0：

```sh
nvm use 24.23.0
bash scripts/deploy.sh --prepare-only
bash scripts/deploy.sh                 # 发布当前已提交版本
bash scripts/deploy.sh --ref <commit>  # 发布指定已提交版本
```

也可以在当前 `package.json` 已配置 `deploy:production` 时使用对应的 pnpm 命令。脚本只构建 Git 提交，不打包工作区或暂存区的未提交内容。正式部署前，五个部署工具必须与当前 HEAD 中的文件完全一致；否则在连接服务器之前停止。SSH 使用已知的主机密钥，不自动信任新密钥。

正式部署读取服务器已提交的版本，若历史分叉则先在临时目录合并并构建实际合并提交；冲突时停止。`--prepare-only` 不连接服务器：如果目标缺少 pnpm 迁移文件，它会使用本机保存的已验证迁移历史；实际生产版本可能已变化，正式部署仍会重新核对。

工具会检查服务与运行任务，备份数据库、配置和当前代码，然后准备构建与依赖。服务器如果存在先前 Node 24 迁移文件，必须与受保护的校验清单及目标提交逐项一致；其他改动以及隐藏跟踪文件变更的 Git 标记都会阻止部署。依赖发生变化时先在临时目录安装，再在切换时离线重建；出错时恢复旧代码、依赖、Nginx 和 API。回滚中如果检测到并发文件修改，不会强行覆盖，会保留备份并提示人工处理。数据库备份不会自动回灌。

部署安装强制使用隔离 pnpm 目录，并跳过 pnpm 钩子与生命周期脚本。脚本只允许跳过已审核的 `core-js` / `core-js-pure` 3.37.1 提示脚本；如新依赖需要安装或原生编译脚本，部署会在切换前停止，需先审核并改造构建流程，不能直接绕过检查。运行期间需要避免启动其他采集任务。

隔离回归测试（不会连接生产）：

```sh
python3 scripts/tests/deploy-check-builds.py
python3 scripts/tests/deploy-integration.py
python3 scripts/tests/deploy-prepare-merge.py
python3 scripts/tests/deploy-control-guard.py
python3 scripts/tests/deploy-e2e.py
```
