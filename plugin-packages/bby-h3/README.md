# BBY H3插件

接入 [BYY 开发者 API](https://byy.jj.link/developers) 的 H3 视频接口，版本 `1.0.2`。

在影策插件管理导入 `bby-h3.yingce-plugin` 并启用，在视频渠道选择「BBY H3插件」。服务地址填写 `https://byy.jj.link`，填入该站工作区的 API Key。不要在服务地址重复添加 `/api/h3`。

创建和查询请求固定使用域名根路径下的 `/api/h3/v2/`，不自动添加 `/v1`。已安装旧版时，重新导入此版本插件包即可更新，无需升级宿主。

模型可填写 `MiniMax-H3`、`h3-video-flex`、`h3-video-prism` 或首尾帧模型 `h3-video-frames`；实际可用模型与参数组合以携带密钥查询 `/api/open/v1/models` 的结果为准。插件没有模型白名单。

支持文生视频和模型允许的图片、视频、音频参考。素材必须先发布为上游可读取的公网 HTTPS 地址。首尾帧使用 `h3-video-frames`，至少提供一帧，可仅首帧、仅尾帧或同时提供；不能混入普通参考图、参考视频或音频。各模型数量、时长和分辨率组合由渠道模型能力与上游校验。

请求包含 `model`、`content`、`duration`、`resolution`、`ratio`，未填写的可选参数省略。「提示词优化」通过 `extra.prompt_expansion_mode` 传递：开启为 `balanced`，关闭为 `disabled`，默认关闭。管理员可设置默认值和每次优化的附加价格，开启且视频任务成功时在基础视频费用之外加收一次。按需使用 `@图片1`、`@视频1`、`@音频1` 引用素材，插件不改写提示词。未提供忽略视频原声开关，音频编号遵循上游实际素材映射。

成功结果交给影策转存，不能把上游临时链接当作永久素材地址。完整字段与响应规则见 [接口说明](docs/interface.md)。

重新打包：

```powershell
node plugin-packages/embed-documentation.mjs bby-h3
& ./plugin-packages/package-selected.ps1 bby-h3
```
