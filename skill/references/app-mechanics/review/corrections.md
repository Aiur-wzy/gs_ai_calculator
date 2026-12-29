# 自动计算、审查与循环补正

用于首次严格计算及后续复核，可在任意focus按需读取和调用。已有来源和档案的装配、展开与计算取决于当前工件表示、真实输入、已发布能力和授权，不以进入或完成`numeric_model`作为权限门。第一次ready/计算成功不是终点；也不要求在首次运行前手工重写所有自动规则。

总体原则是自动化优先、Agent监督：先用引擎生成自动基线，再按稳定ID审查差异。引擎不是不可否决的游戏事实裁判；证据表明自动事件错误、缺失、当前特殊场景不适用或能力未支持时，Agent修订最早受影响的输入及其后继依赖，对精确事件、参数或状态建立补正，释放同范围自动所有权后重新计算，不机械退focus。schema、有限数值、引用、唯一所有权、防重复、用户授权和审计不能被覆盖；不得直接改result、总伤或DPS。

角色特有段数、派生事件、命座/天赋触发和专属生命周期由Agent在事件拓扑中声明；引擎只验证已声明模型的通用元素/Buff/资源逻辑、数值完整性与绑定。审查需要把实际结果与Agent的事件盘点对照，不能把引擎通过解释成引擎自行发现并证明了角色完整机制。

## 逐轮检查

1. 保留该轮原生输入和结果。按角色、动作/变体、伤害通道核对应有输出：实际段数、首末时点、类别、倍率用途、目标与取样；不能只看总DPS或GUI初载原型。技能释放视图不等于伤害明细，自动派生命中通常在计算后才展开。
2. 按来源检查实际接收者、触发/刷新、持续、次数消费与拒绝原因，以及能量和附着状态。匹配名单不是接收域，来源已读取不等于收益已计入。数据库没有完整关系时，仍可根据有依据的事实补充输入。
3. 区分事件拓扑遗漏、数值/绑定遗漏、角色事实错误、动作不可行、引擎不支持和仅显示问题。漏节点直接补拓扑；数值、来源、能量和循环直接修相应输入；动作大改在授权内更新动作／映射及后继，不要求focus回退。记录原因及稳定ID，再compose/calc。
4. 重查受影响事件及其后续状态、全队汇总和是否双算。未解释差异解决或明确交付限制后才结束；不固定只检查一次，也不无依据无限外查。最终从同一有效版本交付，保留修订历史。失败试算只保存为`diagnostic_attempt`，执行前缀不能作为正式总伤、DPS或Excel成绩。

若方案使用动作接纳 v2，先让 App 完成静态编译和实际门禁，再把 committed/rejected/not_committed/not_verified 作为本轮审查证据。committed 只证明动作及其资源状态已提交，不证明命中和后续机制完整；继续执行上述多轮核对与补正。需要成功动作资格时确认 `successful_action_v2` 同时消费 `cast_identity` 与 `action_admission`，不得用旧 v1 或单独身份回执替代。

若capabilities提供 `calculation_review_contract`，使用 `equipment review` 审查已保存calculated包或带receipt的calc/export JSON。先看按角色/技能/类别组合的summary，再按实际事件ID、动作或来源定位hits、target_conditions、mechanics、sampling、actions；分页读取需要的条目。返回的是实际条目与原JSON位置，不是推断的应有段数；历史审查不代表当前数据库仍一致。

若提供 `calculation_review_batch_contract`，对同一结果读取多个视图或多页时，优先使用 `equipment review-batch --calculated 结果.json --request 审查.json`。请求例如 `{"requests":[{"view":"summary"},{"view":"hits","offset":0,"limit":50}]}`，最多16页，保留原单页过滤、顺序和重复页。整批共享一次私有快照和完整核验，失败不交付前半批；新调用仍重新核验，不复用旧批准或为读下一页重新计算原生方案。输入、输出与累计工作上限以能力说明为准。

内置聊天提供 `gs_review_result_batch` 时，传当前 `expected_revision` 和上述 `request`；完整能力通过 `gs_read_context` 的 `calculation_review_batch_capabilities` 读取。大响应会返回历史投影资源，按返回的 `resource` 用 `gs_read_context` 定向读所需子树。每次读取保留当时的修订和输入/结果身份；其中JSON位置只属于原计算文档，不能拿来定位已修改的当前候选，也不能凭投影恢复未保存的完整原包。修改候选后需要当前结果时应重算并重新审查，历史投影仅用于对照；它不证明当前候选有效或游戏机制完整。

运行时提供 `resource_reactions` 查询时，核对实际反应父、资源来源角色、选择状态和原账accepted，不能仅数“已提交”行来统计收入。与生命周期、共享资源和累计流水交叉检查；领域条件尚未表达时不能据此认定游戏触发资格完整。内部同次核验可能复用一次引擎重演，但各来源及回执仍单独检查，不需要Agent重复发起相同计算来“刷新证明”。

