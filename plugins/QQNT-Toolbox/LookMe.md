# LookMe — 相对官方 v0.10.12 的全部改动说明

> 本文档记录本目录（`QQNT-Toolbox`）相对**官方原版 v0.10.12**（`plugins/old/QQNT-Toolbox-v0.10.12.zip`）的所有改动。
> 版本从 **v0.10.12 递增到 v0.10.28**。改动核心集中于**本地贴纸表情包**功能，可视为对该功能的“史诗级加强”。
>
> **v0.10.22 → v0.10.27 的增量见「第二部分」，重点：贴纸全键盘/鼠标操作体系（视野热键、批量热键、分组拖拽排序）、模块化拆分（`local-sticker/` 10 个模块）+ 18 项 BUG 修复。**
> **v0.10.27 → v0.10.28 的增量见「第三部分」，重点：设置面板重复渲染（“上下两个插件”）修复。**

---

## 第一部分：v0.10.12 → v0.10.22（基础增强，历史存档）

### 一、版本与范围

| 项目 | 官方 v0.10.12 | v0.10.22 |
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

### 二、功能改动明细（v0.10.12 → v0.10.22）

#### 1. 贴纸面板：性能与大数据量

- **惰性分批渲染**：每组最多 250 张一批，滚动到底自动加载下一批，千级贴纸分组也不卡。
- **缩略图三级缓存**：内存 Blob → 磁盘缩略图（`_thumbnails/` 子目录）→ 原图；失败用 `local:///` 兜底。
- **内存缓存自适应**：按物理内存动态计算（物理内存 GB × 600MB 预算 ÷ 单图字节均量），配合 LRU 淘汰，防止无限吃内存。
- **滚动位置记忆**：每个分组记住浏览位置，刷新 / 关闭重开原位恢复；“移至最前/拖拽排序/刷新”后同样保留滚动位置，长目录不再空白或跳顶。
- 面板根元素空指针防护、主题变量跟随系统深浅色。

#### 2. 复制 / 粘贴：真正的“系统级复制”

- 复制输入框内贴纸不再报“文件不存在”：改走**主进程系统剪贴板**，模拟资源管理器 Ctrl+C 的文件行为。
- **单张 GIF 复制保持动画**（原版复制变成静态 PNG 的问题解决）；单张复制支持画布转 PNG 兜底。
- **多张批量复制**用 Windows 原生 `CF_HDROP`（`FileNameW`）一次写多个文件，QQ/资源管理器都能直接粘贴。
- 聊天记录区复制含图消息同样接管，不再“文件不存在”。
- 渲染进程 `navigator.clipboard` 在 QQ 环境不可用（`NotAllowedError`）的问题全部绕开。

#### 3. 拖拽导出

- 输入框贴纸可**拖出到桌面/其他窗口**导出为真实文件（`webContents.startDrag({ files: [...] })`，单张也走数组）。
- 单图/多图（含全选批量）拖拽均精准对应；修复了混合场景（拖入消息图 + 贴纸并存）时拖错/丢贴纸的问题。

#### 4. 混合场景：贴纸路径精确绑定

- 拖入输入框的消息图与本地贴纸混排时，路径解析严格按“元素自身 data-url/src（appimg:// 解码）优先于注入标记”，杜绝误把贴纸路径绑到消息图上导致的错位。
- 复制/拖拽的“选中态 widget class”主信号 + 选区裁剪兜底，单次复制第 N 张只复制那一张。

#### 5. 右键“添加到贴纸”

- 聊天消息区 / 输入框图片右键菜单新增**“添加到贴纸”**（`+` 号图标，单行显示）。
- 弹窗列出分组（含分组首图缩略图）、可选**备注名**、可**新建分组**。
- **原图归一化**：Thumb 缓存路径自动转 Ori 原图，GIF 保持动画，不再添加缓存小图。
- **查重**：目标分组已有同名文件时阻止重复添加并提示“已存在”。
- 菜单注入带防死循环（60 层遍历上限/visited 跟踪）、250ms 冷却、幂等重注入、DOM 探针；ESC 严格层级（先子弹窗 → 面板 → 不冒泡 QQ 关窗）。

