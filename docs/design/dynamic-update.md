# 服务动态更新设计

## 已实现：私有仓库在线更新

现有「系统更新」页面可复用 Host Updater 跟随私有 GitHub 仓库。`CANVAS_UPDATER_REPOSITORY` 使用 `owner/repository`，对应镜像固定为 `ghcr.io/owner/repository-web`、`-backend`、`-yingce-agent`。不配置时仍使用官方仓库。仓库变更会清除已缓存的 Release；备份和回退记录保留。

日常修改在各自聊天中完成专项验证、添加 `.changes/` 更新记录并提交上传，普通推送不会构建镜像或发布版本。多个聊天共用一个工作区时依次提交，且只提交自己的改动；并行开发优先使用独立工作区。记录格式见 [.changes/README.md](../../.changes/README.md)。

需要发版时，在 GitHub 的 Actions 中选择 `Publish private container images` → `Run workflow` → `codex/local-custom`，手动启动 `.github/workflows/publish-private-images.yml`。所选分支的提交在启动时固定，后续推送不混入本轮。默认版本为 `VERSION` 加运行编号，例如 `v1.8.3.4`；需要固定版本时可在 `release_version` 输入 `v1.8.6`，工作流会校验它高于已有正式 Release 且未被占用。普通上传不会消耗发布编号。不要降低 `VERSION` 或重置运行编号。已发布版本重跑不会覆盖镜像或 Release。原 `publish-images.yml` 的构建任务只在官方仓库执行，不会在私有仓库因推送 main 或版本标签而启动镜像构建。

发布前使用 `scripts/collect-release-notes.mjs` 查找上一个已发布正式版本，要求其标签是目标提交的祖先，只收集两者之间新增的记录；首次没有 Release 时收集全部记录。记录分类汇总、去重后作为本轮固定的 Release 正文，前端格式检查也以同一个基准检查累计改动。无新增记录、修改已发布记录、无权限读取 Release 或更新记录不符合格式时停止发布。更新日志只展示功能和使用变化；镜像摘要、提交和平台信息保留在机器可读附件中，不进入更新日志。

三个 `linux/amd64` 镜像使用相同版本号构建，同时保留提交 SHA 标签；生产更新使用版本标签拉取后固定为仓库 digest。三个镜像都完成后，工作流构建 Host Updater，上传 `open-ai-canvas-host-updater-linux-amd64`、`docker-compose.deploy.yml`、`install-host-updater.sh`、`image-digests.json` 和 `SHA256SUMS`，最后才将草稿 Release 发布。失败或未完成的草稿不会出现在更新页面。此私有工作流只发布 amd64 平台。

### 万世映画私有仓库改名与在线更新

