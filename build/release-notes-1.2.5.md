## Highlights

- 歌曲可以加进自己的平台歌单了：歌曲行「＋」弹层新增「平台账号歌单」区，直接把歌写进酷狗 / 网易云 / QQ 音乐账号下**自己创建**的歌单
- 修好了「点歌后立刻切屏回来不播」的问题（弱网下解析还没完成就切走，回来要再点一次才有声音）

## What's Changed

### 歌曲加入平台歌单

- 歌曲行 / 卡片的「＋」弹层改成两区：上半「本地歌单」（浏览器内，离线可播，原有能力不变），下半「对应平台账号歌单」
- 边界三条：**必须登录**、**只写自己创建的歌单**（他人分享 / 收藏来的歌单只读）、**不跨平台**（酷狗 hash / 网易云 id / QQ songmid 三套标识互不通用）
- 新模块 `web/js/platform-playlists.js`：`getMyCreatedPlaylists(source)` 现拉三平台自己创建的歌单，`addSongToPlatformPlaylist(source, id, song)` 负责写入
  - 酷狗 `/user/playlist` → `listid` 即写句柄，加歌走 `/playlist/tracks/add`（`data=歌名|hash|album_id|mixsongid`）
  - 网易云 `user/playlist` 过滤 `creator.userId === 自己 && !subscribed` → `playlist/track/add`
  - QQ `/user/songlist` 取 **dirid**（分享导入拿到的是 disstid，不可写）→ `songlist/add`
- 本地先校验再发请求：source 一致 / 歌单 id 纯数字 / 酷狗 hash 32 位十六进制，不合法直接给中文原因，不打上游
- 未登录、无自建歌单、跨平台三种情况都给明确文案，不弹空白列表
- 服务端白名单三处同步开放：`api/server.js` 的 `ALLOWED_MODULE_FILES` 加 `user_playlist` + `playlist_tracks_add`；根 `server.js` 的 `NETEASE_ROUTES` 加 `user/playlist` + `playlist/track/add`，`QQ_ROUTES` 加 `songlist/add` + `user/songlist`

### 缓存与字段修复

- **apicache 原本不区分 HTTP 方法**：POST 加歌会被缓存 2 分钟，重复加歌直接返回旧响应且不发上游 → 改为「非 GET/HEAD 一律不进缓存」，并把 `/playlist/` 前缀加入排除名单
- 酷狗加歌需要 `album_id` + `mixsongid`，`normSong` 补上这两个字段，两条搜索通道（`mapSongChannel` / `mapLyricChannel`）同步映射

### 播放修复

- 切屏挂起 Web Audio 的判定收紧为「paused / idle / error」才挂起；`resolving` / `loading` 期间不挂起（那阶段取链回来会 `play()`，上下文挂起会把播放吞掉）
- 新增 `resumePending()`：加载 / 解析中途切走后回到前台，自动补一次播放意图，不用用户再点一次
- `playAt` / `toggle` 的同曲分支补 `_ensureGraph()`，切屏挂起过上下文时先唤醒再播

### 图标

- 换成新的粉色翅膀图标（`build/icon.ico` 110 KB，16–256 六个尺寸；生成脚本 `scripts/gen_icon_wing.ps1`，中间产物不入库）

### 测试

- 新增 S55 自己歌单加歌九项（模块导出 / 双向跨平台拒绝 / 非法 hash / 非法 id / 未登录取歌单为空 / 弹层两区渲染 / 未登录文案 / 网易云过滤不抛错）
- 新增 S54 弱网点歌切屏六项
- 安装版真机验证 10/10 通过

**Full Changelog**: https://github.com/Remilia-Scarlet-jpg/Re-Kugou/compare/v1.2.4...v1.2.5