#### 6. 独立 / 共享目录（多账号）

- 每个 QQ 账号可独立设置贴纸目录（文件制 `sticks/<uin>/local-sticker-dir.txt`，兼容旧 accountPaths）。
- 管理界面目录行显示：**独立/共享徽章 + QQ 号 + 打开/更改/刷新/切换共享**。
- 添加到已存在分组时使用该分组真实目录，避免在共享根新建同名分组。

#### 7. 排序 / 跨分组移动 / 批量操作（新增）

- 拖拽贴纸调整顺序（跨行、自动滚动）；拖到**分组栏** = 跨分组移动；拖到输入框 = 快捷插入。
- 右键“移至最前 / 修改备注（同步写 sticker.json）/ 打开所在目录 / 移动到…（分组选择弹窗）/ 删除”。
- **批量选取（全新）**：
  - 右键菜单“批量选取”（位于“移动到…”上方）；顶部浮动操作条：已选 N / 全选 / 移动到…（N）/ 清除选择 / 退出。
  - 点击切换选中 + 高亮描边 + ✓ 角标；**SHIFT+点击范围选取**（锚点制，跟资源管理器一致）。
  - **批量拖拽**：整组排序 / 整组拖入其他分组，落点“双帧确认 + 死区”防抖动。
  - **批量置顶**（右键“移至最前（N）”）、**批量移动到…**：逐张移动、局部移出视图、保留滚动位置，ESC/切换分组自动退出。

#### 8. 打字索引 / 候选栏

- 输入框打字时按**表情包名称 / 贴纸备注 / 文件名**弹出候选列表，点选或 Enter 直接插入（GIF 保留）。
- 匹配包含备注（sticker.json label），排序带前缀/全等加权。
- 新增开关“索引贴纸表情”（默认开）。

#### 9. 双击查看器

- 双击输入框图片默认仍走 **QQ 自带播放器**（转发/翻译/提取文字/旋转/另存为/涂鸦）。
- 可选开关“图片查看器”（默认关，按需开启）：双击改用**自建全屏查看器**——**←/→ 切换**、滚轮切换、点击放大、Ctrl+滚轮/± 缩放（25%–800%）、R 旋转、0 还原、ESC/双击关闭，GIF 动画保留；查看器开启时屏蔽 QQ 全局快捷键。
- 注：经过深入探测，QQ 9.9.33 的原生查看器打开过程不经过插件可监听的调用通道，故“左右切换”采用自建查看器实现。

#### 10. 调试日志

- `dlog` 统一级别：`[ERROR]` 落盘文件，`[INFO]`（成功/动作）仅进内存缓冲，默认不再刷文件；右键“未找到右键菜单容器”等良性提示降级为 info 且只提示一次。

#### 11. 其他 / 保留

- 原版全部功能（文件发送修复、复读、防撤回、语音库、回复 @、消息转图等）保留未动；本次差异集中在贴纸链路与配套 IPC。
- 新增 19 个 IPC 通道：`readLocalStickerBlob / readLocalStickerThumbnail / copyLocalStickerImage / copyLocalStickerPng / exportLocalStickerFiles / delete|save LocalStickerThumbnail / moveLocalStickerToPack / renameLocalSticker / updateLocalStickerOrder / (Pack)Order / remove|clear LocalStickerRecent / addLocalStickerFromImage / getLocalStickerAccountInfo / create|set|clear LocalStickerAccountDirectory / chooseLocalStickerTool / getLocalStickerEnvironment / openLocalStickerFileDirectory / appendDebugLog`。
- 新增配置项：`localStickers.suggestionEnabled`（默认 true）、`localStickers.viewerEnabled`（默认 false）。

---

## 第二部分：v0.10.22 → v0.10.27（贴纸操作体系 + 模块化拆分 + BUG 修复）

### 一、版本与范围

| 项目 | v0.10.22 | v0.10.27 |
| --- | --- | --- |
| 版本号 | 0.10.22 | **0.10.27** |
| 贴纸面板 | 5936 行（单文件） | 6317 行 + **`local-sticker/` 10 个模块文件** |
| 文件级改动 | — | `local-sticker-panel.js` / `main.js` / `local-stickers.js` / `preload.js` / `ipc-channels.js` / `renderer.js` / `local-sticker-manager.js(.css)` / `voice-file-sender.js` |

