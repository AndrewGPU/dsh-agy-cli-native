# 发布与社区收录

以下是发布前清单，不代表源码、归档或 npm 已发布，也不代表市场已收录。**dshmarket** 和 **dsh-m** 共用 [awesome-dsh-plugin](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin) 社区目录：提交一次社区 PR 即可申请收录，两个客户端的目录同步和安装仍需分别核验。DSH 原生 Discover 是另一入口。

## GitHub Release 与投稿

1. 公开仓库须有真实可用的代码，根 `package.json` 声明 `dsh.bundle`（只有 `dsh.client` 不够），并添加 `dsh-plugin` topic。仓库创建须满 24 小时，不以首个提交或 Release 的时间计算。本仓库的 `created_at` 为 `2026-12-22T09:14:59Z`，满一天是 `2026-12-23 17:14:59`（UTC+8）。
2. [条目模板](market-entry.yml.example)中的 `v0.1.0` 归档链接为计划值。投稿前确认 Release 附件可匿名下载，核对摘要及归档内的 `package.json`、bundle patch 和入口文件。若源码可直接安装且没有已核实的归档，删除可选 `tarball` 字段；不要投稿失效链接。插件不打包 Antigravity CLI，使用者需另行安装和配置。
3. 按[贡献指南](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin/blob/main/contributing.md)发起 `Add AndrewGPU/dsh-agy-cli-native`，只新增 `data/plugins/AndrewGPU__dsh-agy-cli-native.yml`；不手改生成的 README 或其他条目。`category` 用 `model`；英文描述必填、单行并以句号结束，中文可选。核实后再勾选 PR 模板中的对应项；CI 通过不等于已合并。

## npm 与两市场核验

- 若走 npm，公开源码的 `package.json.name` 应与包名 `dsh-agy-cli-native` 一致；npm `latest` manifest 的 `repository.url` 应指向同一公开 GitHub 仓库。核对 registry 的 `dist-tags.latest` 是预期版本、该版本 tarball 可匿名下载且摘要与发布物一致；不要仅凭发布命令成功判断可用。
- 社区合并后，等上游 npm 探测并发布新目录版本，再确认生成目录中的 `npm` 和版本字段指向正确的包及版本；不要手改映射或把 `npm`、`version` 写入投稿 YAML。dshmarket 有有效 npm 映射时优先选 npm，否则可使用 Release 归档；dsh-m 应优先核验 npm 路径，不假设旧版的 GitHub 安装路径支持本仓库的 64 位提交号。
- 分别核对两个客户端刷新后的条目来源、兼容性和解析出的精确版本，再用隔离 profile 验收安装。GitHub/npm 发布、PR 合并、目录发布和客户端可用是不同的状态。
