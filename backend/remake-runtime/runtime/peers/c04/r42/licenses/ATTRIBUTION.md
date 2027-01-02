# C04 局部复用记录

上游 [nexu-io/openmotion](https://github.com/nexu-io/openmotion/tree/7390abc9237e80bf1846d5975f00a532c5c5466c) 固定于 `7390abc9237e80bf1846d5975f00a532c5c5466c`。从本机原始上游 Git 对象摘编，核对工作树及该提交，逐项 SHA-256 见 [origin.json](origin.json)。未执行上游 CLI 或安装脚本。

- [measure_motion.py](https://github.com/nexu-io/openmotion/blob/7390abc9237e80bf1846d5975f00a532c5c5466c/skills/openmotion-recreate/scripts/measure_motion.py#L15-L64) 第 15–64 行的 track_frames 摘入 motion04/roi_lk.py，仅作对照。适用根 [Apache-2.0](openmotion.LICENSE)。未见该脚本独立版权行或根及对应目录 NOTICE。移除命令行、视频解码和依赖 register_motion.rectangle 的参数解析，保留函数内部 NumPy 和 OpenCV 调用。保留上游单位和失败语义，比较器只将其中位位移应用于初始框。
- [track_motion.py](https://github.com/nexu-io/openmotion/blob/7390abc9237e80bf1846d5975f00a532c5c5466c/library/design/skills/ui-animation/scripts/track_motion.py#L41-L119) 第 41、45、49、65–119 行的常量、foreground_mask 与 measure 摘入 motion04/ui_mask.py。Copyright (c) 2026 Matthew Blode，见[完整 MIT 原文](ui-animation.LICENSE)。移除帧目录读取、CLI 和缺依赖时退出进程的包装，保留常量、计算函数和原注释。调用方单独将 opacity 代理标为 fill_ratio。
- UI Animation 的 [SOURCES.md](SOURCES.md) 标注原始 mblode/agent-skills 提交 5a781a88ed60c1033767b6b6a966887cd93dd912。中间来源 Open Design 提交 07258801b9e4ae80553816bb1606af7aa9a63dff 的准确身份以所附 [NOTICE.md](NOTICE.md) 为准，另保留 [LICENSE-open-design](LICENSE-open-design)。源文件字节取自上述 OpenMotion 固定提交。没有引入其示例、模型、字体或其他技能材料。
- 两项摘编仅需 NumPy、OpenCV，无需额外解释器包。沿用独立工程现有 NumPy 2.3.5、opencv-python-headless 4.14.0.94 与主线第三方登记中的组件许可。没有把这些轮包或二进制复制到本目录。当前环境和上游管理运行时锁不同，测量为同一现有环境下的函数对照。
- 其他算法、编排和合成样例为本次私有实现。未引入 HyperFrames、Rea motion、ultrafast、SciPy、MediaPipe、模型文件或原版程序。现有主线解码和工具链没有打入该分支。未发现本次两项摘编必须修改公共 README 的条款。若批准合并，须由主线记录实际使用范围并携带相应许可原文、归属、必要声明与修改说明。本文只记录本地试验来源，未确认对外发行条件。
