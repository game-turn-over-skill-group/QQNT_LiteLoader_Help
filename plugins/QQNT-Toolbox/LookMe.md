# LookMe — 相对官方 v0.10.12 的全部改动说明

> 本文档记录本目录（`QQNT-Toolbox`）相对**官方原版 v0.10.12**（`plugins/old/QQNT-Toolbox-v0.10.12.zip`）的所有改动。
> 版本从 **v0.10.12 递增到 v0.10.22**。改动核心集中于**本地贴纸表情包**功能，可视为对该功能的“史诗级加强”。

---

## 一、版本与范围

| 项目 | 官方 v0.10.12 | 本目录 |
| --- | --- | --- |
| 版本号 | 0.10.12 | **0.10.22**（`package.json` / `manifest.json`） |
| src 源码行数（约） | ~24k | ~37k（净增约 12k 行） |
| IPC 通道数 | 原版基础 | **净增 19 个**（全部贴纸类） |
| 贴纸面板 | ~1120 行（基础可用） | ~6200 行（完整增强） |

**文件级对比**（排除 `node_modules` / `native` 二进制 / `.git`，共 11 个文件有改动，无删除文件）：

- `package.json` — 版本号 0.10.12 → 0.10.22
- `manifest.json` — 版本号 0.10.12 → 0.10.22
- `src/local-sticker-panel.js` — 贴纸面板主逻辑（主要变更，+5000 行量级）
- `src/local-sticker-panel.css` — 贴纸面板样式（含批量选中等新增 UI）
- `src/local-sticker-manager.js` — 本地贴纸管理界面（管理面板大扩展）
- `src/local-sticker-manager.css` — 管理界面样式
- `src/local-stickers.js` — 贴纸扫描/排序/备注/跨分组移动等核心数据逻辑
- `src/main.js` — 主进程（新增贴纸 IPC、系统剪贴板 CF_HDROP、拖拽导出等）
- `src/preload.js` — 桥接（新增约 19 个贴纸相关方法）
- `src/ipc-channels.js` — IPC 通道定义（净增 19 个）
- `src/renderer.js` — 渲染配置（新增 `suggestionEnabled` / `viewerEnabled` 等配置项）
- `src/context-menu-order.js` — 微调（右键菜单项）

---

## 二、功能改动明细

### 1. 贴纸面板：性能与大数据量

- **惰性分批渲染**：每组最多 250 张一批，滚动到底自动加载下一批，千级贴纸分组也不卡。
- **缩略图三级缓存**：内存 Blob → 磁盘缩略图（`_thumbnails/` 子目录）→ 原图；失败用 `local:///` 兜底。
- **内存缓存自适应**：按物理内存动态计算（物理内存 GB × 600MB 预算 ÷ 单图字节均量），配合 LRU 淘汰，防止无限吃内存。
- **滚动位置记忆**：每个分组记住浏览位置，刷新 / 关闭重开原位恢复；“移至最前/拖拽排序/刷新”后同样保留滚动位置，长目录不再空白或跳顶。
- 面板根元素空指针防护、主题变量跟随系统深浅色。

### 2. 复制 / 粘贴：真正的“系统级复制”

- 复制输入框内贴纸不再报“文件不存在”：改走**主进程系统剪贴板**，模拟资源管理器 Ctrl+C 的文件行为。
- **单张 GIF 复制保持动画**（原版复制变成静态 PNG 的问题解决）；单张复制支持画布转 PNG 兜底。
- **多张批量复制**用 Windows 原生 `CF_HDROP`（`FileNameW`）一次写多个文件，QQ/资源管理器都能直接粘贴。
- 聊天记录区复制含图消息同样接管，不再“文件不存在”。
- 渲染进程 `navigator.clipboard` 在 QQ 环境不可用（`NotAllowedError`）的问题全部绕开。

### 3. 拖拽导出

- 输入框贴纸可**拖出到桌面/其他窗口**导出为真实文件（`webContents.startDrag({ files: [...] })`，单张也走数组）。
- 单图/多图（含全选批量）拖拽均精准对应；修复了混合场景（拖入消息图 + 贴纸并存）时拖错/丢贴纸的问题。

### 4. 混合场景：贴纸路径精确绑定

- 拖入输入框的消息图与本地贴纸混排时，路径解析严格按“元素自身 data-url/src（appimg:// 解码）优先于注入标记”，杜绝误把贴纸路径绑到消息图上导致的错位。
- 复制/拖拽的“选中态 widget class”主信号 + 选区裁剪兜底，单次复制第 N 张只复制那一张。

### 5. 右键“添加到贴纸”

- 聊天消息区 / 输入框图片右键菜单新增**“添加到贴纸”**（`+` 号图标，单行显示）。
- 弹窗列出分组（含分组首图缩略图）、可选**备注名**、可**新建分组**。
- **原图归一化**：Thumb 缓存路径自动转 Ori 原图，GIF 保持动画，不再添加缓存小图。
- **查重**：目标分组已有同名文件时阻止重复添加并提示“已存在”。
- 菜单注入带防死循环（60 层遍历上限/visited 跟踪）、250ms 冷却、幂等重注入、DOM 探针；ESC 严格层级（先子弹窗 → 面板 → 不冒泡 QQ 关窗）。

