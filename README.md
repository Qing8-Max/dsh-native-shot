# dsh-native-shot

微信风格的截图按钮，外加「静默运行」「桌面通知」、MCP 工具开关、引擎插件开关和子代理 Token 汇总，装进 DeepSeek Harness。**Windows 原生实现，截图不调用系统截图工具、不落任何文件。**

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
| DeepSeek Harness | `>=0.2.2-rc.1 <0.3.0-0` |
| 其它 | 依赖系统自带的 `powershell.exe` |

## 安装

通过 DSH 插件市场安装，或 `npm install dsh-native-shot`。

## 实现方式

**宿主侧**（`index.js`）注册截图路由：

| 路由 | 作用 |
|---|---|
| `GET /dsh-native-shot/capture` | 最小化自身窗口 → `CopyFromScreen` 抓全屏 → 恢复窗口，返回 PNG |
| `GET /dsh-native-shot/windows` | 枚举可见窗口矩形（供吸附） |

抓屏走 PowerShell + `System.Drawing`，窗口操作走 Win32 `ShowWindow`，并调用 `SetProcessDPIAware` 保证坐标与截图一致。

**客户端**（`client.js`）注册到 `conversation.composer.dock` 插槽，负责框选层、带画笔和裁剪的编辑器，最后合成一次 `paste` 事件把图交给 DSH 的草稿。

## 附加开关（1.2.0 起，由 dsh-dev-modes 迁入）

输入框旁并排的另两个图标按钮（静默运行只显示图标，状态与错误在悬停说明里）。宿主模块在 `quiet-run/` 与 `notify/`，由 `cordis.patch.yml` 一并挂载；状态与原来完全兼容。

| 按钮 | 作用 | 默认 |
|---|---|---|
| 🔇 静默运行 | 每个会话独立：启动游戏窗口/编辑器时挪到屏幕外或改用无窗口方式，不挡前台、不抢焦点 | 静默 |
| 🔔 桌面通知 | 仅主会话的回复完成、需要你选择/审批、出错时提醒（三档声音）；DSH 在前台时不打扰 | 开启 |

- 静默运行规则只发给 `swe` / `game` 预设以及仍可见 CUA 工具的会话；其它模式不追加提示词。后台监视器在静默开启时自动搬走新窗口，并由插件每 20 秒续写一次标志文件保持存活。状态保存在 `$DSH_HOME/storages/dsh-quiet-run/state.json`。
- 桌面通知左键开关，右键发测试通知（三档声音轮换）。子代理/侧会话与主代理等待子代理的中间回合不提醒。状态保存在 `$DSH_HOME/storages/dsh-notify/state.json`。
- 相关路由：`/dsh-quiet-run/state`、`/dsh-quiet-run/set`、`/dsh-quiet-run/log`、`/dsh-notify/state`、`/dsh-notify/set`、`/dsh-notify/test`。均要求宿主登录态（`auth: 'required'`）。
- 辅助脚本：`helpers/window-quiet.ps1`、`helpers/window-quiet-watch.ps1`、`helpers/notify-toast.ps1`。
- 新会话（空白会话、尚未发出第一条消息）里，整组输入框控件会在输入框上方先显示一份；发出第一条消息进入正常对话后，自动回到输入框下方，不会重复显示。

## 子代理 Token 汇总（1.3.0 起，由 dsh-dev-modes 迁入）

只读观察，不调用模型、不写会话、不估算金额。宿主模块在 `rollup/`，路由 `GET /dsh-subagent-usage-rollup/rollup?sessionId=…`（`auth: 'required'`）。

- **输入框下方紧凑摘要**：`子代理 870 tok` / `子代理 1.2K tok` / `子代理 读取中…` / `子代理 暂不可用`，悬停显示四桶明细。
- **「Token 汇总」/「Token rollup」标签页**：主会话自身、全部后代子代理、未缓存输入 / 缓存读取 / 缓存写入 / 输出分项、合计与提示；页面可见时每 2 秒轮询。
- **统计口径**：每个会话只计自身事件里的 Provider 用量，规则与 Harness 的 `tokenUsage` 投影一致；fork 子代理继承的父历史已排除，不重复计数。外部/跨进程子代理不计入。
- 宿主注册一个只读的只计自身用量的 session projection，并沿 `subagentCatalog` 与父链汇总；状态文件无需迁移，路由与原 `dsh-dev-modes` 相同。

## MCP 工具开关与引擎插件开关（1.4.0 起，由 dsh-dev-modes 迁入）

输入框旁多了 🧩「引擎」按钮和 Godot / Blender / Unreal 三个 MCP 工具小开关。

- **MCP 工具开关**（宿主 `mcp-gate/`）：按角色/按会话隐藏 MCP 工具声明，省掉每轮请求里的工具 schema token；不影响 MCP 进程，不需要重启。左键手动显示/隐藏，右键回到跟随预设的自动模式。
  - `GET /dsh-mcp-gate/state?sessionId=…`、`POST /dsh-mcp-gate/set`；状态在 `$DSH_HOME/storages/dsh-mcp-gate/state.json`。
  - 角色映射沿用原 `dsh-dev-modes`：`game-programmer → Godot`、`game-artist → Blender`、`game-tech-artist → Godot+Blender`、`game-ue-programmer → Unreal`、`game-ue-tech-artist → Blender+Unreal`、`game-qa → Godot`；其它预设默认全部隐藏。Unity 当前没有 MCP 插件，因此不在工具开关里。
- **引擎插件开关**（宿主 `engines/`）：点 🧩「引擎」打开面板，直接启用/禁用 Godot、Blender、Unreal、Unity 的 MCP 插件本身，调用与插件页相同的 `pluginManager.setBundleEnabled` / `setPluginEnabled`。
  - Godot → `@local/godot-mcp`；Blender → `dsh-blender-mcp-bridge`；Unreal → 本包 `cordis.patch.yml` 里的 `dsh-native-shot-unreal-mcp` 行（默认禁用）；Unity → 自动发现名称含 `unity` 与 `mcp` 的已安装插件，未安装时只显示状态。
  - `GET /dsh-native-shot/engines/state`、`POST /dsh-native-shot/engines/set`；只允许切换上面列出的引擎，不接受任意插件名。
- 插件开关与 MCP 工具开关是两层：插件关掉后不会注册 MCP 服务器；插件启用后，本会话工具开关仍可在 auto/on/off 之间切换。

## 已知限制

- 仅支持 Windows 桌面会话，远程/无头环境不适用。
- 截取整个虚拟屏幕（含多显示器），框选层按截图等比显示。
- 屏幕上可见窗口超过 40 个时，只有前 40 个参与吸附。
- 不支持滚动长截图（该能力已移除）。

## 许可

MIT
