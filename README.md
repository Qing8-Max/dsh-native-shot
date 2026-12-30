# dsh-native-shot

微信风格的截图按钮，外加「桌面通知」、「模型能力徽标」、DSH 五种自带模式的深度压缩控制，以及免重启重载插件与配置的「热刷新软件」，装进 DeepSeek Harness。**Windows 原生实现，截图不调用系统截图工具、不落任何文件。**

> 1.4.2：在输入框旁的常驻工具栏加入热刷新图标按钮（循环箭头，悬停提示「热刷新软件」）。它通过 DSH 公开的 HMR 服务重新组合当前 profile、加载磁盘上已变更的插件代码与配置，成功后刷新当前页面，不需要重启 DSH 进程；涉及主程序或无法原地替换的改动仍会明确提示需要完整重启。同时接管 DSH 自带 `standard` / `chat` / `ptc` / `minimal` / `cordis` 的深度压缩控制，在 `dsh-native-shot` 的插件设置页提供独立开关与 1–100 强度调节。原先由本包承载的静默运行、子代理 Token 汇总、Plan 模式推理强度联动、MCP 工具开关和引擎插件控制已迁至 `dsh-dev-modes`；本包保留截图、桌面通知、模型能力徽标、内置模式压缩控制与热刷新。
>
> 1.4.1：静默运行改为纯图标按钮；新会话（还没发第一句话的空白会话）也会在输入框上方显示同一组控件。

## 功能

1. 点 📷 → 窗口自动最小化 → 抓取全屏 → 窗口恢复
2. 拖出区域（选框自动**吸附**屏幕上其它窗口的边缘，虚线为参考框）
3. 松手进入**编辑器**
4. 编辑完点「✓ 插入」，图直接进输入框

### 框选

| 操作 | 效果 |
|---|---|
| 拖动 | 画出矩形，四条边靠近窗口边缘时自动吸附 |
| 双击 | 直接截全屏 |
| `Esc` | 取消 |

### 编辑器

| 工具 | 说明 |
|---|---|
| **画笔** | 6 种颜色、3 档粗细（2/4/8 px），自由画线标注 |
| **撤销** | 按钮或 `Ctrl+Z`，最多回退 20 步 |
| **裁剪** | 切到裁剪模式，重新拖一个矩形，插入时只保留该区域 |
| **✓ 插入** | 确认并把图放进输入框 |
| **取消** | 丢弃本次截图 |

## 环境要求

| 项 | 要求 |
|---|---|
| 系统 | Windows 10 / 11（x64） |
| DeepSeek Harness | `0.4.0-rc.1`（本版开发与实测环境；其它版本未验证） |
| 其它 | 依赖系统自带的 `powershell.exe` |

## 安装

通过 DSH 插件市场安装，或 `npm install dsh-native-shot`。

## 实现方式

**宿主侧**（`index.js`、`notify/`、`compaction/`、`refresh/`）：

| 路由/模块 | 作用 |
|---|---|
| `GET /dsh-native-shot/capture` | 最小化自身窗口 → `CopyFromScreen` 抓全屏 → 恢复窗口，返回 PNG |
| `GET /dsh-native-shot/windows` | 枚举可见窗口矩形（供吸附） |
| `/dsh-notify/state`、`/dsh-notify/set`、`/dsh-notify/test` | 桌面通知状态、开关与测试（`notify/`） |
| `GET /dsh-native-shot/compaction/state` | 内置模式压缩开关、强度、实际应用记录与五个目标当前策略（`compaction/`） |
| `POST /dsh-native-shot/compaction/set` | 调节内置模式压缩；请求体可只含 `enabled` 或 `strength`（`compaction/`） |
| `POST /dsh-native-shot/refresh` | 通过宿主 HMR 重组合当前 profile、重载有变更的插件与配置，返回刷新结果；`refresh/` |

抓屏走 PowerShell + `System.Drawing`，窗口操作走 Win32 `ShowWindow`，并调用 `SetProcessDPIAware` 保证坐标与截图一致。截图、通知、压缩设置和热刷新路由均要求宿主登录态（`auth: 'required'`），热刷新与压缩设置响应禁止缓存。热刷新路由只接受 `POST`，不需要请求体；同一时间只允许一个刷新在进行，另一个并发请求会收到 `409`。

**客户端**（`client.js`）注册到 `conversation.composer.dock` 的 📷 截图按钮、🔔 通知开关和热刷新图标按钮；截图按钮负责框选层、带画笔和裁剪的编辑器，最后合成一次 `paste` 事件把图交给 DSH 的草稿。空白会话的 `conversation.input.dock` hero 行也包含这三个控件。模型徽标单独注册到 `conversation.input.model.label`；热刷新不在插件设置页里。

