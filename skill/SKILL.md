---
name: genshin-calculator
description: 通过 DSH 插件、原生 App 或 CLI 查询原神角色与装备资料，编排动作，核算元素、能量和伤害，复核或交付方案。
---

# 原神拉表计算

先确认用户允许参考什么。独立完成时查当前库、单招时序和机制原文，避开同队成品与整轴脚本。禁用示范时跳过案例。接手旧稿按用户指定文件核对。

用于资料问答、配装比较、排轴和伤害计算。只问资料时直接查证。要计算或交付时，先辨认[实际入口](references/runtime/software-entrypoints.md)。官方 DSH 插件、独立 App 与 CLI 各有自己的工具，游戏规则和排轴原则共用。需要 Excel 时再读交付说明。

排轴要求复杂时先保留原题，随后核对实际采用的角色、武器和套装。查询标为未上线或无法核实上线时，集中告知用户涉及哪些实体，取得答复后使用。已经确认的实体和使用范围可以沿用。技能和数值的正确性仍按资料核对。见[资料查询](references/data/query.md)。

## 拉表原则

- **第一版就按用户目标选打法。** 只复算时保留原案。自主输出拉表默认在能打完、能接续的条件下争取全队期望 DPS 最高，用户另定目标时从其约定。固定时窗看窗内总伤。先选一处[值得比较的取舍](references/workflow/objective.md)，想清谁能多打哪一击、谁会损失什么。
- 保留固定动作和命中，从收尾和下轮起手倒推，按[最早合法衔接](references/mechanics/rotation.md)起排。只在可调范围内比较早切与等球、等附着的实际收益。成品面板照用，核清常驻。自配时分清上限和等式，逐次 Q 核余额，首轮满能只作初态。充能占用输出词条，收入改变就重看[配装](references/workflow/focus/loadout.md)。
- 涉及角色机制、配装或计算时，选定角色后按[附录配方](references/data/character-appendices.md)读完全部可读的 approved 和 pending 正文。逐项核对适用条件、受益者和实际结算。查倍率先定位取值所属的技能槽，按题面或原稿的基础等级计算，只加已激活且明确适用的等级。未指定时基础默认 10 级，该槽加 3 级才查 13 级。跨技能取值先核对来源。缺少指定等级时保留缺口，不用现有档位替代。
- 按用户截止统计，否则以末次主动动作施放阶段的最后直接命中为截止。伤害与分母用同一窗口，动作和能量按要求完整检查。见[统计窗口](references/app-mechanics/review/report-window.md)。
- 优先使用能真实执行的来源和规则。发现缺项时补对应输入，改动后重算受影响状态。同一组件只结算一次，结果由引擎计算。现有资料确有缺失时按合同补源；偏离数据库既有事实或用户锁定项须取得对具体差异的批准。公共知识更新走提案、同意和完整新版本。
- 可修问题按[工作法](references/workflow/index.md#遇到失败怎样继续)继续处理。每次向用户汇报，先用通俗中文说清做到哪里、结果是否可用、下一步需要谁做什么。需要用户操作时，紧接着说从哪里进入、点哪个实际按钮及之后会发生什么。细节和错误码放在后面。按[白板交接说明](references/workflow/whiteboard.md#向用户交接)核对计算、审核、同步和保存各自的真实状态。

## 按当前问题读取

允许参考示范时，若不确定交付深度、改轴后该查什么，或如何分清机会与实际收益，先从[异队复核示范](references/workflow/examples/index.md)按问题选读一段。把示范中的问题带回本队，查当前库的原文，再用本次运行的记录回答。旧例的参数和核对结论只适用于标注的情景。查字段格式仍用对应接口示例。

| 问题 | 入口 |
|---|---|
| 本次任务、五个可交错工作重点 | [工作法](references/workflow/index.md)；[白板接续](references/workflow/whiteboard.md) |
| 原题容易遗漏、资料摘要丢条件、已算通但任务没完成 | [原题—解释—执行对照](references/workflow/task-evidence.md) |
| 配装、动作、事件、数值或结果检查 | [按当前问题选工作卡](references/workflow/index.md#五张工作卡) |
| 要给一招定时、缩短两招间的等待，或决定何时切人 | 先读[动作估时指南](references/data/action-timing.md)，按具体形态和后接操作查时点，再排轴 |
| 后台少一跳、挂元素或产球有争议、帧率变化 | 按[排轴资料索引](references/data/combat-references.md)核具体事件，按[帧率与战斗计时](references/data/frame-rate-timing.md)查证可换算的时钟 |
| 游戏规律、公式、附着/ICD、时序/取样、词条 | [伤害](references/mechanics/damage-formula.md)、[反应](references/mechanics/reactions.md)、[排轴](references/mechanics/rotation.md)、[配装](references/mechanics/artifacts.md) |
| 怎样填写机制、查结果或修复错误 | [App机制适配索引](references/app-mechanics/index.md)，使用当前工具给出的参数合同 |
| 角色/装备/附录与高级字段 | [数据查询](references/data/query.md)、[数据库说明](references/data/database-readme.md)、[角色附录](references/data/character-appendices.md) |
| 原生运行/恢复或软件CLI | [DSH运行](references/runtime/native-agent.md)、[软件入口](references/runtime/software-entrypoints.md) |
| 联网与上下文 | [研究账](references/data/research.md)、[按需复用](references/workflow/context-use.md) |
| 保存App与Excel | [同源交付](references/outputs/app-and-excel.md)、[Excel](references/outputs/excel.md) |

完整资源见[资料索引](references/index.md)。角色附录按默认配方读取，其余只取当前决定需要的部分。按实际分页读齐所需内容，复用同一资料版本，用户需要的明细可直接展开。篇幅和读取次数由任务决定。
