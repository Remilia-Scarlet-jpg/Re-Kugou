# 联机听歌 · 公网部署（M4）

> 房间服务是独立进程/模块（`party/`），默认只监听 `127.0.0.1:3006`，不开启时无监听。
> 公网部署要分两条通路：**网页 + WebSocket 信令**走 HTTPS 反代/隧道；**音频**走房主 → 听众的 WebRTC，需要 STUN/TURN。
> HTTP 隧道只负责网页与信令，**不代表音频能通**。

## 两种形态

| | 形态 A：本机 party + 公网隧道 | 形态 B：常驻 VPS Server |
|---|---|---|
| party 服务 | 房主本机 `:3006` | VPS 上 `party/server.js` |
| 公网入口 | Cloudflare Tunnel / frp / 自建反代 → 本机 3006 | 域名 HTTPS 反代 → 127.0.0.1:3006 |
| 房主主应用连 | `wss://<公网域名>/ws`（设置里的「公网地址」）或本机 `ws://127.0.0.1:3006/ws` | `wss://<VPS 域名>/ws` |
| 房间存活 | 跟着房主电脑 | 跟着 VPS；但房间仍是内存态，重启即清空 |
| 媒体 | WebRTC P2P，失败走 TURN | WebRTC P2P，失败走 TURN |

设置路径：**设置 → 联机听歌 → 公网地址**（`vmp.party.v1.publicUrl`，只存 `协议://主机[:端口]`，自动去路径）。
填写后：
- 「创建房间」连 `ws(s)://<公网域名>/ws`；
- 「复制邀请链接」「打开房间页」用公网地址；
- 本地「启用联机听歌服务」可以关掉（形态 B）。

留空则维持本机 / 局域网原地址（`http://127.0.0.1:3006` 或局域网 IP）。

## 形态 A：本机 party + 隧道 / 反代

1. 正常 `node server.js 3001`，设置里开启「联机听歌服务」（此时 3006 已监听）。
2. 用现成工具把 `http://127.0.0.1:3006` 暴露成公网 HTTPS：
   - Cloudflare Quick Tunnel：`cloudflared tunnel --url http://127.0.0.1:3006`，命令输出的 `https://xxxx.trycloudflare.com` 就是这个地址。
   - 自建反代（Caddy 会自动申请证书）：
     ```
     party.example.com {
       reverse_proxy 127.0.0.1:3006
     }
     ```
   - nginx 需要转发 WebSocket（`proxy_http_version 1.1; proxy_set_header Upgrade $http_upgrade; proxy_set_header Connection "upgrade";`）到 `127.0.0.1:3006`。
3. 把 HTTPS 地址填进「公网地址」。
4. 创建房间 → 复制邀请链接 → 朋友在任意外网浏览器打开即可。

注意：隧道/反代只带网页与 WS 信令。音频是 WebRTC，必须能直连或经 TURN（见下文）。

## 自动启动隧道（Cloudflare Quick Tunnel）

REKG 可以代你拉起 Quick Tunnel，不用手动开终端：

1. 机器上先装好 `cloudflared`（**安装版安装包已内置，不需要装**；开发 / 网页版：Windows：`winget install --id Cloudflare.cloudflared`；macOS：`brew install cloudflared`；Linux 用官方包/二进制）。
   也可以把 `cloudflared.exe` 放到项目根目录或 `tools/cloudflared/`，或设置环境变量 `REKG_CLOUDFLARED` 指向它，
   或在 `party-tunnel.json`（项目根 / `tools/` / `%APPDATA%\REKG\`）写 `{"exePath":"D:\\path\\cloudflared.exe"}`。
2. 设置 → 联机听歌：勾「开启联机服务时自动启动隧道（Cloudflare Quick Tunnel）」；或直接点「启动隧道」。
3. 根 `server.js` 会启动子进程 `cloudflared tunnel --url http://127.0.0.1:3006`，从输出里解析 `https://<随机>.trycloudflare.com` 并显示在状态行；
   邀请链接、打开房间页会优先用这个地址（手动填的「公网地址」仍然优先）。
4. 停止联机服务 / 关闭应用 / 进程退出时会收掉 cloudflared 子进程。