万世映画使用私有仓库 [lckeji1314/wsyh](https://github.com/lckeji1314/wsyh)。宿主机的更新源为 `CANVAS_UPDATER_REPOSITORY="lckeji1314/wsyh"`。修改站点品牌或源码构建标签不会切换已部署的应用。

| 组件 | GHCR 镜像 | 部署变量 |
| --- | --- | --- |
| 前端 | `ghcr.io/lckeji1314/wsyh-web` | `CANVAS_WEB_IMAGE` |
| 后端和迁移 | `ghcr.io/lckeji1314/wsyh-backend` | `CANVAS_BACKEND_IMAGE` |
| 独立助手 | `ghcr.io/lckeji1314/wsyh-yingce-agent` | `CANVAS_YINGCE_AGENT_IMAGE` |

1. **核对现状。** 确认没有执行中的更新或回退。记录当前 Release、三个镜像的完整摘要及回退所需的旧包，保留私有访问权限和备份。先在新前缀准备当前版本的三个私有镜像，核验版本标签、平台和清单摘要，并以更新器的 Docker 配置验证可读性。检查发布工作流对新包的写入权限。不要仅替换旧摘要前面的仓库名。
2. **在同一维护窗口切换。** 备份宿主机更新器配置，保留原有访问权限。重命名原 GitHub 仓库后，将本地 `origin` 指向 `https://github.com/lckeji1314/wsyh.git`，检查分支和标签。宿主机仅将 `/etc/open-ai-canvas-updater.env` 中的 `CANVAS_UPDATER_REPOSITORY` 改为 `lckeji1314/wsyh`，再重启 `open-ai-canvas-updater.service`。保留部署目录、Compose 项目名、数据卷、业务容器、当前应用的 `.env` 和历史摘要。不要依赖旧地址的网页跳转下载私有附件。
3. **复核后再发版。** 后台检查更新应返回新仓库及正确版本。验证私有 Release 附件可下载，三项镜像可按摘要拉取。检查失败时暂停发版，恢复可用的仓库名称、更新器配置和本地远端地址。改名本身不需要恢复数据库。保留原发布附件，旧镜像在回退仍依赖它们时不得删除。

官方同步继续使用 `upstream` 指向 `https://github.com/ddcat-ai/open-ai-canvas.git`，私有开发和发版分支保持 `codex/local-custom`。安装脚本的官方公开下载地址不适合直接重装私有部署。已部署服务器改名仅调整更新来源，首次接入私有仓库见下节。

### 一次性接入

先确认现有 Compose、数据库和数据挂载，并确认后台没有正在执行的升级或回退。应用仍运行官方版本时，可以先更换宿主机更新器，再通过已有后台页面升级应用；安装更新器不会改写当前应用的 `CANVAS_IMAGE_TAG` 或切换容器。

需要两种读取权限：

- GitHub 仓库读取：Fine-grained PAT 只选择目标仓库，授予 `Contents: Read-only`，通过 `CANVAS_UPDATER_GITHUB_TOKEN` 提供给更新器，用于 Release、Compose 和附件读取。
- GHCR 镜像读取：拥有目标私有包访问权的 classic PAT，授予 `read:packages`。先在宿主机以安装更新器的用户执行 `docker login ghcr.io --password-stdin`。

从已发布的目标 Release 下载并校验安装脚本，然后在宿主机设置 `REPOSITORY=owner/repository`、`UPDATER_RELEASE_TAG=目标Release标签`，用隐藏输入读取并导出 `CANVAS_UPDATER_GITHUB_TOKEN`，再执行 `bash install-host-updater.sh`。需要 root、Python 3、systemd，以及原部署的 `.env` 和 `docker-compose.deploy.yml`。不要将 Token 写入命令历史、代码或 URL。缺少 `UPDATER_RELEASE_TAG` 时沿用当前应用版本，仅适合该版本也存在于目标仓库的场景。

安装脚本将仓库、Token 和安装目录写入权限为 `0600` 的 `/etc/open-ai-canvas-updater.env`。服务启用了 `ProtectHome=true`，因此脚本只将宿主机 Docker 配置中的 GHCR 内联凭据复制到 `/var/lib/open-ai-canvas-updater/docker/config.json`，权限为 `0600`、目录为 `0700`，并设置服务的 `DOCKER_CONFIG`。如果宿主机使用 credential helper，应单独对这个目录执行 Docker 登录；只复制 helper 配置不足以提供凭据。Token 过期时更新对应凭据即可。

首次接入成功后，在后台点击「检查更新」确认仓库和目标版本，再点击「开始更新」。更新器会下载目标 Compose 与更新器附件，校验 SHA-256，拉取并校验镜像，排空服务、备份 PostgreSQL 与后端数据目录、执行迁移、切换容器并验证运行版本及稳定窗口。失败继续沿用现有回退机制。HTTP 下载只向 GitHub API 发送 Token，跳转到 GitHub 附件存储时去掉 Token，拒绝 HTTP 或非 GitHub 存储主机的重定向。

以下章节保留后续架构规划；例如签名清单、维护窗口和无人值守升级不代表当前已经实现。当前发布附件中的 `image-digests.json` 用于核对构建产物，不是签名清单。

## 目标与边界

动态更新面向使用官方 Docker Compose 部署的自托管实例。管理员可在后台查看当前版本、GitHub Release 新版本和更新日志，并发起一次受控升级。升级必须满足：同一时刻只有一个更新任务、数据库和数据目录有可恢复备份、迁移失败不启动新服务、健康检查失败自动恢复旧镜像、业务 Backend 不直接持有 Docker Socket。

源码部署、Kubernetes、Portainer 或用户自行修改过编排文件的实例第一阶段只提供版本检查和手工升级指引，不自动接管宿主机。

## 组件边界

```text
管理后台
  -> Backend 更新 API（鉴权、状态展示、审计）
      -> Host Updater（宿主机最小权限守护进程）
          -> GitHub Release / OCI Registry
          -> Docker Compose
          -> PostgreSQL / 数据卷备份
```

- Backend 负责管理员权限、Release 信息缓存、更新任务展示和审计，不执行 Docker 命令。
- Host Updater 负责下载、验签、备份、迁移、切换、健康验证和回退；只接受本机 Unix Socket 或随机高强度 Token 鉴权请求。
- `migrate-schema` 是唯一结构迁移入口。生产 Backend 使用 `CANVAS_AUTO_MIGRATE=false`，只校验 Schema 与当前二进制兼容。
- 官方 Release 发布不可变镜像摘要和更新清单；Updater 不执行 Release 文本中的任意命令或脚本。

## Release 清单

每个正式 Release 附带机器可读的 `update-manifest.json`，至少包含：

| 字段 | 用途 |
| --- | --- |
| `version`、`channel`、`publishedAt` | 版本比较和稳定版/测试版通道 |
| `minimumUpdaterVersion` | 阻止旧 Updater 执行不理解的新协议 |
| `images` | Web、Backend 镜像及不可变 digest |
| `schemaVersion`、`minimumRollbackSchemaVersion` | 升级前兼容性和可回退性判断 |
| `composeRevision` | 确认当前部署模板是否受支持 |
| `releaseNotesUrl` | 后台展示更新日志 |
| `signature` | 对规范化清单做签名，防止供应链篡改 |

版本比较使用语义化版本，正式通道默认忽略 prerelease。GitHub API 使用 ETag 和超时缓存，网络失败只显示“检查失败”，不会影响当前服务。

## 升级状态机

```text
idle -> checking -> preflight -> draining -> backup -> pulling
     -> migrating -> switching -> verifying -> succeeded
                       |             |            |
                       +---------- failed --------+
                                      |
                                  rolling_back
                                      |
                         rolled_back / manual_intervention
```

更新任务和每一步结果持久化到宿主机，不只保存在正在被替换的 Backend 中。Updater 使用文件锁保证单实例执行，并为每次更新生成 operation ID，重复点击只返回同一任务。

### 预检

1. 校验管理员请求、更新通道、Release 签名、镜像 digest 和磁盘空间。
2. 确认当前 Compose revision、数据目录、数据库连接和备份目录可访问。
3. 检查当前 Schema、目标 Schema 与回退兼容窗口；不满足时在停机前拒绝更新。
4. 拉取目标镜像但不切换，确认目标 Backend 内含期望版本的 `migrate-schema`。

### 排空与备份

Updater 先让 Backend 进入 drain。Readiness 立即变为 503，新生成任务返回可重试错误；周期 Worker 停止领取任务，已执行任务在 `CANVAS_SHUTDOWN_TIMEOUT` 内完成。随后执行 PostgreSQL 一致性备份、SQLite 文件快照和数据目录增量快照，并记录备份校验和。备份失败不得继续迁移。

### 迁移与切换

目标镜像以一次性容器执行 `migrate-schema up`。迁移整批运行在事务中，PostgreSQL 使用事务级 advisory lock；迁移实现与 `schema_migrations` 记录的名称或 checksum 不一致时立即失败。迁移成功后才切换 Web/Backend 镜像，并保持旧镜像 digest 与旧 Compose 配置可用。

### 健康验证

切换后依次验证：

1. `/api/health/startup` 成功；
2. `/api/health/ready` 连续多次成功；
3. `/api/system/version` 与目标 Release、Schema 版本一致；
4. 可选的登录态只读冒烟检查成功。

单次 200 不视为升级成功。只有在稳定窗口内连续通过后才标记成功并清理临时资源。

## 回退策略

回退分为两类：

- **镜像回退**：目标版本未修改 Schema，或新 Schema 仍兼容旧 Backend，直接恢复旧镜像和 Compose 配置并再次验证健康状态。
- **数据回退**：迁移包含破坏性或不可向后兼容变更，停止所有业务容器后恢复数据库和数据目录快照，再启动旧镜像。该过程会丢弃升级开始后的新写入，因此升级期间必须保持写流量关闭。

迁移设计默认采用 expand/contract：先新增字段/表并保持旧版本可读，至少跨一个发布周期后再清理旧结构。无法做到向后兼容的 Release 必须在清单中标记维护窗口和数据回退要求，后台需要二次确认。自动回退失败时保持服务停止并输出明确的备份位置、失败步骤和人工恢复命令，不反复重试破坏现场。

## 后台能力

第一阶段后台提供：当前版本、目标版本、发布时间、更新日志、通道、检查时间、升级前检查结果、更新进度、失败原因、回退结果和审计记录。只有超级管理员可发起更新；普通管理员只读。危险状态不提供“强制跳过迁移/备份/验签”入口。

建议 API：

- `GET /api/admin/system/update-status`
- `POST /api/admin/system/check-update`
- `POST /api/admin/system/update`
- `GET /api/admin/system/update-operations/:id`
- `POST /api/admin/system/update-operations/:id/rollback`

## 分阶段实施

### P0：可升级运行基础

- 权威 BuildInfo 与 `/api/system/version`；
- 分层健康检查和 Worker drain；
- 版本化、事务化的 `schema_migrations` 与独立迁移命令；
- 生产 Compose 的 migrate job、停止宽限期和 Release 版本门禁。

### P1：只读检查更新

- Backend 缓存 GitHub Release/manifest；
- 管理后台展示版本、更新日志、部署类型和自动更新可用性；
- 无 Host Updater 的部署只展示手工更新指引。

### P2：Host Updater 与手动升级

- 独立最小权限进程、操作锁、持久化状态、备份、镜像切换和健康回退；
- 后台实时展示进度，先在 PostgreSQL 官方 Compose 上灰度；
- SQLite 和自定义数据目录在备份/恢复验证完成后开放。

### P3：自动调度

- 支持维护窗口、稳定版通道、失败通知和延迟发布；
- 默认关闭无人值守升级；涉及破坏性迁移的版本始终要求人工确认。
