# 沧元 Seedream 5.5 图层拆分接口

## 文档来源

- [Seedream 图像生成 · 5.5 官转](https://ai.cangyuansuanli.cn/docs/chapters/bytedance-seedream)
- [doubao-seedream-5-5-261028 模型](https://ai.cangyuansuanli.cn/docs/models/doubao-seedream-5-5-261028)

只适配官转模型 `doubao-seedream-5-5-261028`。普通 5.5 与 X 系列不属于本插件。

## 鉴权与创建

渠道凭证 `apiKey` 通过 `Authorization: Bearer <API_KEY>` 发送，不写入请求正文或 URL。

`POST https://direct-api.cangyuansuanli.cn/v1/images/generations`，请求类型为 `application/json`。图片作为 `images` 字符串数组发送，带参考图也使用此端点。

```json
{
  "model": "doubao-seedream-5-5-261028",
  "prompt": "拆开这张海报",
  "images": ["https://example.com/poster.png"],
  "size": "auto",
  "n": 1,
  "async": true,
  "layer_decomposition": true,
  "layer_decomposition_options": {
    "max_images": 8,
    "text_recognition": false
  },
  "response_format": "url",
  "output_format": "png"
}
```

## 参数映射与校验

| 宿主输入 | 上游字段 | 规则 |
| --- | --- | --- |
| `model` | `model` | 必须是上述精确模型 ID |
| `prompt` | `prompt` | 必填且不能只有空白 |
| `images` | `images` | 必须且只能一张有效图片引用，不允许蒙版、视频和音频 |
| `imageCount` | `n` | 固定 1；兼容宿主未显式设置数量时的 0，不允许多张请求 |
| `layerSize` | `size` | `auto / 1K / 1.5K / 2K`，默认 `auto` |
| `maxImages` | `layer_decomposition_options.max_images` | 整数 2–32，默认 8，包含底图 |
| 固定配置 | `layer_decomposition` | 始终为 `true` |
| 固定配置 | `layer_decomposition_options.text_recognition` | 始终为 `false`，宿主不展示 OCR 结果 |
| 固定配置 | `async / response_format / output_format` | `true / url / png` |

两个专用控件分别绑定到 `providerOptions.cangyuan-seedream-layers.size` 和 `providerOptions.cangyuan-seedream-layers.max_images`，模板再组装上游嵌套对象。`maxImages` 不绑定 `imageCount`，避免把图层上限当成生成任务数。

模板显式声明并省略 `quality`、`resolution` 和 `background`，避免通用字段被自动补入。特别是图层拆分不能与 `background: transparent` 同传；图层透明度由上游拆层功能产生。插件不发送比例字符串、蒙版、组图或 GIF 参数。

## 轮询与响应

固定发送 `async: true`，通过 `GET /v1/images/generations/{id}` 查询结果。任务 ID 读取 `id / task_id / data.id / data.task_id`；状态读取 `status / state / data.status`，由宿主统一归一化。

成功响应示意：

```json
{
  "id": "example-task",
  "status": "succeeded",
  "data": [
    {
      "url": "https://example.com/base.png",
      "size": "1680x2496",
      "z_index": 0,
      "background": "opaque"
    },
    {
      "url": "https://example.com/layer.png",
      "size": "709x370",
      "z_index": 1,
      "bounding_box": {"absolute": [590, 1444, 1299, 1814]},
      "name": "标题",
      "background": "transparent"
    }
  ],
  "usage": {"input_images": 1, "generated_images": 2}
}
```

读取 `data[]`，也支持异步任务将图片数组包装在 `data.data[]` 中。按响应数组顺序提取全部图片的 `url / b64_json`，声明 MIME 为 `image/png`，不按请求的 `n=1` 截断。结果标记为临时地址，交宿主下载与持久化；用量读取 `usage / data.usage`。

上游的 `z_index`、`bounding_box`、`name` 和文字识别对象不能穿过当前宿主图片结果链，因此本插件交付的是普通图片批次。图片不会自动定位、叠层或转换成可编辑文字。

错误依据 `error.code / error.message / code` 判断；提示读取 `error.message / message / data.error.message / data.message`。上游任一层失败会整单失败，插件不自动重新提交付费请求，也不截断图层伪装成成功。

## 安装后的能力设置

将模型引用上限设为 1、关闭蒙版；通用生成数量设为 1；关闭通用画幅、分辨率、质量与透明背景。保留“拆层尺寸”和“最多返回张数”专用控件。已有模型的参数不会因导入插件而自动覆盖。

使用普通图片生成或普通画布图生图入口，不使用现有“AI 图层拆分”按钮。接口认证、HTTP、出站限制、轮询与图片存储均由现有宿主执行，不附带自定义运行程序。

<!-- YINGCE_MANIFEST_CONTRACT_START -->
## Manifest 完整接口定义

以下 JSON 与插件包内实际 `manifest.json` 逐字段一致，覆盖插件身份、权限、配置、鉴权、参数、校验、创建、Agent、查询、取消、结果下载、响应和 Agent 响应映射。`documentation` 字段的值就是当前完整文档；为避免文档在自身内部无限递归，JSON 中仅用等义占位文本表示正文。

```json
{
  "apiVersion": "yingce.plugin/v2",
  "id": "cangyuan-seedream-layers",
  "name": "沧元 Seedream 5.5 图层拆分",
  "version": "1.0.0",
  "author": "影策",
  "description": "Seedream 5.5 官转单图拆层，异步返回底图与透明 PNG 图层，支持拆层尺寸和返回张数设置。",
  "permissions": [
    "generation.run",
    "media.read"
  ],
  "configuration": {
    "fields": [
      {
        "name": "apiKey",
        "type": "secret",
        "label": "沧元 API Key",
        "required": true
      }
    ]
  },
  "contributes": {
    "providers": [
      {
        "id": "cangyuan-seedream-layers",
        "label": "沧元 Seedream 5.5 图层拆分",
        "capabilities": [
          "image"
        ],
        "scopes": [
          "admin.system-channel",
          "user.custom-channel",
          "canvas",
          "creation",
          "agent"
        ],
        "baseUrl": "https://direct-api.cangyuansuanli.cn",
        "requiresPublicMediaUrls": true,
        "auth": {
          "type": "bearer",
          "field": "apiKey"
        },
        "imageParameters": [
          {
            "name": "size",
            "label": "画幅比例",
            "type": "string",
            "binding": "aspectRatio",
            "encoding": "ratio",
            "values": [
              "auto"
            ],
            "default": "auto",
            "enabled": false
          },
          {
            "name": "imageResolution",
            "label": "通用分辨率",
            "type": "string",
            "binding": "resolution",
            "enabled": false
          },
          {
            "name": "quality",
            "label": "图片质量",
            "type": "string",
            "binding": "quality",
            "enabled": false
          },
          {
            "name": "count",
            "label": "生成数量",
            "type": "integer",
            "binding": "imageCount",
            "min": 1,
            "max": 1,
            "step": 1,
            "default": 1
          },
          {
            "name": "transparentBackground",
            "label": "透明背景",
            "type": "boolean",
            "binding": "transparentBackground",
            "default": false,
            "enabled": false
          },
          {
            "name": "layerSize",
            "label": "拆层尺寸",
            "type": "string",
            "binding": "providerOptions.cangyuan-seedream-layers.size",
            "values": [
              "auto",
              "1K",
              "1.5K",
              "2K"
            ],
            "default": "auto",
            "required": true,
            "pricing": true,
            "description": "按原图自动选择，或指定拆层分辨率。"
          },
          {
            "name": "maxImages",
            "label": "最多返回张数（含底图）",
            "type": "integer",
            "binding": "providerOptions.cangyuan-seedream-layers.max_images",
            "min": 2,
            "max": 32,
            "step": 1,
            "default": 8,
            "required": true,
            "pricing": true,
            "description": "返回底图与图层的总张数上限，实际数量由模型决定。"
          }
        ],
        "parameters": [
          {
            "name": "model",
            "type": "string",
            "required": true,
            "mapping": "model",
            "description": "仅 doubao-seedream-5-5-261028。"
          },
          {
            "name": "prompt",
            "type": "string",
            "required": true,
            "mapping": "prompt",
            "description": "拆层指令，例如：拆开这张海报。"
          },
          {
            "name": "images",
            "type": "media[]",
            "required": true,
            "mapping": "images",
            "description": "必须且只能有一张源图，发送字符串数组，不支持蒙版。"
          },
          {
            "name": "imageCount",
            "type": "integer",
            "mapping": "n",
            "description": "请求数量固定为 1，返回图层数量由 maxImages 控制。"
          },
          {
            "name": "providerOptions",
            "type": "object",
            "mapping": "size / layer_decomposition_options.max_images",
            "description": "插件命名空间内的 size 与 max_images，由 layerSize 和 maxImages 绑定。"
          }
        ],
        "validations": [
          {
            "assert": {
              "$eq": [
                {
                  "$ref": "request.model"
                },
                "doubao-seedream-5-5-261028"
              ]
            },
            "message": "此插件只支持 doubao-seedream-5-5-261028 官转模型。"
          },
          {
            "assert": {
              "$gt": [
                {
                  "$len": {
                    "$trim": {
                      "$ref": "request.prompt"
                    }
                  }
                },
                0
              ]
            },
            "message": "请填写拆层指令，例如：拆开这张海报。"
          },
          {
            "assert": {
              "$eq": [
                {
                  "$len": {
                    "$ref": "request.images"
                  }
                },
                1
              ]
            },
            "message": "图层拆分必须且只能上传一张源图。"
          },
          {
            "assert": {
              "$eq": [
                {
                  "$len": {
                    "$filter": {
                      "from": {
                        "$ref": "request.images"
                      },
                      "as": "media",
                      "where": {
                        "$eq": [
                          {
                            "$ref": "media.role"
                          },
                          "mask"
                        ]
                      }
                    }
                  }
                },
                0
              ]
            },
            "message": "图层拆分不支持蒙版，请直接上传完整源图。"
          },
          {
            "assert": {
              "$gt": [
                {
                  "$len": {
                    "$trim": {
                      "$first": {
                        "$map": {
                          "from": {
                            "$ref": "request.images"
                          },
                          "as": "media",
                          "in": {
                            "$ref": "media.value"
                          }
                        }
                      }
                    }
                  }
                },
                0
              ]
            },
            "message": "源图片地址不能为空。"
          },
          {
            "assert": {
              "$and": [
                {
                  "$eq": [
                    {
                      "$len": {
                        "$ref": "request.videos"
                      }
                    },
                    0
                  ]
                },
                {
                  "$eq": [
                    {
                      "$len": {
                        "$ref": "request.audios"
                      }
                    },
                    0
                  ]
                }
              ]
            },
            "message": "图层拆分只接受图片，不支持视频或音频参考。"
          },
          {
            "assert": {
              "$in": [
                {
                  "$ref": "request.imageCount"
                },
                [
                  0,
                  1
                ]
              ]
            },
            "message": "一次拆层请求的生成数量只能为 1，请用最多返回张数设置图层上限。"
          },
          {
            "assert": {
              "$in": [
                {
                  "$lower": {
                    "$trim": {
                      "$coalesce": [
                        {
                          "$ref": "request.providerOptions.cangyuan-seedream-layers.size"
                        },
                        "auto"
                      ]
                    }
                  }
                },
                [
                  "auto",
                  "1k",
                  "1.5k",
                  "2k"
                ]
              ]
            },
            "message": "拆层尺寸只支持 auto、1K、1.5K、2K。"
          },
          {
            "assert": {
              "$in": [
                {
                  "$coalesce": [
                    {
                      "$ref": "request.providerOptions.cangyuan-seedream-layers.max_images"
                    },
                    8
                  ]
                },
                [
                  2,
                  3,
                  4,
                  5,
                  6,
                  7,
                  8,
                  9,
                  10,
                  11,
                  12,
                  13,
                  14,
                  15,
                  16,
                  17,
                  18,
                  19,
                  20,
                  21,
                  22,
                  23,
                  24,
                  25,
                  26,
                  27,
                  28,
                  29,
                  30,
                  31,
                  32
                ]
              ]
            },
            "message": "最多返回张数必须是 2–32 之间的整数（含底图）。"
          }
        ],
        "create": {
          "method": "POST",
          "path": "/v1/images/generations",
          "contentType": "application/json",
          "body": {
            "model": {
              "$ref": "request.model"
            },
            "prompt": {
              "$ref": "request.prompt"
            },
            "images": {
              "$map": {
                "from": {
                  "$sortByOrder": {
                    "$ref": "request.images"
                  }
                },
                "as": "media",
                "in": {
                  "$ref": "media.value"
                }
              }
            },
            "size": {
              "$if": {
                "condition": {
                  "$eq": [
                    {
                      "$lower": {
                        "$trim": {
                          "$coalesce": [
                            {
                              "$ref": "request.providerOptions.cangyuan-seedream-layers.size"
                            },
                            "auto"
                          ]
                        }
                      }
                    },
                    "auto"
                  ]
                },
                "then": "auto",
                "else": {
                  "$upper": {
                    "$trim": {
                      "$coalesce": [
                        {
                          "$ref": "request.providerOptions.cangyuan-seedream-layers.size"
                        },
                        "auto"
                      ]
                    }
                  }
                }
              }
            },
            "n": 1,
            "async": true,
            "layer_decomposition": true,
            "layer_decomposition_options": {
              "max_images": {
                "$coalesce": [
                  {
                    "$ref": "request.providerOptions.cangyuan-seedream-layers.max_images"
                  },
                  8
                ]
              },
              "text_recognition": false
            },
            "response_format": "url",
            "output_format": "png",
            "quality": null,
            "resolution": null,
            "background": null
          }
        },
        "poll": {
          "method": "GET",
          "path": "/v1/images/generations/{{taskId}}"
        },
        "response": {
          "taskIdPaths": [
            "id",
            "task_id",
            "data.id",
            "data.task_id"
          ],
          "statusPaths": [
            "status",
            "state",
            "data.status"
          ],
          "errorPaths": [
            "error.code",
            "error.message",
            "code"
          ],
          "messagePaths": [
            "error.message",
            "message",
            "data.error.message",
            "data.message"
          ],
          "images": {
            "$map": {
              "from": {
                "$coalesce": [
                  {
                    "$ref": "response.data.data"
                  },
                  {
                    "$ref": "response.data"
                  }
                ]
              },
              "as": "item",
              "in": {
                "url": {
                  "$omitEmpty": {
                    "$ref": "item.url"
                  }
                },
                "b64_json": {
                  "$omitEmpty": {
                    "$ref": "item.b64_json"
                  }
                },
                "mimeType": "image/png"
              }
            }
          },
          "usage": {
            "$coalesce": [
              {
                "$ref": "response.usage"
              },
              {
                "$ref": "response.data.usage"
              }
            ]
          },
          "resultEphemeral": true
        }
      }
    ]
  },
  "documentation": "<当前插件的完整 documentation，由 README.md 与 docs/interface.md 拼接而成；为避免 JSON 递归，此处不重复展开正文。>"
}
```
<!-- YINGCE_MANIFEST_CONTRACT_END -->
