# 原神拉表 · 方案共享库

从下表挑一份队伍与排轴接近的方案，下载原生输入 `.plan.json`。每个条目只放这一配置最近一次投稿的输入。表中的 App、数据库和实验资料版本对应投稿时的环境；复用前请让 Agent 按你安装的版本适配。

## 方案库的使用

1. **挑方案。** 先看角色、命座、轮数、帧率和收尾动作。同一队伍的六轮普通帧和七轮快帧是两种打法。点击「下载」，如果浏览器直接显示 JSON，就把原始文件另存为 `.plan.json`。也可以点击方案名称进入 GitHub 文件页，选择「Download raw file」。将文件放进单独的工作目录并保留原件。
2. **告诉 Agent 你要算什么。** 提供原生输入、当前 App 的 CLI 和随附 Skill。说明你要沿用的配置、要改的部分和统计截止点。原生输入里可能保留旧版倍率、手填效果和旧资料引用；只改文件里的版本号无法完成适配。
3. **让 Agent 先核对再计算。** 核实实际运行的 App 和数据库，检查角色与装备、技能等级与倍率、动作与命中关联、能量来源，以及快帧或其他实验条件。能原样使用的内容保留，确需变化的在副本上修改。遇到未上线或上线状态未知的实体，先说明并请你确认。某项机制在当前版本无法表达时，应当指出哪段输出受影响，再由你决定是否接受近似。
4. **用新结果看图。** Agent 应实际完成计算，报告是否得到正式接纳，并给出适配后的原生输入。用 GUI 打开新输入，点击计算，核对动作轴、效果轴和伤害轴。下载文件能打开，只说明文件可读；伤害和 DPS 以你的版本重新计算的结果为准。

可以直接把这段交给能调用本地 CLI 的 Agent：

> 请读取工作目录中的原生方案和当前 App 随附的 Skill，确认实际 App 与数据库版本。以该方案为基础，保留队伍、配装预算、排轴目标和截止口径，按当前版本核对输入，在副本上完成适配并实际计算。涉及会改变打法的选择、未核实的机制或未上线资料时先问我。最后给我可打开的原生输入，说明改了什么、计算是否通过、还用了哪些近似，以及哪里可以查看结果。我的额外要求是：……

## 共建与上传