说明：
- 状态 / 控制接口：`GET /api/party/tunnel/status`、`POST /api/party/tunnel/start`、`POST /api/party/tunnel/stop`。
- Quick Tunnel 的域名每次启动都会变；要固定地址请用 Cloudflare Named Tunnel + 自己的域名，或直接走 VPS 形态 B。
- 自动隧道只暴露网页与 WS 信令，音频仍走 WebRTC（需要 STUN / TURN）。
- 启动需要外网能访问 Cloudflare；如果机器没有安装 cloudflared 或网络不通，状态行会显示具体错误，联机服务本身不受影响。
- 隧道暴露的是本机 party 服务，任何人拿到房间码就能进房；不要把链接公开转发。

### 打包内置 cloudflared

`npm run dist` 新增了准备步骤 `node scripts/prepare-cloudflared.js`：

1. 从 `REKG_CLOUDFLARED` / `CLOUDFLARED` 环境变量、`party-tunnel.json`（项目根 / `tools/`，内容 `{ "exePath": "..." }`）或 PATH 找到 cloudflared；
2. 复制到 `tools/cloudflared/cloudflared.exe` 并写一份 `NOTICE.txt`（cloudflared 采用 Apache-2.0 许可）；
3. `package.json` 的 `build.extraResources` 把 `tools/cloudflared` 打进安装包的 `resources/cloudflared`；
4. 根 `server.js` 的 `findCloudflared()` 会查 `process.resourcesPath/cloudflared/` 与 `path.dirname(process.execPath)/resources/cloudflared/`，所以安装版开箱即可点「启动隧道」。

注意：内嵌使安装包增加约 53MB（从 ~98MB 到 ~150MB）；打包前找不到 cloudflared 时构建仍会继续，但安装版不会内置，需用户自行安装。`tools/` 在 .gitignore 内，二进制不随仓库提交；换机器打包时按第 1 步提供来源即可。

## 形态 B：常驻 VPS

只需把 `party/` 目录放到 VPS（零依赖，Node 18+ 即可，开发机实测 Node 24）。

```bash
PARTY_PORT=3006 PARTY_HOST=127.0.0.1 \
PARTY_ICE_SERVERS='[{"urls":["stun:stun.cloudflare.com:3478"]}]' \
node party/server.js
```

systemd 示例 `/etc/systemd/system/rekg-party.service`：

```ini
[Unit]
Description=REKG party room service
After=network.target

[Service]
WorkingDirectory=/opt/rekg
ExecStart=/usr/bin/node /opt/rekg/party/server.js
Environment=PARTY_PORT=3006
Environment=PARTY_HOST=127.0.0.1
Environment=PARTY_ICE_SERVERS=[{"urls":["stun:stun.cloudflare.com:3478"]},{"urls":["turn:turn.example.com:3478"],"username":"rekg","credential":"CHANGE_ME"}]
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
```

反代用 Caddy（推荐，自动证书 + 自动支持 WebSocket）：

```
party.example.com {
  reverse_proxy 127.0.0.1:3006
}
```

防火墙只放行 443（party 的 3006 保持回环），另外按 TURN 需要放行对应 UDP 端口（见下）。

房主端：REKG 设置里「公网地址」填 `https://party.example.com`，本地服务开关可以关掉，然后创建房间。
房主的 REKG 主应用仍需在线（搜索、歌单解析、歌词由房主主应用代理；音频由房主抓流后推给听众）。

## 形态 C：RE:KG 公共服务器（Render 免费，所有用户默认）

所有用户默认连同一个公共 party 服务，不需要自己买域名、装隧道或开本机 3006：

- 已部署地址：`https://musicparty-p7z1.onrender.com`（`web/js/config.js` 的 `PARTY_PUBLIC_URL`；改地址时同步改 `web/index.html` CSP 的 connect-src）。
- Render 配置：仓库 `Remilia-Scarlet-jpg/Re-Kugou`、Branch `main`、Root Directory `party`、Build Command `npm install`、Start Command `npm start`、Instance Type Free、Health Check Path `/api/party/health`、Region Singapore。
- 服务端：`party/package.json` start = `node server.js --host=0.0.0.0`；`party/server.js` 读取 Render 的 `PORT`；`party/service.js` 放行主应用 Origin（`http://localhost:3001` / `http://127.0.0.1:3001`）连公网 `/ws`，并在 `/api/party/health` 对白名单 Origin 返回 CORS 头（主应用轮询唤醒休眠实例用）。
- 客户端：设置页「使用 RE:KG 公共服务器（默认，免配置）」默认勾选；公共模式下不启动本机 party 服务、也不需要 Quick Tunnel；创建房间前轮询 `/api/party/health` 最长 90 秒唤醒免费实例；邀请链接、房间页、应用内房间窗口都用公共地址。
- 取消勾选后回到原有本机/局域网/自定义公网地址（ngrok、Cloudflare Named Tunnel、frp、VPS 反代等），原有配置保留。
- 免费限制：15 分钟无 HTTP/WS 流量休眠、约 1 分钟唤醒；512MB / 0.1 CPU、每月 750 实例小时；房间在内存，Render 重启/重新部署即清空；只承载页面与信令，音频仍 P2P/TURN，不经 Render 中继。
- 安全：公共服务器只靠 6 位房间码；任何拿到链接的人都能打开房间页；不要把它当音频中继或公开大规模服务使用。房主主应用仍需在线（搜索、歌单解析、歌词由房主主应用经 WS 代理）。

