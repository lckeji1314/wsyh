# R4.3 增量归属
Copyright (c) 2026 图片可编辑项目贡献者（The 图片可编辑 project contributors）

仅限本地独立研发。保留了 [原包归属](rights/ATTRIBUTION.md)、[R4.2 归属](rights42/ATTRIBUTION.md)和全部原始 LICENSE、NOTICE。RC3 父包 SHA-256 为 08ad746b4357b8a547b849a2896bb4320a472e4adf3190ed11422119e4c40e35。

主线增量仅涉及派生分镜和来源校验、重建采样及污染计划拦截、C42 有界分组和 E 侧证据核验、06/07 同侧复核和 09 补证准入。版本和具体变更文件见 INSTALL.json 的 modified。封存原时钟和七支原有运行文件保留原字节。m01 为 RC3 已有无模型 visual 子集。没有新增第三方摘编、资产、模型、权重或字体。

- seam.py 为 D06/07 补验作者自研，只读诊断。来自 r42_check，与签收原文相同。沿用 [D42 声明](runtime/peers/d06/r42/ATTRIBUTION.md)、[EditAST 许可](runtime/peers/d06/r42/licenses/EditAST-MIT.txt)、[REA 许可](runtime/peers/d06/r42/licenses/REA-LICENSE)和[声明](runtime/peers/d06/r42/licenses/REA-NOTICE)。
- screen09.py 为 F09 补验作者自研，原样纳入，沿用 [F42 归属](runtime/peers/f09/r42/licenses/SOURCES.md)。没有纳入补验测试桥。
- 两份补验、父版、公开清单和来源指纹见 ORIGINS43.json。包内不含主线实测媒体。
