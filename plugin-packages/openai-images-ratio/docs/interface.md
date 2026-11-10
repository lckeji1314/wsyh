# OpenAI Images（比例 size）接口

## 协议身份

- 插件 ID：`openai-images-ratio`
- Provider ID：`openai-image-ratio`
- 能力：`image`
- 渠道 Base URL：按兼容服务配置；本次提供文档为 `https://direct-api.cangyuansuanli.cn`。这不是原生 OpenAI Images 同步协议。
- 鉴权：`Authorization: Bearer <API Key>`
- 文生图：`POST /v1/images/generations`
- 图生图：`POST /v1/images/edits`
- 异步查询：文生图和图生图均使用 `GET /v1/images/generations/{id}`

## 参数

| 参数 | 规则 |
| --- | --- |
| `model` | 上游模型 ID。 |
| `prompt` | 图片提示词。 |
| `images` | 按宿主 order 排序；GPT Image 2.6 带 k、超分和 -x 型号使用 HTTPS 字符串数组，GIF/SVG 和通用兼容型号使用 image_url 对象。有图走 edits。宿主需能签发可访问的引用 URL。 |
| `mask` | 宿主 mask role；已知 GPT Image 2.6 型号只允许 -x 静图，发送 HTTPS URL，GIF/SVG 拒绝蒙版；通用兼容型号保留对象结构。 |
| `n` | 由现有生成数量传递，默认 1；已知 GPT Image 2.6 带 k 和超分静图仅允许 1。GIF 的 n 是动图份数。 |
| `size` | 共享比例列表（`ratioScope: "shared"`），对全部分辨率档位生效。建议项为 auto、1:1、5:4、4:5、7:6、4:3、3:4、3:2、2:3、16:9、9:16、21:9、9:21，默认 1:1；管理员可增删其他合法正整数比例。选择值原样发送，不做约分或改写；空值/auto 不发送。GIF 不发送 size。 |
| `quality` | 预设 auto、low、medium、high、xhigh、max，默认 auto；管理员按模型支持范围选择。原样传递已选质量，空值/auto 省略；GPT Image 2.6 web、超分和 GIF 请求不发送。 |
| `resolution` | 通用兼容型号可选；已知 GPT Image 2.6 型号不发送，档位由具体公共模型名确定。 |
| `output_format` | 固定为 png、jpeg、webp、gif、svg，默认 png；后台可选择其中的支持项，不支持自由输入。 |
| `frame_count` | 仅 `output_format=gif` 时发送；默认 9，范围 2–16。 |
| `frame_duration_ms` | 仅 `output_format=gif` 时发送；默认 200，范围 20–655350，步长 10。 |
| `async` | 插件固定发送 `true`，不作为用户图片参数。 |
| `response_format` | 固定 url；不重复提供用户返回格式控件。 |

`outputFormat` 声明五个固定枚举，管理员在现有“支持值”多选框勾选模型支持的格式，保存后用户端显示所选值。升级保留已有选择；旧配置留空或包含五项之外的格式时，需重新选择并保存。GIF 参数在旧前端会始终显示，说明文字标明仅用于 GIF，真正发请求时才按输出格式过滤。帧数和每帧时长的范围及类型在插件参数合同和直接选项校验两侧限制，明确的 0 或非法步长不会被偷偷替换为默认值。

插件目录列出完整固定比例，新建模型切换协议时由现有宿主默认选择六个常用比例，默认输出 1:1；已保存的管理员选择保持。没有增加自由比例输入，也没有修改宿主代码。

GPT Image 2.6 的 GIF/SVG 仅支持无后缀 `gpt-image-2.6`；本插件不添加 -x 需要的 series/tier 控件。禁止把支持 GIF 的说明套用到 flare-1k 等静图型号。已知型号不发送 moderation、style、user、output_compression；通用兼容型号保留这些旧可选字段。

## 创建请求与响应

创建使用 JSON，不使用 multipart。通过 id/task_id 或 data.id/data.task_id 读取任务号，status/state/data.status 读取状态，error.message/message 读取错误。明确 queued/pending 等状态只表示受理；直接返回图片也可按同步结果消费。文档未提供完整响应样例，这些响应兼容路径需要真实上游联调。

成功查询时，插件读取 data 数组（也支持外层信封的 data.data）：

- `data[].url` → 宿主图片 URL；
- `data[].b64_json` → Base64 数据 URL；优先采用响应声明的 mime_type/output_format，没有格式信息时沿用 PNG。请求固定 url，Base64 仅保留为响应兼容路径；
- `usage` → 统一用量字段。

