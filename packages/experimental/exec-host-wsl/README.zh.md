# DeepSeek Harness 的 WSL 执行主机

[English](README.md) | 中文

> **工作区级更新（2026-12-24）**：本 profile 的 provider 现在以
> `discoverRunning: true` 运行，为每个运行中的 WSL 发行版动态注册一个执行主机
> （`wsl:<发行版>`）。环境由侧栏顶部的全局「工作区环境」下拉选择；旧的会话级
> Host 选择器（`wsl-host-ui`）已不再加入 bundle。下文描述的是 v0.1.1 的会话级
> 用法，保留作参考。当前工作区级设计、历史会话与文件面板行为见
> [实现与验证记录](../docs/wsl-workspace-environment-implementation.zh.md)。

让一个 DSH 会话的工具在本机 WSL Linux 发行版中运行。这个 bundle 会注册
**WSL Ubuntu** 执行主机、一个只在执行主机上运行的 **`bash` 工具**、DSH 自带的
执行主机路由插件，以及新建会话中的 Host 选择器（该组件名为 **主机 / Host**）。
本插件在 Plugin Manager 中显示为 **WSL 执行主机**。不需要 SSH 服务器，也不需要
手动共享 PATH：提供程序通过 `wsl.exe` 在 WSL 内启动 DSH 的执行守护进程。

已在 DSH `0.3.0-rc.4` 和 `0.3.0-rc.5` 上验证，使用的是 DSH 已内置的实验性执行
主机机制（与 SSH Host bundle 使用的是同一套机制）。在 rc.5 中，Windows 的工具
根注册表晚于本插件应用，因此绑定执行主机的 `bash` 工具会等到 `tools/change`
首次宣布可用的根注册表时再注册。

## 使用方法

1. **新建会话**。
2. 打开输入框右侧的主机选项（初始显示**本机**），选择 **WSL Ubuntu**，
   再选一个 WSL 内的目录，例如 `/home/you/project`。
3. 发送会话提示。`read`、`write`、`edit`、`glob`、`grep` 和会话中的 `bash`
   工具现在都作用于 WSL 文件，并使用 WSL 用户的 Linux 权限。

主机和目录是在会话开始前的新建会话界面选择的。按本 bundle 的默认设置（模型的主机
切换保持关闭），已开始的会话在自带 UI 中没有主机控件：**环境**一行只显示已选的
结果。要回到 Windows，请新建会话并把主机选项留在**本机**；正在运行的 WSL 会话
无法切回。会话的 Windows 工作区、文件树、终端和差异仍留在 Windows；只有声明支持
执行主机的工具会转到 WSL。选择 WSL 主机时，其他工具会以 `HOST_UNSUPPORTED`
失败；不接触机器的工具（如网页或规划工具）照常工作。子代理从自己的本地主机开始，
自带机制也会拒绝为使用过 worktree 插件的会话更改主机。

目录对话框是 DSH 共享的选择器：它的标题（**选择工作区目录** / Select Workspace
Directory）是通用的，不会显示主机名。在这个流程里，它只选择会话的工具在 WSL 中
运行所在的目录，不会替换侧边栏显示的 Windows 项目。选好后，主机选项和**环境**行
会确认已提交的主机和 Linux 路径。

### 为什么 bundle 需要额外添加 `bash` 工具

DSH 的 Windows 组合默认只挂载 `pwsh`，而 `pwsh` 工具不支持执行主机。DSH 自带的
`bash` 工具支持执行主机，但 Windows 组合把它禁用了。因此，当 profile 中没有
`bash` 定义时，本 bundle 会添加一个很小的、绑定执行主机的 `bash` 工具：它只在
会话选中的执行主机上运行 `bash -c`，并提示模型在本地 Windows 机器上使用
`pwsh`。在 POSIX profile 中自带 `bash` 工具已存在，本 bundle 不会替换它。

新增的 `bash` 工具会注册到这个 profile 的每个 Windows 会话中，包括使用默认
**本机**主机的会话。在本地调用它不会在 Windows 上执行任何东西，只会返回一条简短
的错误，要求先选择 WSL Ubuntu，或在本机改用 `pwsh`。

