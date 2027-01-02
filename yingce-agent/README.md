# yingce-agent

独立的 Agent Node 运行时。它不连接数据库，也不执行计费、审批或画布写入。

后端在 `YINGCE_AGENT_URL` 非空时把一轮会话交给本服务，并在自己的网络地址上提供一次性 bridge token。Node 只通过该 bridge 把模型、工具和事件交回 Go。远程调用失败时不会回退到后端内嵌进程，避免同一步执行两次。

等待审批期间的新模型请求通过内部 `/model` 返回 `{ "pause": true, "reason": "awaiting_approval" }`，不创建任务或计费。运行时收到后停止本轮、保存会话快照，由现有审批入口恢复；其他模型错误仍走失败路径。该暂停信号仅属于后端与运行时之间的合同，更新时需同时部署 backend 和 yingce-agent。

本地开发不设置 `YINGCE_AGENT_URL`，后端仍在本进程启动 Node。生产 Compose 必须同时提供镜像、`YINGCE_AGENT_TOKEN` 和 `YINGCE_AGENT_BRIDGE_HOST`。

内部 `POST /v1/session-slot` 使用服务令牌，在有空闲且没有排队者时为第二个并行子任务借用一个名额。成功响应保持连接，连接关闭即释放。没有名额或服务尚不支持该接口时，后端只使用当前父会话的名额串行分析。此接口不向公网开放，不接收模型或工具参数。

## 进程与容量

每个 Node 进程只执行一次会话任务，结束后退出。默认按需启动，保持现有会话限制、队列时限和进程内存限制。空闲时可设置 `YINGCE_AGENT_PREWARM=1`，用 `YINGCE_AGENT_PREWARM_TARGET` 指定 0 至 2 个预热目标。就绪前只加载静态模块，接到任务后才绑定独立目录、桥接信息与会话数据。预热失败只能在没有投递请求时换用干净进程。用户审批、页面确认和已交接的外部媒体等待由 Go 持久化。

- `YINGCE_AGENT_ADAPTIVE_ADMISSION=1` 允许资源紧张时减少准入。应用层、Redis 及运行时均执行各自的名额限制，不能用预热进程突破上限。排队以原始截止时间为准。用 `YINGCE_AGENT_MAX_QUEUE` 和 `YINGCE_AGENT_QUEUE_TIMEOUT_SECONDS` 保持两端配置一致。
- 私有镜像工作流默认在后端和独立服务构建时传入 `YINGCE_AGENT_BUILD_SDK_BUNDLE=1`，也可以手动选择 0。源码 Compose 默认值为 0。运行时另设 `YINGCE_AGENT_SDK_BUNDLE=1` 选择该产物。保留原始依赖、锁文件和声明。使用原始入口时可以单独测量 `YINGCE_AGENT_COMPILE_CACHE=1`，首次填充和退出开销也要计入。
- 指定打包入口后，缺失产物或缺件会使用原始入口。摘要、版本、文件类型或导入校验失败将拒绝加载。管理后台系统性能页显示最近一次校验状态。
- `YINGCE_AGENT_MODEL_RUNTIME=memory` 只改变本轮配置的存储方式。原始配置用 `file`。后端与独立服务都升级后，可在后端分别试用 `YINGCE_AGENT_SNAPSHOT_DELTA=1` 和 `YINGCE_AGENT_TOOL_SCHEMA_REF=1`。它们不改变工具授权，历史快照仍可全量读取。
- `YINGCE_AGENT_METRICS=1` 用于隔离性能测试。区分预热准备、请求排队、模型等待和子进程退出，不用就绪后的单次命中估算持续吞吐。

多实例应共享应用数据库和 Redis，每个后端的 `YINGCE_AGENT_BRIDGE_HOST` 应从其指定服务直接回到发起实例。升级或回退请先停接新任务、排空运行中的实例和等待器，核对原任务、订单与回执后再成组切换。旧版不能和采用运行租约的后端同时接单。关闭上述可选项时保留数据库迁移和已保存的会话记录。

## 新安装与回退

两个镜像的构建流程都以应用账号在断网环境运行 `node agent-bootstrap.mjs --verify-sdk-bundle`，校验锁文件、入口、打包代码、NOTICE、外置依赖、PNG 编解码和内存配置，并执行一次不含用户信息的预热握手。仅通过校验的打包镜像带有值为 1 的 `io.wsyh.agent.sdk-verified-v1` 标签。该标签用于识别构建能力，不能替代镜像来源和摘要校验。

`scripts/install-server-image.sh` 仅在首次创建配置时，核对两份固定摘要的 Linux 镜像具有相同提交标识与验证标签。部署模板具备相应环境变量且管理员未指定相关配置时，才自动设置打包入口和内存配置。可用逻辑处理器至少 2 个、可见内存至少 8 GiB 且当前可用至少 2 GiB 时允许预热 1 个进程，运行时仍根据实际余量决定是否预热。已有安装保留原配置。全局运行策略初始为 8，管理后台显示保存值、服务上限和当前准入上限。两核四 GiB 环境可先在隔离环境比较 2 和 4 个名额，再调整运行策略。

须在停止接单并等待正在执行的任务完成后操作。在部署目录内使用下面这一条命令可以临时绕过可选优化并重建对应服务，保留原配置文件。确认需要持久关闭时，同步将配置文件中的相应值设为下列值。没有自动更新或数据库回退步骤。

```sh
YINGCE_AGENT_PREWARM=0 YINGCE_AGENT_PREWARM_TARGET=0 YINGCE_AGENT_COMPILE_CACHE=0 YINGCE_AGENT_SDK_BUNDLE=0 YINGCE_AGENT_ADAPTIVE_ADMISSION=0 YINGCE_AGENT_MODEL_RUNTIME=file YINGCE_AGENT_METRICS=0 YINGCE_AGENT_SNAPSHOT_DELTA=0 YINGCE_AGENT_TOOL_SCHEMA_REF=0 docker compose --env-file .env -f docker-compose.deploy.yml up -d --no-deps --force-recreate --wait yingce-agent backend
```
