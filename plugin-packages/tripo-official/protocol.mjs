import { fileURLToPath } from "node:url";

const ref = (path) => ({ $ref: path });
const eq = (a, b) => ({ $eq: [a, b] });
const and = (...args) => ({ $and: args });
const or = (...args) => ({ $or: args });
const not = (value) => ({ $not: value });
const oneOf = (value, values) => ({ $in: [value, values] });
const len = (value) => ({ $len: value });
const gt = (a, b) => ({ $gt: [a, b] });
const lte = (a, b) => ({ $lte: [a, b] });
const gte = (a, b) => ({ $gte: [a, b] });
const pick = (condition, then, otherwise = null) => ({ $if: { condition, then, else: otherwise } });
const coalesce = (...values) => ({ $coalesce: values });
const omit = (value) => ({ $omitEmpty: value });
const filter = (from, as, where) => ({ $filter: { from, as, where } });
const map = (from, as, value) => ({ $map: { from, as, in: value } });
const first = (value) => ({ $first: value });
const option = (name) => ref(`bindings.options.${name}`);
const binding = (name, value) => ({ name, value });
const rule = (assert, message) => ({ assert, message });
const absent = (value) => eq(omit(value), null);
const optional = (value, condition) => or(absent(value), condition);
const integer = (value) => eq(value, { $toInt: value });
const publicUrl = (value) => ({ $publicMediaUrl: value });
const operations = ["text_to_model", "image_to_model", "multiview_to_model"];
const views = ["front", "left", "back", "right"];

