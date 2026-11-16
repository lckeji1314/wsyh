# BBY H3 接口说明

来源：https://byy.jj.link/developers

## 鉴权与请求

服务地址 `https://byy.jj.link`，使用 `Authorization: Bearer <API Key>`。

创建和查询操作均声明 `originPath: true`，直接使用渠道域名下的绝对路径，跳过默认 `/v1` 前缀。此配置仅控制宿主地址拼接，不加入上游请求体。

创建：`POST /api/h3/v2/video_generation`，JSON 请求体。

| 字段 | 映射 |
| --- | --- |
| `model` | 用户配置的模型 ID，去除首尾空白 |
| `content` | 提示词 text、图片 image_url、视频 video_url、音频 audio_url |
| `duration` | 秒数，未填写时省略，由上游决定默认值 |
| `resolution` | 去除空白并转大写，空值省略 |
| `ratio` | 画幅比例，空值省略 |
| `extra.prompt_expansion_mode` | 提示词优化：开启为 balanced，关闭为 disabled，默认关闭 |

图片和音频使用嵌套地址 `image_url.url` / `audio_url.url`；视频使用文档指定的平铺 `url` 和 `role=reference_video`。图片保留显式 `first_frame` / `last_frame`，其他图片使用 `reference_image`。每种媒体按 order 排序，依次合并文本、图片、视频、音频。模型能力限制由渠道配置和上游校验，不把某一模型的规则应用于所有模型。

除提示词优化外，插件不发送回调、metadata、水印、音频开关、已有素材 ID 等扩展字段。不调用独立提示词优化接口；不使用会改变路由策略的 quality 模式。可选参数未填写时使用上游默认行为。

插件拒绝空模型、空提示词和非 HTTPS 参考素材。宿主负责将本地素材发布为公网 URL；真实可达性、媒体格式和大小仍须满足上游要求。

## 查询与结果

创建响应读取 `task_id`。查询使用 `GET /api/h3/v2/query/video_generation/{taskId}`，由宿主编码任务 ID，复用 Bearer 鉴权。

查询读取 `task.status`：`queued` 等待，`running` 运行中，`succeeded` 成功，`failed` 失败，`cancelled` 取消。仅成功时提取 `task.content.url`，错误读取 `task.error.code/message` 或顶层 `error`。查询缺少 ID 时保留现有任务 ID。

结果标记为临时资源，由影策执行转存。查询链接不会延长上游文件保留期限；轮询周期与超时由宿主调度控制。本插件不注册 Webhook、不自行重复创建任务。

## 验证边界

本地协议验证不等于上游实测。交付前检查真实插件包加载、请求字段和媒体映射、查询与响应解析。未提供真实密钥，不执行付费生成。

<!-- YINGCE_MANIFEST_CONTRACT_START -->
## Manifest 完整接口定义

以下 JSON 与插件包内实际 `manifest.json` 逐字段一致，覆盖插件身份、权限、配置、鉴权、参数、校验、创建、Agent、查询、取消、结果下载、响应和 Agent 响应映射。`documentation` 字段的值就是当前完整文档；为避免文档在自身内部无限递归，JSON 中仅用等义占位文本表示正文。

