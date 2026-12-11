# Tripo Official 3D

安装 `tripo-official.yingce-plugin` 后，在渠道与模型中填写官方 API Key，地址使用 `https://openapi.tripo3d.ai/v3`。支持以下模型：

| 型号 | 上游模型 ID | 三角面范围 |
| --- | --- | --- |
| H3.1 | `v3.1-20260211` | 最多 150 万；detailed 最多 200 万；建议至少 20000 |
| P1 | `P1-20260311` | 50–20000 |
| P2 | `P2-20260801` | 48–50000 |

支持文生、单图与多视图。文生提示词最多 1024 字；单图使用一张公网图片；多视图使用 2–4 张图片，包含正面 `front`，其余视角为 `left`、`back`、`right`。未指定视角时按上述顺序映射。图片为 PNG、JPEG 或 WebP，单张不超过 20 MB。

生成参数来自 `providerOptions.tripo-official`，可调整贴图、PBR、面数、贴图质量、随机种子与模型支持的选项。关闭贴图会同时关闭 PBR。当前输出未压缩三角面 GLB，不开放四边面 FBX、meshopt 压缩、拆件、绑骨和动画等后处理。模型由宿主保存，使用渠道配置的按次报价；预览地址仅映射为可选结果，不依赖它完成模型任务。

## 协议管理校验示例

请求示例：

```json
{
  "capability": "model",
  "model": "P1-20260311",
  "operation": "text_to_model",
  "prompt": "一只低多边形木制小船",
  "providerOptions": { "tripo-official": { "texture": true, "face_limit": 5000 } }
}
```

选择轮询阶段，任务 ID 填 `example-task`，响应示例：

```json
{
  "code": 0,
  "data": {
    "task_id": "example-task",
    "status": "success",
    "output": { "model_url": "https://example.com/model.glb" }
  }
}
```

官方 `code` 非零、任务失败或完成时缺少模型 URL 均返回失败；`queued`、`running` 与未知非终态继续由宿主有界轮询。`code: 0` 的创建响应只需返回 `data.task_id`。

## 第三方协议

`../cangyuan-tripo3d.protocol.json` 是独立的完整高级 JSON，不是插件包。在请求协议管理中新建协议，标识填 `cangyuan-tripo3d`，整体粘贴该文件内容。渠道地址为 `https://direct-api.cangyuansuanli.cn`，API Key 单独填写。

支持 `tripo3d-v3.1`、`tripo3d-p1`、`tripo3d-p2` 及对应的三个 `tp1-` 型号。将上方请求的模型改为 `tripo3d-p1`，参数 namespace 改为 `cangyuan-tripo3d`，轮询示例改为：

```json
{
  "id": "example-task",
  "status": "completed",
  "data": [{ "url": "https://example.com/model.glb" }]
}
```

`tp1` 路由必须明确发送 `texture`，插件默认 `true`；关闭时省略 `pbr`、`texture_quality` 与 `delight`。普通路由关闭时发送 `pbr=false`。`tp1` 不接受 `fast` 贴图质量、随机种子与普通路由的导出参数；提示词最多 2000 字，面数下限为 500，H3.1 standard 上限 100 万。P1 上限 20000，P2 上限 50000；`symmetry` 仅适用于 `tp1-tripo3d-p2`。不支持的可选项留空。上游积分不是宿主的 Token 用量，不直接转换为宿主账单。

## 维护

`protocol.mjs` 是官方 manifest 和第三方高级 JSON 的共同维护源，生成时分别执行 `node plugin-packages/tripo-official/protocol.mjs` 和追加 `--relay`，将标准输出写入对应 JSON。官方清单生成后执行 `node plugin-packages/embed-documentation.mjs tripo-official`，将本说明与 [接口文档](docs/interface.md) 嵌入清单，再使用现有 `plugin-packages/package-selected.ps1 tripo-official` 打包。第三方 JSON 不参与插件扫描与打包。

接口依据：[官方文档](https://developers.tripo3d.ai/en/docs/introduction)、[H 系列](https://developers.tripo3d.ai/en/docs/generation-text-to-model/standard)、[P 系列](https://developers.tripo3d.ai/en/docs/generation-text-to-model/p)、[官方任务查询](https://developers.tripo3d.ai/en/docs/task-query)、[第三方 Tripo3D](https://ai.cangyuansuanli.cn/docs/chapters/tripo3d-3d)。
