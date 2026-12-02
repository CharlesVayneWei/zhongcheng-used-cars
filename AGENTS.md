<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

## 生产部署

- 众成二手车的生产环境是阿里云，使用 systemd 的 `zhongcheng-used-cars.service` 和 Nginx。部署入口、验收及回滚见 [DEPLOYMENT.md](DEPLOYMENT.md)。
- 日常修改从最新 `main` 建分支并提交 PR。检查 `test-and-build` 后由维护者审阅合并，或在维护者明确授权时由 Codex 通过受保护的 PR 流程合并。发布开关为仓库变量 `PRODUCTION_DEPLOY_ENABLED`。
- 生产密钥只放在仅允许 `main` 的 GitHub `production` 环境。SSH 使用专用部署账号和固定主机密钥。要排查连接和权限，在 `main` 运行 `ssh_check_only=true`。
- 自动发布只处理应用产物。数据库迁移需要独立审核和恢复方案。生产环境文件、数据库和图片保留在版本目录之外。凭证、数据库转储和备份文件均不得加入仓库或写入 Actions 日志。
- 发布后核对 Actions、源站及公网的版本 SHA。健康检查失败时核实回滚结果。手动回滚前暂停发布并确认目标版本。线上实例是否健康应以服务状态和真实响应为准。
