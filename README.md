# RE:KG

> **零依赖原生 ES 模块音乐播放器** —— 把音乐变成看得见的东西。
> 3D 粒子视觉 / 三平台曲库 / 双语歌词 + AI 翻译 / 桌面歌词 —— 双击即用，无需构建。

`v1.2.6` · Node.js ≥ 18 · Windows 桌面（Electron 可选）· MIT License

![RE:KG 主界面](docs/media/00-hero.jpg)

---

## 演示视频

[![RE:KG 操作演示](docs/media/00-hero.jpg)](docs/media/demo.mp4)

> **84 秒完整操作演示**：播放 → 推荐页 → 视觉控制台拖滑杆 → 队列 → 设置 → 歌词抽屉 → 全屏歌词 → 搜索 → 切歌 → 纯净模式。
> 1000×666 · 30fps · 5.2MB，文件在 [`docs/media/demo.mp4`](docs/media/demo.mp4)。
>
> GitHub 的 Markdown 不直接渲染仓库内的 `mp4`，点上方封面即跳转到视频文件；也可以下载后用本地播放器打开。

---

## 简介

RE:KG 是一个**没有构建步骤**的网页音乐播放器。整个前端由原生 ES 模块 + 一个零依赖的 Node 静态服务组成，双击 `start.bat` 就在浏览器里跑起来；同时提供 Electron 安装版，把同一套页面装进无边框窗口，并解锁浏览器做不到的系统级桌面歌词浮窗。

音乐数据来自**三个本地代理的官方接口服务**：酷狗音乐（源码版 KuGouMusicApi，概念版模式）、网易云音乐（NeteaseCloudMusicApi 备份仓库）与 QQ 音乐（QQMusicApi）。前端不做任何破解，只是把「播放地址解析 + 元数据」这两件事接到能跑的本地服务上。

视觉是项目的另一半：中央的 3D 音乐球体随频段形变，可以垫本地图片 / 视频 / Wallpaper Engine 场景壁纸，界面全部是悬浮其上的 Mac Dock 风格高透光玻璃。

> ⚠️ **本项目仅供学习交流，请尊重版权、勿用于商业用途。** 音频与元数据版权归各平台及原作者所有。

---

## 功能特性

### 一、三平台曲库

| 能力 | 酷狗音乐 | 网易云音乐 | QQ 音乐 |
|---|---|---|---|
| 搜索 | ✅ 歌名优先检索 + 客户端相关性重排 | ✅ 按 id 批量补封面/专辑/时长 | ✅ 歌名检索，带 `strMediaMid` |
| 扫码登录 | ✅ 二维码 PNG | ✅ `/login/qr` 三态 | ✅ 自建 ptqrlogin 链路（上游无登录接口） |
| VIP 音源 | ✅ 登录后 320k 明文 mp3 | ⚠️ VIP 曲匿名仅 45s 试听，需登录 | ⚠️ 付费曲匿名**连试听都没有**，按 `payplay` 预判 |
| 歌词 | ✅ LRC + 官方双语 | ✅ `lrc` + `tlyric` 合并 | ⚠️ `trans` 字段恒空，外文歌走 AI 翻译 |
| 歌单导入 | ✅ 分享链接全量翻页（单页 300 首） | ✅ `trackIds` 全量（实测 11000 首 ≈ 13s） | ✅ `/songlist` 一次回全量，不翻页 |

- **智能跨平台搜索**：主平台取最高相关分，低于「分词全覆盖」档就依次换其余平台补齐（按「已登录优先 + 登录时间倒序」逐个尝试并提前收手）；结果带平台角标，同名同歌手去重时主平台优先。主平台可手动指定，默认按「最近登录」推断。
- **每日推荐**：`/recommend/songs` 每天 30 首，登录后自动个性化为个人口味。
- **55 个官方榜单**、专辑、主题歌单浏览，点卡片即播。
- **收藏他人歌单**：搜索结果卡片右上角 ☆ 一键收藏进自己的酷狗账号。

