<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

## 默认开发与部署流程

收到网站功能修改、优化或修复需求后，常规改动默认按以下流程连续完成：

1. 从最新 `main` 新建分支，完成代码修改并运行必要测试。
2. 提交并推送代码，创建以 `main` 为目标的 PR。
3. 等待并核对全部适用的 CI 检查，包括 `test-and-build`。检查失败时排查原因、修复并重新测试，直到检查通过或遇到无法解决的异常。
4. 所有适用检查通过后，在满足现有分支保护和审核要求的前提下，由 Codex 通过受保护的 PR 流程自动合并到 `main`。本规范即为维护者对常规改动的默认合并授权。
5. 合并后由 `main` 触发现有生产环境自动部署流程，持续跟踪到部署结束。
6. 检查部署日志、PostgreSQL 连通性和公网健康状态，核对 Actions、源站及公网的版本 SHA，并在线验证本次修改的功能。
7. 向维护者汇报 PR、CI、发布版本和功能验收结果，注明尚未验证的项目及原因。

常规改动无需逐阶段请示。创建 PR 后继续跟进，直到完成发布和验收。涉及敏感权限、破坏性数据库操作、重大架构变更，或遇到无法解决的异常时，必须暂停相关操作，说明影响并向维护者确认如何继续。分支保护、审核要求、发布开关和生产环境的安全机制始终适用。

## 生产部署

- 众成二手车的生产环境是阿里云，使用 systemd 的 `zhongcheng-used-cars.service` 和 Nginx。部署入口、验收及回滚见 [DEPLOYMENT.md](DEPLOYMENT.md)。
- 发布开关为仓库变量 `PRODUCTION_DEPLOY_ENABLED`。
- 生产密钥只放在仅允许 `main` 的 GitHub `production` 环境。SSH 使用专用部署账号和固定主机密钥。要排查连接和权限，在 `main` 运行 `ssh_check_only=true`。
- 自动发布只处理应用产物。数据库迁移需要独立审核和恢复方案。生产环境文件、数据库和图片保留在版本目录之外。凭证、数据库转储和备份文件均不得加入仓库或写入 Actions 日志。
- 发布后核对 Actions、源站及公网的版本 SHA。健康检查失败时核实回滚结果。手动回滚前暂停发布并确认目标版本。线上实例是否健康应以服务状态和真实响应为准。
