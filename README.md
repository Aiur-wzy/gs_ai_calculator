# 原神拉表 · GS AI Calculator

> **[官方下载页](https://aiur-wzy.github.io/gs_ai_calculator/)**
>
> [Windows 独立程序](https://aiur-wzy.github.io/gs_ai_calculator/) · [DSH 工作台插件](https://aiur-wzy.github.io/gs_ai_calculator/dsh/)

[![安装包和插件累计下载量，点击查看各版本](https://raw.githubusercontent.com/Aiur-wzy/gs_ai_calculator/download-stats/downloads.svg)](https://github.com/Aiur-wzy/gs_ai_calculator/releases)

<sub>每 6 小时检查一次公开正式版的下载次数。不计引擎包、数据库、更新分片和校验文件。重复下载和测试下载会计入。</sub>

原神拉表是 Windows 上的队伍排轴、能量与伤害计算工具。Agent 查询资料并整理计算输入，引擎执行计算；GUI 用于查看动作、Buff 和伤害时间轴，人工审核和寻找问题。

## 在 DeepSeek Harness 中使用

**[下载 DSH 插件 0.3.0](https://aiur-wzy.github.io/gs_ai_calculator/dsh/)**。在聊天旁编辑方案、查看三轴与报告，核对助手提交的方案。用 `/gs flow` 试用编排拉表，或用 `/gs build` 自主拉表。助手默认关闭，手动计算无需调用模型。旧用户更新插件后，请在工作台的「组件更新」中检查引擎和数据库。详见[插件使用和升级说明](plugins/dsh-genshin/README.md)与[数据声明](docs/data-notice.md)。

**资料从哪里查**　独立 App 配套 [Skill 总入口](skill/SKILL.md)。在 DSH 里选择拉表模式后，可让助手先按任务查动作、机制、资源和[参考案例](skill/references/workflow/examples/index.md)。异队案例用于对照检查方法，当前队伍仍要按实际资料复算。

## 方案共享库

下载成型队伍的原生输入，按角色、命座、轮数和帧率选择。每份方案注明原 App、数据库及上传者。复用前请让 Agent 按本机版本适配副本并重新计算。也欢迎上传自己的方案，或提交已有方案的改进。

**[下载方案与查看使用说明](examples/plans/README.md)** · [共建与上传](examples/plans/README.md#共建与上传) · [提交方案 PR](https://github.com/Aiur-wzy/gs_ai_calculator/compare?expand=1&template=shared-plan.md)

## 当前推荐的使用方式

**当前建议通过 CLI 完成任务，使用 GPT-6.1 Sol 或能力更强的模型。GUI 的最佳用途是人工看图、审核方案、查找问题。**

1. 给能够执行本地命令的 Agent 提供独立工作目录、本版 [Skill](skill/SKILL.md) 和任务条件。
2. 让 Agent 调用 App CLI 查询、编排、计算并保存原生方案，同时说明未完成项、机制近似和计算结果。
3. 在 GUI 中打开原生方案，查看时间轴和计算报告；有疑问时让 Agent 回到 CLI 修正输入并重新计算。

应用内原生 Agent，以及 DeepSeek 在本项目复杂任务中的表现，目前仍不稳定，可能漏项、误解反馈或过早结束任务。原生对话功能保留，但暂不推荐把它作为复杂拉表的主要工作路径。模型推荐来自本项目的使用经验；任何模型输出仍需检查，计算通过也不等于游戏机制已经全部还原。

具体命令、文件角色与审核方法见 [CLI 工作流](docs/cli-workflow.md)。普通 CLI 查询和计算不自行调用模型；模型由你使用的外部 Agent 提供。

## 版本与下载

1.0.8 同步 7.3.52 资料，更新角色技能、命座和武器。银昼、春潮、安娜丝塔夏与达妮卡均已标为上线。安装版请同时更新应用和数据库，旧方案先保留原件，再在副本中核对来源并重算。详见[版本记录](CHANGELOG.md)。

本版为 **App 1.0.8**（发行工件 `app-1.0.8`），配套使用 **数据库 db-7.3.52-r1**（上游资料快照 **7.3.52**）。安装时可自选程序和数据库目录。首次正式安装从空白资料开始，旧开发版会话留在历史版本。实际可下载版本以官方下载页为准。

- 下载和校验值以[应用发行页](https://github.com/Aiur-wzy/gs_ai_calculator/releases)及[数据库发行页](https://github.com/Aiur-wzy/gs_ai_calculator_db/releases)实际提供的附件为准。小安装器可以安装程序和配套数据库，也可以只装程序、稍后补装数据库。
- 当前不做 Windows EXE 签名，启动时可能出现发布者或安全提示。下载后按发行说明核对来源及文件校验值。
- 在线安装和更新按已签名的兼容组合选择版本。[安装指南](docs/install.md)介绍自选安装目录、离线安装、便携版和卸载。[版本记录](CHANGELOG.md)列出变更。

## 开发与许可

开发环境、构建输入和验证入口见[构建指南](docs/build.md)与[贡献指南](CONTRIBUTING.md)。项目自有代码采用 [MIT](LICENSE)。第三方组件及游戏数据保留各自权利与许可，见[第三方说明](THIRD_PARTY_NOTICES.md)。

这是非官方项目，与游戏开发商或发行商无隶属关系。上游公开数据可能包含未上线、测试或废弃配置，仅供学习、研究和参考。上线状态未知的实体按未上线处理，使用前需确认。具体范围见[数据来源与声明](docs/data-notice.md)。