若capabilities提供 `calculation_diagnostics_contract`，先用 `equipment diagnose` 分组查看重复问题，再以 `group_id` 等筛选读取原实例和JSON位置。可读取保存的 `mechanics_pending` 错误，即使没有伤害结果。游标绑定完整输入、状态与筛选；修改文件后重新查询。分组统计不等于缺项解决，unknown时间/轮次/来源不可推定为0或某条规则；不要因接口返回成功就把原pending/invalid算作计算成功。

App 内置聊天提供 `gs_diagnose_result` 时，按当前修订查询。若失败后已保存 `calculated` 诊断，查看 `details.execution_feedback`，再按 `recovery.request` 查询保存的执行，例如 `{"view":"assistance","section":"energy"}`。若回执指向 `diagnostic_error`，用 `gs_read_context` 分页读该次原错误。这个缓存只保留当前进程和修订中的最近一次可读失败，修改候选或重新计算后可能失效。组合报告描述组合范围，执行错误按对应回执查询。需要留证时保存可读原文。诊断接口只读。

### 可选辅助视图与ER试算

**DSH 桌面插件**。执行受托拉表时，先按[题面取舍](../../workflow/objective.md)确定比较对象。只读复核、查资料、仅计划时不发起试算。用 `gs_candidate` 的 `guide` 查当前组件示例，`start` 看起排，`data` 和 `energy` 看配装与资源。下列视图用 `action="diagnostics"`，参数都放在 `request`。具名稿在顶层沿用同一 `document`。当前输入试算省略 `run_id` 和 `expected_revision`，历史运行诊断另按相应合同。

- 支持 `objective_draft` 时，按需用 `{"view":"objective_draft"}` 查已有动作稿的时序，原生稿还可看已声明的资源。已明确的窗口可带 `window` 正秒数，已明确的帧率可带 `fps`。只按已录入条件解释提示，未录入的末击仍须对照题面。
- 允许调整副词条、原生稿使用有构造来源的自配面板、目标是全队固定窗口时，支持 `objective_trials` 的组件可用 `{"view":"objective_trials","actor":"a","limit":3}` 做同预算比较。用本稿角色键替换 a，省略角色时自动选。可选 `limit` 为 1 至 4，`window` 用题面正秒数，须与当前输入的截止一致，省略沿用当前输入。只在 `result.data.status=compared` 时看 `baseline`、`trials` 和 `best`，`reason=keep_baseline` 表示已比较的换法没有提高分数。即使 `reason=improved` 也要核对原题限制与联动效果。五件分配只核整数容量，未证明实际掉落或档位组合。
- 自定对照时，已能计算的原生稿可按支持情况用 `{"view":"input_trials","include_baseline":true,"trials":[{"id":"swap","stats":{"a":{"energy_recharge":1.5,"crit_rate":0.65}}}]}`。把示例换成本题按预算重新配平的明确面板，填修改后的绝对值。每项从同一原稿起算，使用唯一编号，保留 `baseline` 给原稿。也可用普通输入 `operations`，不能修改结果。临时公共实体只尝试可核验的面板调整。小批请求，单次上限 64 个备选、256 KiB。旧组件可按实际支持的 `energy_trials` 比较。

输入试算前后以同一文档的 `summary` 核对 `revision`、`input_sha256` 与回执。过时或切换任务时弃用。看 `input_trials` 和 `energy_trials` 的 `result.data.trials` 逐项核执行、能量及计伤口径。`completed` 可能包含未完成项，`tested` 也不表示可交付。失败、超时或缺能力时保留原稿，勿反复发同一请求。采用变化须按原授权编辑、重新核验来源并正式复算，试算不送审。

**原生 App 或独立 CLI**。

当前诊断合同的`auxiliary_views`提供`assistance`和`energy_trials`时，可在同一`gs_diagnose_result`使用；CLI沿`equipment diagnose --plan 输入.json --request 诊断.json`，查看已有执行还可给`--calculated`。它们不改候选、批准或接纳，不需要先生成正式结果。

- `{"view":"assistance","section":"energy"}`查看逐次Q实际余额／缺口和已计入资源；section也可为all或coverage，按limit／offset分页。可给`expected`中的真实输入引用及执行ID做软对照；未观测、重复嫌疑或排除理由不是自动裁定角色机制错误。
- `{"view":"energy_trials","trials":[{"id":"候选ID","stats":{"角色ID":{"energy_recharge":2.0}},"roll_costs":{"ER":3}}]}`在副本上调用真实引擎，默认另算baseline。可同时显式调整授权面板字段；词条成本是作者声明，仍要核合法预算。只比较实际测试候选，不声称找到全局最低／最优ER，不补造产球。 有能量政策核验时，`energy_qualification.execution_passed`、`generic_engine_validation`与`energy_validation`说明本次实际执行，`formal_result_qualification=not_applicable`说明它没有申请正式交付资格；后者不是能量／数值失败。真正的缺能、未完成数值或来源／绑定错误仍按实际issues处理。

副本变化令属性采样或来源证明失效时，保留未完成和原因，不自动重签。消费临时公共事实时，原App服务可在原候选／数据库／事实／来源／引用与授权未变、仅明确面板差异的范围内逐项核验，只读派生试算；没有真实原会话、批准缺失或范围变化则返回未完成，不拒绝其他正式工作。试算不发布正式使用回执，不修改原账，也不能作为正式结果保存或同步；采用试算面板后，仍须按新候选真实核验属性和必要授权。辅助响应按本次合同容量输出；超限应缩小已请求项目或分页，不截去真实流水假装完整。