## 桌面通知

宿主模块在 `notify/`，由 `cordis.patch.yml` 的 `dsh-native-shot-notify` 行挂载；辅助脚本为 `helpers/notify-toast.ps1`。

- 仅主会话的回复完成、需要你选择/审批、出错时提醒（三档声音）；DSH 窗口在前台时不打扰。
- 子代理/侧会话不提醒；主代理等待子代理的中间回合也不提醒。
- 通知按钮左键开关，右键发一条测试通知（三档声音轮换）。
- 状态保存在 `$DSH_HOME/storages/dsh-notify/state.json`。
- 新会话（空白会话、尚未发出第一条消息）里，截图和通知会在输入框上方先显示一份；发出第一条消息进入正常对话后，自动回到输入框下方，不会重复显示。

## 模型能力徽标

- **模型能力徽标**（原 `@local/model-capability-badges`）：纯前端，注册到 `conversation.input.model.label` 插槽（id `dsh-native-shot-model-badges`），在模型选择器里每个模型名后显示「文本 / 推理 / 视觉」小徽标。能力表在 `client.js` 的 `CAPABILITIES` 中按 `provider/model` 维护。`package.json` 的 `dsh.client.inject` 保留 `@deepseek-ai/dsh-client-ui-model-selection`。

## 内置模式压缩

宿主模块在 `compaction/`，由根 `index.js` 在启动时挂载。目标只有 DSH 自带的五个预设：

| 模式 | 预设 id | 启用时的摘要 `maxTokens` |
|---|---|---|
| 标准模式 | `standard` | 65536 |
| 对话模式 | `chat` | 65536 |
| PTC 模式 | `ptc` | 65536 |
| 极简模式 | `minimal` | 65536 |
| Cordis 模式 | `cordis` | 65536 |

**插件设置页**的「内置模式压缩」区域提供独立的开关和强度滑杆（1–100 的整数），点应用后才会提交。开关与强度分开保存：关闭时只改 `enabled`，保留已选强度，重新启用后还用这个强度。默认启用、强度 100，与原先的深度配置一致；只有改动设置时才写入状态文件。独立设置页使用自己的路由，与输入框的引擎 MCP 开关、`dsh-dev-modes` 的自定义模式压缩均不联动。

启用时的强度映射如下（强度越高，越早触发压缩，保留的最近原文越少）：

| 强度 | `thresholdRatio` | `headroomTokens` | `retainTokens` | 含义 |
|---|---|---|---|---|
| 100（默认） | 0.12 | 8192 | 24000 | 最深，沿用原伴随包数值 |
| 63 | 约 0.225 | 8192 | 约 32900 | 偏深 |
| 37 | 约 0.298 | 8192 | 约 39300 | 中等 |
| 1 | 0.4 | 8192 | 48000 | 最轻 |

触发比例按 0.001 取整、保留 token 数按 100 取整。启用时还会设置 `maxTokens: 65536`，显式保留原生摘要输出上限；设置里记录的「实际应用」是运行时更新成功的记录，不等同于已完成一次真实压缩。关闭时删除上述五个由压缩控件管理的键，让 `compaction-basic` 回到 DSH 原生默认值（`thresholdRatio: 0.8`、`retainRatio: 0.16`、`headroomTokens: 65536`，`maxTokens` 随余量为 65536），不会改 `auto` 或其他压缩子项。

实现上，宿主从真实配置加载器找到这五个预设条目，只重写其配置中的那个 `compaction-basic` 行，再让对应条目重载；所有目标先校验，任一更新失败会尝试恢复本轮已更新的条目并把错误显示在设置页。不会写入 DSH 安装目录或静态覆盖内置预设的完整声明，也不改工具、提示词、权限、模型或已有的 `tool-result-pruner` 等上下文裁剪配置。**新会话**使用新配置，已有会话仍按其旧 revision 运行；完整退出并重启 DSH 后才保证运行中的旧进程也加载新版本。

设置保存在 `$DSH_HOME/storages/dsh-native-shot/compaction.json`（存在 `DSH_HOME` 时；否则为用户目录下的 `.dsh`），写入采用临时文件加原子重命名，失败会回滚运行时。文件不存在按默认启用/100 处理，且不会为读取而创建。文件损坏或字段非法时报告未就绪并保留原文件，不静默覆盖；请修复或备份后移走该文件再重试。设置读取/写入接口是 `/dsh-native-shot/compaction/state` 与 `/dsh-native-shot/compaction/set`：`POST` 只接受 `enabled`（布尔）和/或 `strength`（1–100 整数），拒绝未知字段、非法 JSON 与超过 32 KiB 的请求体。