error.code 或顶层 code 非成功值会标记失败。结果标记为临时媒体，由宿主下载保存。没有状态和没有结果不能推断成功；即使上游声称完成却没有媒体，宿主最终也会报告无结果。GIF/SVG 的存储与预览未做真实服务验收。

## GIF 示例

```json
{
  "model": "your-image-model",
  "prompt": "固定镜头下红色立方体缓慢旋转，无文字",
  "n": 1,
  "output_format": "gif",
  "frame_count": 8,
  "frame_duration_ms": 100,
  "response_format": "url",
  "async": true
}
```

<!-- YINGCE_MANIFEST_CONTRACT_START -->
## Manifest 完整接口定义

以下 JSON 与插件包内实际 `manifest.json` 逐字段一致，覆盖插件身份、权限、配置、鉴权、参数、校验、创建、Agent、查询、取消、结果下载、响应和 Agent 响应映射。`documentation` 字段的值就是当前完整文档；为避免文档在自身内部无限递归，JSON 中仅用等义占位文本表示正文。

```json
{
  "apiVersion": "yingce.plugin/v2",
  "id": "openai-images-ratio",
  "name": "OpenAI Images（比例 size）",
  "version": "1.1.3",
  "author": "影策",
  "description": "OpenAI Images 比例 size 兼容协议，支持常用及扩展宽高比、GIF 帧参数和异步结果查询。",
  "permissions": [
    "generation.run",
    "media.read"
  ],
  "configuration": {
    "fields": [
      {
        "name": "apiKey",
        "type": "secret",
        "label": "API Key",
        "required": true
      }
    ]
  },
  "contributes": {
    "providers": [
      {
        "id": "openai-image-ratio",
        "label": "OpenAI Images（比例 size）",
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
        "baseUrl": "https://api.openai.com",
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
            "ratioScope": "shared",
            "pricing": true,
            "suggestedValues": [
              "auto",
              "1:1",
              "5:4",
              "4:5",
              "7:6",
              "4:3",
              "3:4",
              "3:2",
              "2:3",
              "16:9",
              "9:16",
              "21:9",
              "9:21"
            ],
            "default": "1:1"
          },
          {
            "name": "imageResolution",
            "label": "分辨率",
            "type": "string",
            "binding": "resolution",
            "enabled": false,
            "pricing": true
          },
          {
            "name": "quality",
            "label": "图片质量",
            "type": "string",
            "binding": "quality",
            "pricing": true,
            "values": [
              "auto",
              "low",
              "medium",
              "high",
              "xhigh",
              "max"
            ],
            "default": "auto"
          },
          {
            "name": "count",
            "label": "生成数量",
            "type": "integer",
            "binding": "imageCount",
            "min": 1,
            "max": 100,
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
            "name": "outputFormat",
            "label": "输出格式",
            "type": "string",
            "binding": "providerOptions.openai-image-ratio.output_format",
            "values": [
              "png",
              "jpeg",
              "webp",
              "gif",
              "svg"
            ],
            "default": "png",
            "enabled": true,
            "maxLength": 16,
            "description": "选择文件格式。GIF 为动图，SVG 为矢量图；可用格式取决于所选模型。"
          },
          {
            "name": "outputCompression",
            "label": "压缩质量",
            "type": "integer",
            "binding": "providerOptions.openai-image-ratio.output_compression",
            "min": 0,
            "max": 100,
            "step": 1,
            "enabled": false
          },
          {
            "name": "frameCount",
            "label": "GIF 帧数",
            "type": "integer",
            "binding": "providerOptions.openai-image-ratio.frame_count",
            "min": 2,
            "max": 16,
            "step": 1,
            "default": 9,
            "description": "仅 GIF 输出使用；控制一条 GIF 包含的帧数。"
          },
          {
            "name": "frameDurationMs",
            "label": "GIF 每帧时长（毫秒）",
            "type": "integer",
            "binding": "providerOptions.openai-image-ratio.frame_duration_ms",
            "min": 20,
            "max": 655350,
            "step": 10,
            "default": 200,
            "description": "仅 GIF 使用；数值越小，播放越快。"
          }
        ],
        "parameters": [
          {
            "name": "model",
            "type": "string",
            "required": true,
            "mapping": "model",
            "description": "图片模型 ID。"
          },
          {
            "name": "prompt",
            "type": "string",
            "required": true,
            "mapping": "prompt",
            "description": "图片提示词。"
          },
          {
            "name": "images",
            "type": "media[]",
            "required": false,
            "mapping": "images / mask",
            "description": "GPT Image 2.6 的带档位、超分、x 型号使用 HTTPS 字符串；GIF/SVG 和通用兼容型号使用 image_url 对象。"
          },
          {
            "name": "imageCount",
            "type": "integer",
            "required": false,
            "mapping": "n/sample_count",
            "description": "输出数量。"
          },
          {
            "name": "aspectRatio",
            "type": "string",
            "required": false,
            "mapping": "size",
            "description": "只发送当前选择的画幅比例，原样传给上游；空值/auto 及 GIF 省略 size。"
          },
          {
            "name": "resolution",
            "type": "string",
            "required": false,
            "mapping": "resolution/imageSize",
            "description": "通用兼容服务可选字段；GPT Image 2.6 型号不发送 resolution，档位由模型名决定。"
          },
          {
            "name": "quality",
            "type": "string",
            "required": false,
            "mapping": "quality",
            "description": "质量档位。"
          },
          {
            "name": "providerOptions",
            "type": "object",
            "required": false,
            "mapping": "provider-specific fields",
            "description": "插件命名空间内的厂商扩展字段。"
          }
        ],
        "create": {
          "method": "POST",
          "path": "/v1/images/generations",
          "pathTemplate": {
            "$if": {
              "condition": {
                "$gt": [
                  {
                    "$len": {
                      "$ref": "request.images"
                    }
                  },
                  0
                ]
              },
              "then": "/v1/images/edits",
              "else": "/v1/images/generations"
            }
          },
          "contentType": "application/json",
          "body": {
            "model": {
              "$ref": "request.model"
            },
            "prompt": {
              "$ref": "request.prompt"
            },
            "images": {
              "$if": {
                "condition": {
                  "$gt": [
                    {
                      "$len": {
                        "$filter": {
                          "from": {
                            "$sortByOrder": {
                              "$ref": "request.images"
                            }
                          },
                          "as": "media",
                          "where": {
                            "$ne": [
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
                "then": {
                  "$map": {
                    "from": {
                      "$filter": {
                        "from": {
                          "$sortByOrder": {
                            "$ref": "request.images"
                          }
                        },
                        "as": "media",
                        "where": {
                          "$ne": [
                            {
                              "$ref": "media.role"
                            },
                            "mask"
                          ]
                        }
                      }
                    },
                    "as": "media",
                    "in": {
                      "$if": {
                        "condition": {
                          "$in": [
                            {
                              "$ref": "request.model"
                            },
                            [
                              "gpt-image-2.6-x",
                              "gpt-image-2.6-flare",
                              "gpt-image-2.6-sunburst",
                              "gpt-image-2.6-flare-1k",
                              "gpt-image-2.6-flare-2k",
                              "gpt-image-2.6-flare-4k",
                              "gpt-image-2.6-sunburst-1k",
                              "gpt-image-2.6-sunburst-2k",
                              "gpt-image-2.6-sunburst-4k"
                            ]
                          ]
                        },
                        "then": {
                          "$ref": "media.value"
                        },
                        "else": {
                          "image_url": {
                            "$ref": "media.value"
                          }
                        }
                      }
                    }
                  }
                },
                "else": null
              }
            },
            "mask": {
              "$if": {
                "condition": {
                  "$gt": [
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
                "then": {
                  "$if": {
                    "condition": {
                      "$eq": [
                        {
                          "$ref": "request.model"
                        },
                        "gpt-image-2.6-x"
                      ]
                    },
                    "then": {
                      "$first": {
                        "$map": {
                          "from": {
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
                          },
                          "as": "media",
                          "in": {
                            "$ref": "media.value"
                          }
                        }
                      }
                    },
                    "else": {
                      "image_url": {
                        "$first": {
                          "$map": {
                            "from": {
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
                            },
                            "as": "media",
                            "in": {
                              "$ref": "media.value"
                            }
                          }
                        }
                      }
                    }
                  }
                },
                "else": null
              }
            },
            "n": {
              "$omitEmpty": {
                "$if": {
                  "condition": {
                    "$gt": [
                      {
                        "$ref": "request.imageCount"
                      },
                      0
                    ]
                  },
                  "then": {
                    "$ref": "request.imageCount"
                  },
                  "else": 1
                }
              }
            },
            "size": {
              "$if": {
                "condition": {
                  "$or": [
                    {
                      "$eq": [
                        {
                          "$lower": {
                            "$trim": {
                              "$coalesce": [
                                {
                                  "$ref": "request.providerOptions.openai-image-ratio.output_format"
                                },
                                "png"
                              ]
                            }
                          }
                        },
                        "gif"
                      ]
                    },
                    {
                      "$in": [
                        {
                          "$lower": {
                            "$trim": {
                              "$ref": "request.aspectRatio"
                            }
                          }
                        },
                        [
                          "",
                          "auto"
                        ]
                      ]
                    }
                  ]
                },
                "then": null,
                "else": {
                  "$lower": {
                    "$trim": {
                      "$ref": "request.aspectRatio"
                    }
                  }
                }
              }
            },
            "resolution": {
              "$if": {
                "condition": {
                  "$in": [
                    {
                      "$ref": "request.model"
                    },
                    [
                      "gpt-image-2.6",
                      "gpt-image-2.6-x",
                      "gpt-image-2.6-flare",
                      "gpt-image-2.6-sunburst",
                      "gpt-image-2.6-flare-1k",
                      "gpt-image-2.6-flare-2k",
                      "gpt-image-2.6-flare-4k",
                      "gpt-image-2.6-sunburst-1k",
                      "gpt-image-2.6-sunburst-2k",
                      "gpt-image-2.6-sunburst-4k"
                    ]
                  ]
                },
                "then": null,
                "else": {
                  "$omitEmpty": {
                    "$ref": "request.resolution"
                  }
                }
              }
            },
            "quality": {
              "$if": {
                "condition": {
                  "$or": [
                    {
                      "$eq": [
                        {
                          "$lower": {
                            "$trim": {
                              "$coalesce": [
                                {
                                  "$ref": "request.providerOptions.openai-image-ratio.output_format"
                                },
                                "png"
                              ]
                            }
                          }
                        },
                        "gif"
                      ]
                    },
                    {
                      "$in": [
                        {
                          "$ref": "request.model"
                        },
                        [
                          "gpt-image-2.6",
                          "gpt-image-2.6-flare",
                          "gpt-image-2.6-sunburst"
                        ]
                      ]
                    }
                  ]
                },
                "then": null,
                "else": {
                  "$omitEmpty": {
                    "$if": {
                      "condition": {
                        "$in": [
                          {
                            "$lower": {
                              "$trim": {
                                "$ref": "request.quality"
                              }
                            }
                          },
                          [
                            "",
                            "auto"
                          ]
                        ]
                      },
                      "then": null,
                      "else": {
                        "$ref": "request.quality"
                      }
                    }
                  }
                }
              }
            },
            "background": {
              "$omitEmpty": {
                "$coalesce": [
                  {
                    "$ref": "request.providerOptions.openai-image-ratio.background"
                  },
                  {
                    "$if": {
                      "condition": {
                        "$eq": [
                          {
                            "$ref": "request.extra.transparentBackground"
                          },
                          "true"
                        ]
                      },
                      "then": "transparent",
                      "else": null
                    }
                  }
                ]
              }
            },
            "output_format": {
              "$lower": {
                "$trim": {
                  "$coalesce": [
                    {
                      "$ref": "request.providerOptions.openai-image-ratio.output_format"
                    },
                    "png"
                  ]
                }
              }
            },
            "output_compression": {
              "$if": {
                "condition": {
                  "$in": [
                    {
                      "$ref": "request.model"
                    },
                    [
                      "gpt-image-2.6",
                      "gpt-image-2.6-x",
                      "gpt-image-2.6-flare",
                      "gpt-image-2.6-sunburst",
                      "gpt-image-2.6-flare-1k",
                      "gpt-image-2.6-flare-2k",
                      "gpt-image-2.6-flare-4k",
                      "gpt-image-2.6-sunburst-1k",
                      "gpt-image-2.6-sunburst-2k",
                      "gpt-image-2.6-sunburst-4k"
                    ]
                  ]
                },
                "then": null,
                "else": {
                  "$omitEmpty": {
                    "$ref": "request.providerOptions.openai-image-ratio.output_compression"
                  }
                }
              }
            },
            "moderation": {
              "$if": {
                "condition": {
                  "$in": [
                    {
                      "$ref": "request.model"
                    },
                    [
                      "gpt-image-2.6",
                      "gpt-image-2.6-x",
                      "gpt-image-2.6-flare",
                      "gpt-image-2.6-sunburst",
                      "gpt-image-2.6-flare-1k",
                      "gpt-image-2.6-flare-2k",
                      "gpt-image-2.6-flare-4k",
                      "gpt-image-2.6-sunburst-1k",
                      "gpt-image-2.6-sunburst-2k",
                      "gpt-image-2.6-sunburst-4k"
                    ]
                  ]
                },
                "then": null,
                "else": {
                  "$omitEmpty": {
                    "$ref": "request.providerOptions.openai-image-ratio.moderation"
                  }
                }
              }
            },
            "response_format": "url",
            "style": {
              "$if": {
                "condition": {
                  "$in": [
                    {
                      "$ref": "request.model"
                    },
                    [
                      "gpt-image-2.6",
                      "gpt-image-2.6-x",
                      "gpt-image-2.6-flare",
                      "gpt-image-2.6-sunburst",
                      "gpt-image-2.6-flare-1k",
                      "gpt-image-2.6-flare-2k",
                      "gpt-image-2.6-flare-4k",
                      "gpt-image-2.6-sunburst-1k",
                      "gpt-image-2.6-sunburst-2k",
                      "gpt-image-2.6-sunburst-4k"
                    ]
                  ]
                },
                "then": null,
                "else": {
                  "$omitEmpty": {
                    "$ref": "request.providerOptions.openai-image-ratio.style"
                  }
                }
              }
            },
            "user": {
              "$if": {
                "condition": {
                  "$in": [
                    {
                      "$ref": "request.model"
                    },
                    [
                      "gpt-image-2.6",
                      "gpt-image-2.6-x",
                      "gpt-image-2.6-flare",
                      "gpt-image-2.6-sunburst",
                      "gpt-image-2.6-flare-1k",
                      "gpt-image-2.6-flare-2k",
                      "gpt-image-2.6-flare-4k",
                      "gpt-image-2.6-sunburst-1k",
                      "gpt-image-2.6-sunburst-2k",
                      "gpt-image-2.6-sunburst-4k"
                    ]
                  ]
                },
                "then": null,
                "else": {
                  "$omitEmpty": {
                    "$ref": "request.providerOptions.openai-image-ratio.user"
                  }
                }
              }
            },
            "async": true,
            "frame_count": {
              "$if": {
                "condition": {
                  "$eq": [
                    {
                      "$lower": {
                        "$trim": {
                          "$coalesce": [
                            {
                              "$ref": "request.providerOptions.openai-image-ratio.output_format"
                            },
                            "png"
                          ]
                        }
                      }
                    },
                    "gif"
                  ]
                },
                "then": {
                  "$coalesce": [
                    {
                      "$ref": "request.providerOptions.openai-image-ratio.frame_count"
                    },
                    9
                  ]
                },
                "else": null
              }
            },
            "frame_duration_ms": {
              "$if": {
                "condition": {
                  "$eq": [
                    {
                      "$lower": {
                        "$trim": {
                          "$coalesce": [
                            {
                              "$ref": "request.providerOptions.openai-image-ratio.output_format"
                            },
                            "png"
                          ]
                        }
                      }
                    },
                    "gif"
                  ]
                },
                "then": {
                  "$coalesce": [
                    {
                      "$ref": "request.providerOptions.openai-image-ratio.frame_duration_ms"
                    },
                    200
                  ]
                },
                "else": null
              }
            }
          }
        },
        "response": {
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
                "dataUrl": {
                  "$if": {
                    "condition": {
                      "$ref": "item.b64_json"
                    },
                    "then": {
                      "$concat": [
                        "data:",
                        {
                          "$coalesce": [
                            {
                              "$ref": "item.mime_type"
                            },
                            {
                              "$ref": "response.mime_type"
                            },
                            {
                              "$switch": {
                                "cases": [
                                  {
                                    "when": {
                                      "$eq": [
                                        {
                                          "$lower": {
                                            "$trim": {
                                              "$ref": "response.output_format"
                                            }
                                          }
                                        },
                                        "gif"
                                      ]
                                    },
                                    "then": "image/gif"
                                  },
                                  {
                                    "when": {
                                      "$eq": [
                                        {
                                          "$lower": {
                                            "$trim": {
                                              "$ref": "response.output_format"
                                            }
                                          }
                                        },
                                        "svg"
                                      ]
                                    },
                                    "then": "image/svg+xml"
                                  },
                                  {
                                    "when": {
                                      "$eq": [
                                        {
                                          "$lower": {
                                            "$trim": {
                                              "$ref": "response.output_format"
                                            }
                                          }
                                        },
                                        "webp"
                                      ]
                                    },
                                    "then": "image/webp"
                                  },
                                  {
                                    "when": {
                                      "$eq": [
                                        {
                                          "$lower": {
                                            "$trim": {
                                              "$ref": "response.output_format"
                                            }
                                          }
                                        },
                                        "jpeg"
                                      ]
                                    },
                                    "then": "image/jpeg"
                                  }
                                ],
                                "default": "image/png"
                              }
                            }
                          ]
                        },
                        ";base64,",
                        {
                          "$ref": "item.b64_json"
                        }
                      ]
                    },
                    "else": null
                  }
                }
              }
            }
          },
          "usage": {
            "$ref": "response.usage"
          },
          "errorPaths": [
            "error.code",
            "code"
          ],
          "messagePaths": [
            "error.message",
            "message"
          ],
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
          "resultEphemeral": true
        },
        "validations": [
          {
            "assert": {
              "$or": [
                {
                  "$in": [
                    {
                      "$lower": {
                        "$trim": {
                          "$ref": "request.aspectRatio"
                        }
                      }
                    },
                    [
                      "",
                      "auto"
                    ]
                  ]
                },
                {
                  "$eq": [
                    {
                      "$len": {
                        "$split": [
                          {
                            "$trim": {
                              "$ref": "request.aspectRatio"
                            }
                          },
                          ":"
                        ]
                      }
                    },
                    2
                  ]
                }
              ]
            },
            "message": "画幅比例必须是 auto 或 宽:高 形式的正整数比例。"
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
            "message": "请填写生成内容。"
          },
          {
            "assert": {
              "$or": [
                {
                  "$not": {
                    "$in": [
                      {
                        "$ref": "request.model"
                      },
                      [
                        "gpt-image-2.6-flare",
                        "gpt-image-2.6-sunburst",
                        "gpt-image-2.6-flare-1k",
                        "gpt-image-2.6-flare-2k",
                        "gpt-image-2.6-flare-4k",
                        "gpt-image-2.6-sunburst-1k",
                        "gpt-image-2.6-sunburst-2k",
                        "gpt-image-2.6-sunburst-4k"
                      ]
                    ]
                  }
                },
                {
                  "$in": [
                    {
                      "$ref": "request.imageCount"
                    },
                    [
                      0,
                      1
                    ]
                  ]
                }
              ]
            },
            "message": "所选静态图片型号每次只支持生成一张。"
          },
          {
            "assert": {
              "$or": [
                {
                  "$not": {
                    "$in": [
                      {
                        "$ref": "request.model"
                      },
                      [
                        "gpt-image-2.6-x",
                        "gpt-image-2.6-flare",
                        "gpt-image-2.6-sunburst",
                        "gpt-image-2.6-flare-1k",
                        "gpt-image-2.6-flare-2k",
                        "gpt-image-2.6-flare-4k",
                        "gpt-image-2.6-sunburst-1k",
                        "gpt-image-2.6-sunburst-2k",
                        "gpt-image-2.6-sunburst-4k"
                      ]
                    ]
                  }
                },
                {
                  "$eq": [
                    {
                      "$len": {
                        "$filter": {
                          "from": {
                            "$filter": {
                              "from": {
                                "$sortByOrder": {
                                  "$ref": "request.images"
                                }
                              },
                              "as": "media",
                              "where": {
                                "$ne": [
                                  {
                                    "$ref": "media.role"
                                  },
                                  "mask"
                                ]
                              }
                            }
                          },
                          "as": "media",
                          "where": {
                            "$ne": [
                              {
                                "$first": {
                                  "$split": [
                                    {
                                      "$ref": "media.value"
                                    },
                                    ":"
                                  ]
                                }
                              },
                              "https"
                            ]
                          }
                        }
                      }
                    },
                    0
                  ]
                }
              ]
            },
            "message": "所选型号的参考图须为可访问的 HTTPS 地址。"
          },
          {
            "assert": {
              "$or": [
                {
                  "$not": {
                    "$in": [
                      {
                        "$ref": "request.model"
                      },
                      [
                        "gpt-image-2.6",
                        "gpt-image-2.6-x",
                        "gpt-image-2.6-flare",
                        "gpt-image-2.6-sunburst",
                        "gpt-image-2.6-flare-1k",
                        "gpt-image-2.6-flare-2k",
                        "gpt-image-2.6-flare-4k",
                        "gpt-image-2.6-sunburst-1k",
                        "gpt-image-2.6-sunburst-2k",
                        "gpt-image-2.6-sunburst-4k"
                      ]
                    ]
                  }
                },
                {
                  "$lte": [
                    {
                      "$len": {
                        "$filter": {
                          "from": {
                            "$sortByOrder": {
                              "$ref": "request.images"
                            }
                          },
                          "as": "media",
                          "where": {
                            "$ne": [
                              {
                                "$ref": "media.role"
                              },
                              "mask"
                            ]
                          }
                        }
                      }
                    },
                    {
                      "$if": {
                        "condition": {
                          "$in": [
                            {
                              "$ref": "request.model"
                            },
                            [
                              "gpt-image-2.6-flare",
                              "gpt-image-2.6-sunburst",
                              "gpt-image-2.6-flare-1k",
                              "gpt-image-2.6-flare-2k",
                              "gpt-image-2.6-flare-4k",
                              "gpt-image-2.6-sunburst-1k",
                              "gpt-image-2.6-sunburst-2k",
                              "gpt-image-2.6-sunburst-4k"
                            ]
                          ]
                        },
                        "then": {
                          "$if": {
                            "condition": {
                              "$in": [
                                {
                                  "$ref": "request.model"
                                },
                                [
                                  "gpt-image-2.6-flare",
                                  "gpt-image-2.6-sunburst"
                                ]
                              ]
                            },
                            "then": 9,
                            "else": 16
                          }
                        },
                        "else": 9
                      }
                    }
                  ]
                }
              ]
            },
            "message": "参考图数量超过所选型号的限制。"
          },
          {
            "assert": {
              "$lte": [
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
                1
              ]
            },
            "message": "最多使用一张蒙版。"
          },
          {
            "assert": {
              "$or": [
                {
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
                {
                  "$and": [
                    {
                      "$not": {
                        "$in": [
                          {
                            "$lower": {
                              "$trim": {
                                "$coalesce": [
                                  {
                                    "$ref": "request.providerOptions.openai-image-ratio.output_format"
                                  },
                                  "png"
                                ]
                              }
                            }
                          },
                          [
                            "gif",
                            "svg"
                          ]
                        ]
                      }
                    },
                    {
                      "$or": [
                        {
                          "$not": {
                            "$in": [
                              {
                                "$ref": "request.model"
                              },
                              [
                                "gpt-image-2.6",
                                "gpt-image-2.6-x",
                                "gpt-image-2.6-flare",
                                "gpt-image-2.6-sunburst",
                                "gpt-image-2.6-flare-1k",
                                "gpt-image-2.6-flare-2k",
                                "gpt-image-2.6-flare-4k",
                                "gpt-image-2.6-sunburst-1k",
                                "gpt-image-2.6-sunburst-2k",
                                "gpt-image-2.6-sunburst-4k"
                              ]
                            ]
                          }
                        },
                        {
                          "$eq": [
                            {
                              "$ref": "request.model"
                            },
                            "gpt-image-2.6-x"
                          ]
                        }
                      ]
                    }
                  ]
                }
              ]
            },
            "message": "所选型号或文件格式不支持蒙版。"
          },
          {
            "assert": {
              "$or": [
                {
                  "$not": {
                    "$in": [
                      {
                        "$ref": "request.model"
                      },
                      [
                        "gpt-image-2.6",
                        "gpt-image-2.6-x",
                        "gpt-image-2.6-flare",
                        "gpt-image-2.6-sunburst",
                        "gpt-image-2.6-flare-1k",
                        "gpt-image-2.6-flare-2k",
                        "gpt-image-2.6-flare-4k",
                        "gpt-image-2.6-sunburst-1k",
                        "gpt-image-2.6-sunburst-2k",
                        "gpt-image-2.6-sunburst-4k"
                      ]
                    ]
                  }
                },
                {
                  "$not": {
                    "$in": [
                      {
                        "$lower": {
                          "$trim": {
                            "$coalesce": [
                              {
                                "$ref": "request.providerOptions.openai-image-ratio.output_format"
                              },
                              "png"
                            ]
                          }
                        }
                      },
                      [
                        "gif",
                        "svg"
                      ]
                    ]
                  }
                },
                {
                  "$eq": [
                    {
                      "$ref": "request.model"
                    },
                    "gpt-image-2.6"
                  ]
                }
              ]
            },
            "message": "GIF 和 SVG 请使用 gpt-image-2.6 型号。"
          },
          {
            "assert": {
              "$or": [
                {
                  "$not": {
                    "$eq": [
                      {
                        "$lower": {
                          "$trim": {
                            "$coalesce": [
                              {
                                "$ref": "request.providerOptions.openai-image-ratio.output_format"
                              },
                              "png"
                            ]
                          }
                        }
                      },
                      "gif"
                    ]
                  }
                },
                {
                  "$and": [
                    {
                      "$eq": [
                        {
                          "$coalesce": [
                            {
                              "$ref": "request.providerOptions.openai-image-ratio.frame_count"
                            },
                            9
                          ]
                        },
                        {
                          "$toFloat": {
                            "$coalesce": [
                              {
                                "$ref": "request.providerOptions.openai-image-ratio.frame_count"
                              },
                              9
                            ]
                          }
                        }
                      ]
                    },
                    {
                      "$gte": [
                        {
                          "$coalesce": [
                            {
                              "$ref": "request.providerOptions.openai-image-ratio.frame_count"
                            },
                            9
                          ]
                        },
                        2
                      ]
                    },
                    {
                      "$lte": [
                        {
                          "$coalesce": [
                            {
                              "$ref": "request.providerOptions.openai-image-ratio.frame_count"
                            },
                            9
                          ]
                        },
                        16
                      ]
                    },
                    {
                      "$eq": [
                        {
                          "$divide": [
                            {
                              "$coalesce": [
                                {
                                  "$ref": "request.providerOptions.openai-image-ratio.frame_count"
                                },
                                9
                              ]
                            },
                            1
                          ]
                        },
                        {
                          "$toInt": {
                            "$divide": [
                              {
                                "$coalesce": [
                                  {
                                    "$ref": "request.providerOptions.openai-image-ratio.frame_count"
                                  },
                                  9
                                ]
                              },
                              1
                            ]
                          }
                        }
                      ]
                    }
                  ]
                }
              ]
            },
            "message": "GIF frame_count 超出允许范围或步长。"
          },
          {
            "assert": {
              "$or": [
                {
                  "$not": {
                    "$eq": [
                      {
                        "$lower": {
                          "$trim": {
                            "$coalesce": [
                              {
                                "$ref": "request.providerOptions.openai-image-ratio.output_format"
                              },
                              "png"
                            ]
                          }
                        }
                      },
                      "gif"
                    ]
                  }
                },
                {
                  "$and": [
                    {
                      "$eq": [
                        {
                          "$coalesce": [
                            {
                              "$ref": "request.providerOptions.openai-image-ratio.frame_duration_ms"
                            },
                            200
                          ]
                        },
                        {
                          "$toFloat": {
                            "$coalesce": [
                              {
                                "$ref": "request.providerOptions.openai-image-ratio.frame_duration_ms"
                              },
                              200
                            ]
                          }
                        }
                      ]
                    },
                    {
                      "$gte": [
                        {
                          "$coalesce": [
                            {
                              "$ref": "request.providerOptions.openai-image-ratio.frame_duration_ms"
                            },
                            200
                          ]
                        },
                        20
                      ]
                    },
                    {
                      "$lte": [
                        {
                          "$coalesce": [
                            {
                              "$ref": "request.providerOptions.openai-image-ratio.frame_duration_ms"
                            },
                            200
                          ]
                        },
                        655350
                      ]
                    },
                    {
                      "$eq": [
                        {
                          "$divide": [
                            {
                              "$coalesce": [
                                {
                                  "$ref": "request.providerOptions.openai-image-ratio.frame_duration_ms"
                                },
                                200
                              ]
                            },
                            10
                          ]
                        },
                        {
                          "$toInt": {
                            "$divide": [
                              {
                                "$coalesce": [
                                  {
                                    "$ref": "request.providerOptions.openai-image-ratio.frame_duration_ms"
                                  },
                                  200
                                ]
                              },
                              10
                            ]
                          }
                        }
                      ]
                    }
                  ]
                }
              ]
            },
            "message": "GIF frame_duration_ms 超出允许范围或步长。"
          }
        ],
        "poll": {
          "method": "GET",
          "path": "/v1/images/generations/{{taskId}}"
        }
      }
    ]
  },
  "documentation": "<当前插件的完整 documentation，由 README.md 与 docs/interface.md 拼接而成；为避免 JSON 递归，此处不重复展开正文。>"
}
```
<!-- YINGCE_MANIFEST_CONTRACT_END -->
