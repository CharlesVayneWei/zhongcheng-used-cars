# 众成二手车 GitHub Actions 部署

## 已核实的架构

仓库使用 Next.js 16 standalone、Node.js 24、pnpm 11.25、PostgreSQL 16。阿里云服务器的 `zhongcheng-used-cars.service` 当前为 `active`，`User=zhongcheng`，`ExecStart=/usr/bin/node server.js`，`WorkingDirectory=/var/www/zhongcheng-used-cars/.next/standalone`，环境文件为 `/etc/zhongcheng-used-cars.env`，并设置了 `ProtectSystem=strict`。服务器已核实 `x86_64`、`/usr/bin/node v24.22.2`、`PORT=3000`、`UPLOAD_DIR=/var/lib/zhongcheng/uploads`；现有 `ReadWritePaths` 包括上传目录和整个旧应用目录。这与最初描述的 PM2 不一致；自动部署按实际运行的 systemd 服务设计，不安装或切换到 PM2。

公开网站为 `https://zhongchengcars.com`。此前已核实旧应用目录为 `zhongcheng:zhongcheng 755`、环境文件为 `root:zhongcheng 640`、上传目录为 `zhongcheng:zhongcheng 750`。用户确认 PostgreSQL 与图片备份已验证可恢复，当时根分区有 29G 可用。构建使用真实域名生成 robots 和 sitemap。首次切换须经网站运营人确认。

## 发布流程

1. PR 运行 `Validate self-hosted Next.js / test-and-build`：用临时 PostgreSQL 16 执行测试，再做 TypeScript 检查和 `pnpm build`。PR 作业没有生产 SSH 密钥。
2. 合并到 `main` 后，同一工作流重新测试并打包 standalone 服务。只有 `PRODUCTION_DEPLOY_ENABLED=true`、生产网址已配置、且本次 push 未修改 `database/migrations/`，才调用生产部署作业。手动 `workflow_dispatch` 可在单独审核数据库迁移后发布。
3. 部署作业从 GitHub `production` Environment 取得专用 SSH 私钥与固定的主机密钥，经 SSH 上传已测试产物到部署根目录的 `incoming/`。服务器核对 SHA-256、Node/CPU 架构、systemd 服务身份与路径、目录权限和受限重启命令。
4. 新版本解压到 `releases/<提交 SHA>-<运行 ID>-<尝试次数>/`，写入版本标记，再在服务器锁内原子切换 `current` 软链接。部署账号只能通过固定的 root 命令重启网站服务。单进程重启可能短暂中断请求。
5. 本机 `/api/health` 必须返回数据库连通且版本 SHA 正确。失败时脚本切回旧软链接并重启旧版，GitHub Actions 保持失败状态。首次切换回滚到原始应用目录并撤销新加的 systemd drop-in。随后 Actions 从公网 HTTPS 检查应用报告的 SHA。公网检查失败会标记发布失败，由管理员根据日志区分入口故障和应用问题。

仓库的 Vercel Git 集成保留 PR 预览。`vercel.json` 关闭 `main` 在 Vercel 上的自动部署，阿里云生产发布由 GitHub Actions 管理。

整个自动发布过程**不执行 SQL 迁移**，不读取或改写 `/etc/zhongcheng-used-cars.env`，不触碰 PostgreSQL 数据文件、`/var/lib/zhongcheng/uploads`、Nginx、Cloudflare 或 HTTPS 配置。CI 构建包不包含 `.env`。

## 首次接管

在已有 root 权限的阿里云终端执行经提交和 SHA-256 校验的两个脚本。预期指纹取自受信任的 SSH 主机密钥记录，公钥取自专用部署密钥对。完整命令中的参数应使用此次授权中已核实的公钥、指纹和文件散列。

```bash
sudo bash ./prepare-production.sh '<ssh-ed25519 公钥，去掉注释>' '<SHA256:主机指纹>'
```

脚本先查主机指纹、现有 unit、端口和权限，再创建 `zhongcheng_deploy` 用户、仅允许公钥认证的 SSH 授权、新版本目录和固定的 sudo 命令。新的 systemd 配置模板暂存在 `/srv/zhongcheng-ci/activation.conf`。输出 `PREPARED:` 表示准备完成，此时线上仍由原应用目录服务，请核对首页仍正常访问。重复执行前要检查前一轮是否创建过目录和账号。

