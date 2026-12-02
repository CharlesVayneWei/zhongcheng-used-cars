# 众成二手车 GitHub Actions 部署

## 已核实的架构

仓库使用 Next.js 16 standalone、Node.js 24、pnpm 11.25、PostgreSQL 16。阿里云服务器用 `zhongcheng-used-cars.service` 以 `zhongcheng` 用户运行 `/usr/bin/node server.js`，端口 3000。systemd 从 `/etc/zhongcheng-used-cars.env` 读取运行时配置，并使用 `ProtectSystem=strict`。上传目录是 `/var/lib/zhongcheng/uploads`。CI 产物面向 Linux x86_64 和 Node.js 24。

公开网站为 `https://zhongchengcars.com`。发布目录根路径为 `/srv/zhongcheng-ci/site`，自动发布由 `current` 软链接选择版本。原应用目录为 `/var/www/zhongcheng-used-cars/.next/standalone`，作为首次切换的回滚目标。环境文件由 `root:zhongcheng` 持有，部署账号仅可写发布目录。

首次切换前，原应用目录无版本标记。旧 Git 工作树的 HEAD 为 `698ce8f1edb5e91c606b0a8a29d7dff1e9740c7a`，原目录中实际运行的 `server.js` SHA-256 为 `463d44dc8cf246fe061beb7af8f4f33033f4470a580b3447d7929cb90478622b`。回滚使用原运行目录及保留的构建文件。

2026-12-02 首发的 SHA 为 `0fa4611469fc400a666fe456cb1865c5ee488198`。已验证 Actions、应用内网端口、本机 Nginx HTTPS 和公网健康检查一致。首发时维护者确认尚无正式业务数据，采用原应用、生产环境文件和原 systemd 服务配置作为恢复保障。以后有正式业务数据时，应在影响数据的变更前核实独立备份及恢复能力。站点最新版本以实际健康响应为准。[首发 Actions 日志](https://github.com/CharlesVayneWei/zhongcheng-used-cars/actions/runs/46826177711)。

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

### 源站与公网验收

将 Actions 日志中的发布 SHA 与以下响应比对。第二条在服务器执行，用本机 Nginx 处理公开域名的 TLS 和路由，从而绕过 CDN。

```bash
curl -fsS --max-time 10 https://zhongchengcars.com/api/health
curl -fsS --max-time 10 --noproxy '*' \
  --resolve zhongchengcars.com:443:127.0.0.1 https://zhongchengcars.com/api/health
```

`ok: true` 表示应用实际执行了 PostgreSQL 连通检查。再抽查首页、列表、现有车辆详情、原图、后台登录及已授权的只读后台。线上无车辆或缺少可用的合法会话时，对应项记录为未验证。自动回滚路径由 Linux CI 的失败注入模拟检验，除非维护者明确授权生产演练，否则用读状态和日志验收生产。

### 故障排查

| 现象 | 处理 |
| --- | --- |
| PR 合并后部署作业跳过 | 检查是否为 `main`、仓库发布开关、生产网址和此次 push 内的迁移变更。 |
| 环境密钥或主机指纹校验失败 | 检查 `production` 环境只允许 `main`、四项密钥存在、工作流作业直接绑定该环境。在生产开关关闭时可先运行 `ssh_check_only=true`。主机密钥变动须通过可信渠道重新核对。 |
| 构建或上传失败 | 查 Actions 对应步骤。核对发布目录空间和权限，可先用 SSH 预检重现传输问题。 |
| 本机健康检查失败 | 核对 Actions 是否显示旧版本已恢复，检查 `current`、systemd 状态和本机响应。journal 有访问限制，由授权管理员查看。 |
| 仅公网健康检查失败 | 对比本机 Nginx HTTPS 和公网响应，检查 DNS、TLS 和缓存规则。确认当前线上 SHA 后再决定回滚。 |

### 紧急手工回滚

由授权管理员操作。先关闭 `PRODUCTION_DEPLOY_ENABLED` 并等待活动发布结束。锁定发布目录，将 `current` 原子移回已核实的旧版本，再运行固定重启助手。使用旧式目录时，助手会恢复原始 systemd 配置。示例中的 `GOOD_RELEASE` 取自此前已验收的发布日志或首次接管记录。

```bash
(
  set -e
  ROOT=/srv/zhongcheng-ci/site
  GOOD_RELEASE='/var/www/zhongcheng-used-cars/.next/standalone'
  test -f "$GOOD_RELEASE/server.js"
  exec 9>>"$ROOT/.deploy.lock"
  flock -n 9
  ln -s -- "$GOOD_RELEASE" "$ROOT/.manual-rollback-$$"
  mv -Tf -- "$ROOT/.manual-rollback-$$" "$ROOT/current"
  sudo /usr/local/sbin/zhongcheng-restart
)
```

恢复后核对 `readlink -e /srv/zhongcheng-ci/site/current`、`systemctl is-active zhongcheng-used-cars` 及公网响应。此回滚只操作应用。数据库、图片、环境文件的恢复使用单独保存的受保护备份，先做独立恢复验证，再取得覆盖生产数据的明确授权。
