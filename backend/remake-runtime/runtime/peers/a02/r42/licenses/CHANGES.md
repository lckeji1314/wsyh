# A02 R4.2 来源与修改

- plan02/plan.py 与 front.py 为本分支的计划校验、采样和边界测量。只依据现有宿主数据合同和采样行为实现，未打包正式工程源码。内部 WSYH A02 上一轮的 windows.py、reconcile.py 经独立文件复制后改用 transitions41 的计算、FrontMix 描述流及候选版本凭据。原文件摘要在 base_sources 中。__init__.py 暴露新接口及旧入口。实际运行仍需已签收的 01 和 A41 两包。
- 未增加第三方摘编。RC2 的 transitions41/rea_math.py 保留历史选段，原审计目标 transitions/rea_math.py 与当前文件字节一致。上游 JuneYaooo/rea-video 的 fc2879f92e7392311aa312bbba2fe5c1a7c30362，rea_video/transitions.py，Apache-2.0，Copyright 2026 JuneYaooo。保留 rea/LICENSE、rea/NOTICE、attribution.json 以及源文件修改说明。旧摘编修改仅涉及头部、导入和排版，沿用 01 已核对的五个函数和 GRID。本轮未改选段。复核摘要见 results/seal/report.json。
- 沿用 CPython 3.13.7、NumPy 2.3.5、opencv-python-headless 4.14.0.94；FFmpeg、FFprobe 8.1.2 用于开发验证。无新模型、权重、字体、字典、音乐或商业素材，未分发解释器和二进制包。NumPy、OpenCV、FFmpeg 及传递二进制依赖仍按原 01 的 docs/THIRD-PARTY.md 和主线 RC2 归属清单执行，不能把开发验证当作再分发授权。
- 仅使用公开自制开发素材、A 分支自制合成和主线公开旁路摘要。测试工具、像素、用户媒体及外部待核材料不进入候选运行子集。没有新增要求修改公共 README 的条款。
