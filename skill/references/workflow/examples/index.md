# 异队参考 · 读一段再回自己的记录

这里只展示交付深度和核查方法。按最影响本题的一处疑问选一个**不同队伍**的短例。若任务约定独立完成、不能看同题或不能看样例，遵循任务范围。

在 DSH 插件或独立 App 的原生对话中，给 `gs_read_skill` 传 `resource`，值取下表的完整路径。插件支持用 `outline: true` 先看小标题。独立 App 原生对话可按返回的 `next_offset` 续读。使用 CLI 时，从随包的 `skill` 目录打开对应文件。

| 本次想核对什么 | 已复算的示范 | 路径 |
| --- | --- | --- |
| 交付要说清什么，下一轮接得上吗 | [迪卢克融化](diluc.md) | `references/workflow/examples/diluc.md` |
| 改了一个战技，后续的冷却和条件有变化吗 | [神鹤万心](ayaka.md) | `references/workflow/examples/ayaka.md` |
| 机会、触发次数和多人伤害分量怎么区分 | [月感电](flins.md) | `references/workflow/examples/flins.md` |
| 共享资源从哪来、消耗后还剩什么，谁接到了球 | [月绽放](nefer.md) | `references/workflow/examples/nefer.md` |
| 相邻两击为何吃到不同增益，资源是否及时到账 | [木偶星超导](sandrone.md) | `references/workflow/examples/sandrone.md` |

## 怎样把这份示范用到本题

短文标注的是首次复核版本 App 1.0.7、db-7.3.50-r1。此次在 App 1.0.8 源码与 db-7.3.52-r1 下重新核对来源并复算，表中示范的判断在各自约定条件下仍成立。跨版本复用输入时，需要另核资料来源、手工折算和当前角色的适用条件。

回到本题，先从当前库查原文，再找一笔实际命中或资源到账，对照条件改变后会发生什么。给出条件、证据、结论和仍需假设的地方。覆盖不足也可能符合机制。不要照搬示范的队伍、动作、时长、配装、倍率或结论。