### 二、核心变化：本地贴纸代码模块化拆分

**拆分原则：一切以不出 BUG 为前提。** 低风险纯函数/独立子系统先抽，高风险（渲染/拖拽/批量/右键注入/复制/联想/生命周期）保留在主文件不动。

`local-sticker/` 子目录模块一览（每个模块职责见文件头注释）：

| 模块 | 行数 | 职责 |
| --- | --- | --- |
| `config.js` | 87 | 贴纸面板配置常量与归一化（`PANEL_ID`/`STYLE_ID`/入口选择器等） |
| `bridge.js` | 11 | 桥接口获取（`window.qqnt_toolbox`，IPC 转发统一入口） |
| `dlog.js` | 99 | 调试日志（console + 内存缓冲 + 文件），支持开关与级别（info/error） |
| `path-utils.js` | 115 | 路径/URL 工具：`localStickerFileUrl` / 视频判断 / 缩略图路径 / **Thumb→Ori 归一** / **data URL↔磁盘路径反查缓存** / img 元素路径反查 |
| `image-cache.js` | 395 | 图片内存缓存 + 缩略图生成/持久化 + `initPreviewSrc` 预览 src 填充（IPC 缩略图→blob→超时降级） |
| `svg-icons.js` | 59 | SVG 图标工厂（面板按钮图标） |
| `composer-utils.js` | 757 | 编辑器交互工具（查找 / 粘贴 / 拖拽 / schema 注入 / DOM 兜底 / 预览构建） |
| `image-source.js` | 132 | 图片源解析：任意 src 字符串 / DOM 元素 → 磁盘路径与远程 URL（`extractImageSourceFromElement` 等） |
| `tooltip.js` | 64 | 浮动诊断 Tooltip（body 级，不受容器裁剪，贴纸加载失败 hover 诊断） |
| `lightbox.js` | 218 | 全屏贴纸查看器（双击输入框贴纸；←/→ 切换、缩放、旋转、ESC 关闭；右键菜单回调注入） |

> `local-sticker-panel.js` 顶部注释保留完整模块清单，renderer.js 也注明“本地贴纸是一个模块图”。

### 三、新增功能（v0.10.22 → v0.10.27）

#### 1. 热键与键盘导航（全新）

**贴纸内容区视野热键**（进入分组后直接可用，懒加载无缝衔接）：
- ↑ / ↓ — 逐行滚动贴纸网格（步长≈一行，按住连续滚）
- PgUp / PgDn — 翻页（一屏，留 12% 重叠连贯阅读）
- Home / End — 置顶 / 置底（快速跳转优先渲染视口，不白板）

**分组栏键盘导航**：
- ← / → — 移动高亮预选（不切换内容，不触发加载，不卡顿）
- Enter — 真正切换进入高亮分组
- 打开面板后**无需点击**，直接按 ←/→ 即可激活分组预选（自动聚焦当前分组按钮）
- 高亮与当前分组分离：`highlightedPackKey`（预选条下划线）vs `activePackKey`（选中框背景高亮），互不干扰

**分组栏滚轮**：横向滚动视野 / 切换高亮选择（与方向键行为一致）

**点击相同分组不再强制刷新**：重复点击同一分组跳过渲染，不卡顿

#### 2. 批量选择热键（增强已有）

- **Ctrl / Shift + 左击贴纸 → 一键进入批量选择模式**并选中该贴纸（无需一直按住修饰键）
- 进入批量后：左击=单选切换，**Shift+左击=范围选取**（锚点制，第一个选中即锚点，可连续范围选）
- 批量模式中右键「移动到」自动使用已选路径（显示批量数量），不再只移动 1 张
- 移动到后成功/失败数量提示（x/y 成功，z 张失败）

#### 3. 分组拖拽与排序（全新）

- **分组拖拽排序**：跟手 ghost 视觉（半透明克隆跟随指针）、边缘自动滚动（rAF，指针距边缘 <40px 自动滚）、连续多格拖拽（pointer capture 移到 list 容器，稳定不中断）
- 分组右键菜单：🢢最左 / 左移🢦 / 右移🢧 / 最右🢣（排序，移动后视野不丢失）
- 贴纸右键菜单新增「放到最后」（批量模式下显示数量）

