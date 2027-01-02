# F42 代码与资产归属

本支工作面为本机开发与接入验证。保留[前版登记](../../r41/licenses/SOURCES.md)、[原始摘编记录](../../licenses/)和 [RC2 归属](../../../../integration/r41/packages/rc2/clean/rights/ATTRIBUTION.md)。没有下载或安装新组件。主线应保留实际引入部分的署名、权利声明、LICENSE、适用 NOTICE、来源与修改记录。未发现本次需新增公共 README 内容的义务。整包再分发条件未审定。

## 工程自身的适配

- [sku42.py](../sku42.py) 和 [replay42.py](../replay42.py) 为本轮新增的合同校验、观测核验、合成和回放逻辑。前端与 Go 正式源码仅供只读核对，文件及 SHA 见 [09 记录](../evidence09/REPORT.md)。没有复制业务提示词、收费实现或客户资产。
- [text42](../text42/) 为本支自有实现。_ocr.py 基于本支 r41/ocr41.py 调整为包内引用。_models.py 来自 r41/models41.py，只保留已审核的模型和运行时加载，删除压缩包提取入口，要求内嵌词表必须匹配。_font.py 来自 r4/typeface.py，改为系统目录 API，去除字体检查缓存。各原文件 SHA 在文件头。_slot.py 取本工程 RC2 guard.py 的资源检查和互斥量，改为使用调用者的临时盘、有限超时。budget42.py 用 RC2 的作业内存与亲和性约束，只限制当前脚本。metric42.py 为 r4/posters.py 的 edits 和 score，保留原评分，单独作开发验证。
- 承接 RC2 的 NumPy 2.3.5、opencv-python-headless 4.14.0.94 和 Python 3.13。图文颜色及区域计算继续使用已登记的 photo-editing fd0456a2715608c072d327574ff59cd7632fc7f8（MIT）和 Rea Video fc2879f92e7392311aa312bbba2fe5c1a7c30362（Apache-2.0，含 NOTICE）。沿用 OpenMotion 7390abc9237e80bf1846d5975f00a532c5c5466c 内 ui-animation 的 MIT 数值函数及 RC2 已核的其他依赖。本轮没有新的第三方代码摘编。详细归属随前述清单和依赖目录保留。

## 可选外置资产

[允许清单](../text42/assets.json)记录来源和 11 个必要文件的 SHA-256。两份 PP-OCRv4 mobile ONNX 是原有 RapidOCR 转换权重，未修改。RapidAI/RapidOCR b6aaed126997e958f6bd750780dd9de1e0a79bea 的登记表和 [模型归属](MODEL_LICENSES.md) 覆盖本机实际摘要。模型归 Baidu 和／或 PaddleOCR 对应权利人。RapidOCR Authors 保留工程代码版权。[RapidOCR Apache-2.0](RapidOCR-LICENSE) 与 [PaddleOCR Apache-2.0](PaddleOCR-LICENSE) 已原样保留。码表来自 PaddlePaddle/PaddleOCR 40c56628fda416e1c8710eb19e4b260536902520，6,623 行与模型内嵌字典同序，另加 blank 和空格。权重、字典、配置原件在原授权目录，最小包仅带描述与哈希。

使用已审 Windows x64 ONNX Runtime 1.28.0 CPU 版本。通过 RECORD 和实际 Python、DLL、PYD 文件核验，保留 [MIT 原文](onnxruntime-LICENSE) 和 [第三方通告](onnxruntime-ThirdPartyNotices.txt)。依赖及版本见 [原审查记录](../../r41/licenses/runtime-evidence.json)。未把系统 site-packages 加入全局导入路径，未附带运行时二进制。不同环境需另核具体版本和摘要。

GDI 可选预览用本机 Noto Sans SC 2.04 与 Noto Serif SC 2.02。版权、保留名、OFL-1.1 字段和实际 SHA 见 [原始记录](../../r41/evidence10/run3/summary.json)。仅读取主机已安装字体，渲染前校验，未复制字库。识别不需要这些字体。开发页、商品图和动效均为原有授权自造样例，本次只增加定向修改的图片回验和纯数据反例。禁止打包私有材料、解释器、字库、模型、词表、下载载体、测试图或缓存。可选部署另行保留适用权利声明，不得据此推定全部授权已解决。
