<h1 align="center">纸鸢</h1>

<p align="center"><em>一缕清风裁作卷，万重山外放纸鸢</em></p>

<p align="center">面向小说、剧本、互动叙事与多语言内容的创作智能体</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-AGPL--3.0-blue" alt="AGPL-3.0"></a>
  <a href="https://github.com/qiyuhuating/zhiyuan/commits/main"><img src="https://img.shields.io/github/last-commit/qiyuhuating/zhiyuan/main" alt="最近提交"></a>
  <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/Node.js-26%20LTS-339933" alt="Node.js 26 LTS（26.14.0 或更新的 26.x 版本）"></a>
</p>

<p align="center">
  <a href="#快速开始">快速开始</a> ·
  <a href="#核心能力">核心能力</a> ·
  <a href="#架构">架构</a> ·
  <a href="#性能实测">性能实测</a> ·
  <a href="docs/README.reference.md">完整参考手册</a>
</p>

纸鸢源自 [Narcooo/inkos](https://github.com/Narcooo/inkos)，是保留原有创作能力、上游署名与 AGPL-3.0 许可证的独立维护版本。以 Pi Agent 为运行内核，面向长期创作和连续工具执行，重点改进上下文治理、历史恢复、内存占用与本地运行效率。

作者可以自由决定叙事风格、人物走向和创作规则。智能体负责检索材料、规划、写作、审稿与修订；宿主负责权限确认、结构化状态、执行回执和文件持久化。

## 核心能力

| 场景 | 支持内容 |
| --- | --- |
| 长篇与短篇小说 | 创作简报、世界观、角色、卷章规划、正文生成、定性审稿与局部修订 |
| 同人、仿写与续写 | 导入正典、已有章节和文风参考，维护人物与剧情连续性 |
| 剧本与互动叙事 | 剧本、分镜、分支剧情、开放世界、角色关系和物品状态 |
| 多语言与文档 | 长文翻译、素材导入、Markdown / EPUB 等书籍导出，以及工作区 DOCX / XLSX 导出 |
| 专业 Skill | 标准 `SKILL.md`，可通过项目级 Skill 覆盖内置创作方法 |
| 多模型协作 | 支持按创作阶段选择模型，Studio 配置服务与 CLI 环境覆盖相互隔离 |

三种交互入口共享同一套执行内核：Studio 网页工作台、TUI 终端界面和 CLI 命令行。重动作按权限策略确认，工具实际结果独立于模型的叙述与摘要。

<p align="center">
  <img src="assets/studio-dashboard.png" width="880" alt="上游 InkOS Studio 工作台截图">
</p>

<p align="center"><sub>继承自上游的 Studio 工作台示例</sub></p>

## 快速开始

### Windows 桌面版

[Releases](https://github.com/qiyuhuating/zhiyuan/releases) 提供 Windows x64 Tauri 安装包。使用系统 WebView2，内置 Node.js 和创作运行时；默认工作区保存在应用数据目录。安装、首次启动与源码打包方法见[桌面版说明](docs/desktop.md)。

### 从源码运行纸鸢

需要 Node.js 26 LTS（26.14.0 或更新的 26.x 版本）与 pnpm 9。以下方式运行的是本仓库版本，不是 npm 上的上游发布包。

```bash
git clone https://github.com/qiyuhuating/zhiyuan.git
cd zhiyuan
npx --yes pnpm@9 install --frozen-lockfile
npx --yes pnpm@9 build
node packages/cli/dist/index.js init my-novel
cd my-novel
node ../packages/cli/dist/index.js
```

从启动日志打开 Studio，在「模型配置」中选择服务商、协议和模型，填写 API Key 并测试连接。配置保存在项目中，密钥写入 `.inkos/secrets.json`，不会写入 `inkos.json`。请勿将包含密钥的文件提交到 Git。

源码版本暂时沿用 `inkos` CLI、`@actalk/inkos` 包名及现有项目格式，以保留兼容性。上游 npm 包与在线服务不代表纸鸢当前开发版本。

### 创建作品

在上面的 `my-novel` 目录中，可以直接通过 Studio 对话开始创作，也可以使用 CLI：

```bash
node ../packages/cli/dist/index.js book create --title "山外有书" --genre xuanhuan
node ../packages/cli/dist/index.js write next "山外有书"
node ../packages/cli/dist/index.js status
node ../packages/cli/dist/index.js review "山外有书"
node ../packages/cli/dist/index.js export "山外有书" --format epub
```

| 入口 | 用途 |
| --- | --- |
| `inkos studio` | 网页工作台与创作对话 |
| `inkos tui` | 终端交互 |
| `inkos agent <instruction>` | 自然语言任务 |
| `inkos interact --json --message "…"` | 外部智能体结构化调用 |
| `inkos doctor` | 模型配置与 API 连通性诊断 |

表中 `inkos` 指 CLI 命令；未全局安装时可替换为上述 Node 入口。短篇、封面、开放世界、模型路由、旧项目迁移及全部命令详见[完整参考手册](docs/README.reference.md#快速开始)。

## 架构

```mermaid
flowchart TD
    A[Studio / TUI / CLI] --> B[Pi Agent]
    B --> C[任务与上下文编排]
    B --> D[权限校验与工具执行]
    C --> E[稳定历史摘要]
    C --> F[活跃任务窗口]
    D --> G[真实执行回执]
    D --> H[作品状态与文件]
    D --> I[会话日志与工具归档]
    I --> E
    I --> F
    G --> C
```

纸鸢将模型可见上下文与原始执行记录分离：

| 层 | 职责 |
| --- | --- |
| 权威记录 | JSONL 会话日志、原始工具结果、作品结构化状态 |
| 派生索引 | SQLite FTS5 / BM25 检索、日志字节偏移索引、工具分页清单 |
| 语义记忆 | 稳定历史与当前任务分别增量摘要，成功提交后验证并持久化 |
| 活跃窗口 | 保留当前请求和近期工具交换，按需恢复已归档证据 |
| 宿主账本 | 独立累计实际成功、失败、执行回执及读取路径，不以模型笔记作为执行证明 |

工具归档使用 SHA-256 内容寻址和 UTF-8 字节分页。旧读取载荷在已落盘并具备恢复地址后可释放；原始记录仍然保留。历史索引失效时重新校验权威日志。

长篇创作的作品状态仍由原有结构化文件维护，检索数据库与 Markdown 投影可重建，不替代故事事实。更多上游[系统架构](assets/arch-system.svg)、[章节生产管线](assets/arch-pipeline.svg)与[长期记忆结构](assets/arch-memory.svg)见参考手册。

## 性能实测

下表摘录自不同开发阶段的独立对照实验。测试环境为 Windows、Node.js 24.16、pnpm 9；基线、样本和复现命令见[完整性能记录](docs/README.reference.md#fork-性能与写作质量实验)。

| 场景 | 对照组 | 优化组 |
| --- | ---: | ---: |
| CLI 根帮助启动 | 1,130.76 ms | **56.25 ms** |
| 4,097 轮历史恢复（21.37 MB） | 146.45 ms | **8.73 ms** |
| 8 轮混合任务摘要调用 | 24 次 | **17 次** |
| 320 次工具交换回执累计处理 | 1,140.05 ms | **9.13 ms** |
| 48 次中型读取活跃结果载荷 | 1,378,984 B | **104,440 B** |
| 同上，累计模型 HTTP 请求体 | 13.57 MB | **3.87 MB** |
| 同上，平均峰值 RSS | 194.47 MiB | **158.77 MiB** |

这些结果分别衡量本地启动、日志恢复、摘要编排、回执处理和工具载荷窗口，不应相加或视为整体推理加速。模型请求实验使用固定输出的本地 HTTP 替身，尚未验证真实在线模型质量、计费 token 或推理延迟。

两项历史对照基准（摘要与执行回执）需要早期 Git 对象。新克隆仓库运行前，可执行 `git fetch https://github.com/qiyuhuating/inkos.git perf-writing-v2` 获取归档基线；不会改变当前分支。

源码构建完成后，可在仓库根目录运行：

```bash
node benchmarks/transcript-index-replay.mjs
node benchmarks/summary-scope-replay.mjs
node benchmarks/execution-progress-replay.mjs
node benchmarks/committed-task-replay.mjs
node benchmarks/verified-window-replay.mjs
```

## 开发状态

当前默认分支为 `main`，以源码构建和可复现回归为准。

- 已实现：惰性 CLI 加载、阶段模型路由、FTS5 增量索引、稳定/任务摘要隔离、跨进程检查点恢复、增量执行账本、可验证的读取载荷分页。
- 优先推进：完整闭合工具交换的物理回收、非读取类载荷治理、自适应摘要预算、历史证据检索，以及 SQLite 连接生命周期。
- 尚未建立任意长度单轮执行的固定内存上限；检查点、索引和日志也未构成跨进程原子事务。

```bash
npx --yes pnpm@9 build
npx --yes pnpm@9 test
npx --yes pnpm@9 typecheck
```

## 文档与来源

| 文档 | 内容 |
| --- | --- |
| [完整参考手册](docs/README.reference.md) | 原有中文说明、安装与配置、截图、命令参考、全部性能实验、上游社区与赞助信息 |
| [English](docs/README.en.md) · [日本語](docs/README.ja.md) | 保留的上游多语言文档 |
| [架构设计](docs/harness-result-first-redesign.md) | 以真实执行结果为核心的 Harness 设计 |
| [贡献指南](docs/CONTRIBUTING.md) | 开发、测试与贡献规范 |
| [更新日志](docs/CHANGELOG.md) · [English changelog](docs/CHANGELOG.en.md) | 保留的历史版本记录 |
| [环境变量示例](config/.env.example) · [TypeScript 基础配置](config/tsconfig.base.json) | CLI 环境配置模板与共享编译选项 |
| [原始创作样本](benchmarks/chapter-001.md) | 外部 GPT 原创章节回放样本 |

纸鸢由 [qiyuhuating](https://github.com/qiyuhuating) 独立维护。感谢 [InkOS 原项目及其贡献者](https://github.com/Narcooo/inkos/graphs/contributors) 与 [pi](https://github.com/earendil-works/pi) 提供的创作框架和 Agent 运行时。

沿用 [AGPL-3.0](LICENSE) 许可证，保留原始文档、上游署名与历史标签。纸鸢从当前完整源码建立独立的 `main` 提交历史；上游历史分支及早期开发记录可在[已归档的原 fork](https://github.com/qiyuhuating/inkos)中查阅。