#### 4. 分组重命名与文件夹同步

- **双击分组标题栏** → 弹出重命名对话框，确认后同步修改真实文件夹名称（`fs.rename`）+ 更新 `sticker.json` 的 `label` 字段
- 右击分组标题 → 显示「重命名分组」选项（替换掉原来的「清理内存缓存」）
- 重命名弹窗标题区分：贴纸备注 →「修改贴纸备注」；分组重命名 →「修改分组名称(文件夹名称)」，提示"文件夹与分组名将同步更名"
- 改名失败显示中文错误提示（如"目标名称已存在，请换一个名称"），红色提示条 5 秒后消失
- 缩略图写入前校验原文件存在，改名后自动清理残留的旧缩略图目录

#### 5. 索引弹窗增强

- 一行显示 10 个候选（原 8 个）
- **鼠标滚轮翻页**：一次滚动翻一屏（约 10 个表情宽度），页码指示（x/10）
- **悬停显示原图**：GIF 动图会动，移出后恢复缩略图（不浪费内存）
- 最多 **100 条**结果分页（每页 10 个，翻 10 次最多，内存有界）
- 索引触发补全：粘贴（paste 事件）、删除（Backspace/Delete keyup）、英文输入（单字符键 keyup）都实时更新索引，不再漏触发
- 匹配范围扩大到表情包（分组）名称，不再只匹配贴纸备注/文件名

#### 6. 交互体验提升

- **备注修改局部快速生效**：修改成功后 hover 立即显示新备注（`updateStickerLabelInView` 局部更新 DOM），打字索引立即命中（`rebuildStickerKeywordIndex`），不整组重渲染
- **备注弹窗 ESC 优先级**：先关备注弹窗，不再误关整个贴纸面板
- **图片查看器点击外部快速关闭**：左击图片区域外空白/滚动条直接关闭，不只靠 ESC
- 查看器提示文字「Ctrl+滚轮缩放」→「滚轮缩放」（与行为一致）
- 分组栏滚轮横向滚动视野（与方向键行为一致，切换高亮选择）

#### 7. 原有增强功能（保留）

1. **分组重命名**（管理界面/右键）：改文件夹名 + 同步 `sticker.json` label（新通道 `rename-local-sticker-pack`，含重名检测/特殊字符校验/缩略图残留清理）
2. **删除进回收站**：优先走 Electron `shell.trashItem`（Windows 回收站，可恢复），失败才回退永久删除；分组删除整文件夹进回收站（保留缩略图缓存）
3. **消息图片批量选图开关**：管理界面新增「折叠消息图片批量选中」开关（`msgBatchSelectEnabled`，默认开）
4. **图片另存为**：贴纸查看器右键菜单新增「另存为」——主进程 `dialog.showSaveDialog` + 拷贝原文件（新通道 `save-sticker-image-as`）
5. **原图自动补全链路（已全局禁用，代码保留）**：`ensure-image-original` / `check-image-originals-exist` / `watch-image-dir` + `get-net-capture`。管理界面保留「自动下载原图」开关但置灰禁用（QQ 不提供原图下载地址，实测不可行）
6. **复制/拖拽上限放宽**：`CHANNEL_COPY_LOCAL_STICKER_IMAGE` 单次上限 64 → **500**
7. **复制/拖拽路径兜底增强**：`resolveExistingImageFiles` 强制 Ori 原图优先（去 `_0` 数字后缀、Thumb→Ori 目录替换），Ori 不存在才退回 Thumb
8. **调试日志设置项**：设置面板「本地贴纸 → 调试日志」开关 + 级别选择（info / error），运行时实时生效无需重启
9. **面板拖拽动画优化**：拖拽排序中禁用过渡动画（`data-dragging` 时 `transition: none`），分组栏增加预览态下划线

### 四、解决的 BUG（v0.10.22 → v0.10.27）

