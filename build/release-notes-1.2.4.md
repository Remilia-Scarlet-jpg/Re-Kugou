## Highlights

- 设置页新增「检查更新」：一键查询 GitHub 最新版本，有新版本时出现「前往下载」按钮
- 修好了歌词页滚走后封面与歌名消失的问题（拖进度条 / 自动跟随时最明显）

## What's Changed

### 检查更新
- 设置页「关于」组新增「检查更新」按钮与状态行，进入设置页会自动检查一次
- 服务端 `GET /api/update-check` 查询 GitHub Releases（10 分钟缓存，`refresh=1` 强制重查），页面不直连 GitHub
- 版本比较按分段数值比较（`1.2.9 < 1.2.10`），支持 `v` 前缀与预发布后缀
- 发现新版本时显示「前往下载」：安装版调系统浏览器打开 Release 页（主进程只放行 `https://github.com/...`），网页版新标签页打开
- 只提示 + 打开下载页，不自动下载、不自动安装
- 超时 / 断网 / 仓库无 Release 都转成中文提示，不弹错误框、按钮可重试

### 界面修复
- 歌词区 `padding: 40vh` 参与 flex 尺寸计算，窄窗口下把抽屉撑出滚动条并把歌词压到卡片外 → 改为首尾 spacer 伪元素，留白不变但不再吃高度
- 歌词跟随改用 `_centerOn` 只手算歌词区 `scrollTop`，不再用 `scrollIntoView`（它会连 `overflow:hidden` 的抽屉一起滚走，导致封面和歌名被推出可视区）

### 测试
- 新增 S52 检查更新九项；全量回归 443 项

**Full Changelog**: https://github.com/Remilia-Scarlet-jpg/Re-Kugou/compare/v1.2.3...v1.2.4
