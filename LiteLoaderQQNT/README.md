# LiteLoaderQQNT — 定制版 v1.4.7

> 基于官方 **LiteLoaderQQNT 1.4.1**（终版，仓库已归档）的本地定制分支。
> 保留全部官方功能，修复官方 bug，并对设置页的插件安装/卸载体验做了优化。

---

## 版本信息

| 项目 | 值 |
|---|---|
| 本分支版本 | **1.4.7** |
| 上游版本 | 1.4.1（官方终版） |
| 上游仓库 | https://github.com/LiteLoaderQQNT/LiteLoaderQQNT |
| 适用环境 | Windows x64 / QQNT 9.9.33-52230（wrapper.node 9.8.0.23961） |

---

## 版本改动记录

### 🔧 v1.4.2 — 相对 v1.4.1 的基础修复与设置页体验增强

**v1.4.2 改动文件汇总**

| 文件 | 改动 |
|---|---|
| `src/main/store.js` | dirent.path 修复；`deletePlugin` 支持立即删除；`installPlugin` 新装默认停用 + 缺依赖提示 |
| `src/main/api.js` | 新增 `LiteLoader.api.plugin.refresh` |
| `src/preload/api.js` | 桥接暴露 `refresh` |
| `src/renderer/settings/renderer.js` | 列表可重渲染、初始化实时拉取、安装后自动刷新、卸载按钮逻辑 |
| `src/renderer/settings/view.html` | 管理弹窗「卸载」按钮 + 标题说明 |

**Bug 修复**

1. **插件扫描崩溃修复（官方 bug）** — `src/main/store.js`
   - 官方代码：`path.join(dirent.path, ...)`，`dirent`（Dirent 对象）并没有 `.path` 属性 → 扫描插件目录时报：
     `TypeError [ERR_INVALID_ARG_TYPE]: The "path" argument must be of type string. Received undefined`
   - 本分支：改用插件目录变量 `pluginsDir` 拼接。

**设置页插件管理体验增强**

2. **安装插件后列表即时显示（不再必须重启 QQ）**
   - 新增主进程 API `LiteLoader.api.plugin.refresh`（`src/main/api.js`）+ 渲染层桥接（`src/preload/api.js`）。
   - 设置页每次打开、以及安装/卸载后，都会重扫插件目录并重渲染列表。

3. **新装插件默认停用（不会"安装即加载"）**
   - `src/main/store.js` 的 `installPlugin`：安装成功后自动把新插件加入 `disabled_plugins`。
   - 在「管理」中手动启用后，下次启动 QQ 才加载。

4. **缺依赖提示**
   - 安装时检查 manifest 声明的 `dependencies`，缺失则弹窗提示（例如 lite-tools 依赖 ipc_interceptor）。

5. **管理弹窗新增「卸载」按钮（一键彻底卸载）**
   - `src/renderer/settings/view.html` + `src/renderer/settings/renderer.js`。
   - 确认后**立即**执行：删除插件本体 → 删除数据目录 → 清理禁用/删除配置残留 → 移除设置页左侧导航页 → 刷新列表。
   - 对比官方：管理弹窗只有"删除插件本体/删除插件数据"两个开关，且要重启 QQ 才真正删除。

6. **设置页列表实时数据（修复"关闭重开回滚"）**
   - 初始化时通过 `refresh` API 拉取实时插件数据，不再使用启动时的静态快照。
   - 关闭设置页再重开、或安装/卸载之后，列表始终与磁盘状态一致。

### 🔄 v1.4.3 — 插件热重载（改完代码免重启测试）

7. **「重载插件界面」入口** — `src/main/api.js` 新增 `LiteLoader.api.plugin.reload`，设置页插件管理弹窗新增「重载界面」按钮。
   - 点击后刷新所有窗口页面，**重新执行渲染层 / preload 注入，不退出登录、不触发腾讯风控**。
   - 渲染层、样式、preload 改动即时生效；**主进程（main.js）require 的改动仍需重启 QQ**（加载器架构限制：插件 main 的全局 IPC 注册无法安全重复执行）。
   - 适用于开发调试：改完插件代码 → 同步到实际应用目录 → 设置页点「重载界面」即可看到渲染层效果。
   - 触发方式：设置页 → LiteLoaderQQNT → 插件 → 该插件「管理」→「重载界面」。

**v1.4.3 改动文件汇总**

| 文件 | 改动 |
|---|---|
| `src/main/api.js` | 新增 `LiteLoader.api.plugin.reload`（刷新所有窗口，不退出登录） |
| `src/preload/api.js` | 桥接暴露 `reload` |
| `src/renderer/settings/view.html` | 管理弹窗新增「重载插件界面」项 |
| `src/renderer/settings/renderer.js` | 绑定「重载界面」按钮点击事件 |

### 🗑️ v1.4.4 — 删除插件数据/本体改为按钮即时删除（去掉"重启后删除"开关）

8. **删除操作改为按钮 + 确认弹窗 + 立即删除** — `src/renderer/settings/view.html` + `renderer.js`。
   - 原「删除插件数据 / 删除插件本体」是两个开关，勾选后要**重启 QQ 才执行删除**（写入 `config.deleting_plugins`，启动时执行）。
   - 现改为两个按钮（「删除数据」「删除本体」，本体用红色危险样式）：
     - 点击 → 弹确认框 → 确认后 **立即执行删除**，无需重启。
     - 「删除本体」后同步移除设置页该插件的左侧导航项与视图。
   - `deletePlugin` 的 `now=false`（重启删除）分支保留兼容旧版开关历史配置，但设置页已不再使用。