| # | BUG | 修复 |
| --- | --- | --- |
| 1 | **大分组（2900 张）中间部分图片变问号** | `initPreviewSrc` 超时 5s → **15s**，降级 `local://` 后**继续轮询 blob 缓存**，就绪后自动切回并清除问号/诊断标记（总上限 30s）；问号不再是永久状态 |
| 2 | **复制 200 张只成功 64 张** | 主进程 `slice(0, 64)` → `slice(0, 500)` |
| 3 | **删除贴纸/分组直接永久删除（不可恢复）** | 改走回收站（`shell.trashItem`），失败才永久删 |
| 4 | **End 键跳转后视口空白不渲染** | `onBatchScroll` 分支顺序修正：`scrollBottom > renderedH` 优先走 `renderToViewport()`（最多 12 批 = 3000 张），再走 `appendBatch()` |
| 5 | **打开面板后左右键无法切换分组预览** | `open()` 复用 DOM 分支补 `focusPackButton(activePackKey)`（rAF）；`handleKeyDown` 面板打开时左右键无条件响应（弹窗层输入聚焦时除外） |
| 6 | **消息批量复制/拖拽前原图缺失（聊天记录/折叠消息只有缩略图）** | `ensureBatchOriginalFiles`：复制/拖拽前批量确认原图存在，缺失时尝试补齐（因 QQ 无下载通道，最终以“手动双击查看缓存原图”为兜底方案，逻辑保留） |
| 7 | **批量模式高亮丢失（QQ 重渲染替换 img 节点）** | MutationObserver 保活：DOM 变化后按路径重新收集图片引用并重涂选中高亮 |
| 8 | **分组拖拽只能交换一格（不能连续拖多格）** | pointer capture 从按钮移到 `list` 容器（`list.setPointerCapture`），`insertBefore` 不再释放 capture，事件流不中断 |
| 9 | **拖拽后遗症：点击分组变拖拽（左击进不去分组）** | `startPackDrag` 的 ghost 和 capture 延迟到真正移动（越过 5px 阈值）才激活；`endPackDrag` 只在拖动时 `preventDefault`，普通点击不抑制 `click` 事件 |
| 10 | **分组栏滚轮/方向键切换后，选中框不跟随到当前分组** | 分离 `highlightedPackKey`（预选条下划线）与 `activePackKey`（当前分组背景高亮），`updatePackBarHighlight()` 同时更新两者；`navigatePackHighlight()` 末尾加 `focusPackButton()` 使 focus outline 跟随 |
| 11 | **英文输入实时索引不更新** | 扩展 `handleComposerKeyup` 兜底范围：单字符键（字母/数字）松键时也触发索引；中文输入法由 `compositionend` → `input` 事件处理，互不干扰 |
| 12 | **索引弹窗滚轮不翻页（只移动高亮，几乎不动）** | 改为一次滚动翻一页（`popup.clientWidth`，约 10 个表情宽度），滚轮向上/向下翻一屏 |
| 13 | **改名失败无提示 + 旧文件夹残留致第二次改名失败** | 失败提示显示中文 detail（如"目标名称已存在"）5 秒红色提示条；改名后 `fs.rm(旧路径, {recursive, force})` 清理已残留的旧目录；缩略图保存前校验原文件仍存在 |
| 14 | **移动到后无成功/失败数量提示** | 批量移动（≥2 张）全部成功显示「已移动到目标分组（x/y 成功）」；有失败显示「移动完成（x/y 成功），z 张失败」|
| 15 | **选中 1 张复制全部（选区误判）** | 改用 `range.intersectsNode()` 逐个精准判断哪些贴纸被选区覆盖，只收相交的；补全条件收紧为 总数 ≥ 3 且命中数 ≥ 总数-1 |
| 16 | **混合场景（贴纸 + 拖入消息图）复制只复制一方** | 路径解析统一后，两种来源都能被正确识别；`findCopiedLocalStickerPaths` 用「选中态 widget class」主信号 + 选区裁剪兜底 |
| 17 | **备注弹窗 ESC 误关整个面板** | `handleKeyDown` 的 ESC 检测先找 `.qls-dialog-layer`（备注/移动/添加弹窗）并关闭它，不再先关整个本地贴纸窗口 |
| 18 | **图片查看器只靠 ESC 关闭，点击空白无效** | 检测点击坐标是否落在图片的 `getBoundingClientRect` 内：图片内→`stopPropagation`（保留缩放切换）；图片外空白→直接 `close()` |