新增的 `bash` 工具支持 `command`、可选的 `workdir`（主机上的绝对路径，或相对于
已选目录的路径）和可选的 `timeoutMs`（默认 120000）。它没有
`run_in_background` 后台任务提升，也没有 `sandbox_permissions` 提权参数；需要
不受限运行时，请在 DSH 中选择更宽的会话权限预设。每个输出流只保留末尾约 50 KiB；
非零退出码作为普通文本返回，末尾带 `[exit code: N]`。

## 环境要求

- Windows，已安装 WSL 和一个 Linux 发行版。bundle 默认使用名为 `Ubuntu` 的
  发行版；可在插件行中修改 `distro`（留空表示跟随 WSL 默认发行版）。
- 运行 DSH 的 Windows 用户能执行 `wsl.exe -d Ubuntu --exec ...`。
- 首次下载需要 WSL 内有 `curl`、`tar`、`sha256sum`，并能访问配置的 Node 和 npm
  镜像。全程不需要 `sudo`，不进行系统级安装。
- 受限模式（`workspace-write` / `read-only`）下的 `bash` 调用需要可用的
  `bwrap`（Ubuntu 的 `bubblewrap` 软件包提供）。没有可用 runner 时，
  `read`/`write`/`edit` 的文件守卫仍然生效，受限的 `bash` 调用会按 DSH 文档
  所述以 `SANDBOX_UNAVAILABLE` 失败；`danger-full-access` 则不受限运行。
- 受管下载目标：`linux-x64` 和 `linux-arm64`。其他架构可以通过 `node` 配置使用
  已有的 Node.js。

## 首次使用与下载的文件

首次连接时，提供程序会以 WSL 用户身份在 WSL 内：

1. 确认发行版可以响应，探测 `$HOME` 和架构。
2. 在 `~/.cache/dsh/exec-host-wsl/node/v24.22.3-<target>/bin/node` 安装固定版本的
   **Node.js 24.22.3**，用 DSH 自带发布数据的 SHA-256 校验归档（若覆盖
   `bootstrap.node.version`，则使用对应版本的 `SHASUMS256.txt`）。
3. 在 `~/.cache/dsh/exec-host-wsl/daemon-1.js` 安装 DSH 自己的执行主机守护进程，
   并校验其 SHA-256。
4. 在 `~/.cache/dsh/exec-host-wsl/rg-1.18.0-<target>` 安装固定版本的
   **ripgrep 1.18.0**（`@vscode/ripgrep-*` npm tarball），校验 npm integrity
   以及可执行文件的 SHA-256。

在首次使用 WSL 主机之前不会安装任何东西。下载缓存位于 WSL 用户主目录下；删除该
目录后下一次使用会重新下载。即使 ripgrep 下载失败，`read`、`write`、`edit` 和
目录浏览仍可使用，守护进程也会打开，但会记录警告，`glob`/`grep` 在该插件重新加载
前会失败。

受管 Node.js 必须满足守护进程的引擎范围（当前为 `^24.22.3 || >=26.13.1`）。如果
WSL 中已有合适的 Linux Node.js，可以把 `node` 设为它的绝对路径来跳过受管副本。
固定的 Node 和 ripgrep 构建信息来自已安装 DSH 的
`@deepseek-ai/dsh-exec-host/bootstrap-releases` 导出；读取不到时使用内置的两个
Linux 目标回退数据。

Node 下载在 WSL 内通过 `curl` 按 `sources` 顺序尝试。ripgrep tarball 由 DSH Host
进程下载，再通过 stdio 管道发送到 WSL。两者的默认源都是官方源优先、npmmirror
其次。执行主机注册表为首次引导配置了 300 秒的连接超时。

## 配置

在 profile 的 `cordis.patch.yml` 中覆盖 `wsl-host-provider` 行的字段（补丁会替换
整行 config，请把要保留的字段一并写上）：