**v1.4.4 改动文件汇总**

| 文件 | 改动 |
|---|---|
| `src/renderer/settings/view.html` | 「删除插件数据/本体」开关 → 按钮（删除数据 + 红色删除本体） |
| `src/renderer/settings/renderer.js` | 删除按钮绑定 confirm + 立即删除 + 刷新列表 |

### ♻️ v1.4.5 — 删除插件改为移入回收站（误删可恢复）

9. **删除/卸载均移入系统回收站** — `src/main/store.js` 的 `deletePlugin` 改为优先调用 `electron.shell.trashItem` 将插件本体/数据目录移入系统回收站（可从回收站恢复），删除失败时降级为永久删除。
   - 设置页「删除数据」「删除本体」「卸载」的确认文案与列表说明同步更新为"移入系统回收站，可恢复"。
   - 顺带修复 `getDestPath` 中 deletePlugin 传参格式（数组解构），避免安装同名插件时崩溃。

**v1.4.5 改动文件汇总**

| 文件 | 改动 |
|---|---|
| `src/main/store.js` | `deletePlugin` 使用 `shell.trashItem` 移入回收站（失败降级永久删除）；修复 `getDestPath` 调用参数 |

### 🐛 v1.4.6 — 修复删除插件导致设置页卡死### 🐛 v1.4.6 — 修复删除插件导致设置页卡死

10. **修复删除/卸载导致设置页卡死** — `src/main/store.js` 的 `deletePlugin` 在 v1.4.5 被改为 `async`，但 LiteLoader 主进程 API 走的是**同步 IPC**（`sendSync` + `event.returnValue`），返回 Promise 无法序列化 → 渲染进程挂起、设置页卡死。
    - 修复：`deletePlugin` 恢复为同步函数；移入回收站改为后台异步执行（`trashItem().catch()`），失败时降级为永久删除。
    - 行为不变：删除数据/本体/卸载仍即时生效、可从回收站恢复。

**v1.4.6 改动文件汇总**

| 文件 | 改动 |
|---|---|
| `src/main/store.js` | `deletePlugin` 由 async 改回同步（回退 v1.4.5 引入的卡死 bug），回收站移入改为后台异步 |

### 🐛 v1.4.7 — 修复重载/卸载的界面问题

11. **重载插件只刷新发起窗口** — `src/main/api.js` 的 `plugin.reload` 从"刷新所有窗口"改为只刷新发起调用的窗口（设置页）。刷新 QQ 主聊天窗口会导致白屏/卡死。
12. **渲染层 import 打破 ESM 缓存** — `src/renderer.js` 插件渲染层注入 URL 追加 `?t=${Date.now()}`，确保 reload 后加载的是最新代码（否则 `await import` 走缓存，改代码点重载也看不到新效果）。
13. **设置页 nav 幂等 + 延迟重试** — `src/renderer/triggers/selector/setting.js` 的 `add()` 按 slug 去重（防止重试叠加），`onSettingWindowCreated` 钩子触发 600ms 后再补一次，解决"重载后插件入口只剩 LiteLoaderQQNT、其他插件不显示"的时序竞态。
14. **卸载/删除后列表即时消失** — `src/main/store.js` 的 `deletePlugin`：先**同步改名**把目标目录挪为临时名（`refresh()` 立即扫不到），再后台移入回收站。修复"首次卸载后列表仍有残留、需点第二次才消失"。

**v1.4.7 改动文件汇总**

| 文件 | 改动 |
|---|---|
| `src/main/api.js` | `reload` 只刷新发起窗口；IPC handler 记录 sender |
| `src/main/store.js` | 删除先同步改名再后台移入回收站 |
| `src/renderer.js` | 插件渲染层 import 追加时间戳打破缓存 |
| `src/renderer/triggers/selector/setting.js` | nav 按 slug 幂等；钩子延迟重试补全 |

---

## 安装 / 使用

- 用法与官方一致：修改 QQ 的 `resources\app\package.json` 的 `"main"` 指向启动脚本，`require` 本目录即可（配合 QQNT.dll 文件校验绕过补丁使用）。
- **安装插件**：设置页 → LiteLoaderQQNT → 插件 → 「安装新插件」→ 选择 zip（根目录直接含 manifest.json）或 manifest.json 文件 → 列表即时显示（新装默认停用）。
- **卸载插件**：设置页 → 插件 → 该插件「管理」→「卸载」→ 确认后插件本体与数据移入系统回收站，页面同步移除。
- **启用/停用插件**：管理弹窗开关，**下次启动 QQ 生效**（加载器架构限制，官方亦然）。

## 注意事项

- 升级版本号后，设置页的"版本检测"会与官方仓库最新 release（1.4.1）比较；官方检测逻辑用的是 `!=` 判断，可能出现"发现新版本 1.4.1"的提示——实际并不比你新，可忽略。
- 本分支所有改动均在 `src\` 内，未改动加载器架构，可随时对照上游源码 diff。
