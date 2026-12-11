# Tripo Official 3D 接口字段

## 协议身份与配置

- 插件 ID 与 Provider ID：`tripo-official`。
- 能力：`model`；运行方式：`declarative`。
- 默认 Base URL：`https://openapi.tripo3d.ai/v3`。
- 配置字段：`apiKey`，secret，必填，发送为 `Authorization: Bearer <apiKey>`。
- 模型 ID：`v3.1-20260211`、`P1-20260311`、`P2-20260801`。
- 范围：后台系统渠道、个人自定义渠道和画布。

## 创建与轮询

| operation | 创建接口 | 主要输入 |
| --- | --- | --- |
| `text_to_model` | `POST /generation/text-to-model` | `prompt` |
| `image_to_model` | `POST /generation/image-to-model` | 第一张图片映射为 `input` |
| `multiview_to_model` | `POST /generation/multiview-to-model` | 图片视角映射为 `inputs` |

轮询使用 `GET /tasks/{{taskId}}`，由宿主分离式任务调度管理回查间隔。使用创建时的渠道、凭据与任务 ID，不重复创建任务。操作未显式指定时，根据图片数量推断文生、单图或多视图。

`request.images` 使用公网 HTTP(S) URL，拒绝 data URL 和本机地址。单图恰好一张；多视图 2–4 张且正面必须存在。命名视角为 `front`、`left`、`back`、`right`，不可重复；没有命名视角时按上述位置顺序映射。上游接收 PNG、JPEG、WebP，单图最大 20 MB。

## 统一字段与厂商参数

`model`、`operation`、`prompt` 与 `images` 从统一请求读取。其余选项位于 `request.providerOptions.tripo-official`；未填写的可选参数不发送。

| 字段 | 类型 | 上游映射与约束 |
| --- | --- | --- |
| `model` | string | 原样发送模型 ID |
| `operation` | string | 选择对应创建接口 |
| `prompt` | string | 仅文生发送，去除首尾空白后不能为空，最多 1024 字 |
| `images` | media[] | 单图映射为 `input`，多视图映射为 `inputs` |
| `texture` | boolean | 默认 true；false 时同时发送 `pbr=false` |
| `pbr` | boolean | 默认 true；仅贴图开启时有效 |
| `face_limit` | integer | H3.1 最多 150 万，detailed 最多 200 万；P1 50–20000；P2 48–50000；留空自适应 |
| `texture_quality` | string | `fast`、`standard`、`detailed`、`extreme`；仅贴图开启时发送 |
| `geometry_quality` | string | 仅 H3.1，`standard` 或 `detailed` |
| `delight` | boolean | 仅贴图开启时发送 |
| `negative_prompt` | string | 仅文生发送，最多 255 字 |
| `model_seed` | integer | 几何随机种子，保留 0 |
| `texture_seed` | integer | 仅贴图开启时发送，保留 0 |
| `image_seed` | integer | 仅文生发送，保留 0 |
| `texture_version` | string | `v3.5-20260815` 或 `v3.0-20250812`；仅贴图开启时发送 |
| `texture_alignment` | string | 仅图生与多视图，`original_image` 或 `geometry` |
| `orientation` | string | 仅图生与多视图且贴图开启，`default` 或 `align_image` |
| `enable_image_autofix` | boolean | 仅单图生成发送 |
| `auto_size` | boolean | 按真实尺寸缩放 |
| `export_uv` | boolean | 控制 UV 展开 |
| `export_orientation` | string | `+x`、`-x`、`+y` 或 `-y` |
| `smart_low_poly` | boolean | 仅 H3.1；开启时 face_limit 为 500–20000 |

所有布尔、整数与枚举在创建前检查。`quad=true`、`compress` 与 `generate_parts=true` 被拒绝，保持未压缩三角面 GLB 输出。文件上传令牌、拆件、绑骨、动画、格式转换等不属于此插件接口。

## 响应与错误

| 统一结果 | 官方响应映射 |
| --- | --- |
| `taskId` | `data.task_id`，轮询可沿用当前任务 ID |
| `status` | `queued` → pending，`running` → processing，`success` 且有公开模型地址 → succeeded |
| `models` | `data.output.model_url`，MIME 为 `model/gltf-binary`，文件名 `model.glb` |
| `images` | 成功时可选的 `data.output.rendered_image_url` |
| `message` | `data.error_message` 或 `message`；缺少成功结果时给出明确错误 |

顶层 `code` 非零、任务 `error_code` 非零、`failed`、`cancelled`、`banned`、`expired` 或成功时缺少有效模型地址均为失败。未知非终态保持 processing，由宿主的有界回查控制生命周期；预览图片不会被当作模型成功结果。`resultEphemeral=true` 让宿主立即保存模型。当前宿主只持久化模型，预览仅是可选响应映射。

上游积分和金额不映射为 Token 用量，宿主按渠道的固定次数价格结算。不包含取消、独立结果下载或后处理端点。