<p align="center">
  <img src="docs/media/01-recommend.jpg" width="49%" alt="每日推荐">
  <img src="docs/media/05-search.jpg" width="49%" alt="跨平台搜索">
</p>

### 二、视觉引擎

- **3D 粒子星场**（three.js r158 UMD，本地 vendored，零 CDN）：音乐球体 + 双倾斜光环 + 远星场 + 相机环绕视差，总粒子约 4900。
  - 低频 → 球体膨胀、两极拉伸；高频 → 赤道波纹、光环散大；节拍 → 冲击波环 + 镜头脉冲。
  - 待机薄荷青/青蓝，能量上升过渡到香槟金；静音 3 秒回待机呼吸。
- **电影运镜**：节拍 kick + 闲时漂移 + FOV 推镜（快攻慢放、方向随机），幅度与开关可调。
- **2D 回退引擎**：WebGL 不可用时自动降级为蓝紫星系盘 + 星屑迸发，不黑屏。
- **性能自适应**：帧率低于 45 自动降像素比与远星数（只降不升），运镜冲击同步降载。
- **壁纸层**：本地图片（自动压 WebP）、视频（≤1000MB，可调音量）、**Wallpaper Engine 工坊场景 / 视频 / 网页**（iframe 内实时渲染，网页类走独立存储桥与焦点围栏，最小化自动暂停，切走即回收上下文）。
- **视觉 DIY 控制台**：21 项参数即时生效 + 4 个命名预设槽，全部持久化；分组标题可折叠。

<p align="center">
  <img src="docs/media/02-visual.jpg" width="49%" alt="视觉 DIY 控制台">
  <img src="docs/media/09-pure.jpg" width="49%" alt="纯净模式">
</p>

### 三、歌词系统

- **逐行高亮跟随**，点击任意行跳转；抽屉 / 全屏 / 桌面歌词三处同源。
- **双语歌词**：外文歌的译文以浅一号字挂在原句下方（按语言类别 + 时间间隔配对，不占额外时间轴）。
- **AI 歌词翻译**：整首交给大模型，先通读全篇把握主题情绪再逐行翻译，比逐句机翻贴上下文；按曲目 hash 缓存最多 40 首，中文歌不触发（不浪费额度）。密钥只存在本地服务，页面只能拿到掩码。
- **桌面歌词小窗**：无背景纯文字浮在桌面上（深色描边保证任何壁纸可读），只显示当前句 / 译文 / 下一句；可拖动、可缩放、位置记忆；安装版支持**鼠标穿透锁定**（歌词本体永远穿透，只有右上角按钮区可点）。
- **颜色与字号可调**：歌词色 / 译文色 / 译文大小（12–28px），并且可选择只作用于抽屉 / 全屏 / 桌词，或三处同步 —— 关掉即完全复原。

<p align="center">
  <img src="docs/media/06-lyrics.jpg" width="49%" alt="歌词抽屉">
  <img src="docs/media/07-fullscreen.jpg" width="49%" alt="全屏歌词">
</p>

<p align="center">
  <img src="docs/media/08-desktop-lyrics.jpg" width="100%" alt="桌面歌词浮窗（系统级置顶，无背景）">
</p>

### 四、播放与歌单