### 6. 独立 / 共享目录（多账号）

- 每个 QQ 账号可独立设置贴纸目录（文件制 `sticks/<uin>/local-sticker-dir.txt`，兼容旧 accountPaths）。
- 管理界面目录行显示：**独立/共享徽章 + QQ 号 + 打开/更改/刷新/切换共享**。
- 添加到已存在分组时使用该分组真实目录，避免在共享根新建同名分组。

### 7. 排序 / 跨分组移动 / 批量操作（新增）

- 拖拽贴纸调整顺序（跨行、自动滚动）；拖到**分组栏** = 跨分组移动；拖到输入框 = 快捷插入。
- 右键“移至最前 / 修改备注（同步写 sticker.json）/ 打开所在目录 / 移动到…（分组选择弹窗）/ 删除”。
- **批量选取（全新）**：
  - 右键菜单“批量选取”（位于“移动到…”上方）；顶部浮动操作条：已选 N / 全选 / 移动到…（N）/ 清除选择 / 退出。
  - 点击切换选中 + 高亮描边 + ✓ 角标；**SHIFT+点击范围选取**（锚点制，跟资源管理器一致）。
  - **批量拖拽**：整组排序 / 整组拖入其他分组，落点“双帧确认 + 死区”防抖动。
  - **批量置顶**（右键“移至最前（N）”）、**批量移动到…**：逐张移动、局部移出视图、保留滚动位置，ESC/切换分组自动退出。

### 8. 打字索引 / 候选栏

- 输入框打字时按**表情包名称 / 贴纸备注 / 文件名**弹出候选列表，点选或 Enter 直接插入（GIF 保留）。
- 匹配包含备注（sticker.json label），排序带前缀/全等加权。
- 新增开关“索引贴纸表情”（默认开）。

### 9. 双击查看器

- 双击输入框图片默认仍走 **QQ 自带播放器**（转发/翻译/提取文字/旋转/另存为/涂鸦）。
- 可选开关“图片查看器”（默认关，按需开启）：双击改用**自建全屏查看器**——**←/→ 切换**、滚轮切换、点击放大、Ctrl+滚轮/± 缩放（25%–800%）、R 旋转、0 还原、ESC/双击关闭，GIF 动画保留；查看器开启时屏蔽 QQ 全局快捷键。
- 注：经过深入探测，QQ 9.9.33 的原生查看器打开过程不经过插件可监听的调用通道，故“左右切换”采用自建查看器实现。

### 10. 调试日志

- `dlog` 统一级别：`[ERROR]` 落盘文件，`[INFO]`（成功/动作）仅进内存缓冲，默认不再刷文件；右键“未找到右键菜单容器”等良性提示降级为 info 且只提示一次。

### 11. 其他 / 保留

- 原版全部功能（文件发送修复、复读、防撤回、语音库、回复 @、消息转图等）保留未动；本次差异集中在贴纸链路与配套 IPC。
- 新增 19 个 IPC 通道：`readLocalStickerBlob / readLocalStickerThumbnail / copyLocalStickerImage / copyLocalStickerPng / exportLocalStickerFiles / delete|save LocalStickerThumbnail / moveLocalStickerToPack / renameLocalSticker / updateLocalStickerOrder / (Pack)Order / remove|clear LocalStickerRecent / addLocalStickerFromImage / getLocalStickerAccountInfo / create|set|clear LocalStickerAccountDirectory / chooseLocalStickerTool / getLocalStickerEnvironment / openLocalStickerFileDirectory / appendDebugLog`。
- 新增配置项：`localStickers.suggestionEnabled`（默认 true）、`localStickers.viewerEnabled`（默认 false）。

---

## 三、升级 / 兼容性说明

- 不改动 `node_modules` 依赖、`native` 二进制与既有配置文件结构；旧版数据（分组顺序、备注、最近使用）可直接沿用。
- 新增目录逻辑为“可选增强”：老用户不主动配置独立目录时，行为与官方一致（共享目录）。
- 日志：默认只写 `[ERROR]`；排查时把 `local-sticker-panel.js` 中 `_debugFileLogInfo` 改为 `true` 可恢复 info 落盘。

---

## 四、向上游提交（PR）建议步骤

1. 用本目录整体替换官方工作区（保留 `node_modules` 不提交，`.gitignore` 已有相关忽略）。
2. 提交信息建议：`feat: 本地贴纸史诗级增强（v0.10.22）`，正文引用本 `LookMe.md` 二、三节。
3. 分支：新建 `feat/local-sticker-enhance`，`push` 后在 GitHub 对 `MeiYongAI/QQNT-Toolbox` 发起 PR。
4. 若官方仓库没有本目录的 `git history`，建议直接 `git init` 后提交整个目录，或按官方提供的贡献流程（fork → PR）操作；是否保留独立 `LookMe.md` 由上游审阅决定。