## ICE / TURN

房间服务读取环境变量 `PARTY_ICE_SERVERS`（JSON 数组，与 WebRTC `RTCIceServer` 同形），并写入每个 `room.state.iceServers`：
- 房主（`web/js/party-host.js`）与听众（`party/web/app.js`）都直接使用它建 `RTCPeerConnection`；
- `GET /api/party/ice` 可查看当前配置（同源）；默认是公共 STUN（cloudflare + google）。

```
PARTY_ICE_SERVERS=[
  {"urls":["stun:stun.cloudflare.com:3478","stun:stun.l.google.com:19302"]},
  {"urls":["turn:turn.example.com:3478","turns:turn.example.com:5349"],"username":"rekg","credential":"CHANGE_ME"}
]
```

为什么需要 TURN：双方都在对称 NAT / 公司网络 / UDP 受限时，STUN 只能发现地址，打洞可能失败；TURN 让音频经中继服务器转发。
TURN 会消耗服务器带宽（每路 Opus 约 100–150 kbps，乘以听众数）。

自建 coturn 最小配置（`/etc/turnserver.conf`）：

```
listening-port=3478
tls-listening-port=5349
fingerprint
lt-cred-mech
realm=turn.example.com
user=rekg:CHANGE_ME
external-ip=203.0.113.10
min-port=49160
max-port=49200
```

放行/转发：TCP 3478、UDP 3478、（TLS 时）TCP 5349 与 UDP 重传端口段 49160–49200；云服务器安全组同样处理。
`external-ip` 填公网 IP（NAT 机器）。

> TURN 用户名/密码会随 `room.state` 发到房间客户端（WebRTC 本来就需要），请使用专用的、可轮换的凭据；不要用长期高权限账号。

Windows 本机跑形态 A 时，可以这样启动（PowerShell）：

```powershell
$env:PARTY_ICE_SERVERS='[{"urls":["stun:stun.cloudflare.com:3478"]},{"urls":["turn:turn.example.com:3478"],"username":"rekg","credential":"CHANGE_ME"}]'
node server.js 3001
```

## 验证

1. 公网 `https://<域名>/api/party/health` 应返回 `{"ok":true,"service":"rekg-party",...}`。
2. 公网打开房间页能加载；用邀请链接另一网络设备加入。
3. 房主建房 → 播放 → 听众能听到；听不到时：
   - 先看房间页是否显示「点击开始收听」；
   - 若信令成功但一直连不上音频，多半是 P2P 被 NAT 拦，需配置 TURN；
   - 浏览器控制台看 ICE 状态（`RTCPeerConnection.connectionState` / `iceConnectionState`）。
4. 房间服务重启后房间会消失（内存态），验收时注意。

## 安全与限制

- 房间服务默认只监听 `127.0.0.1`；公网暴露一定套 TLS 反代 / 隧道。`PARTY_HOST=0.0.0.0` 只建议在可信局域网使用。
- 房间以 6 位房间码作为唯一凭证，无账号体系；不要公开转发邀请链接。
- WS 会校验 Origin host 与 Host 一致（允许本机回环桥），单消息 ≤128KB；聊天 50 条 / 队列 100 首 / 8 人；队列操作每人每秒 1 次。
- 房间、队列、聊天、歌词都只在内存中；服务重启即清空。没有持久化与备份。
- 没有 SFU：房主上行 ≈ 每听众一路（mesh，8 人上限）；再大需要上 SFU。
- 房主主应用断线不会自动重连（房间页会重连续房）；房主退出时房间无人推流，房间由服务端转移房主但没有音频。
- 需保留本项目的「仅供学习交流」声明；别把会员曲公开广播或录制传播。