- **三种播放模式**：顺序循环 / 单曲循环 / 随机播放，单色描边 SVG 图标，状态持久化。
- **自定义队列**：拖拽排序（轻点仍是播放）、逐行置顶 / 置底 / 移除，当前曲高亮跟随；「加入队列」默认**设为下一首**（插到当前曲之后），`Shift + 点击` 追加队尾；已在队列里的歌再点会把**原位置**搬到下一首 / 队尾，不重复占位。队列上限可到设置页调整（默认 5000 首）。
- **列表内检索**：歌单曲目、专辑曲目、每日推荐、歌曲搜索结果与队列页顶部都有检索框——只过滤**当前这个列表**（空格分词匹配歌名 / 歌手），不触发全站搜索、不动播放队列。
- **列表 / 卡片双视图**：推荐页、歌曲列表、搜索页、队列都可切换展示形式，**各自记各自的偏好**（`vmp.viewmode.v1`）。
- **我的歌单**：粘贴分享链接 / 歌单号即可导入，酷狗、网易云、QQ 音乐三种链接都认；支持重命名、移除。
- **歌曲加入歌单**：歌曲行「＋」弹层分两区——上半「本地歌单」（浏览器内，离线可播），下半「对应平台账号歌单」。**必须登录**，且**只写自己创建的歌单**（他人分享/收藏的歌单只读）；**不跨平台**，酷狗的歌只进酷狗歌单，网易云、QQ 同理。
- **自定义键位**：设置页「键位」组可给播放 / 音量 / 切歌 8 个动作改键，支持组合键（按物理键位记录），有冲突检测、保留键保护与一键恢复默认。
- **本地音频**：播放本地文件（mp3/flac/wav/m4a/aac/ogg/ape），解析内嵌 ID3 标签，存入 IndexedDB，刷新后队列自动恢复。
- **新建本地歌单**：多选文件生成纯本地歌单卡，零网络请求。
- **音量记忆**：滑杆 / 静音钮 / 键盘三路联动，关掉再开仍是上次的值。
- **纯净模式**：一键收起全部界面，只剩壁纸与粒子；右下角淡出的「显示界面」或 Esc 恢复。

<p align="center">
  <img src="docs/media/03-queue.jpg" width="49%" alt="播放队列">
  <img src="docs/media/04-settings.jpg" width="49%" alt="设置与缓存管理">
</p>

### 五、交互细节

| 按键 | 功能 |
|---|---|
| `空格` | 播放 / 暂停 |
| `←` / `→` | 上一首 / 下一首 |
| `Ctrl + ←` / `→` | 后退 / 前进 5 秒 |
| `↑` / `↓` | 音量 ±5% |
| `Esc` | 关闭抽屉 / 退出全屏歌词 / 恢复纯净模式 |

- 右侧抽屉四个标签：浏览 / 队列 / 视觉 / 设置。
- 歌词抽屉与浏览面板都能**拖左边缘改宽度**，宽度记忆到下次打开。
- 面板拉窄时头部按钮自动收缩（容器查询，不是媒体查询），按钮永不重叠。
- 安装版面板顶部自动让出 32px 窗口拖拽条，**窗口非最大化时歌词页不会压住右上角的「─ ✕」**。
- 设置页可查看 / 更换缓存位置、清理缓存（可选连带清 AI 译文缓存），不会动登录态、队列、歌单、本地音乐。
- 设置页「关于」组可手动检查更新：只提示新版本 + 「前往下载」打开 GitHub Release 页，不自动下载安装。

<p align="center">
  <img src="docs/media/10-login.jpg" width="72%" alt="三平台扫码登录">
</p>


---

## 技术架构

```
┌──────────────────── 浏览器 :3001 ────────────────────┐
│  web/index.html + 原生 ES 模块（无构建、无打包器）      │
└───────────────┬──────────────────────┬───────────────┘
                │ 静态页面              │ fetch
                ▼                      ▼
        ┌───────────────┐      ┌──────────────────────┐
        │  server.js    │      │  api/app.js   :3000  │
        │  零依赖 Node  │      │  KuGouMusicApi 源码版│
        │  :3001        │      │  --platform=lite     │
        │               │      └──────────┬───────────┘
        │ /api/url      │                 │
        │ /api/playlist ├─────────────────┼──▶ 酷狗上游
        │ /api/netease/*│      ┌──────────┴───────────┐
        │ /api/qq/*     │      │ netease-api  :3002   │
        │ /api/we/*     │      │ 网易云（可选第二源） │
        │ /api/translate│      ├──────────────────────┤
        │ /api/llm-key  │      │ qq-api/bin/www :3004 │
        └───────────────┘      │ QQ 音乐（可选第三源）│
                               └──────────────────────┘
```

