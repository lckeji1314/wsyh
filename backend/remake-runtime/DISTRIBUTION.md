# 万世映画 5.1 复刻引擎分发清单

## 本次授权的范围

项目权利人同意按照[《万世映画自研组件许可协议》1.0](../../LICENSE-WSYH.md)公开本仓库所带复刻引擎的自研部分，包括提交 `79d356c25` 中的同一部分。允许公开源码、修改、免费再分发、企业内部自用和创作成果商用。未经另行书面授权，不得出售含这些自研部分的软件或镜像、提供付费托管或收费 API、贴牌转售。作品所用素材、模型及服务的权利仍需另行核实。

以本目录为起点，自研范围包括 `assets.go`、同级 Python 文件，以及 `business/`、`product42/`、`product_ocr/`、`products/`、`targets41/`、`vision/`、`vision42/`、`runtime/engine/` 和 `runtime/peers/` 中由万世映画独立开发且有权单独授权的程序。第三方摘编、许可与来源资料、上游项目受原协议约束的代码均排除在新授权之外。独立使用第三方材料时，万世映画的直接商用限制不改变其原许可。

[当前分发声明](NOTICE)记录了选用的原包摘要和宿主改动。[R4.1 归属](rights/ATTRIBUTION.md)、[R4.2 归属](rights42/ATTRIBUTION.md)、[R4.3 变更](CHANGES43.md)和 [5.1 变更](CHANGES51.md)保留原始交接状态。其内部使用措辞和 `external_distribution_approved: false` 记录研发时尚未批准外发的事实。本次授权取代这些记录对上述自研部分的内部使用限制，范围不延伸至原始交付 ZIP、未随附的分支或研发资料。

## 第三方代码与声明

再分发时请随副本保留适用的许可全文、版权行、来源、修改说明和 NOTICE，并使接收者能够查阅。下表列出实际带入的 18 个摘编文件，路径相对本目录。`rights/SOURCES.json` 中的 [extracts](rights/SOURCES.json) 对应其中 13 项，[R4.2 的 selections](rights42/SOURCES.json) 对应 5 项。可按 `path` 查找 `sha256` 核对当前文件，按 `upstream_sha256` 与 `changes` 核对原始文件及改动。包含文件不代表所有代码都会在每次分析中执行。