```yaml
- id: wsl-host-provider
  name: '@deepseek-ai/dsh-exec-host-wsl'
  config:
    handle: wsl
    displayName: WSL Ubuntu
    distro: Ubuntu
    node: /usr/bin/node          # 可选；省略则使用受管 Node.js
    daemonPath: /home/you/.cache/dsh/exec-host-wsl/daemon-1.js   # 可选
    ripgrep: /usr/bin/rg         # 可选；省略则使用受管 ripgrep
    authTimeoutMs: 10000
    killGraceMs: 2000
    maxOutputBytes: 65536
    bootstrap:
      node:
        version: 24.22.3         # 可选；默认固定版本用 DSH 内置摘要，其他版本才取 SHASUMS256.txt
        sources:
          - https://nodejs.org/dist
          - https://npmmirror.com/mirrors/node
        downloadTimeoutMs: 90000
      ripgrep:
        sources:
          - https://registry.npmjs.org
          - https://registry.npmmirror.com
        downloadTimeoutMs: 90000
```

| 字段 | 默认值 | 含义 |
|---|---|---|
| `handle` | `wsl` | 会话选择记录使用的不透明主机标识。 |
| `displayName` | `WSL` | 主机选择器显示的名称；bundle 设置为 `WSL Ubuntu`。 |
| `distro` | `''`（WSL 默认） | 传给 `wsl.exe --distribution` 的发行版；bundle 设置为 `Ubuntu`。 |
| `node` | 受管 | WSL 内已有 Node.js 可执行文件的 Linux 绝对路径，必须满足守护进程引擎范围。 |
| `daemonPath` | `~/.cache/dsh/exec-host-wsl/daemon-1.js` | 插件为了让守护进程摘要保持最新而可替换的 Linux 绝对路径。 |
| `ripgrep` | 受管 | 已有 ripgrep 可执行文件的 Linux 绝对路径；设置后在主机上供 glob/grep 使用。 |
| `authTimeoutMs` | `10000` | 传给守护进程的握手鉴权超时。 |
| `killGraceMs` | `2000` | wsl.exe 辅助进程的终止宽限。 |
| `maxOutputBytes` | `65536` | 每个辅助诊断输出流的字节上限。 |
| `bootstrap.node.version` | DSH 固定的版本 | 精确 Node.js 版本；非固定版本需要从配置源取得 `SHASUMS256.txt`。 |
| `bootstrap.node.sources` | nodejs.org、npmmirror | HTTPS Node 分发源，按顺序尝试。 |
| `bootstrap.node.downloadTimeoutMs` | `90000` | 每个源下载 Node 归档的 `curl` 时限。 |
| `bootstrap.ripgrep.sources` | registry.npmjs.org、registry.npmmirror.com | `@vscode/ripgrep-*` tarball 的 HTTPS npm registry 源。 |
| `bootstrap.ripgrep.downloadTimeoutMs` | `90000` | 每个 ripgrep 源的下载时限。 |

bundle 还会插入 DSH 自带的 `@deepseek-ai/dsh-exec-host` 注册表（带
`connectTimeoutMs: 300000`）、自带的 `@deepseek-ai/dsh-tool-exec-host` 路由插件
（模型切换主机保持默认 `false`）以及自带的 `@deepseek-ai/dsh-client-ui-exec-host`
选择器界面。

## 安全与权限

命令以 WSL 用户身份运行，使用该发行版自己的文件系统、可执行文件和权限。它不是
SSH 连接，也不需要密码。WSL 主机上的文件工具按会话的沙箱策略由 DSH 执行主机的
文件守卫约束；`bash` 调用会把该策略传给守护进程（有可用 runner 时使用 `bwrap`）。
网络访问和进程可见性不在该策略的约束范围内。`workspace-write` 下的
`write`/`edit` 可以写入选中的 WSL 目录；`/tmp` 等 runner 相关例外遵循 DSH 文档中
执行主机行为。

插件信任当前 Windows 用户的 WSL 发行版，并只使用经固定校验和验证的构件。由于没有
网络传输，它不需要校验远程主机密钥，也不会执行 `sudo`。

## 已知限制

- 实验性执行主机机制只支持声明了主机支持的工具。DSH 自带的 Windows `pwsh` 工具
  不支持执行主机；选中 WSL Ubuntu 时请使用本 bundle 添加的 `bash` 工具。
