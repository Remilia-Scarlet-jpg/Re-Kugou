## Highlights

- 工坊网页壁纸：Wallpaper Engine 网页类项目（`type: web`）也能进壁纸库，带 shim、属性 seed、焦点围栏与 Web Storage 持久化桥
- 播放队列更好用：上限可在设置页调整（默认 5000 首）、「加入队列」默认就是下一首、已在队列的歌会搬到下一首 / 队尾而不重复占位、队列页与各歌曲列表都能在**当前列表内检索**
- 新增自定义键位：设置页「键位」组可改播放 / 音量 / 切歌 8 个动作，支持组合键
- 键位可单独设为**全局热键**：每个动作独立勾选「全局」，REKG 失焦 / 最小化后在后台也能触发（默认全关，仅安装版可用）

## What's Changed

### 工坊网页壁纸（Wallpaper Engine web 类型）

- 发现层 `electron/we-discovery.js` 新增 `resolveWebMain()`（声明 `file` → `index.html` → `index.htm` → 唯一 `.html`），清单多回 `webCount`
- 新模块 `electron/we-web.js`：从 vendor UMD 提取 WE web shim、构建 `window.__weSeedProps` 属性 seed、帧级 / 元素级夺焦围栏、Web Storage 持久化桥、媒体 `crossorigin` 修正、按固定顺序注入入口 HTML
- `server.js`：`/api/we/files` 的 HTML 入口读盘注入后再返回；we files 加 `Access-Control-Allow-Origin: *` 与 OPTIONS 预检 204；新增 `POST /api/we/files/<token>/__we-storage`（四道上限 + 节流）；顶层文档导航加 sandbox CSP
- `web/js/wallpaper.js`：`web` 类型入列、角标、`applyScene` 分派与生命周期暂停 / 恢复，状态行显示网页数量；测试标记 `__APP_WP_WEB_COUNT`
- 测试 S57 八项（清单 / 画廊混排 / 入口注入 + CORS / sandbox iframe / 生命周期 / storage 落盘回种 / 清除回收）

### 播放队列

- 队列上限可设置：新模块 `web/js/queue-limit.js`，落盘 `vmp.queuelimit.v1`，默认 **5000**（原 500），钳制 1–100000；设置页新增「播放队列」组（输入 + 保存 + 恢复默认）
- `player.addToQueue(song, { next })` 默认 **next = true**：插到当前播放曲之后（下一首）；`next: false` 才追加队尾。入队钮默认设为下一首，`Shift + 点击` 追加队尾
- 已在队列里的歌再点入队钮：默认把**原位置搬到下一首**，`Shift` 搬到队尾；不新增副本、不报「已在队列里」（`player.moveInQueue(i, 'next')` 新增 `next` 分支）
- 队列页顶部新增搜索框：只在当前播放队列里过滤显示（歌名 / 歌手，多词 AND、小写包含），不改队列本身；匹配行保留原队列下标，搜索中禁用拖拽，清空恢复

### 列表内检索

- 歌单曲目、专辑曲目、每日推荐、歌曲搜索结果页顶部都加了检索框：只过滤**当前列表**，不触发全站搜索、不改播放队列
- 输入只重绘列表区不丢焦点；切换列表 / 卡片视图时检索词保留；匹配行 `data-i` 保留原下标，点击播放 / 加入队列命中正确歌曲
- 无匹配显示空态「当前列表里没有匹配的歌曲」，清空按钮一键恢复

### 自定义键位

- 新模块 `web/js/keybindings.js`：8 个动作（播放 / 上一首 / 下一首 / 快进 / 快退 / 音量+ / 音量- / 静音），默认键与原行为一致
- 支持组合键，按 `event.code` 物理键位记录；冲突检测、保留键拒绝（Esc / Tab / Ctrl+B / Ctrl+W 等）、输入框内不触发
- 设置页「键位」组：点按键进入录制，Esc 取消、Backspace 清除，恢复默认一键还原；持久化 `vmp.keybinds.v1`（只存与默认不同的项）
- 测试 S56 十七项

### 键位全局热键

- 键位每行新增「全局」复选框（默认全部关闭）：REKG 失焦 / 最小化时由 Electron 主进程用 `globalShortcut` 注册，后台也能播放 / 切歌 / 调音量；聚焦时 `unregisterAll()`，前台仍由页面 keydown 处理（输入框守卫有效，不双触发）
- 单键允许设为全局但会弹警告（如 `M` 会抢占其它程序的该按键）；未绑定或无法转 accelerator 的键位开关置灰；浏览器版没有 Electron 桥，全局开关置灰并提示仅安装版可用
- `vmp.keybinds.v1` 新增 `_global` 字段（只记 true 项，旧格式完全兼容）；清空键位自动关全局，恢复默认一并复位；注册失败（被占用）在设置页提示占用动作名
- `electron/main.js` 新增 `keys:set-global` IPC 与 `keys:global-fired` 回传，`before-quit` 释放全部全局热键；`electron/preload.js` 新增 `setGlobalKeys` / `onGlobalKey` / `onGlobalStatus`
- 测试 S59 十六项

### 测试

- 新增 S56 键位十七项、S57 工坊网页壁纸八项、S58 列表内检索六项；S47 增补入队搬运 + 队列搜索
- 新增 S59 键位全局热键十六项（Node 逻辑用例 17/17 通过；Chrome / Electron 真机回归待手工复跑）
- 回归脚本当前共 505 项
- 版本号 **1.2.6**（本轮为覆盖更新）

**Full Changelog**: https://github.com/Remilia-Scarlet-jpg/Re-Kugou/compare/v1.2.5...v1.2.6