```json
{
  "apiVersion": "yingce.plugin/v2",
  "id": "bby-h3",
  "name": "BBY H3插件",
  "version": "1.0.2",
  "author": "影策",
  "description": "接入 BYY H3 视频接口，支持文本、混合参考素材与首尾帧生成。",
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
        "id": "bby-h3",
        "label": "BBY H3插件",
        "capabilities": [
          "video"
        ],
        "scopes": [
          "admin.system-channel",
          "user.custom-channel",
          "canvas",
          "creation",
          "agent"
        ],
        "baseUrl": "https://byy.jj.link",
        "requiresPublicMediaUrls": true,
        "auth": {
          "type": "bearer",
          "field": "apiKey"
        },
        "parameters": [
          {
            "name": "model",
            "type": "string",
            "required": true,
            "mapping": "model",
            "description": "填写工作区已开通的 H3 模型 ID。"
          },
          {
            "name": "prompt",
            "type": "string",
            "required": true,
            "mapping": "content[type=text].text",
            "description": "视频提示词，保持素材引用原文。"
          },
          {
            "name": "images",
            "type": "media[]",
            "mapping": "content[type=image_url]",
            "description": "公网 HTTPS 图片；保留首帧与尾帧角色，其余作为参考图。"
          },
          {
            "name": "videos",
            "type": "media[]",
            "mapping": "content[type=video_url]",
            "description": "公网 HTTPS 参考视频。"
          },
          {
            "name": "audios",
            "type": "media[]",
            "mapping": "content[type=audio_url]",
            "description": "公网 HTTPS 参考音频。"
          },
          {
            "name": "duration",
            "type": "integer",
            "mapping": "duration",
            "description": "生成秒数，按所选模型能力配置；未设置时使用上游默认值。"
          },
          {
            "name": "resolution",
            "type": "string",
            "mapping": "resolution",
            "description": "按模型选择 480P、720P、768P、960P 或 1080P。"
          },
          {
            "name": "promptOptimization",
            "type": "boolean",
            "mapping": "extra.prompt_expansion_mode",
            "description": "提示词优化；开启为 balanced，关闭为 disabled，默认关闭。"
          },
          {
            "name": "aspectRatio",
            "type": "string",
            "mapping": "ratio",
            "description": "按所选模型能力配置画幅比例。"
          }
        ],
        "validations": [
          {
            "assert": {
              "$gt": [
                {
                  "$len": {
                    "$trim": {
                      "$ref": "request.model"
                    }
                  }
                },
                0
              ]
            },
            "message": "请填写已开通的 H3 模型 ID。"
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
            "message": "H3 视频提示词不能为空。"
          },
          {
            "assert": {
              "$eq": [
                {
                  "$len": {
                    "$filter": {
                      "from": {
                        "$concatArrays": [
                          {
                            "$ref": "request.images"
                          },
                          {
                            "$ref": "request.videos"
                          },
                          {
                            "$ref": "request.audios"
                          }
                        ]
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
                                "://"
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
            },
            "message": "H3 参考素材必须为上游可访问的公网 HTTPS 地址。"
          }
        ],
        "create": {
          "method": "POST",
          "path": "/api/h3/v2/video_generation",
          "originPath": true,
          "contentType": "application/json",
          "body": {
            "model": {
              "$trim": {
                "$ref": "request.model"
              }
            },
            "content": {
              "$concatArrays": [
                [
                  {
                    "type": "text",
                    "text": {
                      "$ref": "request.prompt"
                    }
                  }
                ],
                {
                  "$map": {
                    "from": {
                      "$sortByOrder": {
                        "$ref": "request.images"
                      }
                    },
                    "as": "media",
                    "in": {
                      "type": "image_url",
                      "image_url": {
                        "url": {
                          "$ref": "media.value"
                        }
                      },
                      "role": {
                        "$if": {
                          "condition": {
                            "$in": [
                              {
                                "$ref": "media.role"
                              },
                              [
                                "first_frame",
                                "last_frame"
                              ]
                            ]
                          },
                          "then": {
                            "$ref": "media.role"
                          },
                          "else": "reference_image"
                        }
                      }
                    }
                  }
                },
                {
                  "$map": {
                    "from": {
                      "$sortByOrder": {
                        "$ref": "request.videos"
                      }
                    },
                    "as": "media",
                    "in": {
                      "type": "video_url",
                      "url": {
                        "$ref": "media.value"
                      },
                      "role": "reference_video"
                    }
                  }
                },
                {
                  "$map": {
                    "from": {
                      "$sortByOrder": {
                        "$ref": "request.audios"
                      }
                    },
                    "as": "media",
                    "in": {
                      "type": "audio_url",
                      "audio_url": {
                        "url": {
                          "$ref": "media.value"
                        }
                      }
                    }
                  }
                }
              ]
            },
            "duration": {
              "$omitEmpty": {
                "$if": {
                  "condition": {
                    "$gt": [
                      {
                        "$ref": "request.duration"
                      },
                      0
                    ]
                  },
                  "then": {
                    "$ref": "request.duration"
                  },
                  "else": null
                }
              }
            },
            "resolution": {
              "$omitEmpty": {
                "$upper": {
                  "$trim": {
                    "$ref": "request.resolution"
                  }
                }
              }
            },
            "extra": {
              "prompt_expansion_mode": {
                "$if": {
                  "condition": {
                    "$ref": "request.promptOptimization"
                  },
                  "then": "balanced",
                  "else": "disabled"
                }
              }
            },
            "ratio": {
              "$omitEmpty": {
                "$trim": {
                  "$ref": "request.aspectRatio"
                }
              }
            }
          }
        },
        "poll": {
          "method": "GET",
          "path": "/api/h3/v2/query/video_generation/{{taskId}}",
          "originPath": true
        },
        "response": {
          "taskId": {
            "$coalesce": [
              {
                "$ref": "response.task_id"
              },
              {
                "$ref": "response.task.id"
              },
              {
                "$ref": "taskId"
              }
            ]
          },
          "status": {
            "$coalesce": [
              {
                "$ref": "response.task.status"
              },
              "pending"
            ]
          },
          "message": {
            "$coalesce": [
              {
                "$ref": "response.task.error.message"
              },
              {
                "$ref": "response.error.message"
              }
            ]
          },
          "videos": {
            "$if": {
              "condition": {
                "$eq": [
                  {
                    "$ref": "response.task.status"
                  },
                  "succeeded"
                ]
              },
              "then": {
                "$ref": "response.task.content.url"
              },
              "else": null
            }
          },
          "errorPaths": [
            "error.code",
            "error.type"
          ],
          "messagePaths": [
            "task.error.message",
            "error.message"
          ],
          "resultEphemeral": true
        }
      }
    ]
  },
  "documentation": "<当前插件的完整 documentation，由 README.md 与 docs/interface.md 拼接而成；为避免 JSON 递归，此处不重复展开正文。>"
}
```
<!-- YINGCE_MANIFEST_CONTRACT_END -->