- 主机和目录在会话开始前的新建会话界面选择；本 bundle 默认关闭模型主机切换，因此
  已开始的会话没有主机控件，需要新建会话才能换主机、换目录或选回**本机**。若部署中
  另有 Host 插件选择主机，或把 `allowHostSwitch` 设为 `true`，DSH 会替换会话记录的
  选择；子代理和 worktree 会话的本地行为与 DSH 文档一致。
- 新增的 `bash` 工具没有后台任务、恢复，或由审批驱动的 `sandbox_permissions`
  提权参数；支持 `workdir` 和 `timeoutMs`。
- Web UI 的文件树、终端面板和差异仍显示本地 Windows 项目，不会变成 WSL 文件
  浏览器。
- 受管下载仅面向 `linux-x64` 和 `linux-arm64`；其他架构需要配置 `node` 和/或
  `ripgrep`。
- 首次引导失败时，自带的 Host 选择器只显示通用的读取/不可用消息；具体的提供程序
  诊断信息由 DSH Host 记录（也可在 Developer Tools 中查看），并追加到故障排查一节
  给出的日志文件；其中包含失败消息以及可获得的、有界的 stderr/stdout 末尾。

## 故障排查

- 查看 Windows 上的 `C:\Users\<you>\.dsh\wsl-exec-host-last-error.log`（设置了
  `DSH_HOME` 时查看 `$DSH_HOME/wsl-exec-host-last-error.log`）。每次打开失败或
  守护进程意外退出时，提供程序会把错误消息和守护进程的 stderr 追加到这里；自带的
  选择器本身只显示通用的“无法连接 …”消息。
- 首次连接可能要在 WSL 内下载并校验 Node.js 与 ripgrep，因此会等待一会儿。自带的
  选择器只显示加载状态；bundle 已把注册表的连接截止时间提高到 300 秒。失败后再次
  选择 WSL Ubuntu 即可重试。
- 在 Windows 上检查基本桥接：
  `wsl.exe -d Ubuntu --exec /bin/sh -c "printf '%s\n' \"$HOME\"; uname -m"`。
  应输出 WSL 主目录和 `x86_64` 或 `aarch64`。
- 如果首次 Node.js 下载失败，确认发行版中有 `curl`、`tar`、`sha256sum`，并且
  `bootstrap.node.sources` 中至少有一个源可达。也可以在 WSL 中自行安装 Node.js
  24.22.3（或 26.13.1+），再把 `node` 设为它的绝对路径。
- 如果出现 ripgrep 不可用的警告后 `glob`/`grep` 报 `SEARCH_FAILED`，修复对
  `bootstrap.ripgrep.sources` 的访问，重新加载插件（禁用再启用对应行），然后重试
  会话。
- DSH Desktop 的 Host 运行在 Electron 的 Node 中，其 V8 写出的结构化克隆线格式
  版本比守护进程使用的官方 Linux Node 24 更新。提供程序会检测这一情况，并在
  Host→守护进程方向透明调整 V8 帧头（守护进程较旧的回复本来就可以被 Electron
  读取）。这是针对 DSH `0.3.0-rc.4` Desktop 的兼容处理；两端版本一致时不会启用。

## 文件

| 文件 | 作用 |
|---|---|
| `index.js` | WSL 传输提供程序、Node/ripgrep/守护进程引导，以及绑定执行主机的 `bash` 工具。 |
| `cordis.patch.yml` | bundle 行：执行主机注册表、提供程序、路由、选择器 UI。 |
| `locale/en.json`、`locale/zh.json` | Plugin Manager 的标题与描述。 |
| `icon.svg` | 原创的 36×36 插件图标。 |
| `package.json` | bundle 清单（`dsh.bundle.patch`、`engines.dsh`）。 |

提供程序的实现参照了 DSH 自带 `@deepseek-ai/dsh-exec-host`、
`@deepseek-ai/dsh-exec-host-ssh` 和 `@deepseek-ai/dsh-tool-bash` 包（MIT）的
契约，并针对 `wsl.exe` 做了适配。