**设计取向**：不引入任何前端框架与构建工具。`web/js/` 下每个文件就是一个 ES 模块，浏览器直接加载；跨模块通信靠单例事件总线（`player.js`）和 localStorage 键 `vmp.<name>.v1`。**根 `package.json` 的 `dependencies` 必须留空** —— 桌面运行时不需要任何 npm 包，Electron 仅作 devDependency。

**三平台统一歌模型**：每首歌都带 `source`（`kugou` / `netease` / `qq`）。酷狗用 `hash` 做主键，网易云用 `n:<id>`，QQ 用 `q:<songmid>` —— 后两者的 hash 恒空，队列校验、歌词切歌守卫、桌词快照、翻译缓存键都按这个前缀分支。

### 目录结构

```
VisiableMusicPlayer/
├── web/                  # 前端（静态服务根目录）
│   ├── index.html        # 主页面
│   ├── desktop-lyrics.html  # 桌面歌词小窗
│   ├── scene-wallpaper.html # 场景壁纸宿主 iframe
│   ├── css/              # style.css 主样式 / desktop-lyrics.css 小窗
│   └── js/
│       ├── main.js       # 装配入口
│       ├── player.js     # 单例事件总线 / 音频链 / 播放模式
│       ├── ui.js         # UI 单例：el 缓存 + 全部渲染函数
│       ├── lyrics.js     # LRC 解析 / 双语配对 / 高亮视图
│       ├── translate.js  # AI 翻译开关与缓存
│       ├── visualizer3d.js / visualizer.js  # 3D 引擎 / 2D 回退
│       ├── cameraman.js  # 电影运镜（纯数学）
│       ├── fx.js / fx-panel.js   # 视觉参数中枢 / DIY 控制台
│       ├── wallpaper.js / scene-wallpaper.js  # 壁纸层
│       ├── local-music.js / id3.js  # 本地音乐库 / ID3 解析
│       ├── desktop-lyrics*.js    # 桌面歌词（BroadcastChannel）
│       ├── multi-source.js / netease.js / qq.js / api.js  # 三平台接入
│       ├── settings.js   # 设置页
│       ├── lifecycle.js  # 可见性生命周期状态机
│       └── vendor/       # three.min.js (r158 UMD) / webwallgl.global.min.js
├── server.js             # 零依赖静态服务 + 各类代理（:3001）
├── api/                  # 酷狗 KuGouMusicApi 源码版（:3000，lite 模式）
├── tools/netease-api/    # 网易云 API（:3002，可选）
├── tools/qq-api/         # QQ 音乐 API（:3004，可选；入口 bin/www）
├── electron/             # 主进程 + preload（无边框窗 / 桌词小窗 / 命中轮询）
├── scripts/              # 打包 staging / 图标生成 / CDP 测试 / 密钥脚本
├── docs/                 # 变更归档与 agent 文档
├── start.bat             # 网页版一键启动（纯 ASCII，勿加中文）
└── package.json          # Electron 构建配置（dependencies 留空）
```

> 前端 CSS 在 `web/css/`（`style.css` 主样式 / `desktop-lyrics.css` 小窗），vendor 目录另有场景壁纸引擎 `webwallgl.global.min.js`（自包含 UMD，挂 `window.WebWallGL`）。

### 核心模块职责

