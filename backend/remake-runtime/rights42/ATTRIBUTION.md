# R4.2 补充声明

**Copyright (c) 2026 图片可编辑项目贡献者（The 图片可编辑 project contributors）**

适用范围是本地隔离研发。请与 [RC2 的版权、许可及修改记录](../rights/ATTRIBUTION.md)、[外部组件登记](../rights/EXTERNAL.json)和[本次逐文件映射](SOURCES.json)一并保留。运行源码与第三方许可分别归属原作者，未获项目整体外部分发许可。

## 已选运行文件

| 分支 | 交接状态 | 运行文件 | 清单 SHA-256 |
|---|---|---:|---|
| a02 | ready | 5 | fe492c71125be0fec285f83bf802d2a4330d7e43a11b0b061044c7cc7830a211 |
| c04 | ready | 28 | 74cf4de48989620526da8094d80ef1173c6daa6b41b2a6311384229a6795e22e |
| camera03 | ready | 16 | 99e9bedc9094a690ed4647b79f0cb47a5f2dd12501b3a9c73b14d93ee07bef8f |
| d06 | ready | 6 | 7bd21799eefcfaf008e4aed7c52d7e2df84d3a41253b54eb9d9c7cfafa97f33b |
| e08 | ready | 38 | 8338a1810fbadff3b06c149eb1afb7f1e6e04e12941f4c2701ec587c76456c9f |
| f09 | ready | 9 | 13e1a5e1f175076e0cc2a2dd46157d8399f104c4be63515c109205286679830a |
| m01 | ready | 5 | 768ba0ad28d2ab74f196caf347de8652f82a10cc22850f5f0335f31f17c269c3 |

清单中的文件名与开发时的目标目录可能不同。下表逐一给出历史修改记录及本包实际保留的许可原文位置。署名、声明及原始数值摘编均保留。

## 复用的第三方摘编