### 五、升级 / 兼容性说明

- 不改动 `node_modules` 依赖、`native` 二进制与既有配置文件结构；旧版数据（分组顺序、备注、最近使用）可直接沿用。
- 模块化拆分是**纯搬移 + 原样引用**：新模块只被渲染端 `local-sticker-panel.js` 引用，无主进程误用 DOM 全局；CSS 仍由 `local-sticker-panel.css` 全局注入，类名未变。
- 删除进回收站为“可选增强”：`shell.trashItem` 不可用（如独立测试环境）时自动回退永久删除，行为与旧版一致。
- 日志：默认只写 `[ERROR]`；设置面板「调试日志 → info」可恢复全部动作记录（无需重启）。

---

## 第三部分：v0.10.27 → v0.10.28（设置面板重复渲染修复）

### 一、版本与范围

| 项目 | v0.10.27 | v0.10.28 |
| --- | --- | --- |
| 版本号 | 0.10.27 | **0.10.28**（`package.json` / `manifest.json`） |
| 文件级改动 | — | `renderer.js`（设置面板创建逻辑） |

> 本次为**纯 BUG 修复**，不新增功能、不改变配置结构，旧数据与旧配置完全兼容。

### 二、解决的 BUG

| # | BUG | 修复 |
| --- | --- | --- |
| 1 | **设置面板出现“上下两个完全相同的插件/面板”**（标题、总体描述、功能项各出现两份，疑似“插件加载了 2 个”） | LiteLoader 会**重复触发** `onSettingWindowCreated`（立即触发一次 + 600ms 后重试一次，官方防遗漏设计）。原 `initSettingWindow` 清理旧面板仅用 `document.getElementById(SETTINGS_ID)`，而 LiteLoader 传入的 `view` 容器在用户点击导航项之前**尚未挂载进 document**，`getElementById` 找不到已在 view 内创建的面板 → 第二次 `createPanel({ settings, mount: view })` 在**同一个 view 里又 append 了一份完整面板**，叠出“上下各一个”。修复：`createPanel` 在 document 级找不到时，再在 `mount` 容器内查找并**复用**已存在的面板（`mount.querySelector`），确保同一容器始终只有一份面板 |
| 2 | **面板分组展开/折叠状态不记忆（每次打开都是折叠）** | 同根因：两份面板叠加时状态写入互相覆盖。面板重复渲染修复后自然恢复 |
| 3 | **悬浮窗热键“无反应”（疑）** | 排查确认非代码缺陷：悬浮窗快捷键是**键盘右侧的 Ctrl**，此前误按“左 Ctrl + 鼠标右键”。本轮在热键监听与开关点击处补充了诊断日志（`hotkey.fired` / `hotkey.skipped` / `switch.clicked`，仅 `debug.enabled` 开启时记录），便于日后排查 |

### 三、兼容性说明

- 不改动 `node_modules` 依赖、`native` 二进制与既有配置文件结构；旧版数据直接沿用。
- 修复集中在 `renderer.js` 的 `createPanel`，不影响贴纸、消息、防撤回等既有功能。
- 诊断日志仅追加，不影响运行时行为；默认 `debug.enabled` 关闭时零开销。

---

## 第四部分：向上游提交（PR）建议步骤

1. 用本目录整体替换官方工作区（保留 `node_modules` 不提交，`.gitignore` 已有相关忽略）。
2. 提交信息建议：`feat: 贴纸操作体系 + 模块化 + BUG 修复（v0.10.28）`，正文引用本 `LookMe.md` 一、二、三部分。
3. 分支：新建 `feat/local-sticker-enhance`，`push` 后在 GitHub 对 `MeiYongAI/QQNT-Toolbox` 发起 PR。
4. 若官方仓库没有本目录的 `git history`，建议直接 `git init` 后提交整个目录，或按官方提供的贡献流程（fork → PR）操作；是否保留独立 `LookMe.md` 由上游审阅决定。