- **`player.js`** —— 唯一播放器单例：`playAt(i)`、`getQueue()`、三种播放模式、音量持久化、`prefetch(song)` 预取。事件：`timeupdate` / `statechange` / `analyserready` / `queuechange` / `songchange` / `toast` / `volumechange` / `playmodechange`。
- **`ui.js`** —— UI 单例，全部渲染函数与事件绑定；新增 UI 一律走 `MutationObserver` 的沉浸模式逻辑。
- **`fx.js`** —— 视觉参数中枢，订阅分发 + 防抖持久化，是视觉面板与各引擎之间的唯一契约。
- **`lifecycle.js`** —— `active ⇄ hidden` 状态机（页面可见性 + Electron 最小化双信号），隐藏时挂起 rAF，恢复时重置时钟防大步进。
- **`multi-source.js`** —— 三平台搜索编排与跨平台去重，`SOURCES = ['kugou','netease','qq']`，主平台不达标时按登录状态逐个补搜并提前收手。
- **`qq.js`** —— QQ 音乐客户端：歌模型映射、`strMediaMid` 取链、`payplay` VIP 预判、歌单一次取全量、自建扫码登录。三个已知差异写在文件头（付费曲无试听 / 歌词 `trans` 恒空 / 拼链必须用 `strMediaMid`），别当 bug 修。

---

## 快速开始

### 方式一：网页版（零安装，推荐先试）

```bat
双击 start.bat
```

脚本会依次：启动酷狗 API（`:3000`，已在运行则跳过）→ 启动网易云 API（`:3002`，目录存在才启动）→ 启动本地服务（`:3001`）→ 打开浏览器。

**手动启动**：

```bash
cd api && node app.js --platform=lite      # 酷狗 API :3000（必须带 --platform=lite）
cd tools/netease-api && PORT=3002 HOST=127.0.0.1 node app.js   # 网易云 :3002（可选）
cd tools/qq-api && PORT=3004 HOST=127.0.0.1 node bin/www       # QQ 音乐 :3004（可选）
node server.js                             # 本地服务 :3001
# 浏览器打开 http://localhost:3001
```

> `api/`、`tools/netease-api/`、`tools/qq-api/` 需要先 `npm install`。更新数据源：`cd api && git pull && npm install`。
> QQ 音乐服务的入口是 `bin/www` 而不是 `app.js`（它自己创建 HTTP server 并读 `PORT` / `HOST`）。
> `start.bat` 目前只自动拉起酷狗与网易云；要用 QQ 音乐，需手动启动 `:3004`，或用安装版（安装版会把四个服务一起 fork）。

### 方式二：Electron 安装版

```bash
npm install          # 只装 electron / electron-builder
npm run dist         # 生成 release/REKG Setup x.y.z.exe
```

安装版特性：无边框窗口（顶部透明条拖动、双击最大化，右上角悬浮控制胶囊）、系统级置顶桌面歌词浮窗、四个音乐服务由 `utilityProcess` 自动 fork，**无需 Node / start.bat / 浏览器**。用户数据在 `%APPDATA%\REKG`，卸载不删除；窗口最小化自动暂停视觉引擎省 GPU。

> 浏览器版与安装版共用 3000/3001 端口，**请勿同时运行**（后启动者会因端口占用退出）。
> 首次运行可能弹 SmartScreen 提示（应用未签名）：更多信息 → 仍要运行。

### 配置 AI 歌词翻译（可选）

密钥取得优先级：环境变量 `REKG_LLM_KEY` → 密钥文件 `%APPDATA%\REKG\llm-key.txt` → 应用内设置窗。

最简单的方式：播放任意外文歌 → 歌词抽屉点「译」→ 未配置时会直接弹出设置窗，粘贴任意 OpenAI 兼容服务的 `sk-…` 密钥即可，保存后立刻生效。密钥只留在本地服务进程，页面永远拿不到明文。

```bash
# 其他方式
node scripts/set-llm-key.mjs      # 写入密钥（setx 失败自动改写密钥文件）
node scripts/check-llm-key.mjs    # 只读诊断
node scripts/launch-rekg-with-key.mjs   # 带密钥启动，不写系统环境变量
```

本地 Ollama：`REKG_LLM_URL=http://127.0.0.1:11434/v1/chat/completions`、`REKG_LLM_MODEL=模型名`。