- [runtime/peers/c04/r42/motion04/roi_lk.py](../runtime/peers/c04/r42/motion04/roi_lk.py)。[nexu-io/openmotion](https://github.com/nexu-io/openmotion/tree/7390abc9237e80bf1846d5975f00a532c5c5466c)，OpenMotion。UI Animation 的 MIT 摘编为 Copyright (c) 2026 Matthew Blode。Apache-2.0。Only calculation retained. Dropped CLI, file I/O and unrelated imports. [LICENSE-open-design](../runtime/peers/f09/licenses/LICENSE-open-design)、[open-design.NOTICE.md](../runtime/peers/f09/licenses/open-design.NOTICE.md)、[ui-animation.SOURCES.md](../runtime/peers/f09/licenses/ui-animation.SOURCES.md)、[openmotion.LICENSE](../runtime/peers/f09/licenses/openmotion.LICENSE)、[ui-animation.LICENSE](../runtime/peers/f09/licenses/ui-animation.LICENSE)
- [runtime/peers/c04/r42/motion04/ui_mask.py](../runtime/peers/c04/r42/motion04/ui_mask.py)。[nexu-io/openmotion](https://github.com/nexu-io/openmotion/tree/7390abc9237e80bf1846d5975f00a532c5c5466c)，OpenMotion。UI Animation 的 MIT 摘编为 Copyright (c) 2026 Matthew Blode。MIT + Open Design notices。Only calculation retained. Dropped CLI, file I/O and unrelated imports. [LICENSE-open-design](../runtime/peers/f09/licenses/LICENSE-open-design)、[open-design.NOTICE.md](../runtime/peers/f09/licenses/open-design.NOTICE.md)、[ui-animation.SOURCES.md](../runtime/peers/f09/licenses/ui-animation.SOURCES.md)、[openmotion.LICENSE](../runtime/peers/f09/licenses/openmotion.LICENSE)、[ui-animation.LICENSE](../runtime/peers/f09/licenses/ui-animation.LICENSE)
- [runtime/peers/camera03/r42/camera03_r42/upstream/editast.py](../runtime/peers/camera03/r42/camera03_r42/upstream/editast.py)。[Pranav-Conova/video-reverse-engineer](https://github.com/Pranav-Conova/video-reverse-engineer/tree/13a692b932a5be16bb2cf5608b3844366a281d91)，Copyright (c) 2026 Pranav T。MIT。Selected numerical definitions only. Replaced imports. Removed CLI and unrelated logic. Unindented _zoom_center as an unbound function. Annotations are postponed. [LICENSE](../rights/origins/peers/camera03/licenses/editast/LICENSE)
- [runtime/peers/camera03/r42/camera03_r42/upstream/rea.py](../runtime/peers/camera03/r42/camera03_r42/upstream/rea.py)。[JuneYaooo/rea-video](https://github.com/JuneYaooo/rea-video/tree/fc2879f92e7392311aa312bbba2fe5c1a7c30362)，Copyright 2026 JuneYaooo。Apache-2.0。Selected numerical definitions only. Replaced imports. Removed CLI and unrelated logic. [rea.LICENSE](../runtime/peers/f09/licenses/rea.LICENSE)、[rea.NOTICE](../runtime/peers/f09/licenses/rea.NOTICE)
- [runtime/peers/camera03/r42/camera03_r42/upstream/sharingan.py](../runtime/peers/camera03/r42/camera03_r42/upstream/sharingan.py)。[nikolasfaria/video-sharingan](https://github.com/nikolasfaria/video-sharingan/tree/c7c2458335042eddc38b23777e13807ac627e3d1)，Copyright (c) 2026 Nikolas Faria。MIT。Selected numerical definitions only. Replaced imports. Removed CLI and unrelated logic. [LICENSE](../rights/origins/peers/camera03/licenses/sharingan/LICENSE)
- [runtime/peers/e08/r42/wsyh_e08/baselines.py](../runtime/peers/e08/r42/wsyh_e08/baselines.py)。[Pranav-Conova/video-reverse-engineer](https://github.com/Pranav-Conova/video-reverse-engineer/tree/13a692b932a5be16bb2cf5608b3844366a281d91)，Copyright (c) 2026 Pranav T。MIT。Adapted timed signature. [LICENSE](../rights/origins/peers/camera03/licenses/editast/LICENSE)
- [runtime/peers/e08/r42/wsyh_e08/editast_math.py](../runtime/peers/e08/r42/wsyh_e08/editast_math.py)。[Pranav-Conova/video-reverse-engineer](https://github.com/Pranav-Conova/video-reverse-engineer/tree/13a692b932a5be16bb2cf5608b3844366a281d91)，Copyright (c) 2026 Pranav T。MIT。Only numeric definitions. [LICENSE](../rights/origins/peers/camera03/licenses/editast/LICENSE)

## 按分支保留的材料

- [peers/a02/r42/licenses/CHANGES.md](../runtime/peers/a02/r42/licenses/CHANGES.md)
- [peers/a02/r42/licenses/attribution.json](../runtime/peers/a02/r42/licenses/attribution.json)
- [peers/a02/r42/licenses/rea/LICENSE](../runtime/peers/a02/r42/licenses/rea/LICENSE)
- [peers/a02/r42/licenses/rea/NOTICE](../runtime/peers/a02/r42/licenses/rea/NOTICE)
- [peers/c04/r42/licenses/ATTRIBUTION.md](../runtime/peers/c04/r42/licenses/ATTRIBUTION.md)
- [peers/c04/r42/licenses/ATTRIBUTION05.md](../runtime/peers/c04/r42/licenses/ATTRIBUTION05.md)
- [peers/c04/r42/licenses/LICENSE-open-design](../runtime/peers/c04/r42/licenses/LICENSE-open-design)
- [peers/c04/r42/licenses/NOTICE.md](../runtime/peers/c04/r42/licenses/NOTICE.md)
- [peers/c04/r42/licenses/SOURCES.md](../runtime/peers/c04/r42/licenses/SOURCES.md)
- [peers/c04/r42/licenses/hyperframes.LICENSE](../runtime/peers/c04/r42/licenses/hyperframes.LICENSE)
- [peers/c04/r42/licenses/openmotion.LICENSE](../runtime/peers/c04/r42/licenses/openmotion.LICENSE)
- [peers/c04/r42/licenses/origin.json](../runtime/peers/c04/r42/licenses/origin.json)
- [peers/c04/r42/licenses/origin05.json](../runtime/peers/c04/r42/licenses/origin05.json)
- [peers/c04/r42/licenses/ui-animation.LICENSE](../runtime/peers/c04/r42/licenses/ui-animation.LICENSE)
- [peers/c04/r42/licenses/ultrafast.LICENSE-MIT](../runtime/peers/c04/r42/licenses/ultrafast.LICENSE-MIT)
- [peers/camera03/r42/licenses/editast/LICENSE](../runtime/peers/camera03/r42/licenses/editast/LICENSE)
- [peers/camera03/r42/licenses/manifest.json](../runtime/peers/camera03/r42/licenses/manifest.json)
- [peers/camera03/r42/licenses/rea/LICENSE](../runtime/peers/camera03/r42/licenses/rea/LICENSE)
- [peers/camera03/r42/licenses/rea/NOTICE](../runtime/peers/camera03/r42/licenses/rea/NOTICE)
- [peers/camera03/r42/licenses/sharingan/LICENSE](../runtime/peers/camera03/r42/licenses/sharingan/LICENSE)
- [peers/d06/r42/ATTRIBUTION.md](../runtime/peers/d06/r42/ATTRIBUTION.md)
- [peers/d06/r42/licenses/EditAST-MIT.txt](../runtime/peers/d06/r42/licenses/EditAST-MIT.txt)
- [peers/d06/r42/licenses/REA-LICENSE](../runtime/peers/d06/r42/licenses/REA-LICENSE)
- [peers/d06/r42/licenses/REA-NOTICE](../runtime/peers/d06/r42/licenses/REA-NOTICE)
- [peers/e08/r42/exchange_v42/INTERFACE.md](../runtime/peers/e08/r42/exchange_v42/INTERFACE.md)
- [peers/e08/r42/licenses/R42.md](../runtime/peers/e08/r42/licenses/R42.md)
- [peers/e08/r42/licenses/SOURCES.md](../runtime/peers/e08/r42/licenses/SOURCES.md)
- [peers/e08/r42/licenses/editast/LICENSE](../runtime/peers/e08/r42/licenses/editast/LICENSE)
- [peers/f09/r42/licenses/MODEL_LICENSES.md](../runtime/peers/f09/r42/licenses/MODEL_LICENSES.md)
- [peers/f09/r42/licenses/PaddleOCR-LICENSE](../runtime/peers/f09/r42/licenses/PaddleOCR-LICENSE)
- [peers/f09/r42/licenses/RapidOCR-LICENSE](../runtime/peers/f09/r42/licenses/RapidOCR-LICENSE)
- [peers/f09/r42/licenses/SOURCES.md](../runtime/peers/f09/r42/licenses/SOURCES.md)
- [peers/f09/r42/licenses/onnxruntime-LICENSE](../runtime/peers/f09/r42/licenses/onnxruntime-LICENSE)
- [peers/f09/r42/licenses/onnxruntime-ThirdPartyNotices.txt](../runtime/peers/f09/r42/licenses/onnxruntime-ThirdPartyNotices.txt)
- [peers/m01/r41/licenses/leanscene/LICENSE](../rights42/origins/peers/m01/r41/licenses/leanscene/LICENSE)
- [peers/m01/r41/licenses/new-rea/LICENSE](../runtime/peers/d06/r42/licenses/REA-LICENSE)
- [peers/m01/r41/licenses/new-rea/NOTICE](../runtime/peers/d06/r42/licenses/REA-NOTICE)
- [peers/m01/r41/licenses/new-rea/jump-source.json](../rights/origins/licenses/new-rea/jump-source.json)
- [peers/m01/r41/licenses/new-rea/locked-source.json](../rights/origins/licenses/new-rea/locked-source.json)
- [peers/m01/r41/licenses/new-rea/selected.json](../rights/origins/licenses/new-rea/selected.json)

OCR 仅包含自研读取入口与外部资产校验策略。未附带识别模型、字典、字体、运行库或任何可直接识别的模型数据。外置资产包括 RapidAI/RapidOCR b6aaed126997e958f6bd750780dd9de1e0a79bea 和 PaddlePaddle/PaddleOCR 40c56628fda416e1c8710eb19e4b260536902520 所登记的组件，外置运行时限已审 Windows x64 ONNX Runtime 1.28.0 CPU。未提供完整获准材料时应停用识别，不能填充文字或确认价格。

m01 仅含独立视觉和基线测量。已移除 Lean 加载入口，在 identity.py 和 __init__.py 限制模式及默认参数。未附带 LeanScene 权重、图或推理库，不代替冻结 01。原机归属声明及完整宿主证据以原始快照保存。

Windows 现有工具链另行提供。Linux 未验证，本清单不构成该平台适用声明。

历史归属文档中的源码路径、测试目录和开发资料只用于标识原始出处。当前包的声明原文位置请按本表和 [哈希映射](SOURCES.json) 核对。来源清单的状态只表示对应交接的可用性，不是对正确率或外部发布的确认。
