# DSH 计算引擎和数据库更新

正式渠道使用 v2 签名索引，兼容在线分发和离线镜像。请从[插件下载页](https://aiur-wzy.github.io/gs_ai_calculator/dsh/)取得对应版本，按[安装说明](../README.md)升级。插件包由 DSH 管理，工作台负责核验和更新配套计算引擎与数据库。

Host 通过 `createUpdateService` 选择受管根、可信索引、公钥、渠道和实际宿主版本。更新器使用 Node 标准库，包括 `node:sqlite`。本项目随附的 Node 24 可运行下面的验收。用户选择的离线目录和生产 HTTPS 地址适用同一签名及组合规则。

## 选择版本与来源

新签发用 v2。签章覆盖引擎、数据库、平台、协议、维护接口和存储能力，索引另外签署目标、可升级路径与撤回。兼容范围内的插件补丁和 DSH 补丁无需改签。v1 的原始约束继续执行，已接纳 v2 的渠道拒绝回到旧格式。部署前分别测试空安装、从现有组合升级、修复和再次检查。

Host 配置中的 updates.publicKeys 与 channel 来自独立可信的发行配置。自动检查另需 updates.indexUrl。启用公钥的桌面用户可以在组件更新页自行选择离线 index.json，验证通过后预览，再经系统确认安装。离线文件不能引入信任根。该选择在本次进程有效，可恢复默认来源。已安装的组合和防回退记录继续保留。没有生产配置时应标明尚无法检查。不要使用 App 的更新地址或测试签名冒充生产源。

## 从更新中心切换组合

1. `status()` 读取本地状态。手动检查用 `check({force:true})`。无引擎也能检查。成功状态默认缓存 24 小时。索引提供 ETag 时可条件重查。网络策略为禁用时仍可核验本地索引。
2. `preview()` 带回当前代、目标代、各组件需下载的字节、预期展开量、可用空间结论和确认摘要。共享源文件有变动时会转为下载签名文件，因此同时给出最高下载量。Host 应向用户显示这些信息。
3. 用户明确同意后，受信 Host 调用 `start({planId, planDigest, idempotencyKey}, confirm)`。更新服务会在取得根写锁后重新检查计划。服务回传事务 ID，`get(id)` 可恢复查看进度及终态，`cancel(id, confirm)` 可由操作所属页面发起。确认凭据由 Host 产生。公开模型工具没有授予写入的权限。
4. 引擎和数据库在临时目录检查后分别转入按内容寻址的目录。应配置 `probe(location, {signal,combination})`，真实调用新引擎握手、数据库读取与资格核查。结果必须包含目标 workerId、databaseId 和 qualified。二者通过后一次事务修改活动代指针。
5. `generation()` 读取当前代 ID。每个 Host 的首次 `runtimeLocation()` 校验文件，在同一个 Host 中重开时按文件身份及更改时间复用哈希。切换之后，已经取得上一代文件路径的计算仍能读取原文件。运行服务本身不会回收历史代。

## 把更新配置放入单独的插件包

[渠道脚本](../scripts/package_channel.py)只接收原始基础包。它替换官方配置层，在不同输出文件中固定公钥、渠道和允许的来源。输入公钥是 JSON 数组。普通开发包不含此次临时信任。只给公钥和渠道时可手选离线索引。配置在线入口时传 --index-url 和所需的 --asset-origin。核对 DSH 实际加载的最终配置，特别是旧 profile 仍有覆盖项的情况。

隔离 QA 可用以下命令。输出必须是新路径。带有本机索引的测试变体不能作为日常安装包或公开包。完整空配置测试用[官方浏览器验收驱动](../tests/qualify_web_client.py)的 --cold-install，它从原始基础包自行生成临时配置。

```powershell
python plugins/dsh-genshin/scripts/package_channel.py --package $BasePackage --output $FreshQaPackage --public-keys $QaPublicArray --channel qa --isolated-qa-index $QaIndex
```

## 离线构造和验收

维护端 Python 脚本读取冻结引擎目录、一份数据库和逐个声明的发行证明，生成签名载荷。官方 App 的索引和数据库配对继续使用其现行格式。下面命令中的目录、版本和序号由维护者按发行件填写，`--output` 传入一个尚未创建的目录。

```powershell
python plugins/dsh-genshin/updates/prepare_feed.py prepare --output <feed> --worker-directory <onedir> --database <genshin.db> --sidecar <database-live-manifest.json> --sidecar <release-pair-live-manifest.json> --sidecar <release-pair-live-signed.json> --worker-id <冻结目录_internal/dsh-worker-build.txt内的构建编号> --database-id <数据库发行ID> --generation <组合ID> --format v2
python plugins/dsh-genshin/updates/prepare_feed.py index --output <feed> --trust-keys <公钥数组.json> --key-id <公钥ID> --signature <组合签名.bin> --sequence <递增序号> --expires-at <含时区的失效日期>
python plugins/dsh-genshin/updates/prepare_feed.py finalize --output <feed> --trust-keys <公钥数组.json> --key-id <公钥ID> --signature <索引签名.bin>
```

从已有组合升级时，在 index 命令追加 --upgrade-from <旧组合ID>，多个来源可重复。多步迁移按 --graph 传入目标、路径和配对资料，逐跳用兼容矩阵实测。只有维护旧 v1 渠道才用 --format v1 并同时提供 --plugin 和 --host。

第一步输出 `combination.signing.json`；离线签名后执行第二步。第二步输出 `index.signing.json`，签名后执行第三步。两处签名均使用项目现有 RSA-PSS SHA-256、32 字节盐和 MGF1-SHA256。脚本通过既有产品验签实现校验公钥和签名，只读取签名结果。最终向用户分发 `index.json` 与 `assets/`。正式索引必须从受信来源配置公钥。若资产由单独 CDN 提供，在 Host 中明确配置其 HTTPS origin，允许的重定向也受该范围约束。

开发验收可运行以下命令。第二条命令使用一次性生成的 QA 密钥，在隔离根创建真实离线发行件、冷安装、校验资格、运行输入方案并读取伤害明细，退出时清理该次隔离副本。报告文件须为新路径。

```powershell
& .\agent-runtime\node.exe --test plugins/dsh-genshin/updates/tests/control.test.mjs
& .\agent-runtime\node.exe plugins/dsh-genshin/updates/tests/frozen-install.mjs --worker <onedir> --database <已验签DB目录/genshin.db> --plan <原生方案.json> --scratch <隔离父目录> --report <验收.json> --worker-version <引擎版本> --host-version <宿主版本>
```

## 两仓发布和离线核对

准备组合时同时传入 `--worker-base` 和 `--database-base`，各指向包含本次资产的固定 HTTPS 发行目录。先在发行站配置允许的下载来源和跳转来源。将两仓文件按摘要原样上传，使用签名内的相对名称。引擎合并包可减少网络请求，客户端仍逐文件核对大小和摘要。数据库没有变化时沿用已核验的副本。

续期时可对 `index` 使用 `--reuse-combination <combination.signed.json>`。工具先验证旧组合，再为更高序号和新有效期生成索引待签文件。组合内容改变时重新签署。只发插件时用 `notice` 准备独立公告，传入插件包、说明页、渠道、序号和失效时刻。签署后用 `finalize-notice` 生成公告。DSH 负责安装插件。

用 `node plugins/dsh-genshin/scripts/verify-feed.mjs --index <索引> --keys <公钥数组> --channel <渠道> --plugin <版本> --host <版本>` 检查本地镜像。可另传公告和插件包核对。镜像保留原签名和目录结构。测试渠道与正式渠道各自保管信任配置。

移除自管组件前停用它们并完全退出该配置。使用 `scripts/remove-components.mjs` 时先检查预览，按提示确认所选目录。工具仅清理能够核实所有权的文件。切换目录后保留的原件、用户方案和外部程序需分别管理。

## 完整离线下载包

先封装同一渠道的插件，给插件公告、引擎与数据库组合、更新索引分别签名。没有改动的组合可以复用。准备完整的本地镜像和已独立核对的公钥。使用拟支持的 DSH 版本执行下列命令。

```powershell
python plugins/dsh-genshin/scripts/build_offline_kit.py --index <镜像/index.json> --notice <公告/notice.json> --package <渠道插件.tgz> --keys <可信公钥数组> --host <宿主版本> --channel stable --output <新文件.zip>
```

脚本调用正式更新读取器，按原签名检查每一份活动组合和每个文件，核对公告与插件包、内置公钥和渠道。只将需要的文件放入压缩包。逐项回读完成后才生成目标文件。输出目录所在卷需要支持硬链接。请另行公布整个 ZIP 的 SHA-256，并从用户下载地址回读一次。包内的校验表只用于检查解压，不能代替外部来源验证。

用户解压后按 README.txt 操作。第一次安装可从组件更新页手选解压目录中的 `components/index.json`。未配置发行公钥的源码开发包无法接受发行安装。临时 QA 签名包只供隔离测试，不能给正式用户使用。

维护时遇到 Windows 拒绝临时目录改名，更新程序会在同一次安装中短暂重试。若最终失败，原运行版本保持不变。请先检查权限和文件占用，重开后重试。不要手工移动临时目录或修改活动版本记录。