| 固定来源 | 随附许可和声明 | 使用范围 |
| --- | --- | --- |
| [JuneYaooo/rea-video](https://github.com/JuneYaooo/rea-video/tree/fc2879f92e7392311aa312bbba2fe5c1a7c30362) | [Apache-2.0](runtime/peers/f09/licenses/rea.LICENSE)、[NOTICE](runtime/peers/f09/licenses/rea.NOTICE) | 转场、切点、运镜、音峰及图层测量 |
| [Pranav-Conova/video-reverse-engineer](https://github.com/Pranav-Conova/video-reverse-engineer/tree/13a692b932a5be16bb2cf5608b3844366a281d91) | [MIT](rights/origins/peers/camera03/licenses/editast/LICENSE) | EditAST 运镜及节奏计算 |
| [nikolasfaria/video-sharingan](https://github.com/nikolasfaria/video-sharingan/tree/c7c2458335042eddc38b23777e13807ac627e3d1) | [MIT](rights/origins/peers/camera03/licenses/sharingan/LICENSE) | 运镜对照 |
| [gavin-sparkols/photo-editing](https://github.com/gavin-sparkols/photo-editing/tree/fd0456a2715608c072d327574ff59cd7632fc7f8) | [MIT 及附带中文条款](runtime/peers/f09/licenses/photo.LICENSE) | 图片布局测量。源码及二进制副本均应显著保留 [NOTICE](NOTICE) 中的图片可编辑版权行及完整许可，不得暗示背书 |
| [nexu-io/openmotion](https://github.com/nexu-io/openmotion/tree/7390abc9237e80bf1846d5975f00a532c5c5466c) | [Apache-2.0](runtime/peers/f09/licenses/openmotion.LICENSE) | 区域跟踪。另有两项 UI Animation 摘编沿用下列许可 |
| [nexu-io/open-design](https://github.com/nexu-io/open-design/tree/07258801b9e4ae80553816bb1606af7aa9a63dff) | [Apache-2.0](runtime/peers/f09/licenses/LICENSE-open-design)、[NOTICE](runtime/peers/f09/licenses/open-design.NOTICE.md) | OpenMotion 中 UI Animation 的中间来源 |
| [mblode/agent-skills 的 UI Animation](https://github.com/mblode/agent-skills/tree/5a781a88ed60c1033767b6b6a966887cd93dd912/skills/ui-animation) | [MIT](runtime/peers/f09/licenses/ui-animation.LICENSE)、[移植说明](runtime/peers/f09/licenses/ui-animation.SOURCES.md) | 遮罩和曲线计算，Copyright (c) 2026 Matthew Blode |

| 当前文件 | 上游文件 | 摘编与适配 |
| --- | --- | --- |
| `runtime/engine/detection/photometric.py` | rea-video · `rea_video/transitions.py` | 保留五个计算函数和网格常量，由宿主提供帧 |
| `runtime/engine/detection/jump_evidence.py` | rea-video · `rea_video/shots.py` | 提取常量和两个函数，适配帧窗口 |
| `runtime/engine/detection/support_locked.py` | rea-video · `rea_video/shots.py` | 保留两个函数及常量，接入局部时间窗口 |
| `runtime/peers/a02/transitions/rea_math.py` | rea-video · `rea_video/transitions.py` | 复用计算函数，调整导入与布局 |
| `runtime/peers/a02/r41/transitions41/rea_math.py` | rea-video · `rea_video/transitions.py` | 复用计算函数，调整导入与布局 |
| `runtime/peers/camera03/camera03/upstream/rea.py` | rea-video · `rea_video/camera_track.py` | 提取运镜计算，移除命令行入口 |
| `runtime/peers/camera03/r42/camera03_r42/upstream/rea.py` | rea-video · `rea_video/camera_track.py` | 提取运镜计算，移除命令行入口 |
| `runtime/peers/d06/wsyh_d07/rea_peak.py` | rea-video · `rea_video/audio.py` | 提取使用 NumPy 的音峰函数 |
| `runtime/peers/f09/vendor10/rea.py` | rea-video · `rea_video/features.py`、`rea_video/layers.py`、`rea_video/overlay.py` | 仅保留测量函数，重组导入 |
| `runtime/peers/camera03/camera03/upstream/editast.py` | video-reverse-engineer · `editast/analyzers/motion.py` | 提取数值计算，将缩放中心方法改为独立函数 |
| `runtime/peers/camera03/r42/camera03_r42/upstream/editast.py` | video-reverse-engineer · `editast/analyzers/motion.py` | 提取数值计算，将缩放中心方法改为独立函数 |
| `runtime/peers/d06/wsyh_d06/editast.py` | video-reverse-engineer · `editast/build.py` | 提取节奏函数，适配本地数据结构 |
| `runtime/peers/camera03/camera03/upstream/sharingan.py` | video-sharingan · `scripts/camera_track.py` | 提取运镜计算，移除命令行入口 |
| `runtime/peers/camera03/r42/camera03_r42/upstream/sharingan.py` | video-sharingan · `scripts/camera_track.py` | 提取运镜计算，移除命令行入口 |
| `runtime/peers/f09/vendor10/photo.py` | photo-editing · `text_inpaint.py` | 仅保留测量函数，重组导入 |
| `runtime/peers/c04/r42/motion04/roi_lk.py` | openmotion · `skills/openmotion-recreate/scripts/measure_motion.py` | 保留区域跟踪计算，移除命令行和文件读写 |
| `runtime/peers/c04/r42/motion04/ui_mask.py` | openmotion · UI Animation · `library/design/skills/ui-animation/scripts/track_motion.py` | 保留遮罩计算，移除命令行和文件读写 |
| `runtime/peers/f09/vendor11/openmotion.py` | openmotion · UI Animation · `library/design/skills/ui-animation/scripts/fit_curves.py` | 保留两个数值函数，移除命令行和优化器 |

## 历史路径对照

[运行文件来源](runtime/SOURCES.json)保留研发时登记的 433 项，本目录实际采用其中 259 项。历史链接以原始目录为准。下表省略公共前缀 `runtime/peers/`，花括号表示同目录下的多个文件。标为相同副本的文件已按 SHA-256 核对。

| 历史路径 | 当前副本或未收录原因 |
| --- | --- |
| `c04/motion04/{roi_lk.py,ui_mask.py}`、`c04/r41/motion04/{roi_lk.py,ui_mask.py}` | 相同副本在 `c04/r42/motion04/`，对应上表两项 |
| `camera03/r41/camera03_r41/upstream/{editast.py,rea.py,sharingan.py}` | 相同副本在 `camera03/r42/camera03_r42/upstream/` |
| `d06/r42/licenses/EditAST-MIT.txt`、`e08/r42/licenses/editast/LICENSE` | 相同副本见 [EditAST MIT](runtime/peers/camera03/r42/licenses/editast/LICENSE) |
| `d06/r42/licenses/{REA-LICENSE,REA-NOTICE}` | 相同副本见 [rea-video Apache-2.0](runtime/peers/f09/licenses/rea.LICENSE) 和 [NOTICE](runtime/peers/f09/licenses/rea.NOTICE) |
| `e08/wsyh_e08/{baselines.py,editast_math.py}`、`e08/r41/wsyh_e08/{baselines.py,editast_math.py}`、`e08/r42/wsyh_e08/{baselines.py,editast_math.py}` | 未带入 E08 分支 |
| `d06/r42/ATTRIBUTION.md`、`e08/r42/exchange_v42/INTERFACE.md`、`e08/r42/licenses/{R42.md,SOURCES.md}` | 未带入这些分支交接材料。当前摘编见上表 |
| `c04/r42/round2/{om_numeric.py,standards.py}` | [数值对照说明](runtime/peers/c04/r42/licenses/ATTRIBUTION05.md)记录的是研发评测，未带入对照脚本 |
| `f09/r41/licenses/{SOURCES.md,runtime-evidence.json}`、`f09/r41/evidence10/run3/summary.json`、`f09/r42/evidence09/REPORT.md` | 未带入研发报告。[F42 归属](runtime/peers/f09/r42/licenses/SOURCES.md)中的 RC2 归属可查阅[随附记录](rights/ATTRIBUTION.md) |

本源码目录未捆绑 Python、NumPy、OpenCV、FFmpeg、OCR 模型、字典、字体或测试媒体。把外部组件另行打入镜像或安装包时，须按实际携带内容遵守各自条款，参见[宿主组件登记](rights/EXTERNAL.json)和 [OCR 资产许可](runtime/peers/f09/r42/licenses/MODEL_LICENSES.md)。