保留关闭的生产开关，先合并部署 PR。随后在 `main` 运行 `Validate self-hosted Next.js`，设置 `ssh_check_only=true`。GitHub runner 会核对 SSH 指纹、目录、账号权限和本机源站，再通过 SFTP 上传临时文件，比对 SHA-256 并删除测试文件。看到 `SFTP upload and remote SHA-256 verified` 后，再经运营人确认启用生产发布并运行 `ssh_check_only=false`。第一次发布才会应用 systemd drop-in，使服务从 `current` 运行并允许其写发布目录下的缓存。原应用目录是首次回滚目标。

## GitHub 一次性设置

仓库已创建 `production` Environment，并只允许 `main` 分支。`main` 必须经 PR、GitHub Actions 的 `test-and-build` 检查通过且与最新 main 同步，规则覆盖管理员，禁止强推和删除。仓库目前由一人维护，必需批准人数为 0，合并前由维护者审阅代码。PR 作业只具备只读权限。生产 Secret 仅在调用 `production` Environment 的部署作业中使用。[GitHub 环境规则与密钥](https://docs.github.com/en/actions/reference/workflows-and-actions/deployments-and-environments)。

| 名称 | GitHub 位置 | 用途与安全获取方法 |
| --- | --- | --- |
| `DEPLOY_SSH_KEY` | production Secret | 专用部署账号私钥；在可信本地终端生成密钥对，公钥由服务器管理员安装，私钥只存 GitHub 环境密钥。 |
| `DEPLOY_HOST` | production Secret | 从阿里云控制台核对的实际 SSH IPv4 地址或 DNS 名称。 |
| `DEPLOY_USER` | production Secret | 实际创建的专用部署账号名。 |
| `DEPLOY_KNOWN_HOSTS` | production Secret | 与阿里云控制台或可信带外渠道核对指纹后的 OpenSSH `known_hosts` 完整行；不可只信任第一次 `ssh-keyscan` 输出。 |
| `PRODUCTION_SITE_URL` | repository Variable，已设置 | 已核实的 `https://zhongchengcars.com`，没有结尾 `/`；构建时写入公开的 robots/sitemap。 |
| `DEPLOY_ROOT` | repository Variable | 固定版本根目录 `/srv/zhongcheng-ci/site`。 |
| `DEPLOY_LOCAL_PORT` | repository Variable，已设置 | 已核实的本机 Node 端口 `3000`。 |
| `DEPLOY_SSH_PORT` | repository Variable，可选 | 实际 SSH 端口，默认 22。 |
| `PRODUCTION_DEPLOY_ENABLED` | repository Variable | 最后设为字符串 `true` 才开启生产发布；首次演练和确认前保持未设置。 |

生产数据库、验证和存储的运行时配置来自服务器本地 systemd `EnvironmentFile`。部署账号以独立组运行，直接读取环境文件和写入上传目录会在准备及 SSH 预检中被明确检查。

## 首次验证与之后的回滚

首发应检查 Actions 显示 `Deployment healthy: <提交 SHA>` 和 `Public HTTPS and PostgreSQL verified: <提交 SHA>`，随后打开首页、实际车辆详情及已有图片，使用正常账号验证后台管理页面。仅验证后台登录页或未登录跳转时，应在验收中单列。

自动健康检查失败会恢复上一版本软链接并重启。诊断可查 Actions 日志及服务器 `journalctl -u zhongcheng-used-cars.service --since '15 minutes ago'`。若需要手工恢复，先关闭生产开关并等待活动的发布作业结束，再由管理员将 `/srv/zhongcheng-ci/site/current` 原子指向上次健康版本或原始目录，运行 `sudo /usr/local/sbin/zhongcheng-restart` 并核对网站。发布目录会保留供回滚，运营时应查看剩余空间并按需清理已确认不用的历史版本。数据库迁移另行审核、备份和执行。

日后在 Codex 提出网站修改需求，完成检查后创建 PR。审核代码和 GitHub CI，再合并到 `main`；满足上述开关和安全条件的普通更新会自动发布。