接口依据：[官方总览](https://developers.tripo3d.ai/en/docs/introduction)、[文字生成 H 系列](https://developers.tripo3d.ai/en/docs/generation-text-to-model/standard)、[文字生成 P 系列](https://developers.tripo3d.ai/en/docs/generation-text-to-model/p)、[单图 H 系列](https://developers.tripo3d.ai/en/docs/generation-image-to-model/standard)、[单图 P 系列](https://developers.tripo3d.ai/en/docs/generation-image-to-model/p)、[多视图 H 系列](https://developers.tripo3d.ai/en/docs/generation-multiview-to-model/standard)、[多视图 P 系列](https://developers.tripo3d.ai/en/docs/generation-multiview-to-model/p)、[任务查询](https://developers.tripo3d.ai/en/docs/task-query)。

<!-- YINGCE_MANIFEST_CONTRACT_START -->
## Manifest 完整接口定义

以下 JSON 与插件包内实际 `manifest.json` 逐字段一致，覆盖插件身份、权限、配置、鉴权、参数、校验、创建、Agent、查询、取消、结果下载、响应和 Agent 响应映射。`documentation` 字段的值就是当前完整文档；为避免文档在自身内部无限递归，JSON 中仅用等义占位文本表示正文。

```json
{
  "apiVersion": "yingce.plugin/v2",
  "id": "tripo-official",
  "name": "Tripo Official 3D",
  "version": "1.0.2",
  "author": "影策 contributors",
  "description": "Tripo 官方 H3.1 / P1 / P2 三维生成协议。",
  "documentation": "<当前插件的完整 documentation，由 README.md 与 docs/interface.md 拼接而成；为避免 JSON 递归，此处不重复展开正文。>",
  "permissions": [
    "generation.run",
    "media.read"
  ],
  "runtime": {
    "backend": "declarative"
  },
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
        "id": "tripo-official",
        "label": "Tripo Official 3D",
        "capabilities": [
          "model"
        ],
        "scopes": [
          "admin.system-channel",
          "user.custom-channel",
          "canvas",
          "creation"
        ],
        "baseUrl": "https://openapi.tripo3d.ai/v3",
        "requiresPublicMediaUrls": true,
        "detachedPolling": true,
        "auth": {
          "type": "bearer",
          "field": "apiKey"
        },
        "parameters": [
          {
            "name": "model",
            "type": "string",
            "required": true,
            "values": [
              "v3.1-20260211",
              "P1-20260311",
              "P2-20260801"
            ],
            "mapping": "model",
            "description": "渠道填写所选模型的完整 ID。"
          },
          {
            "name": "operation",
            "type": "string",
            "values": [
              "text_to_model",
              "image_to_model",
              "multiview_to_model"
            ],
            "mapping": "endpoint",
            "description": "文字生成、单图生成或多视图生成。"
          },
          {
            "name": "prompt",
            "type": "string",
            "mapping": "prompt",
            "description": "文生必填，最多 1024 字；图生与多视图不发送。"
          },
          {
            "name": "images",
            "type": "media[]",
            "mapping": "input / inputs",
            "description": "单图 1 张；多视图 2–4 张，front 必填，其他视角为 left/back/right。PNG、JPEG、WebP，单张不超过 20 MB。"
          },
          {
            "name": "texture",
            "type": "boolean",
            "mapping": "texture",
            "description": "生成彩色贴图，默认开启；关闭时同时关闭 PBR。"
          },
          {
            "name": "pbr",
            "type": "boolean",
            "mapping": "pbr",
            "description": "生成 PBR 材质，默认开启；仅贴图开启时有效。"
          },
          {
            "name": "face_limit",
            "type": "integer",
            "mapping": "face_limit",
            "description": "可留空自适应。H3.1 1–150万（detailed 200万）；P1 50–20000；P2 48–50000。"
          },
          {
            "name": "texture_quality",
            "type": "string",
            "values": [
              "fast",
              "standard",
              "detailed",
              "extreme"
            ],
            "mapping": "texture_quality",
            "description": "贴图质量；tp1 路由不支持 fast。extreme 为 8K。"
          },
          {
            "name": "geometry_quality",
            "type": "string",
            "values": [
              "standard",
              "detailed"
            ],
            "mapping": "geometry_quality",
            "description": "仅 H3.1 支持；detailed 提高几何细节与面数上限。"
          },
          {
            "name": "delight",
            "type": "boolean",
            "mapping": "delight",
            "description": "贴图去光照。省略时采用上游默认值。"
          },
          {
            "name": "negative_prompt",
            "type": "string",
            "mapping": "negative_prompt",
            "description": "仅文生，最多 255 字。"
          },
          {
            "name": "model_seed",
            "type": "integer",
            "mapping": "model_seed",
            "description": "几何随机种子。"
          },
          {
            "name": "texture_seed",
            "type": "integer",
            "mapping": "texture_seed",
            "description": "贴图随机种子。"
          },
          {
            "name": "image_seed",
            "type": "integer",
            "mapping": "image_seed",
            "description": "仅文生的内部参考图随机种子。"
          },
          {
            "name": "texture_version",
            "type": "string",
            "values": [
              "v3.5-20260815",
              "v3.0-20250812"
            ],
            "mapping": "texture_version",
            "description": "默认 v3.5；显式 v3.5 且未设置 delight 时，上游启用去光照。tp1 不支持。"
          },
          {
            "name": "texture_alignment",
            "type": "string",
            "values": [
              "original_image",
              "geometry"
            ],
            "mapping": "texture_alignment",
            "description": "仅图生与多视图：优先贴合原图或几何。tp1 不支持。"
          },
          {
            "name": "orientation",
            "type": "string",
            "values": [
              "default",
              "align_image"
            ],
            "mapping": "orientation",
            "description": "仅图生与多视图并且开启贴图时有效。tp1 不支持。"
          },
          {
            "name": "enable_image_autofix",
            "type": "boolean",
            "mapping": "enable_image_autofix",
            "description": "仅单图生成：补图与低清增强。tp1 不支持。"
          },
          {
            "name": "auto_size",
            "type": "boolean",
            "mapping": "auto_size",
            "description": "按真实尺寸缩放，单位米。tp1 不支持。"
          },
          {
            "name": "export_uv",
            "type": "boolean",
            "mapping": "export_uv",
            "description": "生成时展开 UV，默认开启。tp1 不支持。"
          },
          {
            "name": "export_orientation",
            "type": "string",
            "values": [
              "+x",
              "-x",
              "+y",
              "-y"
            ],
            "mapping": "export_orientation",
            "description": "导出朝向；计划继续后处理时留空。tp1 不支持。"
          },
          {
            "name": "smart_low_poly",
            "type": "boolean",
            "mapping": "smart_low_poly",
            "description": "仅 H3.1 的低多边形模式，启用时 face_limit 为 500–20000。"
          }
        ],
        "requestBindings": [
          {
            "name": "options",
            "value": {
              "$coalesce": [
                {
                  "$ref": "request.providerOptions.tripo-official"
                },
                {}
              ]
            }
          },
          {
            "name": "tp1",
            "value": false
          },
          {
            "name": "hSeries",
            "value": {
              "$in": [
                {
                  "$ref": "request.model"
                },
                [
                  "v3.1-20260211"
                ]
              ]
            }
          },
          {
            "name": "p1",
            "value": {
              "$in": [
                {
                  "$ref": "request.model"
                },
                [
                  "P1-20260311"
                ]
              ]
            }
          },
          {
            "name": "images",
            "value": {
              "$sortByOrder": {
                "$ref": "request.images"
              }
            }
          },
          {
            "name": "operation",
            "value": {
              "$coalesce": [
                {
                  "$ref": "request.operation"
                },
                {
                  "$if": {
                    "condition": {
                      "$gt": [
                        {
                          "$len": {
                            "$ref": "bindings.images"
                          }
                        },
                        1
                      ]
                    },
                    "then": "multiview_to_model",
                    "else": {
                      "$if": {
                        "condition": {
                          "$gt": [
                            {
                              "$len": {
                                "$ref": "bindings.images"
                              }
                            },
                            0
                          ]
                        },
                        "then": "image_to_model",
                        "else": "text_to_model"
                      }
                    }
                  }
                }
              ]
            }
          },
          {
            "name": "textured",
            "value": {
              "$coalesce": [
                {
                  "$ref": "bindings.options.texture"
                },
                true
              ]
            }
          },
          {
            "name": "namedViews",
            "value": {
              "$gt": [
                {
                  "$len": {
                    "$filter": {
                      "from": {
                        "$ref": "bindings.images"
                      },
                      "as": "image",
                      "where": {
                        "$in": [
                          {
                            "$ref": "image.role"
                          },
                          [
                            "front",
                            "left",
                            "back",
                            "right"
                          ]
                        ]
                      }
                    }
                  }
                },
                0
              ]
            }
          },
          {
            "name": "front",
            "value": {
              "$first": {
                "$map": {
                  "from": {
                    "$if": {
                      "condition": {
                        "$ref": "bindings.namedViews"
                      },
                      "then": {
                        "$filter": {
                          "from": {
                            "$ref": "bindings.images"
                          },
                          "as": "image",
                          "where": {
                            "$eq": [
                              {
                                "$ref": "image.role"
                              },
                              "front"
                            ]
                          }
                        }
                      },
                      "else": {
                        "$filter": {
                          "from": {
                            "$ref": "bindings.images"
                          },
                          "as": "image",
                          "where": {
                            "$eq": [
                              {
                                "$ref": "imageIndex"
                              },
                              0
                            ]
                          }
                        }
                      }
                    }
                  },
                  "as": "image",
                  "in": {
                    "$ref": "image.value"
                  }
                }
              }
            }
          },
          {
            "name": "left",
            "value": {
              "$first": {
                "$map": {
                  "from": {
                    "$if": {
                      "condition": {
                        "$ref": "bindings.namedViews"
                      },
                      "then": {
                        "$filter": {
                          "from": {
                            "$ref": "bindings.images"
                          },
                          "as": "image",
                          "where": {
                            "$eq": [
                              {
                                "$ref": "image.role"
                              },
                              "left"
                            ]
                          }
                        }
                      },
                      "else": {
                        "$filter": {
                          "from": {
                            "$ref": "bindings.images"
                          },
                          "as": "image",
                          "where": {
                            "$eq": [
                              {
                                "$ref": "imageIndex"
                              },
                              1
                            ]
                          }
                        }
                      }
                    }
                  },
                  "as": "image",
                  "in": {
                    "$ref": "image.value"
                  }
                }
              }
            }
          },
          {
            "name": "back",
            "value": {
              "$first": {
                "$map": {
                  "from": {
                    "$if": {
                      "condition": {
                        "$ref": "bindings.namedViews"
                      },
                      "then": {
                        "$filter": {
                          "from": {
                            "$ref": "bindings.images"
                          },
                          "as": "image",
                          "where": {
                            "$eq": [
                              {
                                "$ref": "image.role"
                              },
                              "back"
                            ]
                          }
                        }
                      },
                      "else": {
                        "$filter": {
                          "from": {
                            "$ref": "bindings.images"
                          },
                          "as": "image",
                          "where": {
                            "$eq": [
                              {
                                "$ref": "imageIndex"
                              },
                              2
                            ]
                          }
                        }
                      }
                    }
                  },
                  "as": "image",
                  "in": {
                    "$ref": "image.value"
                  }
                }
              }
            }
          },
          {
            "name": "right",
            "value": {
              "$first": {
                "$map": {
                  "from": {
                    "$if": {
                      "condition": {
                        "$ref": "bindings.namedViews"
                      },
                      "then": {
                        "$filter": {
                          "from": {
                            "$ref": "bindings.images"
                          },
                          "as": "image",
                          "where": {
                            "$eq": [
                              {
                                "$ref": "image.role"
                              },
                              "right"
                            ]
                          }
                        }
                      },
                      "else": {
                        "$filter": {
                          "from": {
                            "$ref": "bindings.images"
                          },
                          "as": "image",
                          "where": {
                            "$eq": [
                              {
                                "$ref": "imageIndex"
                              },
                              3
                            ]
                          }
                        }
                      }
                    }
                  },
                  "as": "image",
                  "in": {
                    "$ref": "image.value"
                  }
                }
              }
            }
          },
          {
            "name": "viewInputs",
            "value": [
              {
                "$if": {
                  "condition": {
                    "$ref": "bindings.front"
                  },
                  "then": {
                    "front": {
                      "$ref": "bindings.front"
                    }
                  },
                  "else": null
                }
              },
              {
                "$if": {
                  "condition": {
                    "$ref": "bindings.left"
                  },
                  "then": {
                    "left": {
                      "$ref": "bindings.left"
                    }
                  },
                  "else": null
                }
              },
              {
                "$if": {
                  "condition": {
                    "$ref": "bindings.back"
                  },
                  "then": {
                    "back": {
                      "$ref": "bindings.back"
                    }
                  },
                  "else": null
                }
              },
              {
                "$if": {
                  "condition": {
                    "$ref": "bindings.right"
                  },
                  "then": {
                    "right": {
                      "$ref": "bindings.right"
                    }
                  },
                  "else": null
                }
              }
            ]
          },
          {
            "name": "minFaces",
            "value": {
              "$if": {
                "condition": {
                  "$ref": "bindings.tp1"
                },
                "then": 500,
                "else": {
                  "$if": {
                    "condition": {
                      "$ref": "bindings.p1"
                    },
                    "then": 50,
                    "else": {
                      "$if": {
                        "condition": {
                          "$ref": "bindings.hSeries"
                        },
                        "then": {
                          "$if": {
                            "condition": {
                              "$ref": "bindings.options.smart_low_poly"
                            },
                            "then": 500,
                            "else": 1
                          }
                        },
                        "else": 48
                      }
                    }
                  }
                }
              }
            }
          },
          {
            "name": "maxFaces",
            "value": {
              "$if": {
                "condition": {
                  "$ref": "bindings.p1"
                },
                "then": 20000,
                "else": {
                  "$if": {
                    "condition": {
                      "$ref": "bindings.hSeries"
                    },
                    "then": {
                      "$if": {
                        "condition": {
                          "$ref": "bindings.options.smart_low_poly"
                        },
                        "then": 20000,
                        "else": {
                          "$if": {
                            "condition": {
                              "$eq": [
                                {
                                  "$ref": "bindings.options.geometry_quality"
                                },
                                "detailed"
                              ]
                            },
                            "then": 2000000,
                            "else": 1500000
                          }
                        }
                      }
                    },
                    "else": 50000
                  }
                }
              }
            }
          }
        ],
        "validations": [
          {
            "assert": {
              "$in": [
                {
                  "$ref": "request.model"
                },
                [
                  "v3.1-20260211",
                  "P1-20260311",
                  "P2-20260801"
                ]
              ]
            },
            "message": "请选择本协议支持的完整 Tripo 模型 ID。"
          },
          {
            "assert": {
              "$in": [
                {
                  "$ref": "bindings.operation"
                },
                [
                  "text_to_model",
                  "image_to_model",
                  "multiview_to_model"
                ]
              ]
            },
            "message": "生成方式必须为 text_to_model、image_to_model 或 multiview_to_model。"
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
            "message": "Tripo 三维生成只接收文本和图片。"
          },
          {
            "assert": {
              "$or": [
                {
                  "$not": {
                    "$eq": [
                      {
                        "$ref": "bindings.operation"
                      },
                      "text_to_model"
                    ]
                  }
                },
                {
                  "$and": [
                    {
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
                    {
                      "$lte": [
                        {
                          "$len": {
                            "$ref": "request.prompt"
                          }
                        },
                        {
                          "$if": {
                            "condition": {
                              "$ref": "bindings.tp1"
                            },
                            "then": 2000,
                            "else": 1024
                          }
                        }
                      ]
                    },
                    {
                      "$eq": [
                        {
                          "$len": {
                            "$ref": "bindings.images"
                          }
                        },
                        0
                      ]
                    }
                  ]
                }
              ]
            },
            "message": "文生模式需有效提示词且不接收图片；普通路由最多 1024 字，tp1 最多 2000 字。"
          },
          {
            "assert": {
              "$or": [
                {
                  "$not": {
                    "$eq": [
                      {
                        "$ref": "bindings.operation"
                      },
                      "image_to_model"
                    ]
                  }
                },
                {
                  "$eq": [
                    {
                      "$len": {
                        "$ref": "bindings.images"
                      }
                    },
                    1
                  ]
                }
              ]
            },
            "message": "单图模式须提供一张图片。"
          },
          {
            "assert": {
              "$or": [
                {
                  "$not": {
                    "$eq": [
                      {
                        "$ref": "bindings.operation"
                      },
                      "multiview_to_model"
                    ]
                  }
                },
                {
                  "$and": [
                    {
                      "$gte": [
                        {
                          "$len": {
                            "$ref": "bindings.images"
                          }
                        },
                        2
                      ]
                    },
                    {
                      "$lte": [
                        {
                          "$len": {
                            "$ref": "bindings.images"
                          }
                        },
                        4
                      ]
                    },
                    {
                      "$gt": [
                        {
                          "$len": {
                            "$ref": "bindings.front"
                          }
                        },
                        0
                      ]
                    },
                    {
                      "$eq": [
                        {
                          "$len": {
                            "$ref": "bindings.viewInputs"
                          }
                        },
                        {
                          "$len": {
                            "$ref": "bindings.images"
                          }
                        }
                      ]
                    }
                  ]
                }
              ]
            },
            "message": "多视图须有 2–4 张图片且包含 front；视角不得重复。无视角标签时按 front、left、back、right 排序。"
          },
          {
            "assert": {
              "$eq": [
                {
                  "$len": {
                    "$filter": {
                      "from": {
                        "$ref": "bindings.images"
                      },
                      "as": "image",
                      "where": {
                        "$not": {
                          "$publicMediaUrl": {
                            "$ref": "image.value"
                          }
                        }
                      }
                    }
                  }
                },
                0
              ]
            },
            "message": "参考图片须为可公开访问的 HTTP(S) 地址，不接收 base64 或本机地址。"
          },
          {
            "assert": {
              "$or": [
                {
                  "$not": {
                    "$ref": "bindings.namedViews"
                  }
                },
                {
                  "$eq": [
                    {
                      "$len": {
                        "$filter": {
                          "from": {
                            "$ref": "bindings.images"
                          },
                          "as": "image",
                          "where": {
                            "$not": {
                              "$in": [
                                {
                                  "$ref": "image.role"
                                },
                                [
                                  "front",
                                  "left",
                                  "back",
                                  "right"
                                ]
                              ]
                            }
                          }
                        }
                      }
                    },
                    0
                  ]
                }
              ]
            },
            "message": "使用命名视角时，每张图须指定 front、left、back 或 right。"
          },
          {
            "assert": {
              "$or": [
                {
                  "$eq": [
                    {
                      "$omitEmpty": {
                        "$ref": "bindings.options.face_limit"
                      }
                    },
                    null
                  ]
                },
                {
                  "$and": [
                    {
                      "$eq": [
                        {
                          "$ref": "bindings.options.face_limit"
                        },
                        {
                          "$toInt": {
                            "$ref": "bindings.options.face_limit"
                          }
                        }
                      ]
                    },
                    {
                      "$gte": [
                        {
                          "$ref": "bindings.options.face_limit"
                        },
                        {
                          "$ref": "bindings.minFaces"
                        }
                      ]
                    },
                    {
                      "$lte": [
                        {
                          "$ref": "bindings.options.face_limit"
                        },
                        {
                          "$ref": "bindings.maxFaces"
                        }
                      ]
                    }
                  ]
                }
              ]
            },
            "message": "face_limit 超出所选型号和几何质量允许的整数范围。"
          },
          {
            "assert": {
              "$and": [
                {
                  "$eq": [
                    {
                      "$omitEmpty": {
                        "$ref": "bindings.options.compress"
                      }
                    },
                    null
                  ]
                },
                {
                  "$or": [
                    {
                      "$eq": [
                        {
                          "$omitEmpty": {
                            "$ref": "bindings.options.quad"
                          }
                        },
                        null
                      ]
                    },
                    {
                      "$eq": [
                        {
                          "$ref": "bindings.options.quad"
                        },
                        false
                      ]
                    }
                  ]
                },
                {
                  "$or": [
                    {
                      "$eq": [
                        {
                          "$omitEmpty": {
                            "$ref": "bindings.options.generate_parts"
                          }
                        },
                        null
                      ]
                    },
                    {
                      "$eq": [
                        {
                          "$ref": "bindings.options.generate_parts"
                        },
                        false
                      ]
                    }
                  ]
                }
              ]
            },
            "message": "当前插件输出可直接预览的 GLB，不支持 quad、compress 或 generate_parts。"
          },
          {
            "assert": {
              "$or": [
                {
                  "$not": {
                    "$eq": [
                      {
                        "$ref": "bindings.operation"
                      },
                      "text_to_model"
                    ]
                  }
                },
                {
                  "$or": [
                    {
                      "$eq": [
                        {
                          "$omitEmpty": {
                            "$ref": "bindings.options.negative_prompt"
                          }
                        },
                        null
                      ]
                    },
                    {
                      "$lte": [
                        {
                          "$len": {
                            "$ref": "bindings.options.negative_prompt"
                          }
                        },
                        {
                          "$if": {
                            "condition": {
                              "$ref": "bindings.tp1"
                            },
                            "then": 2000,
                            "else": 255
                          }
                        }
                      ]
                    }
                  ]
                }
              ]
            },
            "message": "negative_prompt 超过允许长度。"
          },
          {
            "assert": {
              "$or": [
                {
                  "$eq": [
                    {
                      "$omitEmpty": {
                        "$ref": "bindings.options.geometry_quality"
                      }
                    },
                    null
                  ]
                },
                {
                  "$ref": "bindings.hSeries"
                }
              ]
            },
            "message": "geometry_quality 仅适用于 H3.1。"
          },
          {
            "assert": {
              "$or": [
                {
                  "$not": {
                    "$ref": "bindings.tp1"
                  }
                },
                {
                  "$not": {
                    "$eq": [
                      {
                        "$ref": "bindings.options.texture_quality"
                      },
                      "fast"
                    ]
                  }
                }
              ]
            },
            "message": "tp1 路由不支持 fast 贴图质量。"
          },
          {
            "assert": {
              "$or": [
                {
                  "$eq": [
                    {
                      "$omitEmpty": {
                        "$ref": "bindings.options.texture"
                      }
                    },
                    null
                  ]
                },
                {
                  "$in": [
                    {
                      "$ref": "bindings.options.texture"
                    },
                    [
                      true,
                      false
                    ]
                  ]
                }
              ]
            },
            "message": "texture 必须为布尔值。"
          },
          {
            "assert": {
              "$or": [
                {
                  "$eq": [
                    {
                      "$omitEmpty": {
                        "$ref": "bindings.options.pbr"
                      }
                    },
                    null
                  ]
                },
                {
                  "$in": [
                    {
                      "$ref": "bindings.options.pbr"
                    },
                    [
                      true,
                      false
                    ]
                  ]
                }
              ]
            },
            "message": "pbr 必须为布尔值。"
          },
          {
            "assert": {
              "$or": [
                {
                  "$eq": [
                    {
                      "$omitEmpty": {
                        "$ref": "bindings.options.delight"
                      }
                    },
                    null
                  ]
                },
                {
                  "$in": [
                    {
                      "$ref": "bindings.options.delight"
                    },
                    [
                      true,
                      false
                    ]
                  ]
                }
              ]
            },
            "message": "delight 必须为布尔值。"
          },
          {
            "assert": {
              "$or": [
                {
                  "$eq": [
                    {
                      "$omitEmpty": {
                        "$ref": "bindings.options.auto_size"
                      }
                    },
                    null
                  ]
                },
                {
                  "$in": [
                    {
                      "$ref": "bindings.options.auto_size"
                    },
                    [
                      true,
                      false
                    ]
                  ]
                }
              ]
            },
            "message": "auto_size 必须为布尔值。"
          },
          {
            "assert": {
              "$or": [
                {
                  "$eq": [
                    {
                      "$omitEmpty": {
                        "$ref": "bindings.options.export_uv"
                      }
                    },
                    null
                  ]
                },
                {
                  "$in": [
                    {
                      "$ref": "bindings.options.export_uv"
                    },
                    [
                      true,
                      false
                    ]
                  ]
                }
              ]
            },
            "message": "export_uv 必须为布尔值。"
          },
          {
            "assert": {
              "$or": [
                {
                  "$eq": [
                    {
                      "$omitEmpty": {
                        "$ref": "bindings.options.enable_image_autofix"
                      }
                    },
                    null
                  ]
                },
                {
                  "$in": [
                    {
                      "$ref": "bindings.options.enable_image_autofix"
                    },
                    [
                      true,
                      false
                    ]
                  ]
                }
              ]
            },
            "message": "enable_image_autofix 必须为布尔值。"
          },
          {
            "assert": {
              "$or": [
                {
                  "$eq": [
                    {
                      "$omitEmpty": {
                        "$ref": "bindings.options.smart_low_poly"
                      }
                    },
                    null
                  ]
                },
                {
                  "$in": [
                    {
                      "$ref": "bindings.options.smart_low_poly"
                    },
                    [
                      true,
                      false
                    ]
                  ]
                }
              ]
            },
            "message": "smart_low_poly 必须为布尔值。"
          },
          {
            "assert": {
              "$or": [
                {
                  "$eq": [
                    {
                      "$omitEmpty": {
                        "$ref": "bindings.options.model_seed"
                      }
                    },
                    null
                  ]
                },
                {
                  "$eq": [
                    {
                      "$ref": "bindings.options.model_seed"
                    },
                    {
                      "$toInt": {
                        "$ref": "bindings.options.model_seed"
                      }
                    }
                  ]
                }
              ]
            },
            "message": "model_seed 必须为整数。"
          },
          {
            "assert": {
              "$or": [
                {
                  "$eq": [
                    {
                      "$omitEmpty": {
                        "$ref": "bindings.options.texture_seed"
                      }
                    },
                    null
                  ]
                },
                {
                  "$eq": [
                    {
                      "$ref": "bindings.options.texture_seed"
                    },
                    {
                      "$toInt": {
                        "$ref": "bindings.options.texture_seed"
                      }
                    }
                  ]
                }
              ]
            },
            "message": "texture_seed 必须为整数。"
          },
          {
            "assert": {
              "$or": [
                {
                  "$eq": [
                    {
                      "$omitEmpty": {
                        "$ref": "bindings.options.image_seed"
                      }
                    },
                    null
                  ]
                },
                {
                  "$eq": [
                    {
                      "$ref": "bindings.options.image_seed"
                    },
                    {
                      "$toInt": {
                        "$ref": "bindings.options.image_seed"
                      }
                    }
                  ]
                }
              ]
            },
            "message": "image_seed 必须为整数。"
          },
          {
            "assert": {
              "$or": [
                {
                  "$eq": [
                    {
                      "$omitEmpty": {
                        "$ref": "bindings.options.texture_quality"
                      }
                    },
                    null
                  ]
                },
                {
                  "$in": [
                    {
                      "$ref": "bindings.options.texture_quality"
                    },
                    [
                      "fast",
                      "standard",
                      "detailed",
                      "extreme"
                    ]
                  ]
                }
              ]
            },
            "message": "texture_quality 不是支持的选项。"
          },
          {
            "assert": {
              "$or": [
                {
                  "$eq": [
                    {
                      "$omitEmpty": {
                        "$ref": "bindings.options.geometry_quality"
                      }
                    },
                    null
                  ]
                },
                {
                  "$in": [
                    {
                      "$ref": "bindings.options.geometry_quality"
                    },
                    [
                      "standard",
                      "detailed"
                    ]
                  ]
                }
              ]
            },
            "message": "geometry_quality 不是支持的选项。"
          },
          {
            "assert": {
              "$or": [
                {
                  "$eq": [
                    {
                      "$omitEmpty": {
                        "$ref": "bindings.options.texture_version"
                      }
                    },
                    null
                  ]
                },
                {
                  "$in": [
                    {
                      "$ref": "bindings.options.texture_version"
                    },
                    [
                      "v3.5-20260815",
                      "v3.0-20250812"
                    ]
                  ]
                }
              ]
            },
            "message": "texture_version 不是支持的选项。"
          },
          {
            "assert": {
              "$or": [
                {
                  "$eq": [
                    {
                      "$omitEmpty": {
                        "$ref": "bindings.options.texture_alignment"
                      }
                    },
                    null
                  ]
                },
                {
                  "$in": [
                    {
                      "$ref": "bindings.options.texture_alignment"
                    },
                    [
                      "original_image",
                      "geometry"
                    ]
                  ]
                }
              ]
            },
            "message": "texture_alignment 不是支持的选项。"
          },
          {
            "assert": {
              "$or": [
                {
                  "$eq": [
                    {
                      "$omitEmpty": {
                        "$ref": "bindings.options.orientation"
                      }
                    },
                    null
                  ]
                },
                {
                  "$in": [
                    {
                      "$ref": "bindings.options.orientation"
                    },
                    [
                      "default",
                      "align_image"
                    ]
                  ]
                }
              ]
            },
            "message": "orientation 不是支持的选项。"
          },
          {
            "assert": {
              "$or": [
                {
                  "$eq": [
                    {
                      "$omitEmpty": {
                        "$ref": "bindings.options.export_orientation"
                      }
                    },
                    null
                  ]
                },
                {
                  "$in": [
                    {
                      "$ref": "bindings.options.export_orientation"
                    },
                    [
                      "+x",
                      "-x",
                      "+y",
                      "-y"
                    ]
                  ]
                }
              ]
            },
            "message": "export_orientation 不是支持的选项。"
          },
          {
            "assert": {
              "$or": [
                {
                  "$eq": [
                    {
                      "$omitEmpty": {
                        "$ref": "bindings.options.smart_low_poly"
                      }
                    },
                    null
                  ]
                },
                {
                  "$ref": "bindings.hSeries"
                }
              ]
            },
            "message": "smart_low_poly 仅适用于 H3.1。"
          }
        ],
        "create": {
          "method": "POST",
          "path": "/generation/text-to-model",
          "pathTemplate": {
            "$concat": [
              "/generation/",
              {
                "$if": {
                  "condition": {
                    "$eq": [
                      {
                        "$ref": "bindings.operation"
                      },
                      "text_to_model"
                    ]
                  },
                  "then": "text-to-model",
                  "else": {
                    "$if": {
                      "condition": {
                        "$eq": [
                          {
                            "$ref": "bindings.operation"
                          },
                          "image_to_model"
                        ]
                      },
                      "then": "image-to-model",
                      "else": "multiview-to-model"
                    }
                  }
                }
              }
            ]
          },
          "contentType": "application/json",
          "body": {
            "model": {
              "$ref": "request.model"
            },
            "prompt": {
              "$if": {
                "condition": {
                  "$eq": [
                    {
                      "$ref": "bindings.operation"
                    },
                    "text_to_model"
                  ]
                },
                "then": {
                  "$ref": "request.prompt"
                },
                "else": null
              }
            },
            "input": {
              "$if": {
                "condition": {
                  "$eq": [
                    {
                      "$ref": "bindings.operation"
                    },
                    "image_to_model"
                  ]
                },
                "then": {
                  "$ref": "bindings.images.0.value"
                },
                "else": null
              }
            },
            "inputs": {
              "$if": {
                "condition": {
                  "$eq": [
                    {
                      "$ref": "bindings.operation"
                    },
                    "multiview_to_model"
                  ]
                },
                "then": {
                  "$ref": "bindings.viewInputs"
                },
                "else": null
              }
            },
            "texture": {
              "$ref": "bindings.textured"
            },
            "pbr": {
              "$if": {
                "condition": {
                  "$ref": "bindings.textured"
                },
                "then": {
                  "$coalesce": [
                    {
                      "$ref": "bindings.options.pbr"
                    },
                    true
                  ]
                },
                "else": {
                  "$if": {
                    "condition": {
                      "$ref": "bindings.tp1"
                    },
                    "then": null,
                    "else": false
                  }
                }
              }
            },
            "face_limit": {
              "$omitEmpty": {
                "$ref": "bindings.options.face_limit"
              }
            },
            "texture_quality": {
              "$if": {
                "condition": {
                  "$ref": "bindings.textured"
                },
                "then": {
                  "$omitEmpty": {
                    "$ref": "bindings.options.texture_quality"
                  }
                },
                "else": null
              }
            },
            "delight": {
              "$if": {
                "condition": {
                  "$ref": "bindings.textured"
                },
                "then": {
                  "$ref": "bindings.options.delight"
                },
                "else": null
              }
            },
            "geometry_quality": {
              "$if": {
                "condition": {
                  "$ref": "bindings.hSeries"
                },
                "then": {
                  "$omitEmpty": {
                    "$ref": "bindings.options.geometry_quality"
                  }
                },
                "else": null
              }
            },
            "negative_prompt": {
              "$if": {
                "condition": {
                  "$eq": [
                    {
                      "$ref": "bindings.operation"
                    },
                    "text_to_model"
                  ]
                },
                "then": {
                  "$omitEmpty": {
                    "$ref": "bindings.options.negative_prompt"
                  }
                },
                "else": null
              }
            },
            "model_seed": {
              "$if": {
                "condition": {
                  "$not": {
                    "$ref": "bindings.tp1"
                  }
                },
                "then": {
                  "$ref": "bindings.options.model_seed"
                },
                "else": null
              }
            },
            "texture_seed": {
              "$if": {
                "condition": {
                  "$and": [
                    {
                      "$not": {
                        "$ref": "bindings.tp1"
                      }
                    },
                    {
                      "$ref": "bindings.textured"
                    }
                  ]
                },
                "then": {
                  "$ref": "bindings.options.texture_seed"
                },
                "else": null
              }
            },
            "image_seed": {
              "$if": {
                "condition": {
                  "$and": [
                    {
                      "$not": {
                        "$ref": "bindings.tp1"
                      }
                    },
                    {
                      "$eq": [
                        {
                          "$ref": "bindings.operation"
                        },
                        "text_to_model"
                      ]
                    }
                  ]
                },
                "then": {
                  "$ref": "bindings.options.image_seed"
                },
                "else": null
              }
            },
            "texture_version": {
              "$if": {
                "condition": {
                  "$and": [
                    {
                      "$not": {
                        "$ref": "bindings.tp1"
                      }
                    },
                    {
                      "$ref": "bindings.textured"
                    }
                  ]
                },
                "then": {
                  "$omitEmpty": {
                    "$ref": "bindings.options.texture_version"
                  }
                },
                "else": null
              }
            },
            "texture_alignment": {
              "$if": {
                "condition": {
                  "$and": [
                    {
                      "$not": {
                        "$ref": "bindings.tp1"
                      }
                    },
                    {
                      "$not": {
                        "$eq": [
                          {
                            "$ref": "bindings.operation"
                          },
                          "text_to_model"
                        ]
                      }
                    }
                  ]
                },
                "then": {
                  "$omitEmpty": {
                    "$ref": "bindings.options.texture_alignment"
                  }
                },
                "else": null
              }
            },
            "orientation": {
              "$if": {
                "condition": {
                  "$and": [
                    {
                      "$not": {
                        "$ref": "bindings.tp1"
                      }
                    },
                    {
                      "$not": {
                        "$eq": [
                          {
                            "$ref": "bindings.operation"
                          },
                          "text_to_model"
                        ]
                      }
                    },
                    {
                      "$ref": "bindings.textured"
                    }
                  ]
                },
                "then": {
                  "$omitEmpty": {
                    "$ref": "bindings.options.orientation"
                  }
                },
                "else": null
              }
            },
            "enable_image_autofix": {
              "$if": {
                "condition": {
                  "$and": [
                    {
                      "$not": {
                        "$ref": "bindings.tp1"
                      }
                    },
                    {
                      "$eq": [
                        {
                          "$ref": "bindings.operation"
                        },
                        "image_to_model"
                      ]
                    }
                  ]
                },
                "then": {
                  "$ref": "bindings.options.enable_image_autofix"
                },
                "else": null
              }
            },
            "auto_size": {
              "$if": {
                "condition": {
                  "$not": {
                    "$ref": "bindings.tp1"
                  }
                },
                "then": {
                  "$ref": "bindings.options.auto_size"
                },
                "else": null
              }
            },
            "export_uv": {
              "$if": {
                "condition": {
                  "$not": {
                    "$ref": "bindings.tp1"
                  }
                },
                "then": {
                  "$ref": "bindings.options.export_uv"
                },
                "else": null
              }
            },
            "export_orientation": {
              "$if": {
                "condition": {
                  "$not": {
                    "$ref": "bindings.tp1"
                  }
                },
                "then": {
                  "$omitEmpty": {
                    "$ref": "bindings.options.export_orientation"
                  }
                },
                "else": null
              }
            },
            "smart_low_poly": {
              "$if": {
                "condition": {
                  "$ref": "bindings.hSeries"
                },
                "then": {
                  "$ref": "bindings.options.smart_low_poly"
                },
                "else": null
              }
            }
          }
        },
        "poll": {
          "method": "GET",
          "path": "/tasks/{{taskId}}"
        },
        "response": {
          "taskId": {
            "$coalesce": [
              {
                "$ref": "response.data.task_id"
              },
              {
                "$ref": "taskId"
              }
            ]
          },
          "status": {
            "$if": {
              "condition": {
                "$not": {
                  "$eq": [
                    {
                      "$ref": "response.code"
                    },
                    0
                  ]
                }
              },
              "then": "failed",
              "else": {
                "$if": {
                  "condition": {
                    "$eq": [
                      {
                        "$ref": "response.data.status"
                      },
                      "success"
                    ]
                  },
                  "then": {
                    "$if": {
                      "condition": {
                        "$and": [
                          {
                            "$eq": [
                              {
                                "$ref": "response.data.status"
                              },
                              "success"
                            ]
                          },
                          {
                            "$publicMediaUrl": {
                              "$ref": "response.data.output.model_url"
                            }
                          }
                        ]
                      },
                      "then": "succeeded",
                      "else": "failed"
                    }
                  },
                  "else": {
                    "$if": {
                      "condition": {
                        "$in": [
                          {
                            "$ref": "response.data.status"
                          },
                          [
                            "failed",
                            "cancelled",
                            "banned",
                            "expired"
                          ]
                        ]
                      },
                      "then": "failed",
                      "else": {
                        "$if": {
                          "condition": {
                            "$in": [
                              {
                                "$ref": "response.data.status"
                              },
                              [
                                "running",
                                "in_progress"
                              ]
                            ]
                          },
                          "then": "running",
                          "else": {
                            "$if": {
                              "condition": {
                                "$or": [
                                  {
                                    "$eq": [
                                      {
                                        "$ref": "response.data.status"
                                      },
                                      "queued"
                                    ]
                                  },
                                  {
                                    "$and": [
                                      {
                                        "$eq": [
                                          {
                                            "$omitEmpty": {
                                              "$ref": "response.data.status"
                                            }
                                          },
                                          null
                                        ]
                                      },
                                      {
                                        "$gt": [
                                          {
                                            "$len": {
                                              "$ref": "response.data.task_id"
                                            }
                                          },
                                          0
                                        ]
                                      }
                                    ]
                                  }
                                ]
                              },
                              "then": "pending",
                              "else": "running"
                            }
                          }
                        }
                      }
                    }
                  }
                }
              }
            }
          },
          "message": {
            "$coalesce": [
              {
                "$ref": "response.data.error_message"
              },
              {
                "$ref": "response.message"
              },
              {
                "$if": {
                  "condition": {
                    "$and": [
                      {
                        "$eq": [
                          {
                            "$ref": "response.data.status"
                          },
                          "success"
                        ]
                      },
                      {
                        "$not": {
                          "$and": [
                            {
                              "$eq": [
                                {
                                  "$ref": "response.data.status"
                                },
                                "success"
                              ]
                            },
                            {
                              "$publicMediaUrl": {
                                "$ref": "response.data.output.model_url"
                              }
                            }
                          ]
                        }
                      }
                    ]
                  },
                  "then": "任务已完成但没有可下载的 GLB 模型地址。",
                  "else": null
                }
              }
            ]
          },
          "models": {
            "$if": {
              "condition": {
                "$and": [
                  {
                    "$eq": [
                      {
                        "$ref": "response.data.status"
                      },
                      "success"
                    ]
                  },
                  {
                    "$publicMediaUrl": {
                      "$ref": "response.data.output.model_url"
                    }
                  }
                ]
              },
              "then": [
                {
                  "url": {
                    "$ref": "response.data.output.model_url"
                  },
                  "mimeType": "model/gltf-binary",
                  "fileName": "model.glb"
                }
              ],
              "else": null
            }
          },
          "images": {
            "$if": {
              "condition": {
                "$and": [
                  {
                    "$and": [
                      {
                        "$eq": [
                          {
                            "$ref": "response.data.status"
                          },
                          "success"
                        ]
                      },
                      {
                        "$publicMediaUrl": {
                          "$ref": "response.data.output.model_url"
                        }
                      }
                    ]
                  },
                  {
                    "$publicMediaUrl": {
                      "$ref": "response.data.output.rendered_image_url"
                    }
                  }
                ]
              },
              "then": [
                {
                  "url": {
                    "$ref": "response.data.output.rendered_image_url"
                  }
                }
              ],
              "else": null
            }
          },
          "errorPaths": [
            "code",
            "data.error_code"
          ],
          "resultEphemeral": true
        }
      }
    ]
  }
}
```
<!-- YINGCE_MANIFEST_CONTRACT_END -->