欢迎分享自己的队伍、打法，或给现有方案提交修订。登录 GitHub 后 Fork 主仓，在自己的分支加入文件，再选择自己的分支向主仓 `main` 发起 PR。[Fork 主仓](https://github.com/Aiur-wzy/gs_ai_calculator/fork) · [上传方案的 PR 入口](https://github.com/Aiur-wzy/gs_ai_calculator/compare?expand=1&template=shared-plan.md) · [查看待审 PR](https://github.com/Aiur-wzy/gs_ai_calculator/pulls)

- 上传你有权公开分享的原生输入。使用稳定的英文短名，例如 `my-team-six.plan.json`。清除个人绝对路径、密钥、会话和日志，只提交当前这一份输入。
- 在同目录的 [catalog.json](catalog.json) 增加条目，可复制相近方案填写。写明标题、队伍、内容与假设、轮数、截止秒数、来源 App、数据库和实验覆盖版本。`uploader` 填首次公开提交该条目的 GitHub 用户名。代投请在 `credit` 标出原作者或公开署名；后续修订保留首传人，在 `contributors` 中追加修订者的 GitHub 用户名。
- 在仓库根目录运行 `python scripts/shared_plan_catalog.py --write` 更新校验值及下载表，再运行 `python scripts/shared_plan_catalog.py` 检查。仅修改已有条目时沿用其 ID；改变队伍或形成需要并存的打法时新增条目。PR 中写明用哪个版本计算过、结果是否被接纳和已知限制。
- 维护者核对本次变更的输入、出处和上传者后合并。首批项目整理的条目统一由仓库账号上传，署名中的“项目实验整理”指来源。以后更新 App 或数据库时，方案库继续保留各自的来源版本，按投稿或实际复用需要逐份更新。

## 方案下载

“实验覆盖”表示方案在表中所列数据库的基础上另行使用了该版本的实验数值。未上线数据可能调整，仅供学习参考。

<!-- catalog:start -->

### 星超导

| 方案 | 队伍 | 打法与条件 | 统计窗口 | 来源 App / 数据库 | 上传者与署名 |
|---|---|---|---|---|---|
| [安娜 C2＋砂糖 · 七轮](anastasia-c2-sucrose-seven.plan.json) · [下载](https://raw.githubusercontent.com/Aiur-wzy/gs_ai_calculator/main/examples/plans/anastasia-c2-sucrose-seven.plan.json) | 阿罗夏、奥黛塔、砂糖、安娜丝塔夏 | 第三段裁灭收尾，执行周期与截止同为 121.81 秒。采用手工 Buff 单次生效修复。 | 7 轮 / 121.81 秒 | 1.0.3 开发 · 11-26 / db-7.2.52-r1 / 7.2.54 实验覆盖 | [@Aiur-wzy](https://github.com/Aiur-wzy) · 项目实验整理 |
| [安娜 C2＋攻击 2+2 达妮卡 · 七轮](anastasia-c2-danica-2atk-seven.plan.json) · [下载](https://raw.githubusercontent.com/Aiur-wzy/gs_ai_calculator/main/examples/plans/anastasia-c2-danica-2atk-seven.plan.json) | 阿罗夏、奥黛塔、安娜丝塔夏、达妮卡 | 达妮卡 C0 狼末，攻击 2+2，末轮第三段裁灭截止。 | 7 轮 / 125.05 秒 | 1.0.3 开发 · 11-26 / db-7.2.52-r1 / 7.2.54 实验覆盖 | [@Aiur-wzy](https://github.com/Aiur-wzy) · 项目实验整理 |
| [安娜 C2＋千岩达妮卡 · 六轮](anastasia-c2-danica-tenacity-six.plan.json) · [下载](https://raw.githubusercontent.com/Aiur-wzy/gs_ai_calculator/main/examples/plans/anastasia-c2-danica-tenacity-six.plan.json) | 阿罗夏、奥黛塔、安娜丝塔夏、达妮卡 | 奥黛塔 EE 收尾。达妮卡攻／攻／攻，攻击%与充能合计 25 条，攻击%最多 12 条。 | 6 轮 / 120.0 秒 | 1.0.3 开发 · 11-26 / db-7.2.52-r1 / 7.2.54 实验覆盖 | [@Aiur-wzy](https://github.com/Aiur-wzy) · 项目实验整理 |
| [安娜 C2＋千岩达妮卡 · 七轮快帧](anastasia-c2-danica-tenacity-seven-384.plan.json) · [下载](https://raw.githubusercontent.com/Aiur-wzy/gs_ai_calculator/main/examples/plans/anastasia-c2-danica-tenacity-seven-384.plan.json) | 阿罗夏、奥黛塔、安娜丝塔夏、达妮卡 | 384 快帧含领域，末轮裁灭截止。 | 7 轮 / 122.538241 秒 | 1.0.3 开发 · 11-26 / db-7.2.52-r1 / 7.2.54 实验覆盖 | [@Aiur-wzy](https://github.com/Aiur-wzy) · 项目实验整理 |
| [安娜 C0＋奥黛塔 C0＋千岩达妮卡 · 六轮](anastasia-c0-odette-c0-danica-tenacity-six.plan.json) · [下载](https://raw.githubusercontent.com/Aiur-wzy/gs_ai_calculator/main/examples/plans/anastasia-c0-odette-c0-danica-tenacity-six.plan.json) | 阿罗夏、奥黛塔、安娜丝塔夏、达妮卡 | 奥黛塔 EE 收尾。达妮卡攻／攻／攻，攻击%与充能合计 25 条，攻击%最多 12 条。 | 6 轮 / 120.0 秒 | 1.0.3 开发 · 11-26 / db-7.2.52-r1 / 7.2.54 实验覆盖 | [@Aiur-wzy](https://github.com/Aiur-wzy) · 项目实验整理 |
| [安娜 C0＋奥黛塔 C0＋千岩达妮卡 · 七轮快帧](anastasia-c0-odette-c0-danica-tenacity-seven-384.plan.json) · [下载](https://raw.githubusercontent.com/Aiur-wzy/gs_ai_calculator/main/examples/plans/anastasia-c0-odette-c0-danica-tenacity-seven-384.plan.json) | 阿罗夏、奥黛塔、安娜丝塔夏、达妮卡 | 384 快帧含领域，末轮裁灭截止。 | 7 轮 / 122.538241 秒 | 1.0.3 开发 · 11-26 / db-7.2.52-r1 / 7.2.54 实验覆盖 | [@Aiur-wzy](https://github.com/Aiur-wzy) · 项目实验整理 |
| [安娜 C2＋奥黛塔 C0＋千岩达妮卡 · 六轮](anastasia-c2-odette-c0-danica-tenacity-six.plan.json) · [下载](https://raw.githubusercontent.com/Aiur-wzy/gs_ai_calculator/main/examples/plans/anastasia-c2-odette-c0-danica-tenacity-six.plan.json) | 阿罗夏、奥黛塔、安娜丝塔夏、达妮卡 | 奥黛塔 EE 收尾。达妮卡攻／攻／攻，攻击%与充能合计 25 条，攻击%最多 12 条。 | 6 轮 / 120.0 秒 | 1.0.3 开发 · 11-26 / db-7.2.52-r1 / 7.2.54 实验覆盖 | [@Aiur-wzy](https://github.com/Aiur-wzy) · 项目实验整理 |
| [安娜 C2＋奥黛塔 C0＋千岩达妮卡 · 七轮快帧](anastasia-c2-odette-c0-danica-tenacity-seven-384.plan.json) · [下载](https://raw.githubusercontent.com/Aiur-wzy/gs_ai_calculator/main/examples/plans/anastasia-c2-odette-c0-danica-tenacity-seven-384.plan.json) | 阿罗夏、奥黛塔、安娜丝塔夏、达妮卡 | 384 快帧含领域，末轮裁灭截止。 | 7 轮 / 122.538241 秒 | 1.0.3 开发 · 11-26 / db-7.2.52-r1 / 7.2.54 实验覆盖 | [@Aiur-wzy](https://github.com/Aiur-wzy) · 项目实验整理 |
| [安娜 C0＋奥黛塔 C2＋千岩达妮卡 · 六轮](anastasia-c0-odette-c2-danica-tenacity-six.plan.json) · [下载](https://raw.githubusercontent.com/Aiur-wzy/gs_ai_calculator/main/examples/plans/anastasia-c0-odette-c2-danica-tenacity-six.plan.json) | 阿罗夏、奥黛塔、安娜丝塔夏、达妮卡 | 奥黛塔 EE 收尾。达妮卡攻／攻／攻，攻击%与充能合计 25 条，攻击%最多 12 条。 | 6 轮 / 120.0 秒 | 1.0.3 开发 · 11-26 / db-7.2.52-r1 / 7.2.54 实验覆盖 | [@Aiur-wzy](https://github.com/Aiur-wzy) · 项目实验整理 |
| [安娜 C0＋奥黛塔 C2＋千岩达妮卡 · 七轮快帧](anastasia-c0-odette-c2-danica-tenacity-seven-384.plan.json) · [下载](https://raw.githubusercontent.com/Aiur-wzy/gs_ai_calculator/main/examples/plans/anastasia-c0-odette-c2-danica-tenacity-seven-384.plan.json) | 阿罗夏、奥黛塔、安娜丝塔夏、达妮卡 | 384 快帧含领域，末轮裁灭截止。 | 7 轮 / 122.538241 秒 | 1.0.3 开发 · 11-26 / db-7.2.52-r1 / 7.2.54 实验覆盖 | [@Aiur-wzy](https://github.com/Aiur-wzy) · 项目实验整理 |
| [安娜 C6 银昼 R1＋奥黛塔 C2 白湖冬羽 R1 · 六轮普通帧](anastasia-c6r1-odette-c2r1-tenacity-six.plan.json) · [下载](https://raw.githubusercontent.com/Aiur-wzy/gs_ai_calculator/main/examples/plans/anastasia-c6r1-odette-c2r1-tenacity-six.plan.json) | 阿罗夏、奥黛塔、安娜丝塔夏、达妮卡 | 千岩达妮卡、阿罗夏；每轮六命点E与解封三段裁灭。奥黛塔EE收尾。 | 6 轮 / 120.0 秒 | 1.0.3 开发 · 11-26 / db-7.2.52-r1 / 7.2.54 实验覆盖 | [@Aiur-wzy](https://github.com/Aiur-wzy) · 项目实验整理 |
| [安娜 C6 银昼 R1＋奥黛塔 C2 白湖冬羽 R1 · 七轮384快帧](anastasia-c6r1-odette-c2r1-tenacity-seven-384.plan.json) · [下载](https://raw.githubusercontent.com/Aiur-wzy/gs_ai_calculator/main/examples/plans/anastasia-c6r1-odette-c2r1-tenacity-seven-384.plan.json) | 阿罗夏、奥黛塔、安娜丝塔夏、达妮卡 | 千岩达妮卡、阿罗夏；每轮六命点E与解封三段裁灭。第七轮第三段裁灭收尾。 | 7 轮 / 124.208541 秒 | 1.0.3 开发 · 11-26 / db-7.2.52-r1 / 7.2.54 实验覆盖 | [@Aiur-wzy](https://github.com/Aiur-wzy) · 项目实验整理 |
| [安娜 C0 银昼＋奥黛塔 C2 白湖＋教官希诺宁 C2 · 六轮普通帧](anastasia-c0r1-odette-c2r1-xilonen-c2-six.plan.json) · [下载](https://raw.githubusercontent.com/Aiur-wzy/gs_ai_calculator/main/examples/plans/anastasia-c0r1-odette-c2r1-xilonen-c2-six.plan.json) | 阿罗夏、奥黛塔、安娜丝塔夏、希诺宁 | 阿罗夏 EQ、奥黛塔 EE、希诺宁 E 接两次普攻、安娜长 E 接 Q 站场。奥黛塔 EE 收尾。 | 6 轮 / 120.0 秒 | 1.0.3 开发 · 11-26 / db-7.2.52-r1 / 7.2.54 实验覆盖 | [@Aiur-wzy](https://github.com/Aiur-wzy) · 项目实验整理 |
| [安娜 C0 银昼＋奥黛塔 C2 白湖＋教官希诺宁 C2 · 七轮384快帧](anastasia-c0r1-odette-c2r1-xilonen-c2-seven-384.plan.json) · [下载](https://raw.githubusercontent.com/Aiur-wzy/gs_ai_calculator/main/examples/plans/anastasia-c0r1-odette-c2r1-xilonen-c2-seven-384.plan.json) | 阿罗夏、奥黛塔、安娜丝塔夏、希诺宁 | 阿罗夏 EQ、奥黛塔 EE、希诺宁 E 接两次普攻、安娜长 E 接 Q 站场。第七轮第三段裁灭收尾。 | 7 轮 / 119.74071 秒 | 1.0.3 开发 · 11-26 / db-7.2.52-r1 / 7.2.54 实验覆盖 | [@Aiur-wzy](https://github.com/Aiur-wzy) · 项目实验整理 |
| [安娜 C6 天空之翼 R5＋奥黛塔 C0 新枝 R5 · 六轮普通帧](anastasia-c6-harp-odette-c0-twig-tenacity-six.plan.json) · [下载](https://raw.githubusercontent.com/Aiur-wzy/gs_ai_calculator/main/examples/plans/anastasia-c6-harp-odette-c0-twig-tenacity-six.plan.json) | 阿罗夏、奥黛塔、安娜丝塔夏、达妮卡 | 千岩达妮卡、阿罗夏；每轮六命点E与解封三段裁灭。奥黛塔EE收尾。 | 6 轮 / 120.0 秒 | 1.0.3 开发 · 11-26 / db-7.2.52-r1 / 7.2.54 实验覆盖 | [@Aiur-wzy](https://github.com/Aiur-wzy) · 项目实验整理 |
| [安娜 C6 天空之翼 R5＋奥黛塔 C0 新枝 R5 · 七轮384快帧](anastasia-c6-harp-odette-c0-twig-tenacity-seven-384.plan.json) · [下载](https://raw.githubusercontent.com/Aiur-wzy/gs_ai_calculator/main/examples/plans/anastasia-c6-harp-odette-c0-twig-tenacity-seven-384.plan.json) | 阿罗夏、奥黛塔、安娜丝塔夏、达妮卡 | 千岩达妮卡、阿罗夏；每轮六命点E与解封三段裁灭。第七轮第三段裁灭收尾。 | 7 轮 / 124.208541 秒 | 1.0.3 开发 · 11-26 / db-7.2.52-r1 / 7.2.54 实验覆盖 | [@Aiur-wzy](https://github.com/Aiur-wzy) · 项目实验整理 |
| [安娜6+1／奥黛塔C2新枝／达妮卡2+1／阿罗夏C6香韵 · 六轮普通帧](anastasia-c6-odette-c2twig-danica-c2spring-aly-symphonist-six.plan.json) · [下载](https://raw.githubusercontent.com/Aiur-wzy/gs_ai_calculator/main/examples/plans/anastasia-c6-odette-c2twig-danica-c2spring-aly-symphonist-six.plan.json) | 阿罗夏、奥黛塔、安娜丝塔夏、达妮卡 | 图加林治疗当时前台，奥黛塔EE收尾。 | 6 轮 / 120.0 秒 | 1.0.3 开发 · 11-26 / db-7.2.52-r1 / 7.2.54 实验覆盖 | [@Aiur-wzy](https://github.com/Aiur-wzy) · 项目实验整理 |
| [安娜6+1／奥黛塔C2新枝／达妮卡2+1／阿罗夏C6香韵 · 七轮384快帧](anastasia-c6-odette-c2twig-danica-c2spring-aly-symphonist-seven-384.plan.json) · [下载](https://raw.githubusercontent.com/Aiur-wzy/gs_ai_calculator/main/examples/plans/anastasia-c6-odette-c2twig-danica-c2spring-aly-symphonist-seven-384.plan.json) | 阿罗夏、奥黛塔、安娜丝塔夏、达妮卡 | 图加林治疗当时前台，第三段裁灭收尾。 | 7 轮 / 124.208541 秒 | 1.0.3 开发 · 11-26 / db-7.2.52-r1 / 7.2.54 实验覆盖 | [@Aiur-wzy](https://github.com/Aiur-wzy) · 项目实验整理 |
| [安娜＋米提亚 48 金 · 六轮](anastasia-mitya-48gold-six.plan.json) · [下载](https://raw.githubusercontent.com/Aiur-wzy/gs_ai_calculator/main/examples/plans/anastasia-mitya-48gold-six.plan.json) | 米提亚、奥黛塔、达妮卡、安娜丝塔夏 | 全员 100 级，普通时钟，奥黛塔 EE 收尾。 | 6 轮 / 120.0 秒 | 1.0.3 开发 · 11-26 / db-7.2.52-r1 / 7.2.54 实验覆盖 | [@Aiur-wzy](https://github.com/Aiur-wzy) · 项目实验整理 |
| [安娜＋米提亚 48 金 · 七轮](anastasia-mitya-48gold-seven.plan.json) · [下载](https://raw.githubusercontent.com/Aiur-wzy/gs_ai_calculator/main/examples/plans/anastasia-mitya-48gold-seven.plan.json) | 米提亚、奥黛塔、达妮卡、安娜丝塔夏 | 全员 100 级，普通时钟，18 秒一轮，末轮裁灭截止。 | 7 轮 / 126.307 秒 | 1.0.3 开发 · 11-26 / db-7.2.52-r1 / 7.2.54 实验覆盖 | [@Aiur-wzy](https://github.com/Aiur-wzy) · 项目实验整理 |
| [安娜＋米提亚 48 金 · 七轮快帧](anastasia-mitya-48gold-seven-384.plan.json) · [下载](https://raw.githubusercontent.com/Aiur-wzy/gs_ai_calculator/main/examples/plans/anastasia-mitya-48gold-seven-384.plan.json) | 米提亚、奥黛塔、达妮卡、安娜丝塔夏 | 全员 100 级，384 快帧含领域，末轮裁灭截止。当前引擎已重算并独立读回。 | 7 轮 / 124.410479 秒 | 1.0.3 开发 · 11-26 / db-7.2.52-r1 / 7.2.54 实验覆盖 | [@Aiur-wzy](https://github.com/Aiur-wzy) · 项目实验整理 |
| [桑多涅 · Sol 两轮](sandrone-sol-two.plan.json) · [下载](https://raw.githubusercontent.com/Aiur-wzy/gs_ai_calculator/main/examples/plans/sandrone-sol-two.plan.json) | 阿罗夏、奥黛塔、砂糖、桑多涅 | Sol 6.1 high 两轮，r21／r6 适配输入。 | 2 轮 / 40.72 秒 | 0.46.0-r21 / db-7.2.50-r6 | [@Aiur-wzy](https://github.com/Aiur-wzy) · 项目实验整理 |
| [桑多涅 · DSH CLI 两轮](sandrone-dsh-two.plan.json) · [下载](https://raw.githubusercontent.com/Aiur-wzy/gs_ai_calculator/main/examples/plans/sandrone-dsh-two.plan.json) | 桑多涅、奥黛塔、砂糖、阿罗夏 | 独立 DSH CLI 对照，18 段星超导直伤。 | 2 轮 / 36.9 秒 | 0.46.0-r17 开发 / db-7.2.50-r4 | [@Aiur-wzy](https://github.com/Aiur-wzy) · 项目实验整理 |
| [桑多涅 · Sol 六轮](sandrone-sol-six.plan.json) · [下载](https://raw.githubusercontent.com/Aiur-wzy/gs_ai_calculator/main/examples/plans/sandrone-sol-six.plan.json) | 阿罗夏、桑多涅、奥黛塔、砂糖 | Sol 6.1 high 120 秒六轮。 | 6 轮 / 120.0 秒 | 0.46.0-r16 / db-7.2.50-r4 | [@Aiur-wzy](https://github.com/Aiur-wzy) · 项目实验整理 |

### 月绽放

| 方案 | 队伍 | 打法与条件 | 统计窗口 | 来源 App / 数据库 | 上传者与署名 |
|---|---|---|---|---|---|
| [奈芙尔月绽放 · 两轮](nefer-bloom-two.plan.json) · [下载](https://raw.githubusercontent.com/Aiur-wzy/gs_ai_calculator/main/examples/plans/nefer-bloom-two.plan.json) | 奈芙尔、菈乌玛、哥伦比娅、妮露 | 奈芙尔、菈乌玛、哥伦比娅、妮露。 | 2 轮 / 41.76 秒 | 0.46.0-r18 开发 / db-7.2.50-r4 | [@Aiur-wzy](https://github.com/Aiur-wzy) · 项目实验整理 |
| [奈芙尔月绽放 · 120 秒](nefer-bloom-120.plan.json) · [下载](https://raw.githubusercontent.com/Aiur-wzy/gs_ai_calculator/main/examples/plans/nefer-bloom-120.plan.json) | 奈芙尔、菈乌玛、哥伦比娅、妮露 | 首轮菈乌玛短 E，续轮长 E。修订版完成六轮，120 秒内还有第七轮的第一个主动动作。 | 6 轮 / 120.0 秒 | 0.46.0-r18 开发 / db-7.2.50-r4 | [@Aiur-wzy](https://github.com/Aiur-wzy) · 项目实验整理 |

### 月感电

| 方案 | 队伍 | 打法与条件 | 统计窗口 | 来源 App / 数据库 | 上传者与署名 |
|---|---|---|---|---|---|
| [菲林斯月感电 · 两轮](flins-lunar-two.plan.json) · [下载](https://raw.githubusercontent.com/Aiur-wzy/gs_ai_calculator/main/examples/plans/flins-lunar-two.plan.json) | 菲林斯、哥伦比娅、伊涅芙、砂糖 | 菲林斯、哥伦比娅、伊涅芙、砂糖。 17 处来源路径已改记为原数据库版本和角色 ID，复用时请重新核对来源。 | 2 轮 / 32.9 秒 | 0.46.0-r13 / db-7.2.50-r2 | [@Aiur-wzy](https://github.com/Aiur-wzy) · 项目实验整理 |

### 冻结

| 方案 | 队伍 | 打法与条件 | 统计窗口 | 来源 App / 数据库 | 上传者与署名 |
|---|---|---|---|---|---|
| [神鹤万心 · 两轮](ayaka-shenhe-freeze-two.plan.json) · [下载](https://raw.githubusercontent.com/Aiur-wzy/gs_ai_calculator/main/examples/plans/ayaka-shenhe-freeze-two.plan.json) | 神里绫华、申鹤、枫原万叶、珊瑚宫心海 | 神里绫华、申鹤、枫原万叶、珊瑚宫心海。 | 2 轮 / 62.033334 秒 | 0.46.0-r13 / db-7.2.50-r2 | [@Aiur-wzy](https://github.com/Aiur-wzy) · 项目实验整理 |

### 融化

| 方案 | 队伍 | 打法与条件 | 统计窗口 | 来源 App / 数据库 | 上传者与署名 |
|---|---|---|---|---|---|
| [卢茜万班 · 两轮](diluc-citlali-melt-two.plan.json) · [下载](https://raw.githubusercontent.com/Aiur-wzy/gs_ai_calculator/main/examples/plans/diluc-citlali-melt-two.plan.json) | 迪卢克、茜特菈莉、枫原万叶、班尼特 | 迪卢克、茜特菈莉、枫原万叶、班尼特。 | 2 轮 / 34.0 秒 | 0.46.0-r13 / db-7.2.50-r2 | [@Aiur-wzy](https://github.com/Aiur-wzy) · 项目实验整理 |

<!-- catalog:end -->