### 可用环境变量

| 变量 | 作用 |
|---|---|
| `REKG_LLM_KEY` | AI 翻译密钥（优先级最高，只存在服务进程） |
| `REKG_LLM_URL` / `REKG_LLM_MODEL` | 自定义 OpenAI 兼容端点与模型 |
| `REKG_LLM_MOCK=1` | 离线验链路，译文返回「第 N 行译文」 |
| `REKG_ALLOW_DEBUG=1` | 安装版保留 `--remote-debugging-port`（仅测试机） |
| `REKG_NETEASE_API` / `REKG_QQ_API` | 覆盖网易云 / QQ 音乐代理指向的上游地址 |
| `CORS_ALLOW_ORIGIN` | 追加允许的跨域来源 |
| `PORT` / `HOST` | 覆盖服务端口与监听地址 |

---

## 测试

```bash
node scripts/cdp_test.js     # 全流程自动化（429 项，零依赖 CDP 驱动）
node scripts/fps_check.js    # 帧率抽查
```

`cdp_test.js` 用 Node 24 原生 WebSocket 直连 Chrome DevTools Protocol，逐段验证抽屉/队列/沉浸/3D 渲染/视觉面板/运镜/壁纸/桌词/登录/搜索/封面补全/本地音频/三平台接入/窗口控件让位/安全断言等，覆盖 S1–S51 共 429 项。

**前置条件**：所需服务已运行（酷狗必开，网易云 / QQ 可选）+ 本机装有 Chrome + **未登录态**（登录态跑会因「点登录=退出」失败）。

**安装版验证**：

```bash
REKG_ALLOW_DEBUG=1 "REKG.exe" --remote-debugging-port=9229
VMP_CDP_USE_EXISTING=1 node scripts/cdp_test.js
```

---

## 安全设计

本地服务天生暴露在浏览器环境里，所以做了这些约束：

- **仅监听 `127.0.0.1`** —— 3000 / 3001 / 3002 / 3004 均不绑 `0.0.0.0`，局域网无法访问。
- **CORS 白名单** —— API 只对 `localhost:3001` / `127.0.0.1:3001` 回跨域头，恶意站点无法带凭证调用本地 API。
- **模块白名单（15 条）** —— 酷狗 API 服务只注册前端实际用到的路由，其余 150+ 条（热搜、短信验证码、手机号登录、注册）一律 404；用 `app.all` 精确匹配而非 `app.use` 前缀挂载。网易云与 QQ 的代理同样走各自的路由白名单（`/api/netease/*`、`/api/qq/*`）。
- **SSRF 防护** —— 歌单 / 分享链接代理只允许跳转 `kugou.com` 及其子域，入口与每一跳重定向都校验，伪域名 / userinfo 欺骗 / 内网地址 / `file:` 一律拒绝。网易云短链解析另设 host 白名单（`163cn.tv` / `music.163.com` / `y.music.163.com`），只跟一次 Location、不抓正文。
- **CSP + 安全响应头** —— 禁内联脚本与 `eval`、连接源白名单；静态服务回 `X-Content-Type-Options` / `X-Frame-Options` / `Referrer-Policy`。
- **登录 cookie 加固** —— 服务端写 `HttpOnly + SameSite=Lax`，前端脚本读不到 token；退出时统一过期 9 项 cookie。网易云与 QQ 的 cookie 由 Node 进程持有（`%APPDATA%\REKG\netease-cookie.json` / `qq-cookie.json`），响应前剥离，页面只能拿到登录状态。
- **错误脱敏** —— 上游报错只回简短提示，不带堆栈 / 凭证 / 内部路径；日志只记路径与状态码。
- **密钥隔离** —— AI 翻译密钥只在 Node 进程内，前端只拿掩码；`POST /api/llm-key` 强制 `Content-Type: application/json` 作 CSRF 防线。

---

## 已知限制