真正的错误回执保留request_error、资料／能力缺项与系统故障的区分。先看首个实际失败点，之后not_verified只是尚未验证，不能重复当作独立能量／机制失败；诊断缺少因果证据时不猜依赖关系。带系统诊断ID可用`diagnostics show --id 实际ID`只读查询安全故障记录；若回执明确保存失败且ID为空，不声称该记录可查。

## 可重新计算的补正

优先修共用档案、倍率/附着来源或声明式规则，让App展开各轮。缺少自动绑定时，仍可通过原生manual_template、机制事件/模式、条件、能量和必要match表达机制，不虚构数据库来源。

自动接管与手工输入不能同范围重复，但自动结果可以被有依据地否决。先修档案；档案不能表达或自动行为错误时，按ownership契约记录自动事件／来源、理由、证据、精确coverage和影响后继，原子解除该范围接管并以强类型输入完整表达。未受影响范围继续自动执行。不能给已绑定动作再加同范围手工命中；`report=false`只影响统计、`landed=false`改变真实命中，都不是替换按钮。不能直接改resolved/result，让下次fresh计算丢掉修正。

补足已有事件拓扑含义时保留动作检查点，递增拓扑或数值修订。原角色事实有误时更新分实体事实和拓扑依据，可保持动作顺序。同一动作身份与顺序下的时点、等待或占用微调可直接修相应工件，但必须记录原因并失效受影响后继；增删动作、改变角色/动作类型/变体/次数、关键顺序、轮次或窗口时重建相关动作／拓扑依赖（不机械回退focus）。各修订保留父版本，不在数值JSON中暗改动作。

## 统一覆盖与当前外部固定伤害

当前caps公开`calculation_event_overrides`时，受限事件新增、整事件替换、事件抑制、受限非身份输入替换、受限状态输入整行替换和精确单伤害事件计算值替换已经可以进入有效执行图；新增首片只允许已有manual hit经受审绑定投影为新mechanics hit，不能据此新增任意事件域。具体两步确认、稳定目标、所有权和失效规则见[统一计算覆盖](overrides.md)。状态替换必须命中capabilities公开集合并重放后继；计算值替换必须声明精度／方法／不确定性且没有状态副作用，由App重新派生全部汇总。临时公共实体仍走独立D2链；合同出现名字不等于可以调用。

当前运行时只提供 `external_damage_contract` 时，它仍是最低级兼容入口：用于引擎执行模型无法表达、且Agent能独立计算的**固定新增伤害事件**，不是通用状态覆盖。计算过程/公式及数值输入由每项说明和来源定位；外部Agent可按自身权限存小文件，原生使用实际finding/受控资源和合法候选说明，不伪称可写任意目录或回写只读query。固定事件可以是有可靠来源的明确近似，但接纳与精度必须分开：近似项进入正式结果时保持`accepted + approximate`，不能伪装成精确值。

每项给出角色、技能、时点、事件身份、独占覆盖范围、期望伤害、原因、无重复说明及计算依据；近似项还须保存方法、来源和不确定性，写入原生 `external_damage_supplements`。当前一项是一条数值事件，expected已含适用的暴击期望和收益，不由引擎再次套乘区。它不触发Buff、附着、能量或次数；如果真实修正会影响这些状态，必须使用现有原生事件／规则入口完整表达，或保留unsupported，不能只用固定伤害冒充状态修复。

先以未确认状态compose，取得实际复核摘要；审阅数值、依据与无重复后再确认，不伪造hash或批量批准未读项。面板、装备、轴、敌人、规则或来源变化后复核旧值，改外部值本身也须重新确认。相同ID/覆盖键或与引擎命中ID冲突会被拒绝；不同名字隐藏同一伤害仍靠Agent审查，不能只凭校验通过判断无重复。

当前外部合同只支持新增，不能填负差值抵销旧伤害，也不能把已存在引擎伤害另算后相加。这是兼容入口限制，不是总体原则禁止替换。已有自动事件错误优先使用统一`replace_event`／`suppress_event`或回原生事件／规则路径；如果真实修正改变状态而当前入口不能忠实表达，则报告`unsupported`，不能用固定伤害把状态错误掩盖掉。

含补充时 `result.hits/summary`保留引擎口径，App主合计读 `result.calculation_totals`，并同时报告 `result.external_damage` 外部部分。合计不代表外部机制已被引擎模拟或验证。任一近似事件存在时，事件、小计、角色／技能汇总、总伤、DPS、原生界面、完整JSON和两类Excel都必须传播`approximate`；不得在汇总时升级为精确。CSV和会丢掉补充或精度标记的裸数值模板不适用。

Excel的外部值是固定输入。改面板或其他计算参数后，含外部项的整体结论须重新复核/生成，不宣称它会随配装自动更新。引擎可重算、外部独立计算和尚未覆盖的部分分别说明。
