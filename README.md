# Syncast

Syncast 是一个轻量的自托管屏幕共享与语音协作服务，后端仅依赖 Python 标准库，无第三方 Python 依赖，单房间支持最多 12 人。

## 核心能力与传输模式

| 模式 | 画面与共享声音路径 | 语音路径 | 特点 |
| --- | --- | --- | --- |
| **自动 / 优先直连**（默认） | 房主 ↔ 观众 WebRTC P2P（星型；自动模式在受限时切浅层树状中转） | 成员间 WebRTC P2P Mesh | STUN-only（不走 TURN），服务器仅做信令；受对称型 NAT 限制 |
| **节省上传** | 成员间浅层树状中转（最多 1 跳，每中转最多 3 子节点，移动端仅做叶节点） | 成员间 WebRTC P2P Mesh | 减轻房主上行压力，中转节点需解码重编码 |
| **服务器广播 · 可靠高清** | 房主 → 服务器缓存（24 MiB）→ 观众连续 HTTPS 流（MSE 播放） | LiveKit SFU | 基于 TCP 恢复丢包，约 2 秒缓冲；支持硬件 H.264/AAC，观众不支持时自动回退 VP8/Opus，兼容 iOS `ManagedMediaSource` |
| **服务器广播 · WebRTC** | 房主 → LiveKit SFU → 观众（支持 720p/1080p、30/60 fps 独立选层） | LiveKit SFU | 低延迟 SFU 分发，不依赖成员间 NAT 打洞 |

- **音轨隔离**：屏幕/窗口/标签页声音（48 kHz 立体声 Opus，最高 192 kbps，关闭降噪/AGC/DTX）与麦克风语音（开启回声消除/降噪/AGC）分离传输，房主麦克风不会混入直播音轨。
- **画质规格**：
  - P2P 观众可独立组合 `720p / 1080p` 与 `30 / 60 fps`（最高 5 / 10 / 20 Mbps）。
  - 服务器广播房主可选 **高清（1080p60，12/20/30/40 Mbps）**、**均衡（1080p60，6 Mbps）**、**流畅（720p30，2 Mbps）**；WebRTC 模式下观众仍可按需订阅 720p/1080p 与 30/60 fps。

---

## 快速开始（局域网 / 本机）

需要 Python 3.11+（仅标准库），默认自动生成本地自签名证书（需本机有 `openssl`）：

```bash
python3 server.py
# 访问 https://localhost:8443 或 https://<局域网 IP>:8443
```

仅本机调试可关闭 TLS：

```bash
python3 server.py --host 127.0.0.1 --port 8080 --http
```

---

## 公网部署（Docker Compose）

准备带公网 IPv4 的 Linux 服务器、解析到该服务器的域名和 Docker Compose V2：

```bash
cp .env.example .env
# 编辑 .env 填写 SYNCAST_DOMAIN 等配置
```

### 1. 仅 P2P 模式

```bash
docker compose --env-file .env -f compose.public.yaml up -d --build
```

- 默认入口：`https://<SYNCAST_DOMAIN>/Syncast/`
- 健康检查：`https://<SYNCAST_DOMAIN>/Syncast/api/health`
- 放行端口：`80/TCP`（ACME 证书与跳转）、`443/TCP` & `443/UDP`（HTTPS / HTTP/3）。

### 2. 启用可选服务器广播（LiveKit SFU）

在 `.env` 中补充以下配置（用 `openssl rand -hex 32` 生成密钥）：

```dotenv
SYNCAST_PUBLIC_IP=203.0.113.10
LIVEKIT_API_KEY=syncast
LIVEKIT_API_SECRET=<64位随机十六进制密钥>
```

叠加 `compose.broadcast.yaml` 启动：

```bash
docker compose --env-file .env \
  -f compose.public.yaml -f compose.broadcast.yaml up -d --build
```

- 额外放行端口：`7881/TCP`（WebRTC TCP 回退）、`7882/UDP`（WebRTC 音视频媒体直连，勿经过 CDN）。
- 回退为纯 P2P：先 `stop livekit`，再仅用 `-f compose.public.yaml up -d --build`。

