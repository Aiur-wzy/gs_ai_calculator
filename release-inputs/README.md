# 发行构建输入

1.0.8 使用正式安装版 1.0.7 配对 15 作为前代。使用 `accepted-1.0.7/` 的两份清单、`1.0.8/database-release-manifest.json` 和对应的 7.3.52 数据库。请先阅读[构建说明](../docs/build.md)。

1.0.7 使用 1.0.6 正式安装版配对 14 作为升级起点。前代配对与数据库清单保存在 `accepted-1.0.6/`。新数据库清单为 `1.0.7/database-release-manifest.json`。新旧 SQLite 的准备步骤见[构建说明](../docs/build.md)。

1.0.6 的前代是正式安装版 1.0.5 配对 13。构建使用 `accepted-1.0.5/release-pair-manifest.json` 和 `accepted-1.0.5/database-release-manifest.json`。数据库仍为 7.2.54-r1。

1.0.5 使用已签名的安装版配对 12 作为直接前代。清单保存在 `accepted-1.0.4-r2/release-pair-manifest.json`，来自正式 v3 索引。数据库继续使用 `1.0.4-r2/database-release-manifest.json`。便携包单独验收。

App **1.0.4-r2** 构建使用 `accepted-1.0.4/release-pair-manifest.json` 作为上一份已验收的便携候选配对；它不构成公开更新路径。公开 1.0.3 的升级起点由 `accepted-1.0.3/stable-latest.json` 保留。本次精确数据库清单是 `1.0.4-r2/database-release-manifest.json`。构建须保留三个文件的原始字节。

App **1.0.4** 使用 `1.0.3/release-pair-manifest.json` 作为正式前代配对。其 SHA-256 为 `06fef8ebed3b49da53df9a70e80f146eee0cf4e69e7e31f01144939ffdcfe056`。保留原始字节。

新数据库清单是 `1.0.4/database-release-manifest.json`。执行完整旧版升级验收还需从旧数据发行取得 db-7.2.52-r1 的原始数据库文件，并将其与 `1.0.3/database-release-manifest.json` 一同交给构建器。

App **1.0.2** 的构建前代清单为 `1.0.1/release-pair-manifest.json`，SHA-256 `0b99891fa54331a91012779bbbb01224e39524f76d70e8fe2f8d30c5d01d8b66`。数据库继续使用原 db-7.2.50-r6。


App **1.0.1** 的完整构建使用 `1.0.0/release-pair-manifest.json`。它来自已验收的 1.0.0 便携构建，SHA-256 为 `ac57fe3185d8f4be52f46be209003a4be310ec5355a2bec093d99cc3c48e4226`。安装版的在线更新使用已签名的公开索引。

App **1.0.0** 的完整构建使用 `r21/release-pair-manifest.json`。这是先于 1.0.0 构建并验收的本地预览版本的配对清单，SHA-256 为 `ac1a1f7aa001933e179e942ee8eaac48f0cf7f545ca8b86fe3d949cce334d5a9`。此处只提供构建所用的元数据。公开更新从正式发布的 r20 直接升级到 1.0.0，用户无需取得本地预览版本。

其余 1.0.0 构建输入见[构建指南](../docs/build.md)。

## 历史资料

本目录另保留旧开发版 r18 构建曾用的前代清单原始字节。

- `r17-release-pair-manifest.json` 固定当时的前代 App r17 与 DB r4。
- `r4/database-release-manifest.json` 对应前代 r4 数据库。完整升级验证还需要同一版本的 `genshin.db`，需另行取得。
- 历史 r5 数据库清单可在[数据仓](https://github.com/Aiur-wzy/gs_ai_calculator_db)找到。