- **音质**：未登录统一 128k 公开音源；登录后走 v5 接口，VIP 曲可达 320k 明文 mp3（v6 的 `.mgg` 加密格式浏览器无法解码，已弃用）。
- **歌单**：歌单号 / 普通链接仅前 10 首；App 分享短链可读全量（新式概念版走 H5 签名接口全量翻页，老式分享页最高 100 首）；私有歌单无法读取。QQ 音乐歌单一次取全量，单次上限 20000 首。
- **QQ 音乐**：付费曲匿名**连试听片段都没有**（网易云给 45s，QQ 直接 purl 为空），未登录时这类歌一律提示需要绿钻；歌词接口的 `trans` 字段实测恒为空，外文歌只能走 AI 翻译链路。
- **酷狗自己的歌单无法自动同步** —— cloudlist 服务签名已失效，登录了也要粘贴分享链接。
- **本地音乐**：ID3 解析仅支持 mp3 内嵌标签（v2.3/v2.4/v1），其余格式按文件名识别；无歌词与封面补全；单文件上限 100MB。
- **壁纸**：视频上限 1000MB（IndexedDB，浏览器模式受磁盘配额限制）；2D 回退模式下壁纸不可见（回退引擎底色不透明，属设计行为）。
- **桌面歌词**：浏览器版无系统级置顶与鼠标穿透（浏览器限制），安装版才完整。
- **平台**：播放地址依赖 trackercdn 上游，偶发 502 为上游抖动，会自动顺延候选地址。

---

## 文档索引

| 文件 | 内容 |
|---|---|
| [使用说明.md](使用说明.md) | 面向使用者的完整操作手册（玩法 / 快捷键 / 登录与 VIP / 歌单 / 翻译） |
| [CLAUDE.md](CLAUDE.md) | 项目规则与不变量：硬性约束、安全加固条款、架构地图、测试约定 |
| [docs/CHANGELOG-ARCHIVE.md](docs/CHANGELOG-ARCHIVE.md) | 历史交付记录与各测试段明细 |
| [docs/media/](docs/media/) | 本文所有截图与演示视频（实机采集） |
| [LICENSE](LICENSE) | MIT License |

---

## 版权声明

**本项目自有代码与内容仅供学习交流，请尊重版权、勿用于商业用途。**

- 第三方开源组件按各自许可证授权：QQMusicApi 为 GPL-3.0，cloudflared 为 Apache-2.0，
  其余见 [docs/OPEN-SOURCE-REPOS.txt](docs/OPEN-SOURCE-REPOS.txt)。
  `licenses/` 随安装包发布（安装版位于 `resources/licenses/`），其中包含 QQMusicApi
  的 GPLv3 全文与对应源码（`licenses/qq-api-source/`，仓库内为 `third_party/qq-api-1.1.2-rekg/`）。
  「仅供学习交流、勿商用」只是本项目作者的用途提醒，不构成对上述第三方组件许可的额外限制。
- 历史版本 1.2.3–1.2.8 的 QQMusicApi 对应源码与 GPLv3 已逐版本补发：见
  [third_party/](third_party/) 下的 `qq-api-1.1.2-rekg-1.2.x/` 快照与
  [QQ-API-LEGACY-SOURCES.txt](third_party/QQ-API-LEGACY-SOURCES.txt)，各版本
  GitHub Release 附件为 `REKG-1.2.x-QQMusicApi-GPLv3-source.zip`
  （经解包检查，v1.2.2 及更早版本的安装包不含 QQMusicApi）。

- 音乐数据与音频来自**酷狗音乐**、**网易云音乐**与**QQ 音乐**，版权归各平台及原作者所有。
- Wallpaper Engine 场景壁纸只读取本机文件，不上传、不分发，版权归原作者。
- AI 歌词译文由用户自行配置的模型生成，仅供参考。
- 若权利人认为本项目存在侵权，请联系删除。

代码以 [MIT License](LICENSE) 授权。