旧版安装说明：1.4.2 起不再需要 `dsh-dev-modes-builtin-compaction` 伴随包，也不应再把 `builtin-compaction-bundle` 加入 profile 依赖或 `dsh.profile.bundles`。本机桌面 profile 已移除对应依赖、bundle 条目、两份锁文件中的 importer 和失效的 `node_modules` 链接；原文件和旧伴随源码已保留在迁移备份中。若同时迁移了包依赖或伴随包，首次仍建议完整退出并重新启动 DSH；仅刷新页面只重载界面。完成迁移后，在 HMR 可用的宿主里也可以使用输入框旁的热刷新图标按钮重载受影响的插件。

## 热刷新软件

入口是**主界面输入框旁的循环箭头图标按钮**（悬停提示和无障碍名称为「热刷新软件」，空白会话中位于输入框上方 hero 行的同一组控件里，与截图、通知按钮并列）；插件详情设置页里不再显示热刷新卡片。点击后：

1. 前端通过需登录的 `POST /dsh-native-shot/refresh` 调用本插件的宿主路由。
2. 宿主调用 DSH 公开的 HMR 服务：`hmr.runExclusive(() => hmr.reconcileProfile())`。HMR 会按 profile 当前配置重新组合插件集合，并重新加载磁盘上已变更、且可以在原地替换的插件代码。
3. 只有结果明确为完整成功（没有必须重启的原因、也没有待处理的模块）时才自动刷新当前页面；刷新后会重新载入界面与已更新的客户端资源。
4. 若结果表示还有改动不能热替换，页面会保留并显示需要完整重启的原因及待处理模块数量，不会假装成功或自动刷新。HMR 不可用、请求失败、并发请求或响应格式异常时也会给出中文提示，并恢复按钮以便重试。

这项操作不会修改 profile、安装目录或会话数据，也不会安装依赖或更新 npm 包；它只使用宿主已经提供的 HMR 能力。重新组合期间，受影响的插件（包括 `dsh-native-shot` 自身）会按 HMR 规则停止并重新挂载，因此界面或其它插件的瞬时状态可能重置；当前浏览器页面的会话数据不由本功能清除。业务会话仍应由 DSH 自己的持久化机制负责，本操作没有专门清理任何会话。

### 仍需要完整重启的情况

- 宿主没有启用 HMR，或没有提供 `runExclusive` / `reconcileProfile`：路由返回 `409` 和 `hot-reload-unavailable`，界面提示完整重启。
- 结果带有必须重启的原因（`restartReason`），或仍有待处理模块（`pending` 非空）：界面说明原因（例如改到了 DSH 主程序、插件不由宿主 Loader 托管、宿主无法比较已加载模块与磁盘文件、插件包位置已移动，或未知原因），不自动刷新。
- 同一个宿主同时已有一次刷新在进行：新的请求返回 `409` 和 `refresh-in-progress`。
- 热刷新只负责宿主已经通过 HMR 管理的插件代码与 profile 配置。安装/升级 npm 依赖、首次添加新的伴随包，或改动 DSH 主程序本身，仍需按对应说明安装并完整重启。

本版的自动化测试覆盖了宿主控制逻辑、HTTP 路由和主界面按钮状态；不同 DSH 版本的 HMR 返回字段可能变化，升级 DSH 后请重新验证。

## 测试

在本包目录运行：

```powershell
node --check index.js
node --check client.js
node --test
```

本版共有 50 项测试通过：原有 30 项，加上 20 项刷新相关测试（宿主控制 `refresh/runtime.test.mjs` 7 项、HTTP 路由 `refresh/host.test.mjs` 7 项、主界面按钮 `test/refresh-client.test.mjs` 6 项）。宿主与路由测试使用模拟的 DSH HMR / WebServer 环境，界面测试使用最小的 React hook 测试环境；它们验证调用契约、错误处理、并发与界面状态，但不能替代在目标 DSH 版本和真实登录态下的人工端到端点击验证。

## 已知限制

- 仅支持 Windows 桌面会话，远程/无头环境不适用。
- 「热刷新软件」依赖宿主公开的 HMR 服务，只适用于由宿主 Loader 托管且支持原地替换的插件代码与 profile 配置；首次安装/升级依赖、DSH 主程序改动仍需完整重启。
- 截取整个虚拟屏幕（含多显示器），框选层按截图等比显示。
- 屏幕上可见窗口超过 40 个时，只有前 40 个参与吸附。
- 不支持滚动长截图（该能力已移除）。

## 许可

MIT