export function tripoManifest(relay = false) {
  const id = relay ? "cangyuan-tripo3d" : "tripo-official";
  const name = relay ? "沧元算力 Tripo3D" : "Tripo Official 3D";
  const models = relay
    ? ["tripo3d-v3.1", "tripo3d-p1", "tripo3d-p2", "tp1-tripo3d-v3.1", "tp1-tripo3d-p1", "tp1-tripo3d-p2"]
    : ["v3.1-20260211", "P1-20260311", "P2-20260801"];
  const model = ref("request.model");
  const isTP1 = ref("bindings.tp1");
  const isH = ref("bindings.hSeries");
  const isP1 = ref("bindings.p1");
  const operation = ref("bindings.operation");
  const isText = eq(operation, "text_to_model");
  const isImage = eq(operation, "image_to_model");
  const isMulti = eq(operation, "multiview_to_model");
  const images = ref("bindings.images");
  const textured = ref("bindings.textured");
  const ordinary = not(isTP1);
  const parameters = [
    { name: "model", type: "string", required: true, values: models, mapping: "model", description: "渠道填写所选模型的完整 ID。" },
    { name: "operation", type: "string", values: operations, mapping: relay ? "mode" : "endpoint", description: "文字生成、单图生成或多视图生成。" },
    { name: "prompt", type: "string", mapping: "prompt", description: relay ? "文生必填；普通路由最多 1024 字，tp1 路由最多 2000 字。" : "文生必填，最多 1024 字；图生与多视图不发送。" },
    { name: "images", type: "media[]", mapping: relay ? "image_url / inputs" : "input / inputs", description: "单图 1 张；多视图 2–4 张，front 必填，其他视角为 left/back/right。PNG、JPEG、WebP，单张不超过 20 MB。" },
    { name: "texture", type: "boolean", mapping: "texture", description: "生成彩色贴图，默认开启；关闭时同时关闭 PBR。" },
    { name: "pbr", type: "boolean", mapping: "pbr", description: "生成 PBR 材质，默认开启；仅贴图开启时有效。" },
    { name: "face_limit", type: "integer", mapping: "face_limit", description: relay ? "可留空自适应。H3.1 1–150万（detailed 200万）；P1 50–20000；P2 48–50000。tp1 下限 500，H3.1 standard 上限 100万。" : "可留空自适应。H3.1 1–150万（detailed 200万）；P1 50–20000；P2 48–50000。" },
    { name: "texture_quality", type: "string", values: ["fast", "standard", "detailed", "extreme"], mapping: "texture_quality", description: "贴图质量；tp1 路由不支持 fast。extreme 为 8K。" },
    { name: "geometry_quality", type: "string", values: ["standard", "detailed"], mapping: "geometry_quality", description: "仅 H3.1 支持；detailed 提高几何细节与面数上限。" },
    { name: "delight", type: "boolean", mapping: "delight", description: "贴图去光照。省略时采用上游默认值。" },
    { name: "negative_prompt", type: "string", mapping: "negative_prompt", description: relay ? "仅文生。普通路由最多 255 字；tp1 仅 H3.1 支持，最多 2000 字。" : "仅文生，最多 255 字。" },
    ...["model_seed", "texture_seed", "image_seed"].map((key) => ({ name: key, type: "integer", mapping: key, description: ({ model_seed: "几何随机种子。", texture_seed: "贴图随机种子。", image_seed: "仅文生的内部参考图随机种子。" })[key] + (relay ? "tp1 路由不支持。" : "") })),
    { name: "texture_version", type: "string", values: ["v3.5-20260815", "v3.0-20250812"], mapping: "texture_version", description: "默认 v3.5；显式 v3.5 且未设置 delight 时，上游启用去光照。tp1 不支持。" },
    { name: "texture_alignment", type: "string", values: ["original_image", "geometry"], mapping: "texture_alignment", description: "仅图生与多视图：优先贴合原图或几何。tp1 不支持。" },
    { name: "orientation", type: "string", values: ["default", "align_image"], mapping: "orientation", description: "仅图生与多视图并且开启贴图时有效。tp1 不支持。" },
    { name: "enable_image_autofix", type: "boolean", mapping: "enable_image_autofix", description: "仅单图生成：补图与低清增强。tp1 不支持。" },
    { name: "auto_size", type: "boolean", mapping: "auto_size", description: "按真实尺寸缩放，单位米。tp1 不支持。" },
    { name: "export_uv", type: "boolean", mapping: "export_uv", description: "生成时展开 UV，默认开启。tp1 不支持。" },
    { name: "export_orientation", type: "string", values: ["+x", "-x", "+y", "-y"], mapping: "export_orientation", description: "导出朝向；计划继续后处理时留空。tp1 不支持。" },
  ];
  if (relay) parameters.push({ name: "symmetry", type: "boolean", mapping: "symmetry", description: "仅 tp1-tripo3d-p2 支持左右对称。" });
  else parameters.push({ name: "smart_low_poly", type: "boolean", mapping: "smart_low_poly", description: "仅 H3.1 的低多边形模式，启用时 face_limit 为 500–20000。" });

  const requestBindings = [
    binding("options", coalesce(ref(`request.providerOptions.${id}`), {})),
    binding("tp1", relay ? oneOf(model, models.slice(3)) : false),
    binding("hSeries", oneOf(model, relay ? ["tripo3d-v3.1", "tp1-tripo3d-v3.1"] : ["v3.1-20260211"])),
    binding("p1", oneOf(model, relay ? ["tripo3d-p1", "tp1-tripo3d-p1"] : ["P1-20260311"])),
    binding("images", { $sortByOrder: ref("request.images") }),
    binding("operation", coalesce(ref("request.operation"), pick(gt(len(images), 1), "multiview_to_model", pick(gt(len(images), 0), "image_to_model", "text_to_model")))),
    binding("textured", coalesce(option("texture"), true)),
    binding("namedViews", gt(len(filter(images, "image", oneOf(ref("image.role"), views))), 0)),
    ...views.map((view, index) => binding(view, first(map(pick(ref("bindings.namedViews"), filter(images, "image", eq(ref("image.role"), view)), filter(images, "image", eq(ref("imageIndex"), index))), "image", ref("image.value"))))),
    binding("viewInputs", views.map((view) => pick(ref(`bindings.${view}`), { [view]: ref(`bindings.${view}`) }))),
    binding("minFaces", pick(isTP1, 500, pick(isP1, 50, pick(isH, relay ? 1 : pick(option("smart_low_poly"), 500, 1), 48)))),
    binding("maxFaces", pick(isP1, 20000, pick(isH, relay ? pick(eq(option("geometry_quality"), "detailed"), 2000000, pick(isTP1, 1000000, 1500000)) : pick(option("smart_low_poly"), 20000, pick(eq(option("geometry_quality"), "detailed"), 2000000, 1500000)), 50000))),
  ];
  const validations = [
    rule(oneOf(model, models), "请选择本协议支持的完整 Tripo 模型 ID。"),
    rule(oneOf(operation, operations), "生成方式必须为 text_to_model、image_to_model 或 multiview_to_model。"),
    rule(and(eq(len(ref("request.videos")), 0), eq(len(ref("request.audios")), 0)), "Tripo 三维生成只接收文本和图片。"),
    rule(or(not(isText), and(gt(len({ $trim: ref("request.prompt") }), 0), lte(len(ref("request.prompt")), pick(isTP1, 2000, 1024)), eq(len(images), 0))), "文生模式需有效提示词且不接收图片；普通路由最多 1024 字，tp1 最多 2000 字。"),
    rule(or(not(isImage), eq(len(images), 1)), "单图模式须提供一张图片。"),
    rule(or(not(isMulti), and(gte(len(images), 2), lte(len(images), 4), gt(len(ref("bindings.front")), 0), eq(len(ref("bindings.viewInputs")), len(images)))), "多视图须有 2–4 张图片且包含 front；视角不得重复。无视角标签时按 front、left、back、right 排序。"),
    rule(eq(len(filter(images, "image", not(publicUrl(ref("image.value"))))), 0), "参考图片须为可公开访问的 HTTP(S) 地址，不接收 base64 或本机地址。"),
    rule(or(not(ref("bindings.namedViews")), eq(len(filter(images, "image", not(oneOf(ref("image.role"), views)))), 0)), "使用命名视角时，每张图须指定 front、left、back 或 right。"),
    rule(optional(option("face_limit"), and(integer(option("face_limit")), gte(option("face_limit"), ref("bindings.minFaces")), lte(option("face_limit"), ref("bindings.maxFaces")))), "face_limit 超出所选型号和几何质量允许的整数范围。"),
    rule(and(absent(option("compress")), optional(option("quad"), eq(option("quad"), false)), optional(option("generate_parts"), eq(option("generate_parts"), false))), "当前插件输出可直接预览的 GLB，不支持 quad、compress 或 generate_parts。"),
    rule(or(not(isText), optional(option("negative_prompt"), lte(len(option("negative_prompt")), pick(isTP1, 2000, 255)))), "negative_prompt 超过允许长度。"),
    rule(optional(option("geometry_quality"), isH), "geometry_quality 仅适用于 H3.1。"),
    rule(or(not(isTP1), not(eq(option("texture_quality"), "fast"))), "tp1 路由不支持 fast 贴图质量。"),
  ];
  const booleanKeys = ["texture", "pbr", "delight", "auto_size", "export_uv", "enable_image_autofix", ...(relay ? ["symmetry"] : ["smart_low_poly"])];
  validations.push(...booleanKeys.map((key) => rule(optional(option(key), oneOf(option(key), [true, false])), `${key} 必须为布尔值。`)));
  validations.push(...["model_seed", "texture_seed", "image_seed"].map((key) => rule(optional(option(key), integer(option(key))), `${key} 必须为整数。`)));
  validations.push(...parameters.filter((parameter) => parameter.values && !["model", "operation"].includes(parameter.name)).map((parameter) => rule(optional(option(parameter.name), oneOf(option(parameter.name), parameter.values)), `${parameter.name} 不是支持的选项。`)));
  if (relay) {
    validations.push(
      rule(or(not(isTP1), and(...["model_seed", "texture_seed", "image_seed", "texture_version", "texture_alignment", "orientation", "enable_image_autofix", "auto_size", "export_uv", "export_orientation"].map((key) => absent(option(key))))), "tp1 路由不接收随机种子、贴图版本、对齐、自动修复、尺寸或导出参数，请留空。"),
      rule(or(not(isTP1), isH, absent(option("negative_prompt"))), "tp1 的 P1/P2 不支持 negative_prompt。"),
      rule(optional(option("symmetry"), eq(model, "tp1-tripo3d-p2")), "symmetry 仅适用于 tp1-tripo3d-p2。"),
      rule(absent(option("smart_low_poly")), "第三方协议未公开 smart_low_poly，请使用 P1/P2 控制低多边形输出。"),
    );
  } else {
    validations.push(rule(optional(option("smart_low_poly"), isH), "smart_low_poly 仅适用于 H3.1。"));
  }
  const body = {
    model,
    ...(relay ? { mode: pick(isText, "text-to-3d", pick(isImage, "image-to-3d", "multiview-to-3d")) } : {}),
    prompt: pick(isText, ref("request.prompt")),
    [relay ? "image_url" : "input"]: pick(isImage, ref("bindings.images.0.value")),
    inputs: pick(isMulti, ref("bindings.viewInputs")),
    texture: textured,
    pbr: pick(textured, coalesce(option("pbr"), true), pick(isTP1, null, false)),
    face_limit: omit(option("face_limit")),
    texture_quality: pick(textured, omit(option("texture_quality"))),
    delight: pick(textured, option("delight")),
    geometry_quality: pick(isH, omit(option("geometry_quality"))),
    negative_prompt: pick(isText, omit(option("negative_prompt"))),
    model_seed: pick(ordinary, option("model_seed")),
    texture_seed: pick(and(ordinary, textured), option("texture_seed")),
    image_seed: pick(and(ordinary, isText), option("image_seed")),
    texture_version: pick(and(ordinary, textured), omit(option("texture_version"))),
    texture_alignment: pick(and(ordinary, not(isText)), omit(option("texture_alignment"))),
    orientation: pick(and(ordinary, not(isText), textured), omit(option("orientation"))),
    enable_image_autofix: pick(and(ordinary, isImage), option("enable_image_autofix")),
    auto_size: pick(ordinary, option("auto_size")),
    export_uv: pick(ordinary, option("export_uv")),
    export_orientation: pick(ordinary, omit(option("export_orientation"))),
    ...(relay ? { symmetry: pick(eq(model, "tp1-tripo3d-p2"), option("symmetry")) } : { smart_low_poly: pick(isH, option("smart_low_poly")) }),
  };
  const status = ref(relay ? "response.status" : "response.data.status");
  const taskID = ref(relay ? "response.id" : "response.data.task_id");
  const modelURL = ref(relay ? "response.data.0.url" : "response.data.output.model_url");
  const previewURL = ref(relay ? "response.data.1.url" : "response.data.output.rendered_image_url");
  const succeeded = eq(status, relay ? "completed" : "success");
  const validSuccess = and(succeeded, publicUrl(modelURL));
  const statusExpression = pick(relay ? false : not(eq(ref("response.code"), 0)), "failed",
    pick(succeeded, pick(validSuccess, "succeeded", "failed"),
      pick(oneOf(status, ["failed", "cancelled", "banned", "expired"]), "failed",
        pick(oneOf(status, ["running", "in_progress"]), "running",
          pick(or(eq(status, "queued"), and(absent(status), gt(len(taskID), 0))), "pending", "running")))));
  const documentation = relay
    ? "在请求协议管理中新建协议，将本 JSON 整体粘贴到高级 JSON。协议标识使用 cangyuan-tripo3d；渠道地址 https://direct-api.cangyuansuanli.cn，填写自己的 API Key。六个模型 ID 原样传递。按次定价由渠道配置；上游积分不是宿主 Token 用量。仅文生/单图/多视图生成与 GLB 结果，不提供后处理。tp1 参数少于普通路由，不支持的选项须留空；texture=false 时省略 pbr/texture_quality/delight。普通路由关闭贴图时同时发送 pbr=false。多视图须 2–4 张且含 front。图片须公网 URL。参考：https://ai.cangyuansuanli.cn/docs/chapters/tripo3d-3d"
    : "安装 tripo-official.yingce-plugin，在渠道与模型填写 Tripo API Key，Base URL 为 https://openapi.tripo3d.ai/v3。支持 v3.1-20260211、P1-20260311、P2-20260801 的文字/单图/多视图生成。参数来自 providerOptions.tripo-official。图片须公网 URL；多视图须 2–4 张且含 front。默认生成未压缩三角面 GLB；不开放 quad、compress、generate_parts 或后处理。关闭贴图自动同时关闭 PBR。结果由宿主立即保存，费用沿用渠道按次报价。官方接口：https://developers.tripo3d.ai/en/docs/introduction";
  return {
    apiVersion: "yingce.plugin/v2", id, name, version: relay ? "1.0.0" : "1.0.2", author: "影策 contributors",
    description: relay ? "沧元算力 Tripo3D 六型号三维生成协议。" : "Tripo 官方 H3.1 / P1 / P2 三维生成协议。",
    documentation, permissions: ["generation.run", "media.read"], runtime: { backend: "declarative" },
    configuration: { fields: [{ name: "apiKey", type: "secret", label: "API Key", required: true }] },
    contributes: { providers: [{
      id, label: name, capabilities: ["model"], scopes: ["admin.system-channel", "user.custom-channel", "canvas", "creation"],
      baseUrl: relay ? "https://direct-api.cangyuansuanli.cn" : "https://openapi.tripo3d.ai/v3",
      requiresPublicMediaUrls: true, detachedPolling: true,
      auth: { type: "bearer", field: "apiKey" }, parameters, requestBindings, validations,
      create: {
        method: "POST", path: relay ? "/v1/3d/generations" : "/generation/text-to-model",
        ...(relay ? { originPath: true } : { pathTemplate: { $concat: ["/generation/", pick(isText, "text-to-model", pick(isImage, "image-to-model", "multiview-to-model"))] } }),
        contentType: "application/json", body,
      },
      poll: { method: "GET", path: relay ? "/v1/3d/generations/{{taskId}}" : "/tasks/{{taskId}}", ...(relay ? { originPath: true } : {}) },
      response: {
        taskId: coalesce(taskID, ref("taskId")), status: statusExpression,
        message: coalesce(ref(relay ? "response.error.message" : "response.data.error_message"), ref("response.message"), pick(and(succeeded, not(validSuccess)), "任务已完成但没有可下载的 GLB 模型地址。")),
        models: pick(validSuccess, [{ url: modelURL, mimeType: "model/gltf-binary", fileName: "model.glb" }]),
        images: pick(and(validSuccess, publicUrl(previewURL)), [{ url: previewURL }]),
        errorPaths: relay ? ["error.code"] : ["code", "data.error_code"], resultEphemeral: true,
      },
    }] },
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  console.log(JSON.stringify(tripoManifest(process.argv.includes("--relay")), null, 2));
}