---

## 环境变量说明

| 变量 | 必需 | 默认值 / 说明 |
| --- | --- | --- |
| `SYNCAST_DOMAIN` | Compose 必需 | 对外域名 |
| `RTC_STUN_URLS` | 可选 | 逗号分隔的 STUN 地址（默认小米/B 站/Cloudflare；忽略任何 TURN 配置） |
| `SYNCAST_BROADCAST_ENABLED` | 广播模式 | 设为 `true` 开启服务器广播 |
| `SYNCAST_LIVEKIT_URL` | 广播模式 | 浏览器连接的 LiveKit WebSocket 地址，如 `wss://<域名>/Syncast/sfu` |
| `SYNCAST_LIVEKIT_API_URL` | 广播模式 | 后端调用 LiveKit RoomService 的内网地址，如 `http://127.0.0.1:7880` |
| `LIVEKIT_API_KEY` / `LIVEKIT_API_SECRET` | 广播模式 | LiveKit API 密钥（`secret` 至少 32 字符，不下发给浏览器） |
| `SYNCAST_PUBLIC_IP` | Compose 广播 | VPS 公网 IPv4，写入 LiveKit `rtc.node_ip` |

---

## 原生 / Nginx 反向代理部署要点

不使用 Docker 时可直接通过 systemd 托管 `server.py` 与 `livekit-server`：

- **Nginx 关键配置**：
  - `client_max_body_size 5m;`（可靠广播单分片上限 4 MiB）；
  - `proxy_buffering off;` 与 `proxy_cache off;`（保证 `GET /api/rooms/*/relay?stream=1` 实时流式推送不被缓冲）；
  - `proxy_request_buffering on;`（让 Nginx 完整接收上传分片并补齐 `Content-Length` 再交给 Python，避免慢连接占用线程或 chunked 400）；
  - `/Syncast/sfu/` 转发到 `http://127.0.0.1:7880/` 并透传 `Upgrade` / `Connection "upgrade"`。
- **LiveKit 高码率重传缓存**：推荐在 `livekit` 配置的 `rtc` 下设置 `packet_buffer_size_video: 4096`、`packet_buffer_size_audio: 1024`，并适当调大宿主机 `net.core.rmem_max` / `wmem_max`。
- **排查提示**：
  - 房间内连接面板可展开 **共享流统计** 查看实时码率、帧率、丢包、缓冲及 UDP/TCP 路径；若显示 TCP，优先检查 VPS 的 `7882/UDP` 放行情况。
  - P2P 直连失败且提示“疑似对称型 NAT”时，可切到 **服务器广播** 绕过成员间打洞，或使用 ZeroTier 等组网工具。

---

## 测试

### 单元测试与语法检查

```bash
python3 -m unittest discover -s tests -v
node tests/media.test.js
node tests/topology.test.js
node tests/health.test.js
node tests/broadcast-stats.test.js
node tests/reliable.test.js
for f in static/*.js; do node --check "$f"; done
```

### 浏览器端到端测试（可选，需 Playwright）

```bash
python3 -m venv /tmp/syncast-test-venv
/tmp/syncast-test-venv/bin/pip install playwright
/tmp/syncast-test-venv/bin/playwright install chromium

# P2P 与树状转发功能测试（可用 SYNCAST_TEST_BROWSER 指定已有 Chrome/Chromium）
/tmp/syncast-test-venv/bin/python tests/browser_functional.py

# 服务器广播与可靠高清测试（需本机 livekit-server 二进制）
SYNCAST_TEST_LIVEKIT=/path/to/livekit-server \
  /tmp/syncast-test-venv/bin/python tests/browser_broadcast.py
```

### Compose 配置校验

```bash
SYNCAST_DOMAIN=test.example SYNCAST_PUBLIC_IP=203.0.113.10 \
LIVEKIT_API_KEY=syncast LIVEKIT_API_SECRET=0123456789abcdef0123456789abcdef \
  docker compose -f compose.public.yaml -f compose.broadcast.yaml config --quiet
```
