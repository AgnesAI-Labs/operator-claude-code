# Operator Memory for AGH

Operator Memory 为智能体开发提供持久化的项目记忆与用户记忆，内容是由智能体维护的可读 Markdown。本包把上游的 Claude Code 适配层（hook 注入 preamble + 两个初始化技能）转换到 AGH 插件面上。

## 上游行为与本包映射

| 上游（Claude Code） | 本包（AGH） |
| --- | --- |
| `prompt.compose` / `agent.spawn` hook 把 `operator-helper preamble` 输出注入系统提示与子代理任务提示 | 工具 `operator_memory_preamble` 返回同一份 preamble 文本，供智能体写入系统提示或子任务提示；按工作目录每进程缓存一次 |
| `session.start` hook 预热 helper 版本检查 | 工具 `operator_memory_status` 报告 helper 安装状态与记忆分区概况 |
| `/operator:project-init`、`/operator:user-init` 斜杠命令 | 同名技能 `project-init`、`user-init` |

AGH 宿主没有可改写系统提示的 `prompt.compose` 钩子，因此记忆注入改为显式工具调用；这不是宿主能力缺口，helper 本身是外部 npm CLI。

## 记忆来源

preamble 的优先级如下，两条路径产出的是同一份 Markdown 记忆内容：

1. **已安装 helper**：执行 `operator-helper preamble`，与上游完全一致。
2. **未安装 helper（默认）**：插件直接读取磁盘上的记忆分区并渲染，无需任何外部可执行文件：
   - `.operator/`（私有项目大脑，`index/index.md` 与 `catalog.md` 优先）
   - `.operator-shared/`（共享项目大脑）
   - `~/.operator/user/`（用户分区）

分区不存在时，工具返回“尚未初始化”的可读说明并指向 `project-init` / `user-init` 技能，而不是抛出错误或返回空内容。单文件上限 32 KiB，单次渲染上限 96 KiB。

## 安装与使用

1. 可选：全局安装 helper 以复用官方渲染（`npm install -g @aerovato/operator-helper`）；不安装也能正常使用本插件。
2. 在 AGH 中装载本插件后：
   - 调用 `operator_memory_status` 查看 helper 状态与各分区 Markdown 文件数量；
   - 调用 `operator_memory_preamble` 取得记忆文本，再把它带入当前会话或子代理任务；
   - 使用 `project-init` 技能初始化项目记忆，使用 `user-init` 技能初始化用户分区。

## 许可证

BSD-3-Clause，见 `LICENSE`。
