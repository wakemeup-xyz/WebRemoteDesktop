# Web Remote Desktop 需求文档

## 1. 项目概述

CodeHarness学习助手 是一个基于 WebRTC 的浏览器远程桌面系统。用户通过浏览器访问网页，即可实时查看并操控远程 macOS 主机的桌面。

### 核心特点
- **零客户端安装**：viewer 端只需浏览器
- **低延迟**：基于 WebRTC P2P 传输
- **公网可达**：通过 Cloudflare Tunnel 暴露服务
- **输入同步**：鼠标、键盘实时转发到远程主机

### Viewer 启动性能与可恢复性

- 正式公网入口冷启动 Core Interactive P95 <= 5 秒，热加载 P95 <= 2 秒。
- 点击「连接桌面」必须立即反馈（含核心脚本未就绪时的排队反馈，100ms 内可见）；到 Signal connected P95 <= 3 秒。
- 点击到首个稳定非黑画面 P95 <= 8 秒；超过反馈节点时退出阻塞式连接中呈现，显示慢连接提示并允许重试/取消；尚未终止的当前尝试可继续等待可信首帧，不能因软提示留下有画面但输入永久关闭的状态。
- 普通 WebRTC 初次媒体启动：首次 media init 起 8 秒为软反馈，72 秒可见且有意激活的累计等待为单次 Start 的总硬预算；当前 PC 首次可信连接后出帧预算为 12 秒并受总剩余额度限制。bootstrap 原 5 秒截止、DC 原阶段预算、已成功会话恢复及 tunnel/JPEG 策略保留；自动重试不重置总预算，隐藏/主动暂停只暂停剩余额度。8 秒 P95 目标不因硬预算放宽而改变。
- 任一 bootstrap 依赖不得静默阻塞超过 5 秒；ShellGuard 核心资源 deadline 为 5 秒。
- Terminal/xterm 按需加载，加载失败不得影响 Desktop。
- 以上公网指标至少使用 20 个新浏览器上下文，以 immutable JSON + SHA-256 验收；失败样本不得被重试成功结果替换。

---

## 2. 系统架构

```
+------------------+       Socket.IO       +------------------+
|   Web Client     | <-------------------> |  Signal Server   |
|  (Viewer)        |        (信令)          |   (Node.js)      |
+--------+---------+                       +--------+---------+
         | WebRTC P2P: Video + DataChannel          |
         +----------->+----------------+<-----------+
                     |   Python Host    |
                     | (macOS + aiortc) |
                     +------------------+
```

### 2.1 组件说明

| 组件 | 技术栈 | 职责 |
|------|--------|------|
| web-client | HTML5 + Vanilla JS | 视频播放、输入采集、UI 交互 |
| signal-server | Node.js + Express + Socket.IO | WebRTC 信令、输入兜底转发、静态文件服务、认证 |
| python-host | Python 3 + aiortc + MSS + Quartz | 屏幕捕获、视频编码、输入执行 |

### 2.2 数据流

1. **连接建立**：Viewer 和 Host 通过 Signal Server 交换 SDP offer/answer 和 ICE candidate
2. **视频传输**：Host 捕获屏幕 → aiortc 编码 → WebRTC P2P → Viewer 解码播放
3. **输入传输**：Viewer 采集鼠标/键盘事件 → WebRTC DataChannel → Host 执行 Quartz 输入；Socket.IO 仅作为兜底通道

---

## 3. 功能需求

### 3.0 2026-10-17稳定性与延迟整改状态

最近三天复查发现输入锁等待最高60.8秒、Host事件循环秒级停顿、控制恢复竞态、网页恢复与诊断留存缺陷。以下是待实施要求；旧功能勾选不代表这些异常路径已经通过验收。事实、限制与完整问题ID见[诊断报告](../superpowers/reports/2026-10-17-three-day-review-and-solution.md)，共同契约见[总spec](../superpowers/specs/2026-10-17-reliability-latency-remediation-design.md)，执行与验收见[总plan](../superpowers/plans/2026-10-17-reliability-latency-remediation-plan.md)。

- [ ] **控制恢复**：rebind成功续租并立即心跳；新transition使用新epoch；旧异步任务和旧ACK不能覆盖/确认新授权；普通键盘ACK失联受监督；reset确认后有界自动重新申请。
- [ ] **输入与媒体隔离**：可靠输入队列有项数/字节上限，编号前合并高频输入；饱和走既有安全reset，不重放不确定输入、不执行旧epoch积压；JPEG捕获编码不阻塞控制event loop。
- [ ] **可信耗时**：分别报告输入确认往返、Host排队/应用、帧通知、新鲜帧、受控可见效果；缺测不填零，不使用跨机wall clock或RTT/2冒充单向传输；统计窗口、scope、超时和重复样本正确。
- [ ] **网页与诊断**：临时服务故障保留有效认证；请求有界、跨版本延迟资源可恢复；巡检总截止与完成后冷却正确；自动/手动诊断同schema，记录build/实际事件时间/资源压力，保留最新明细及有界三天聚合并声明覆盖缺口。
- [ ] **真实验收**：按路径/质量档位/资源负载分别验证，保留Quality Lock及手动网络选择；授权窗口完成至少3小时连续会话与真实输入/内容因果验证，未做项目保持NOT RUN。当前仅文档完成，未修复或重启。

### 3.1 视频流

- [x] **屏幕捕获**：使用 MSS 库实时捕获 macOS 屏幕
- [x] **视频编码**：aiortc 使用 H.264 VideoToolbox 硬件编码（monkey-patch 替换默认编码器）
- [x] **帧率控制**：默认 30fps，带帧间隔 sleep 控制
- [x] **媒体时钟与延迟基础**：浏览器端继续使用 `jitterBufferTarget = 0`；Host 视频帧使用单调的 90kHz RTP 时钟，避免 wall-clock 调整造成异常 PTS 跳跃。历史的「GOP 1 秒即延迟优化」不是完成结论。
- [x] **Canonical 统计与恢复身份**：Viewer 以区间 `decodedDelta` 计算 `derivedFps`，浏览器报告的 FPS 只作诊断；恢复请求携带当前 connection attempt 与 generation，旧会话事件不得影响当前会话。
- [x] **Relay 策略与观测**：编码器按策略输出有界关键帧恢复和五秒聚合的编码、paint interval、最大 paint gap 与视频几何指标。默认 relay-peak-sliced-v1 的已测标准 20fps relay intent 使用 VideoToolbox 优先、双 slice、零应用层周期 IDR、keyint=1201 safety-net 与显式请求 IDR：1280x720 或 1152x720 为 3.2Mbps / 4.8Mbps VBV maxrate / 1000kbit，1920x1080 或 1728x1080 为 5Mbps / 7.2Mbps / 1300kbit；硬件编码不可用时回退 libx264 ultrafast。其它 resolution 或 FPS 实际回退 relay-on-demand-v1 ultrafast 单线程；on-demand、legacy 可显式回滚，balanced 仍禁止生产。真实 TURN/Viewer、丢包和物理设备验收未由离线通过替代。
- [x] **捕获节奏边界**：2026-10-17源码复核，正常生产offer工厂显式使用 `CaptureExperiment(1.0,1)`，按target FPS的1倍捕获；2倍仍存在于默认/兼容/实验入口，不能泛化为正常生产链。源码事实不代表已核验每个历史运行进程，也不代表离线采集实验通过真实浏览器paint验收。
- [x] **抓屏阶段与复用窗口**：grab 边界由 capture thread 实测，recv/worker 独立记录 queue、prepare、convert 和包围 prepare/convert 的 build；不能重复相加。缓存像素保留其原 captureSeq 和 grab 边界，新截图处理失败不能把旧图提升为新截图。capture_stats 的日志与 DataChannel 使用同一清零前 reuse/frames 快照；主动暂停等待单列 pause_wait，排除在 active recv_total 外。
- [x] **Codec 优先级**：Viewer offer 与 Host answer 均优先 H.264，避免回落到 VP8 软件编码
- [x] **WebRTC 统计回传**：Viewer 定时回传 codec / FPS / RTT / jitter buffer / 丢包等指标到 Host 日志
- [x] **单一统计采样器**：每个 PeerConnection 只允许一个 1 秒 WebRTC stats sampler；candidate pair 优先采用 transport 的 `selectedCandidatePairId`，媒体统计使用区间 delta，刷新或断开必须取消 sampler 和 video frame callback
- [x] **真实阶段计时**：Host frame timing 使用 `schemaVersion: 2`，上报实测 prepare/convert 与 worker queue/build；recv 尚未经过 encoder，故该消息的 `encoderMs`、`rtpSendMs`、`endToEndVideoMs` 仍为 `null`。详细 frame trace 的 encode 阶段必须先消费 lazy NAL generator，再开始 packetize；encode_total 为包围总项，不能与子阶段重复相加。codec 内部 reformat 计入 encode，独立 reformat 无 hook 时保持 null；不得用 track return 或 DataChannel 到达时间冒充编码、传输或可见效果。freshFrameAge 需要 Viewer 同钟的新 capture 关联证明，缺失时保持 unavailable。
- [x] **网络模式选择**：Viewer 支持本地直连、自动穿透、外网直连、外网中继和隧道中继；自动/外网直连默认遵守 Strict STUN，不自动切媒体中继（失败只提示手动切换，不静默改写模式）
- [x] **TURN 双边统一配置**：支持 `TURN_*` env、`signal-server/.env` 与本机 `WRD_TURN_JSON` / `~/.StockHub/turn.json`（env 覆盖 json）；signal-server 与 python-host 使用同一 fingerprint；Host LaunchAgent 注入 `TURN_*`（`scripts/lib-turn-env.sh`）
- [x] **会话级 Host TURN**：`relay` 会话必须装载 TURN；`auto`/`stun` 在 Strict STUN 下仍可省略 TURN；offer 携带 `networkMode`
- [x] **TURN 选择与自检**：网络面板展示配置来源/fingerprint/Host ready；支持一键「测试 TURN」（配置完整性、Allocate、双边一致性）；诊断 snapshot 含 `turnSelfTest`
- [x] **Strict STUN 自适应降载**：Viewer 根据 FPS、RTT、jitter buffer 和丢包识别弱直连链路，自动降为 540p/15fps、480p/12fps、360p/8fps，并通知 Host 调整采集档位
- [x] **自适应恢复**：连续 10 个良好样本且距离上次档位变化至少 15 秒后只升一级；每次降档必须由两个新的退化样本触发，避免旧统计重复决策和频繁振荡
- [x] **目标帧率采集节奏**：Host 按当前 target FPS 和入口的capture multiplier调整 MSS 抓屏频率，上限60 FPS；正常生产1倍路径的survival 8 FPS按8 FPS抓屏，兼容/实验2倍入口可为16 FPS，需记录实际入口与配置，不混算性能。
- [x] **主动 ICE 恢复**：直连媒体链路持续 0 FPS 或严重退化时，Viewer 在 Strict STUN 模式下最多主动尝试一次 ICE restart；自动恢复耗尽后明确失败并自动上报诊断。自动恢复有界，但不是唯一后续手段：用户可再手动触发端口搜索
- [x] **按需媒体暂停**：切换 Terminal 或用户手动暂停时立即停止屏幕 capture、编码和视频 payload；页面进入后台默认须持续 **5 分钟（300s）** 才停止采集，页面可见但无鼠标/键盘/触控活动默认 **30 分钟** 后暂停。Viewer 可分别配置两个前端阈值，输入 `0` 关闭对应自动暂停。WebRTC 保留 PeerConnection、ICE 和 DataChannel，tunnel 保留控制连接，Terminal Socket、PTY 和 admin 授权不受影响
- [x] **暂停期健康语义**：暂停和恢复中的预期 0 FPS 不触发质量降档、ICE restart 或自动重连；只有匹配当前 connection attempt（含 tunnel 的 connection-attempt-bind 权威）的恢复 ack 与一帧新渲染画面后才重新启用桌面输入。Terminal/page visibility 的自动 reason 不会覆盖 `manual-pause`
- [x] **失焦输入安全语义**：窗口失焦或页面隐藏时，桌面输入 DataChannel 为 `open` 则发送 keyboard reset；DataChannel 已关闭或不可用则 park 本地输入状态。短暂失焦不释放控制租约，也不制造无法自动恢复的 reset barrier
- [x] **手动 STUN 端口搜索**：控制栏「搜索端口」按钮是启动最多 500 轮全量 PeerConnection 重建的**唯一**触发；普通 WebRTC 失败不会自动进入该搜索。启动还要求当前 Viewer 持有 ACTIVE 控制租约；只读/切换中/reset-blocked/媒体暂停时严格无副作用。成功需 selected pair + 连续 3 次解码视频采样；UI 只显示数字 UDP 端口与轮次、不显示 IP；耗尽后不自动切 TURN 或 Socket.IO 媒体 tunnel。端口仍由系统分配（浏览器无本地 ICE UDP 端口选择 API，Host `aiortc` 绑定 0），不保证唯一端口，也不覆盖 Strict STUN 策略
- [x] **网络建议浮窗**：右下角浮窗根据当前模式、候选链路和 0 FPS 状态提示适用场景
- [x] **分辨率切换**：支持 540p / 720p / 1080p / 1440p；Viewer 必须将用户分辨率写入带会话身份和 `profileSequence` 的 media-profile 通道，Host 只接受该通道更新 capture 尺寸与 H.264 码率策略，避免尺寸与编码策略不同步。缓存 Viewer 的旧 resolution-change 由 Signal 在当前租约和 attempt 下转换为同一受序列约束的 profile 写入，不允许 Host 伪造序列
- [x] **缩放模式**：自适应(contain) / 填充(cover) / 拉伸(fill)
- [x] **状态显示**：顶部状态栏显示 FPS、延迟、分辨率和候选链路类型

### 3.2 鼠标输入

- [x] **移动**：Pointer Events 转发，坐标映射到远程屏幕
- [x] **点击**：`pointerdown` / `pointerup` 携带 `clickCount`；双击只产生两组 down/up，不额外发送 `dblclick` 动作
- [x] **滚轮**：wheel 事件转发（deltaX/deltaY）
- [x] **坐标映射**：`contain` 去除黑边、`cover` 反算被裁剪源区域、`fill` 直接线性映射
- [x] **多按钮支持**：左键、右键、中键
- [x] **低延迟传输**：鼠标移动优先通过无序、不可重传的 `input-move` WebRTC DataChannel 发送，避免高频移动事件排队
- [x] **拖拽恢复**：pointer capture 保证画面外释放仍可收到；cancel、失焦、隐藏、停用、断线或 Viewer 消失时通过幂等 `mouse/reset` 释放 Host 按钮状态

**约束**：
- 鼠标坐标使用相对比例 (0-1) 传输，Host 根据屏幕分辨率换算为绝对坐标
- 视频内容区域与元素区域可能不一致，前端必须以 `input-geometry.js` 的 object-fit 公式作为唯一坐标真相
- 鼠标移动事件可丢弃，点击、滚轮、键盘事件不可丢弃
- `Input.sendInput()` 只有在 DataChannel/Socket.IO 接受消息或明确丢弃高频 move 时才返回 input ID；没有可用 transport 时返回 `null`，不得进入延迟 pending map
- Host 可兼容接收旧 `dblclick`，但 Viewer 不再产生该动作；Quartz down/up 的 click state 只由 `clickCount` 驱动

### 3.3 键盘输入

- [x] **单键输入**：字母、数字、标点、功能键 F1-F12
- [ ] **组合键真实验收**：Command/Control/Shift/Alt 的 v2 状态机、batch 与 reset barrier 已有自动化覆盖；真实 macOS Quartz、IME 和长按验收仍待 Task12 执行
- [x] **虚拟按钮**：回车、上下左右方向键、复制(Command+C)、粘贴(Command+V)
- [x] **输入记录**：顶部状态栏实时显示发送的按键信息
- [x] **防重复绑定**：`Input.init()` 通过 `_listenersBound` 标志防止重复注册事件监听器
- [ ] **Windows 访问兼容**：Mac / Windows 模式会把 Windows 左右 Ctrl 归一化为对应 Meta；真实浏览器与 Quartz 组合键验收仍待 Task12 执行
- [x] **DataChannel 输入**：键盘和点击优先通过可靠有序 `input` WebRTC DataChannel 发送，Socket.IO 仅用于兜底

**关键技术约束**：
- 前端使用 `KeyboardEvent.code`（物理键位）映射到 macOS keyCode
- Web `keyCode`（ASCII 值）与 macOS `keyCode`（USB HID）不兼容，不可直接使用
- modifier 键（Control/Shift/Alt/Command）自己的 keydown / keyup **不应携带自己的 modifier flag**
- 虚拟按钮发送组合键时，必须发送完整的 4 步序列：modifier down → char down → char up → modifier up
- 键盘事件必须严格有序；不得以统一固定 sleep 取代状态机。只有 Quartz 实测证明需要时，才允许在 Host adapter 为特定 batch 步骤配置有界间隔
- 单字符映射需同时覆盖 lowercase / uppercase / shifted symbols（如 `a` / `A` / `!`）
- 注意：macOS keycode `0`（字母 `a`）在 Python 中为 falsy 值，判断键是否有效时必须使用显式布尔标志，不能直接用 `if not key_code:`
- 输入链路需记录 `transport`、Viewer 本地 pending RTT 和 Host adapter-await 时间，便于区分 DataChannel 与 Socket.IO 兜底路径；这些是各自边界的耗时，不冒充跨机器单向延迟或可见原生效果。`dom-received`、`gate`、`transport-send`、`ack`/`ack-timeout`、`lifecycle`/`recovery` 六阶段摘要共用同一有界诊断轨迹
- 桌面输入执行后必须独立返回 `input_ack`：浏览器同钟计算业务ACK往返，Host区分adapter-await、内部排队和实际应用。frame_timing只证明帧通知；输入后新捕获帧也不等于任意应用已产生可见效果。真正可见效果须有受控内容因果证据，缺测显示unavailable。2026-10-17 M1代码已拆分输入确认RTT、帧通知与可见效果：5秒窗口按当前attempt/generation/leaseEpoch统计，ACK观察10秒到期，作用域结束保存有界final摘要；Host用同一monotonic时钟分别记录排队、原生worker执行和adapter-await，未知值保持null。relay反馈只取Host提交至相同generation帧ACK的monotonic差，忽略客户端latency用于质量选择。离线测试不代表真实公网、设备或光学验收通过，可见效果在缺少受控因果证据时仍为未测量。DataChannel输入不经过Signal；`enqueued`是本地接受，`applied`是Host adapter成功，均不等于用户已看到效果。

#### 3.3.1 键盘协议、映射与兼容契约

- **映射边界**：物理按键只接受 `KeyboardEvent.code`。Host 当前精确支持 `KeyA-KeyZ`、`Digit0-Digit9`、`F1-F20`、Enter/Escape/Backspace/Tab/Space、方向/导航键、左右 Control/Alt/Shift/Meta、常用 ANSI 标点、`IntlBackslash`/`IntlYen`/`IntlRo`/`Lang1`/`Lang2`/`KanaMode` 及小键盘数字/运算键。`ContextMenu`、`Convert`、`NonConvert` 明确返回 `unsupported-code`；任何未列出的 code 也不得回退为字符猜测。文本输入只使用 `keyboard/text` 的 Unicode adapter，不冒充物理按键。
- **v2 envelope**：`schemaVersion: 2` 的键盘消息必须是 `keyboard/key`、`keyboard/text`、`keyboard/batch` 或 `keyboard/reset`，并带有效 `leaseId`、`leaseEpoch`、严格递增 `seq` 和有界 `inputIds`。`key` 使用 `down/up + code + location + repeat + modifiers + locks`；`batch` 在同一个 Host 串行队列中执行；`reset` 释放该 lease 的全部已按下按键并成为后续输入的确认屏障。
- **控制与认证**：Viewer 与 Host Socket.IO 都声明 `inputProtocolVersion`。v2 Viewer 只能在 Host 同样声明 v2 后获得控制；旧 Host 必须收到/返回 `host-protocol-too-old`，不得降级为无租约输入。direct WebRTC offer 和 tunnel Socket 输入都先经过已认证 Viewer 身份及 desktop-control lease。**严格单桌面 Viewer**：同一时刻只允许一个主 Viewer 会话；新 Viewer 连接会顶替旧 Viewer（旧页进入 superseded/断开，不得继续作为只读旁观者）。`relay-viewer` 只是主 Viewer 的媒体 relay companion，不能取得独立桌面控制权或发送输入。
- **长按与释放**：合法长按不以固定 8 秒阈值强制 keyup；lease heartbeat、Viewer/transport teardown、模式切换、失焦和显式 release 都进入同一 reset 路径。v2 接管 legacy controller 时，Host 必须先完成 `legacy-takeover` reset，再发新 grant。
- **v1 迁移**：`LEGACY_INPUT_COMPAT_ENABLED` 当前在 Signal Server 中固定为 `true`，不是环境变量，禁止用部署配置绕过 v2 约束。legacy direct/tunnel 的首个输入惰性申请同一 lease，只有 lease controller 的输入可转发；Host 的单个 `LegacyInputAdapter` 同时处理 legacy DataChannel 与 Socket 输入，transport 变化必须先应用 `transport-change` reset 再处理新事件。移除该常量的条件是：所有受支持 Viewer 和 Host 都声明 v2、连续发布周期内无 v1 连接、direct/tunnel/relay 的 v2 合约与真实 Host 验收均通过；移除后 v1 必须明确拒绝，不能恢复 env 开关。
- **脱敏与运行剩余项**：日志与诊断只保留协议版本、lease epoch、seq、动作、transport、payload byte count、input ID hash 与本机耗时，不记录 key/code/text、lease token 或坐标；业务 ACK 为了按既有协议关联请求，仍携带原有 `inputIds`，这不等于把原始 ID 写入日志或诊断。Task12 之前不把真实 Host/Quartz、长按、IME、ISO/JIS 和公网多 Viewer 运行验证标记为已完成。

> 2026-07-19 键盘专项整改：自动化状态机和协议迁移已覆盖 v2 lease、legacy 单控制者与跨 transport reset；完整真实运行证据和剩余门槛见 `docs/superpowers/reports/2026-07-19-remote-keyboard-mapping-stuck-key-systemic-analysis.md`。

### 3.4 移动端远程控制与验收

**访问入口约定**：手机、Pad 与桌面 Viewer 共用正式公网入口 `https://link.stockhub.wiki`，不因移动端输入能力引入第二个域名、端口、认证入口或信令协议。本机调试使用 `http://127.0.0.1:8080`；`*.trycloudflare.com` safe quick tunnel 只用于临时排障和辅助验证，不作为长期访问地址。`/tmp/wrd-safe-current-url.txt` 仅记录当前临时 quick tunnel，不能替代固定域名。

- [x] **输入复用**：触控点击、拖拽、滚动、软键盘文本和虚拟修饰键都复用现有 ACTIVE desktop-control lease、v2 envelope、ACK 和 reset barrier；不建立第二套移动协议或 lease。
- [x] **自动化回归**：触控点击/滚动与移动文本覆盖同一 `leaseId` / `leaseEpoch` v2 envelope；鼠标 move 不进入 keyboard pending；ACK 仅分别交给 mouse reset、keyboard transport 和 `LatencyMonitor` 一次；reset、隐藏/park、控制撤销和断连都会清理虚拟 modifier latch。
- [x] **既有origin浏览器验收 harness（非离线）**：`scripts/mobile_viewer_acceptance.py --base-url URL --password-env VIEWER_ACCESS_PASSWORD --out artifacts/mobile-viewer-acceptance.json` 会认证并连接操作者已经运行的 origin。每个场景使用独立 Playwright context；JSON 原子替换后再计算 `*.sha256`。不创建截图，artifact 不写入文本、按键、坐标、URL、token 或凭据；应用文本 Dock 与系统键盘证据分开，未观察到真实 viewport 收缩时系统键盘保持 `NOT RUN`。本轮没有运行此脚本或连接实际origin。
- [x] **严格离线整改套件**：`scripts/mobile_input_interaction_acceptance.py --out PATH [--browser chromium|webkit]` 只加载本地源码、阻断所有请求，不读取凭据、不提供base-url、不启动服务。`scope=offline-synthetic`；场景失败exit1，缺浏览器运行依赖exit2并写`NOT RUN`；2026-09-08 Chromium 运行的23个场景均为 `PASS`，且独立核对所有 checks 与网络安全字段。新增 modal compositionend 归属/超时 incident 场景已覆盖此前 R4 反例，独立复审通过；不把离线通过等同于真机输入或部署。结果见[输入恢复与诊断验收报告](../superpowers/reports/2026-09-07-input-recovery-observability-acceptance.md)及此前的[整改验收报告](../superpowers/reports/2026-09-06-mobile-input-interaction-remediation-acceptance.md)。
- [ ] **真实设备验收**：Android Chrome、iPhone Safari、iPad Safari 必须由实机执行点击、长按、双指滚动、IME、Emoji、布局与 Socket fallback。桌面触控模拟和 Node 测试不是实机证据。

#### 3.4.1 整改分支当前操作与实现边界（2026-09-08）

以下描述已提交的输入恢复整改代码；23场景离线套件通过，主线程和独立 scoped review 均确认 R4 归属缺口已关闭，原八项发现全部闭合。2026-09-08 已合入并 push main（`83a9f79`），本地 Signal/Host 重启后健康检查、Host 在线和新资源交付通过，tunnel 未变；完整证据见验收报告。已有 Viewer 页面需刷新加载新代码；真机、系统 IME、Quartz 和实际公网 Viewer 输入不由服务健康推断。

| 用户操作 | 当前行为 |
|---|---|
| 单指点 / 双点 | 抬手发左键 down/up；500ms、6px 范围内计算双击 |
| 拖动 / 长按 | 位移超过 8 CSS px 后在最初接触点down，再发当前位置move；550ms长按右键，抬手释放。外部几何变化取消旧手势并reset；空草稿的surface待确认提示不会撑高Dock、自取消拖拽 |
| 双指滚动 | 使用触点质心位移发送远端滚轮；不提供双指缩放；留下一指时仍保持滚动态 |
| 移动键盘 / 焦点 | 按触控能力显示入口；明确打开时聚焦textarea，连续帧/门禁同步不抢焦点。普通收起保留同一上下文草稿，只有原焦点仍有效且用户未另选焦点时恢复 |
| 草稿 / 重试 | 非组合input、compositionend走已有Unicode发送；拒绝的未发草稿留在当前页。已接受前缀不重发；普通ACK在途不限制正常连续输入。已有拒绝草稿需确认稳定后显式重试，不确定投递只能核对远端后放弃；恢复中的状态显示等待确认或失败，固定重试/草稿入口不会自动重放或清空；每轮至多16个Backspace并可取消 |
| 导航 / 切换输入入口 | textarea和工具栏共用游标接口；被接受的外部实体键、带modifier导航、普通modal提交等失效旧基线，拒绝/取消不清历史。surface down/up均确认且手势结束前，不向不确定目标发文本；ACK仅刷新，不自动补发草稿 |
| 虚拟修饰键 / 安全释放 | Shift/Ctrl/Alt/Cmd点击保持、再次点击沿原controller释放；pressed真相不由DOM替代。组合输入、pending或不确定状态不拦截已跟踪keyup/虚拟modifier OFF；文本提交前自动释放虚拟modifier |
| 剪贴板与输入法 | 复制/粘贴使用远端 Mac 剪贴板；“输入法”按钮切换远端输入法，不切换手机系统输入法 |
| 软键盘以外的文本入口 | 普通“文本输入”modal 可点发送，compositionend 也会自动提交并关闭；不是移动持续输入框 |
| 失焦 / 隐藏 / 断连 | 立即清理指针；按 DC 状态 reset 或 park 键盘及移动文本框。只有当前 lease/connection attempt 所拥有的 mouse 与 keyboard reset 正向 ACK 才能结束恢复等待；页面后台持续 5 分钟才停止媒体采集 |
| 手机 / 宽屏iPad布局 | ChromeLayout统一计算viewport、safe-area和Dock高度；触控且文本框可见时单行横滚键栏、普通控件收入更多。极小可用高度显示收起键盘/旋转提示，暂停新输入但保留安全释放和草稿；恢复尺寸不自动发草稿 |
| 全屏 | 以documentElement容纳状态栏、文本Dock、键栏和modal；全局退出不依赖桌面控制租约。API缺失/拒绝保留普通视图及编辑焦点并显示提示，不使用iOS video-only回退 |

触控最终转换为鼠标输入；软键盘最终发送 Unicode 文本；虚拟键/实体键发送物理键 code 或组合 batch。它们共享控制租约，鼠标与键盘各有自己的 seq、ACK 和 reset 状态。移动文本框的缓存不是远端文档或光标镜像。用户可见状态依次区分“等待 reset ACK”“恢复失败”和“已恢复”；有 pending/uncertain 草稿时保留内容，显式重试前不自动补发。

#### 3.4.2 历史发现与整改状态

2026-09-05基于`000547f`的复核曾在相关单测151/151通过时确认七项实际缺陷。历史定位和红态复现保留在[原问题报告](../superpowers/reports/2026-09-05-mobile-touch-keyboard-logic-review.md)，不改写为旧版本已通过。

- [x] F1 连续帧抢焦点：已实现焦点/门禁分离并有回归。
- [x] F2/F6 键盘占高重复、宽屏键栏缺失：已实现单点布局与触控能力派生，离线浏览器44组合、913项布局检查通过。
- [x] F5 失败草稿丢失：已实现本页草稿、有限删除事务、显式重试/放弃与lease隔离。
- [x] F3 导航/实体键/modal基线：已接统一事务及独立surface确认门禁。
- [x] F4 拖拽起点：已保留初始坐标、取消旧几何工作；主审追加修复提示引起的自取消。
- [x] F7 全屏控件缺失：已切换完整documentElement目标及全局退出，保留失败提示和焦点。
- [x] Task7严格离线浏览器集成与其 scoped review：已完成；四项覆盖缺口及恢复的组合键检查通过复审，无未解决P1/P2。以上勾选表示分支代码/离线验收，不等于 whole-branch review、真机或公网全链路验收。
- [x] 输入恢复与诊断离线套件：23个场景覆盖真实 click→blur→reset ACK→fresh input、重试/草稿入口、trace/timeout/deferred/blocked/release 负路径、browser→Signal、草稿精确保留、modal 自动组合提交、窄屏与 root fullscreen、Terminal 和 safe artifact/network checks；全部 `PASS`。这仍是 offline-synthetic 证据，不等于真机、Quartz、系统 IME 或公网全链路验收。
- [x] 最终诊断入口覆盖：modal compositionend 自动提交与 submit click 共用真实 DOM 归属及 finally 清理；不变的反例转为 1 send/来源事件存在/1 timeout/1 incident。独立复审关闭 R4，原自动提交、失败草稿保留和不重放语义不变。

按F编号的当前证据和剩余门槛见[整改验收报告](../superpowers/reports/2026-09-06-mobile-input-interaction-remediation-acceptance.md)。离线浏览器使用人工键盘inset和内存远端模型，没有连接真实Viewer/Host，不计入真实设备、Quartz或公网PASS。

**验收与隐私约束**：验收 JSON 只允许记录场景动作名称、transport、ACK 状态/RTT、pressed count、安全布局摘要、状态和无敏感原因；trace 的 input ID 只保留有界摘要/哈希，业务 ACK 仍按既有 wire contract 携带原有关联字段；不得记录文本、按键、剪贴板、密码、token、URL、事件坐标或原始 bounding box。网络拦截器的敏感标记计数只说明观察到的请求元数据，不替代 artifact allowlist 金丝雀验证。真实设备、实体键盘和 tunnel/public-path 结果必须与本地单元测试分开标记；没有操作者提供的既有 origin 时保持 `NOT RUN`，不得启动服务或重建 tunnel 来制造证据。

### 3.5 控制栏

- [x] **分辨率设置**：弹出模态框选择分辨率
- [x] **暂停/恢复**：暂停视频播放和输入
- [x] **断开连接**：断开 WebRTC 和 Socket.IO 连接
- [x] **缩放切换**：循环切换 contain/cover/fill
- [x] **显示/隐藏控件**：显式按钮隐藏/显示控制栏和虚拟按钮栏；已连接空闲时自动退避，退避不依赖 hover
- [x] **诊断日志**：弹出模态框显示浏览器控制台捕获的日志，可一键发送到服务端；连接失败时自动附带网络环境和链路摘要上送一份诊断
- [x] **输入恢复诊断**：按 `dom-received` → `gate` → `transport-send` → `ack`/`ack-timeout` → `lifecycle`/`recovery` 六阶段排查；DataChannel 输入绕过 Signal，不能以 Signal 无 relay 记录单独判定丢包。报告分别记录 Viewer enqueue、Host `applied`、业务 ACK 与 `visualFeedback`，不把它们混同为人眼效果
- [x] **刷新画面**：手动断开并重连 WebRTC，用于画面卡顿时快速恢复；会取消进行中的手动端口搜索
- [x] **搜索端口**：仅在 `auto` / `stun`、信令与 Host 在线，且当前 Viewer 为 ACTIVE controller 时可用；点击后变为「停止搜索」，最多 500 轮；状态区展示轮次与 Viewer/Host 数字端口（无 IP）；失去控制立即停止
- [x] **全屏控制**：网页端提供全屏按钮；documentElement 全屏时右上安全区始终保留唯一、至少 44px 的“退出全屏”按钮，一次点击即可退出，Esc 仍可用。API 缺失或拒绝时保留普通视图、编辑焦点和失败提示。
- [x] **顶栏与底部工具条**：顶栏高度与内容区起点绑定；已连接时第一层 Dock 只保留请求控制、文本输入、刷新、暂停/恢复、全屏和断开等主操作，缩放、分辨率、网络、端口、诊断和快捷键按输入/显示/网络/诊断分组进入“更多”；触控文本 compact 模式保持单行横滚键栏与 44px 命中区。
- [x] **Viewer Chrome 门禁**：连接前以“连接桌面”为主要操作，并以“未开始”显示初始状态和指标；signaling、媒体待出画、已连接、媒体卡顿和断开阶段按 capability 门禁刷新、暂停、断开、分辨率、网络、Terminal 与桌面输入动作。控制租约仍由 WebRTC 真相维护，控制切换中 fail-closed；网络顾问仅在真实连接后显示。
- [x] **Viewer 几何与空闲退避**：顶栏实际高度与画面/Terminal起点关联，非managed布局保留`dvh`/`vh`回退；touch桌面managed模式统一计算五个定位属性，不重复扣键盘占高。已连接且无菜单/弹窗/移动编辑状态时2.5秒无底部活动自动退避；移动文本visible/composing/pending/blocked暂停退避。
- [x] **自动重连**：WebRTC ICE / PeerConnection 断开或失败后，Viewer 自动重建连接；自动/外网直连模式先降载和 ICE 恢复，自动恢复耗尽后明确失败，不自动切 TURN 或媒体 tunnel，也**不**自动启动 500 轮端口搜索
- [x] **Host 控制面恢复**：Signal Server 重启后，Host 丢弃旧 Socket.IO client，重新登录获取新的 15 分钟 Host token 并自动注册；不得要求人工重启 Host
- [x] **网络模式**：控制栏提供网络模式按钮，切换后自动重连并更新浮窗说明；切换模式会取消手动端口搜索

### 3.5 Host 本机浮动提示

- [x] **连接提示**：Host 本机右下角显示浮动窗口，展示访问者和在线用户数
- [x] **输入提示**：实时显示接收到的键盘指令
- [x] **动效**：连接和输入提示支持淡入淡出
- [x] **降级运行**：可通过 `WRD_DISABLE_OVERLAY=1` 禁用浮动提示

### 3.6 认证

- [x] **密码登录**：Viewer 通过网页登录，服务端使用 bcrypt 校验输入密码
- [x] **JWT Token**：Viewer 登录后签发 24h token；Host 使用独立接口签发 15m host token
- [x] **Socket.IO 认证**：连接时校验 Bearer token，服务端以 JWT 内的角色为准
- [x] **角色区分**：Viewer 与 Host 使用不同认证入口和不同角色令牌
- [x] **WebRTC 配置鉴权**：`/api/webrtc-config` 需要已登录的 Bearer token 才可访问

### 3.7 Web Terminal

- 说明：本节中 `[x]` 表示当前共享 Terminal 已落地的运行语义；`[ ]` 表示仍保留为后续增强项或独立交付项。

- [x] **Terminal tab**：在现有 Viewer 页面中增加 Terminal tab，用户无需离开当前网页
- [x] **二次授权**：Viewer 登录后，Terminal 需要单独的 admin 二次授权
- [x] **共享授权入口**：完成 Terminal admin 二次授权的浏览器可以接入共享 shell session pool，不把 PTY 绑定到单一浏览器
- [ ] **完整 shell**：Terminal 直接连接本机完整 shell，不限制在项目目录
- [x] **共享会话附着**：多个浏览器可同时附着到同一个共享 Terminal 会话，输入立即作用到同一个 shell
- [ ] **断网重连**：浏览器断网后自动重连到原来的 Terminal，会话和上下文保留
- [x] **浏览器断开不销毁**：关闭 Terminal tab、关闭 Viewer 页面、桌面 `断开连接` 或网络模式切换，都只会断开当前浏览器，不会销毁共享 PTY
- [x] **手动关闭才销毁**：共享 Terminal 会话默认一直保留，直到显式关闭或服务重启
- [x] **presenter/observer 控制语义**：presenter 断开时显示「控制权正在复位」，输入冻结直到 reset ack；非 presenter detach 只离开观察。已将 presenter 更新从 `session_attached` 拆出，已附着会话再次激活不会自动抢 presenter；真实双浏览器交接仍需独立验收
- [x] **断线状态文案**：Terminal Socket 断线显示「正在重新附着」；在真实单/双浏览器验收完成前，不把自动恢复承诺为已交付能力
- [x] **运行时状态归属**：`TerminalPanel` 是 session、presenter、attach 和生命周期状态的运行时 owner；`createTerminalSessionFsm` 仅为确定性测试 seam，不是生产状态真相
- [x] **资源保护**：会话数超过软阈值时提示；默认硬上限为 8 个 PTY session，达到上限拒绝新建但不影响现有会话。每会话 replay 默认 256 KiB，超大 output chunk 现在按 UTF-8 边界保持硬上限，可配置 idle timeout 回收超时且无人附着的会话
- [x] **环境确定性**：PTY 使用 allowlist 环境和 no-rc interactive shell；PATH 固定包含 Homebrew Python 3.11 libexec，`WRD_TERMINAL_PATH_EXTRA` 仅允许已存在绝对目录，服务密钥和代理/API 凭据不继承
- [x] **PTY 生命周期**：`starting/running/exited/failed/closed` 状态独立于 observer presence；非 running 状态禁止输入和成功 ack，spawn/timeout/exit/close 使用稳定错误码和一次性通知，startup timeout 已接入异步清理与 quarantine/retry
- [x] **流控与背压**：每 observer 输入 token bucket、64 KiB 单消息限制和 ack 驱动输出队列；慢 observer 单独 detach，正常 replay chunk 完整保留，超大 chunk 按有界 UTF-8 策略处理，其他 observer 与共享 PTY 不受影响
- [x] **有界指标**：admin-only `/api/admin/terminal/metrics` 返回固定计数器、有界 latency p50/p95、transport 分桶和 pool 容量，不包含原始 IO。`WRD_TERMINAL_RECORD_IO=1` 仅开启 metadata 记录
- [x] **传输策略**：默认 WebSocket-only；`WRD_TERMINAL_ALLOW_POLLING=1` 才启用 polling，两个 transport 的延迟样本分开统计
- [x] **桌面 Viewer 信令**：Socket.IO **WebSocket-first + polling fallback**（`transports: ['websocket', 'polling']`，connect timeout ≤5s）。Terminal 仍默认 WebSocket-only，仅 `WRD_TERMINAL_ALLOW_POLLING=1` 时启用 polling。
- [x] **诊断控件**：critical path 保留最小日志采集与诊断按钮壳；完整诊断面板可 deferred 加载，加载前按钮 disabled，失败显示“诊断重试”，禁止可点击无响应。
- [x] **同钟延迟指标**：`socketRtt`、`inputAckRtt` 只使用浏览器本地 pending 时钟；`serverProcessMs` 只在 Signal Server 内部相减，不混用浏览器与服务端 wall clock
- [x] **密码安全回显**：首批普通输入只作为隐藏 probe；确认远端 shell 实际回显后才允许后续本地回显。Enter、控制键、alternate-screen、断线和重连均清零 confidence
- [x] **关闭竞态保护**：session 关闭后的迟到 input/resize 返回稳定 `terminal_session_not_found` 并记录脱敏拒绝元数据，不得终止 Signal Server 或影响新 session
- [ ] **开发映射**：开发页应通过受保护的 `https://dev.link.stockhub.wiki` 访问同一套 Terminal 服务；部署细节和代理契约以部署文档为准，更强的运行时隔离仍是后续工作
- [x] **审计日志**：Signal Server 记录 Terminal admin 登录、socket 连接、创建、附着、断开、关闭、拒绝和错误的结构化审计事件
- [ ] **独立实现**：优先使用 `@xterm/xterm` + `node-pty` + Socket.IO 的内嵌方案，不默认引入 WeTTY / ttyd 独立服务

### 3.7.1 Terminal 优化 review（2026-09-19）

本次代码和页面 review 已形成独立 Spec/Plan：

- Spec：`docs/superpowers/specs/2026-09-19-terminal-review-optimization-design.md`
- Plan：`docs/superpowers/plans/2026-09-19-terminal-review-optimization-plan.md`
- Review 证据：`docs/superpowers/reports/2026-09-19-terminal-code-page-review.md`
- 整改验收：`docs/superpowers/reports/2026-09-19-terminal-review-optimization-acceptance.md`

代码整改已完成并通过自动化测试：presenter 事件回环、WebRTC answer listener 清理、replay 硬上限、PTY startup timeout 回收、admin 密码固定时间比较、session title 边界和移动端布局优化均已落地。真实双浏览器、公网入口、物理 macOS 输入和 tunnel 路径继续保持独立 `NOT RUN`/实际结果记录。

**Terminal 安全约束**：
- Terminal 默认关闭，必须显式开启
- Terminal 使用独立 admin 密码，不复用普通 Viewer 密码
- admin 授权只保存在浏览器 session 内，不默认写入持久 localStorage；已授权浏览器仅获得共享会话的附着权限，不拥有浏览器私有 PTY
- Terminal **默认**不走 STUN / TURN / WebRTC DataChannel，只走 HTTPS / WebSocket（Socket.IO）
- [x] **可选** Terminal 传输 `webrtc-turn`（DataChannel + 与桌面同一 TURN，`node-datachannel` 网关）：须显式选择、可测试；失败必须明确报错，不得静默回退或假装在线
- 不默认记录完整命令和输出内容，避免泄露密钥
- 如果 shell 启动失败、权限不足或资源压力过高，必须明确报错或提示，不允许静默降级

**安全约束**：
- `JWT_SECRET` 必须通过环境变量配置，禁止提交示例占位值或继续依赖仓库内泄露旧值
- Viewer 登录密码读取 `VIEWER_ACCESS_PASSWORD`，兼容回退到 `ACCESS_PASSWORD`
- Host 独立凭据读取 `HOST_SHARED_SECRET`，兼容回退到 `HOST_PASSWORD` / `ACCESS_PASSWORD`
- Input relay 与 diagnostic relay 仅允许 viewer 派生角色发送
- Host 端默认开启 TLS 校验；仅本地开发场景可通过 `WRD_INSECURE_SKIP_TLS_VERIFY=1` 放宽 localhost 校验
- 诊断日志默认不落仓库；若开启 `WRD_ENABLE_DIAG_PERSIST=1`，仅写入系统临时目录并使用脱敏后的内容
- Signal Server 默认记录结构化运行日志；Viewer 诊断、Terminal 审计、Host 摘要应共享稳定的事件包结构和关联 ID
- Terminal 默认只记录结构化审计事件，不记录完整 IO 原文；仅在 `WRD_TERMINAL_RECORD_IO=1` 时允许详细 IO 记录
- Host 默认只记录浏览器诊断摘要；仅在 `WRD_HOST_VERBOSE_DIAGNOSTICS=1` 时允许逐行输出 Viewer 详细日志
- Viewer、Host 和 Signal Server 默认不记录 key、code、文本、鼠标坐标或完整 input payload；日志与诊断只保留 action、transport、payload byte count、input ID hash 和本机耗时。既有业务 ACK 为关联请求仍携带原始 `inputIds`，但不得把它们写入日志、trace 或诊断持久化；Viewer 控制台与自动诊断日志同样只保留输入元数据
- `inputProtocolVersion`、lease epoch 和 seq 可作为不含秘密的协议诊断元数据记录；lease token、键值、文本和坐标仍必须脱敏
- Host/Signal/Terminal audit file 使用 `WRD_LOG_MAX_BYTES` / `WRD_LOG_BACKUP_COUNT` 轮转，默认 10 MiB / 3 个备份
- `host_event_loop_lag` 只记录有界状态/资源摘要，20ms 为 warning、100ms 为 critical，普通告警按 5 秒聚合

### 3.8 稳定性整改约束（2026-09-28）

- [x] Host H.264 policy 提供稳定 fingerprint；固定 Relay policy 的瞬时码率请求必须返回有界 `no-op`，不得反复重开同一编码器
- [x] 媒体应用按 `connectionAttemptId + generation + fingerprint` 去重，旧 attempt/generation/profile sequence 不得覆盖当前编码器
- [x] `applied=false` 继续表示尚未由真实 codec 首帧证明生效；日志增加 setter 来源和抑制计数，不把赋值当作成功
- [x] Peer、capture track、sender、frame trace 和生命周期任务在断连/新 offer 后释放；资源摘要只保留计数和状态
- [x] 控制恢复继续使用双 reset、当前 attempt/lease epoch/input id/seq 校验和 fail-closed barrier；reset retry 有界且 blocked 原因可观测
- [x] 诊断 summary 对 transport failure、reset ACK 过期、输入事件丢弃和控制复位等待提供脱敏告警码
- [x] 公网、真实 TURN、浏览器和物理 macOS 输入仍以独立验收结果记录，未执行项必须标记 `NOT RUN`

### 2026-12-26 控制恢复与页面交互

- 登录页只校验访问密码。登录组件加载 5 秒后仍未就绪时提供重新加载入口。进入 Viewer 后由用户点击「连接桌面」。核心资源加载或身份验证期间最多保留一次启动意图。两者均就绪才执行，核心加载超时或验证失败后清除意图，迟到的成功响应不能启动桌面。
- 等待信令、主机和控制权仍受初连 72 秒可见激活总预算约束。超时要说明等待对象。独立的 30 秒协商计时不得在无控制权时新建。撤销授权时取消该次计时，保留仍在使用的通道回调。同代启动短断接续不重置原期限。
- 已建立的外网中继会话遇到同一故障，连续自动重建最多 5 次，协商失败同样计入。稳定出画或手动重试后重置。停止时同屏提供重试、取消、网络设置。不会自动改网络模式。取消恢复保留登录。
- 没有实际按下记录的鼠标抬起不得单独发送。其他写入返回序号缺口时只保留本轮合法在途复位的确认范围。双确认通过前显示复位状态并禁用远端写入快捷操作。释放、查看草稿与申请控制分开。重新授权后原草稿仍需人工处理。只读出画不能清除等待控制提示。
- 触控顶栏与全屏保留紧凑连接、控制状态和退出入口。结束共享终端前显示会话名和已知连接人数或缺测提示。取消、仅离开均不结束会话。断线、切换、失去附着或目标关闭后原确认失效。
- 服务端区分关键帧请求跳过、Socket.IO 发出、后续解码恢复。巡检仍优先本机及正式入口健康检查，其余三项资源轮流优先。未执行、执行超时和探测进程故障都保留未知状态，不触发新恢复策略。

实现及验收范围见[验收记录](../superpowers/reports/2026-12-26-viewer-recovery-acceptance.md)。

2026-12-17 输入恢复补充

- 已持有控制权的当前页面收到更新代次的过期撤销时停止写入。前台、Host 在线且确认空闲后自动申请一次。主动放弃、被其他控制者替换、重置锁定时不自动申请。新授权代次不能继承旧页面的输入序号。
- 同一故障自动释放并重新获取控制最多一次。旧租约释放包丢失时仅允许对明确重授的同一租约补发一次带身份的释放。双复位通过才重置故障预算。连续失败必须提供手动恢复，不能反复重连或重放旧操作。
- Signal 拒绝可关联的复位应立即告知原页面。过期、混合 ID、超出已发序列或明确不匹配的尝试不能解锁。区分本地未发出、Signal 拒绝、Host 回执及页面确认。离线验证和部署情况见[处理记录](../superpowers/reports/2026-12-17-input-lease-recovery-execution.md)。

2026-10-16 控制恢复补充（源码与离线验证，不代表部署验收）：

- 可靠 DataChannel 即使仍为 `open`，鼠标 down/up ACK 超时也必须停止信任该通道；后续可靠输入转 Socket.IO，鼠标/键盘双 reset 的当前身份 ACK 均确认后恢复输入，不能重放不确定投递的点击或文本。
- 同页面信令短断保留原租约的序号，但冻结所有本地输入入口；Signal 必须等 Host 确认旧/新 socket 身份迁移后才重授控制。迁移拒绝/超时回到既有 reset barrier，旧 ACK 不得复活旧会话。
- 新 PeerConnection 就绪时，对同 attempt/generation 尚未确认的 active 媒体恢复请求只补发一次，不取消 manual-pause/terminal-active。主动暂停与后台页面不报首帧等待超时；恢复等待仍以匹配 ACK 与新帧为准。
- 控制事件日志必须保留事件名、原因、epoch 与脱敏关联信息，不能退化为无内容的 `unknown` 事件。

---

## 4. 部署需求

### 4.1 环境变量

| 变量 | 所属组件 | 说明 |
|------|---------|------|
| `JWT_SECRET` | signal-server | JWT 签名密钥 |
| `VIEWER_ACCESS_PASSWORD` | signal-server | Viewer 网页登录密码 |
| `HOST_SHARED_SECRET` | signal-server / python-host | Host 登录 `/api/auth/login/host` 使用的共享密钥 |
| `ACCESS_PASSWORD` | signal-server / python-host | 兼容回退密码，仅用于兼容旧配置，不建议继续作为正式开源配置 |
| `HOST_PASSWORD` | signal-server / python-host | Host 凭据兼容回退项，仅用于旧环境迁移 |
| `PORT` | signal-server | 服务端口，默认 8080 |
| `SERVER_URL` | python-host | Host 连接 Signal Server 的地址，默认 `http://127.0.0.1:8080` |
| `WRD_DISABLE_OVERLAY` | python-host | 设置为 `1` 时禁用 Host 本机浮动提示 |
| `WRD_INSECURE_SKIP_TLS_VERIFY` | python-host | 仅本地开发时允许放宽 localhost 的 TLS 校验 |
| `WRD_ENABLE_DIAG_PERSIST` | signal-server | 设置为 `1` 时把脱敏后的诊断日志写入系统临时目录 |
| `WRD_LOG_LEVEL` | signal-server | 结构化运行日志级别，默认 `info` |
| `WRD_LOG_FORMAT` | signal-server | 结构化运行日志格式，默认 `jsonl` |
| `WRD_LOG_DIR` | signal-server | 可选运行日志目录配置；不改变默认 stdout/stderr 输出语义 |
| `WRD_LOG_MAX_BYTES` | signal-server / python-host | 单个运行日志文件上限，默认 `10485760`（10 MiB） |
| `WRD_LOG_BACKUP_COUNT` | signal-server / python-host | 日志备份数量，默认 `3` |
| `STUN_URLS` | signal-server / python-host | 逗号分隔的 STUN URL，默认使用 Google STUN |
| `TURN_URLS` | signal-server / python-host | 逗号分隔的 TURN/TURNS URL，用于外网中继；须与 Host 一致 |
| `TURN_USERNAME` | signal-server / python-host | TURN 用户名 |
| `TURN_CREDENTIAL` | signal-server / python-host | TURN 密码/凭证 |
| `WRD_TURN_JSON` | signal-server / python-host（注入） | 可选本机 TURN JSON 绝对路径；默认可读 `~/.StockHub/turn.json`；优先级低于已设置的 `TURN_*` |
| `WRD_ENABLE_TERMINAL` | signal-server | 是否启用网页 Terminal，默认 `0` |
| `WRD_TERMINAL_ADMIN_PASSWORD` | signal-server | Terminal 二次授权密码 |
| `WRD_TERMINAL_SHELL` | signal-server | 默认 shell，推荐 `/bin/zsh` |
| `WRD_TERMINAL_CWD` | signal-server | Terminal 默认工作目录 |
| `WRD_TERMINAL_SOFT_WARN_SESSION_COUNT` | signal-server | 会话数软提示阈值，默认 `4` |
| `WRD_TERMINAL_MAX_SESSIONS` | signal-server | PTY session 硬上限，默认 `8` |
| `WRD_TERMINAL_REPLAY_BUFFER_BYTES` | signal-server | 每个 session replay buffer 上限，默认 `262144`（256 KiB） |
| `WRD_TERMINAL_IDLE_TIMEOUT_MS` | signal-server | 会话空闲超时，默认 `0` 表示不自动销毁 |
| `WRD_TERMINAL_STARTUP_TIMEOUT_MS` | signal-server | PTY 启动超时 |
| `WRD_TERMINAL_PTY_KILL_WAIT_MS` | signal-server | PTY 清理等待异步 `onExit` 的时间，默认 `200` ms；范围由配置校验限制 |
| `WRD_TERMINAL_AUDIT_LOG` | signal-server | 可选 Terminal 独立审计 JSONL 文件路径；为空时仍进入统一运行日志 |
| `WRD_TERMINAL_PATH_EXTRA` | signal-server | 冒号分隔的已存在绝对 PATH 目录；重复、空项和非法路径启动时拒绝 |
| `WRD_TERMINAL_ALLOW_POLLING` | signal-server | 是否允许 Terminal Socket.IO polling fallback，默认 `0` |
| `WRD_TERMINAL_INPUT_BYTES_PER_SECOND` | signal-server | 每 observer 输入 token bucket 速率，默认 `65536` |
| `WRD_TERMINAL_INPUT_BURST_BYTES` | signal-server | 每 observer 输入 burst，默认 `131072` |
| `WRD_TERMINAL_MAX_OBSERVER_QUEUE_BYTES` | signal-server | 每 observer ack 驱动输出队列，默认 `524288` |
| `WRD_TERMINAL_MAX_IN_FLIGHT_CHUNKS` | signal-server | 每 observer 未确认输出 chunk 窗口，默认 `32`；高 RTT 可调低做 stop-and-wait |
| `WRD_TERMINAL_MAX_IN_FLIGHT_BYTES` | signal-server | 每 observer 未确认输出字节窗口，默认 `65536` |
| `WRD_TERMINAL_RECORD_IO` | signal-server | 是否记录 metadata（不记录原始命令/输出），默认 `0` |
| `WRD_HOST_VERBOSE_DIAGNOSTICS` | python-host | 是否额外逐行输出 Viewer 诊断日志，默认 `0` |

`LEGACY_INPUT_COMPAT_ENABLED` 是 Signal Server 源码中的迁移常量，不是环境变量；不得在运行配置中添加同名开关。

### 4.2 启动顺序

重启恢复：Signal、Host、正式 named tunnel、awake、watch 使用 `~/Library/LaunchAgents/` 中的持久配置，在该用户登录 macOS 后自动加载。Signal 保留 Interactive；Signal/正式 connector 的进程退出由 launchd KeepAlive（10 秒节流）恢复，存活 connector 的健康故障仍受原 watcher 的 180 秒/每小时最多两次门槛限制。`scripts/install-reboot-autostart.py --check` 只读核对配置与运行，`--install` 只保存配置，不启用/启动/重启服务。后续服务维护不能将持久配置退回临时 submit。quick tunnel 不加入自启，旧系统 token daemon不恢复。FileVault 解锁前、登录前、手工锁定会话及重启前的内存 Terminal 会话不在恢复承诺内。离线测试与真实重启、公网画面和输入分开验收；详见 [设计](../superpowers/specs/2026-10-26-reboot-autostart-design.md) 与 [执行记录](../superpowers/reports/2026-10-26-reboot-autostart.md)。

1. 启动防睡眠服务：`scripts/install-awake-keeper.sh`（一次性安装）或 `scripts/run-awake-keeper.sh`
2. 启动 Signal Server：`node server.js`
3. 检查已有 Cloudflare Tunnel（暴露 `127.0.0.1:8080`）；普通启动不自动启动、恢复或替换 quick tunnel；若旧版 quick-tunnel LaunchAgent 仍处于加载状态，只禁用并 bootout 该旧自动任务，不删除 URL 文件
4. 启动 Python Host：`python host.py`（使用 `HOST_SHARED_SECRET`，兼容回退到 `HOST_PASSWORD` / `ACCESS_PASSWORD`）
5. 浏览器访问页面，输入 Viewer 密码登录
6. 每次本地服务启动或重启后，运维侧必须从运行配置回报 `VIEWER_ACCESS_PASSWORD` 和 `WRD_TERMINAL_ADMIN_PASSWORD`

默认推荐使用：

```bash
./scripts/start-safe-wrd.sh
```

该脚本只会复用和检查当前仓库自己的 `signal-server`、Host LaunchAgent、safe quick tunnel；quick tunnel 缺失或失效时只报告，不自动启动、恢复或替换。

入口口径需要明确区分：

1. 正式公网入口统一使用 `https://link.stockhub.wiki`
2. safe quick tunnel / `trycloudflare` 仅用于调试、临时排障和固定域名不可用时的辅助验证
3. 用户不应保存或依赖临时 quick tunnel URL 作为长期访问地址

其中 Host 的启动语义为：

1. `scripts/start-safe-wrd.sh` 与 `scripts/restart-host.sh` 都会安装并启用 `com.webremotedesktop.host` LaunchAgent
2. LaunchAgent 先运行 `scripts/run-host-launchctl.sh`
3. wrapper 先等待 `signal-server /health` 成功
4. wrapper 再预检 `HOST_SHARED_SECRET` 对 `/api/auth/login/host` 的认证成功
5. 只有上述前置条件都满足，才真正启动 `python-host/host.py`

因此在 signal-server 未就绪或 Host 凭据不正确时，不会再反复拉起 `host.py` 与本机浮窗，只会停留在 wrapper 等待阶段。

若只需要本机访问、不需要公网入口，再改用：

```bash
./scripts/restart-host.sh
```

这条路径同样会重新注册并 kickstart `com.webremotedesktop.host` LaunchAgent；这是当前产品设计的一部分，而不是异常副作用。

停止该安全链路时，使用：`./scripts/stop-safe-wrd.sh`。它只会停止安全启动脚本记录过的 PID，不会清理其他项目进程。
查看该安全链路状态时，使用：`./scripts/status-safe-wrd.sh`。它只读取安全 PID / URL 文件，并检查本地 `8080` 与公网 `/health`；不得调和 PID 文件或从 archive/log 恢复当前 URL。

当前 safe quick tunnel 调试地址会写入：

```bash
/tmp/wrd-safe-current-url.txt
```

如果当前 quick tunnel 不可达，或日志出现 `Unauthorized: Tunnel not found`，这只是诊断结果，不是重建授权；普通启动/恢复不得 kill、停止、重启或重建 quick tunnel，只有用户明确要求重建 tunnel / 重新生成公网地址时才可执行重建。
同时，`scripts/run-safe-quicktunnel.sh` 是 safe URL 的唯一 publisher：拿到 trycloudflare URL 后，必须先确认 `/health` 返回 2xx 且 JSON `status=ok`，才允许原子写入 `/tmp/wrd-safe-current-url.txt` 与 archive。3xx、404、429、5xx 或错误内容均不可交付。

需要特别说明：地址文件中已经写出 trycloudflare URL，只能说明 `cloudflared` 已拿到一个临时地址，**不能直接视为公网可用**。对外提供前仍应检查：

1. tunnel 进程仍然存活
2. trycloudflare 子域名已经可以解析
3. 该 URL 能返回 HTTP 响应
4. 若 `curl -I -L` 返回 `Could not resolve host` 或 `HTTP 530`，都按“当前 quick tunnel 入口不可交付”处理，不应误判成 `signal-server` 或 Host 的本地故障

若本机同时运行 `/Users/macstudio1/AI/Claude/StockHub`，推荐优先使用 `scripts/run-safe-quicktunnel.sh`。该脚本只写入 `/tmp/wrd-safe-quicktunnel.pid`、`/tmp/wrd-safe-quicktunnel.log`、`/tmp/wrd-safe-current-url.txt`，不会清理其他项目的进程；quick tunnel 过期时只报告失效，并遵循上面的 quick-tunnel 禁止自动替换约定。

若在短生命周期自动化 shell 中执行 safe quick tunnel，后台子进程可能在父 shell 结束后被回收；此时应改为在用户自己的常驻终端中执行，或改用固定域名隧道。

固定域名与开发子域要求：

- 正式入口保持 `https://link.stockhub.wiki -> 127.0.0.1:8080`
- 可选开发入口使用 `https://dev.link.stockhub.wiki -> 127.0.0.1:5173`
- `dev.link.stockhub.wiki` 必须单独受 Cloudflare Access 保护
- `5173` 不是正式入口，也不是启动阻塞依赖；正式服务仍以 `8080` 为唯一主入口
- `dev` 页面对接同一套 `8080` 后端能力，因此当前阶段提供的是入口隔离，不是运行时隔离

### 4.3 目录结构

```
WebRemoteDesktop/
├── launchd/              # macOS LaunchAgent 配置
│   └── com.webremotedesktop.awake.plist
├── scripts/              # 启动和运维脚本
│   ├── install-awake-keeper.sh
│   ├── run-awake-keeper.sh
│   ├── run-host-launchctl.sh
│   └── run-quicktunnel.sh
├── signal-server/       # Node.js 信令服务器
│   ├── server.js
│   ├── routes/auth.js
│   ├── websocket/signaling.js
│   └── .env
├── python-host/         # Python 屏幕捕获 + 输入执行
│   ├── host.py
│   ├── input_handler.py
│   ├── h264_videotoolbox_encoder.py  # H.264 硬件编码器 (monkey-patch)
│   └── requirements.txt
├── web-client/          # 浏览器前端
│   ├── index.html       # 登录页
│   ├── viewer.html      # 控制台
│   ├── css/
│   └── js/
│       ├── auth.js
│       ├── webrtc.js
│       ├── input-trace.js   # 有界、脱敏的关键路径轨迹
│       ├── touch-input-adapter.js
│       ├── mobile-text-input.js
│       ├── input.js
│       ├── ui.js
│       ├── diagnostic-core.js # 关键路径日志采集 + 诊断按钮壳
│       └── diagnostic.js      # deferred 诊断模态框/发送
└── docs/需求文档/
    └── WebRemoteDesktop-需求文档.md
```

---

## 5. 已知限制

- **平台限制**：Host 端仅支持 macOS（依赖 Quartz 和 MSS）
- **编码性能**：已切换为 H.264 VideoToolbox 硬件编码，CPU 占用大幅降低
- **辅助功能权限**：Host 需要 macOS 辅助功能权限才能执行输入
- **浏览器限制**：某些系统级快捷键（如 Command+Tab）无法被浏览器捕获
- **视频延迟**：WebRTC 浏览器端 jitter buffer 默认较大，已通过 `jitterBufferTarget = 0` 优化
- **Relay 画质闭环**：RTP 时钟、canonical FPS、恢复身份和 paint/编码观测已落地；默认 relay-peak-sliced-v1 已离线通过标准 20fps 1280x720/1152x720 与 1920x1080/1728x1080 的 fresh-codec 质量和耗时门槛，并移除 legacy 的约 1Hz 应用层 IDR 节奏。其它 resolution 或 FPS 回退 on-demand；on-demand/legacy 可回滚，balanced 继续拒绝。安全网单次 IDR、真实 TURN 连续播放、正式公网、丢包和物理设备仍未标记通过，须受控 rollout 后确认连续出画、恢复正常和成本无回归。
- **跨网络访问**：Cloudflare Tunnel 只承载网页和信令，WebRTC 媒体默认仍尝试直连；跨 NAT/防火墙环境需要配置 TURN 并**手动**选择外网中继才能稳定投屏
- **当前部署策略**：正式公网入口为 `https://link.stockhub.wiki`。公网媒体默认 Strict STUN；自动恢复有界耗尽后明确失败。用户可手动：① 外网中继（TURN，须 Viewer+Host 双边配置）② JPEG tunnel fallback ③ `auto`/`stun` 下「搜索端口」最多 500 轮。固定域名与媒体是否直连/是否走 TURN 无关。TURN 全链路设计见 `docs/superpowers/specs/2026-07-20-turn-integration-design.md`
- **系统分配端口**：浏览器没有选择本地 ICE UDP 端口的 API；Host `aiortc`/`aioice` 绑定端口 `0` 由 OS 分配。手动端口搜索不保证唯一端口，也不能替代可控的 Host UDP 端口范围与路由器转发方案
- **Cloudflare Tunnel**：trycloudflare 临时域名会过期；`/tmp/wrd-safe-current-url.txt`（旧脚本的 `/tmp/wrd-current-url.txt`）仅用于临时排障时读取当前 quick tunnel 地址，不是正式入口，也不得写入长期材料；正式访问使用命名隧道固定域名 `https://link.stockhub.wiki`
- **Formal watch**：`com.webremotedesktop.fixed-watch` 只监视并按预算重启 `wrd-tunnel` 命名隧道；不触碰 trycloudflare、`signal-server` 或 Host。正式 connector 的手动重启与升级也必须使用 formal-only 脚本
- **开发子域**：`dev.link.stockhub.wiki` 只作为可选开发入口；其边缘访问由 Cloudflare Access 单独保护，但默认仍通过 proxy 复用 `8080` 后端能力
- **Terminal 权限**：网页 Terminal 默认关闭；启用后必须使用独立 admin 密码，且同一浏览器会话内的多个 Terminal 共享授权
- **Terminal 会话**：Terminal 是共享 shell session pool。多个浏览器可以同时附着到同一个会话并共享输入；关闭 Viewer 页面、桌面断开连接或切换网络模式都不会销毁 PTY，但服务重启会结束这些内存态共享会话
- **重启语义**：在 safe quick tunnel 仍存活时，单纯重启 `signal-server` / `python-host` 默认复用现有 tunnel，因此公网地址通常不变；只有显式停 tunnel、用户明确授权后的 tunnel 重建或切换入口模式时才变化
- **运维约束**：如果当前 quick tunnel 不可达，或日志出现 `Unauthorized: Tunnel not found`，这只是诊断结果，不是重建授权；普通启动/恢复不得 kill、停止、重启或重建 quick tunnel，只有用户明确要求重建 tunnel / 重新生成公网地址时才可执行重建。当前有效公网地址以 `/tmp/wrd-safe-current-url.txt` 为准
- **可达性校验**：trycloudflare 地址写入文件后，仍需额外校验进程存活、DNS 解析和 `/health` 2xx JSON 内容，不能仅凭“拿到 URL”或“任意 HTTP 响应”判断公网入口成功
- **状态只读**：`status-safe-wrd.sh` 和 service helper 的 status 只检查，不恢复 URL、不调和 PID；URL 只能由 tunnel supervisor 验证后发布
- **自动化环境**：在短生命周期自动化 shell 中启动 quick tunnel 时，后台子进程可能被父 shell 退出连带回收；需要常驻终端或固定域名隧道
- **移动端入口**：真实 Android Chrome、iPhone Safari 和 iPad Safari 验收默认使用 `https://link.stockhub.wiki`；只有明确的临时排障场景才使用 `/tmp/wrd-safe-current-url.txt` 中经过可达性校验的 quick tunnel 地址，且该地址不得写入长期材料
- **系统睡眠与空闲锁屏**：Host 通过 `caffeinate -ims`（LaunchAgent `com.webremotedesktop.awake`）抑制空闲系统/磁盘睡眠（接通电源时含 `-s`），**不**强制禁止显示睡眠。推荐系统设置将「屏幕保护程序启动或显示器关闭后需要密码」设为**永不**，避免空闲进入密码锁屏导致远程键盘因 Secure Input 失效。本项目不支持远程解锁已锁会话；手动睡眠、断电、合盖仍可能强制中断。巡检：`scripts/check-host-lock-policy.sh`

---

## 6. 变更记录

### Desktop Session State 验收边界（2026-08-30）

Viewer 连接状态以只读 `DesktopSessionState` snapshot 为统一呈现契约：每个连接 attempt 使用单调 `attemptId`，PeerConnection connected 只代表 `media=pending`，只有真实 fresh frame 才进入 `media=live/phase=connected`。媒体卡顿、控制租约切换/复位锁定、Socket 离线和旧 attempt 事件均必须 fail-closed；输入只有 `control=active`、`media=live`、`socket=online` 时可用。

`scripts/desktop-session-acceptance.sh --local-only` 只做本地 health preflight 并输出证据字段和验收矩阵。首帧、卡顿恢复、断开复位、双 Viewer、tunnel、公网和物理输入没有真实运行证据时保持 `NOT RUN`/`BLOCKED`，不得用 synthetic frame、ack、health 200 或 URL 文件替代。

| 日期 | 变更内容 |
|------|---------|
| 2026-05-10 | 创建需求文档，汇总当前已实现功能 |
| 2026-05-10 | 修复键盘 `is_modifier` NameError 导致大量按键失效；新增诊断日志对话框和刷新画面按钮；优化视频延迟（jitterBufferTarget=0、GOP 1s）；HOST_PASSWORD 支持默认值 fallback；更新 Cloudflare Tunnel URL |
| 2026-05-11 | **历史实现**：项目网页名称更新为 CodeHarness学习助手；新增 Host 本机浮动提示、全屏按钮、Windows 键盘兼容、WebRTC 自动重连；输入链路改为 WebRTC DataChannel 优先（可靠 `input` + 不可靠 `input-move`），Socket.IO 兜底；新增 Viewer WebRTC stats 回传；新增防睡眠 LaunchAgent（当时为 `caffeinate -dims`）；曾新增 quick tunnel 自恢复并将当前访问地址写入 `/tmp/wrd-current-url.txt`。当前合同以禁止 quick-tunnel 自动替换约定为准 |
| 2026-08-11 | Host 空闲策略调整为 `caffeinate -ims`（允许熄屏、抑制系统空闲睡），新增 `check-host-lock-policy.sh`；文档推荐「关闭显示器/屏保后需要密码=永不」，明确不支持远程解锁已锁会话 |
| 2026-05-11 | 新增 WebRTC 网络模式选择和右下角网络建议浮窗；Signal Server 提供 `/api/webrtc-config`；Host 与 Viewer 均支持 `STUN_URLS` / `TURN_URLS` / `TURN_USERNAME` / `TURN_CREDENTIAL`；自动模式可在 TURN 已配置时从直连降级到中继；外网中继模式仅在 TURN 配置完整时启用 |
| 2026-06-02 | 补充公网启动约束：trycloudflare URL 写入文件不等于公网已可用；safe quick tunnel 交付前需验证进程存活、DNS 解析和 HTTP 可达性；短生命周期自动化 shell 中需避免把临时后台进程误判为常驻服务 |
| 2026-06-06 | 同步开源前安全加固现状：Viewer 与 Host 分离认证、`/api/webrtc-config` 需要 Bearer token、TLS 默认校验开启、诊断日志默认不落仓库，仅在显式开启时写入系统临时目录 |
| 2026-06-06 | 明确 safe quick tunnel 重启语义：仅重启本地服务时默认复用现有 quick tunnel，公网地址通常不变；停止 safe 链路或用户明确授权重建时地址才变化，tunnel 失效本身不授权重建 |
| 2026-06-14 | 明确 Host 由 `com.webremotedesktop.host` LaunchAgent 托管；`restart-host.sh` / `start-safe-wrd.sh` 会重新注册 LaunchAgent；`run-host-launchctl.sh` 新增 signal-server health 与 host auth 双重预检，避免 Host 在前置条件未满足时反复失败拉起 |
| 2026-07-18 | 完成远程连接与延迟整改：入口健康真相、Pointer 输入契约、媒体 stats/timing v2、自适应恢复、独立桌面 input ack、Terminal 同钟 RTT 与密码安全 echo、session/replay/idle 资源保护、输入日志脱敏与 10 MiB/3 份轮转、named tunnel credentials-file 安全告警及 event-loop lag 上下文 |
| 2026-07-19 | 完成真实普通浏览器验收；修复 Chromium 双击计数、首轮媒体预热/profile 同步、Terminal 关闭后迟到事件崩溃和 Signal 重启后的 Host 过期 token 重连；保留首帧 P50 与公网 Terminal RTT 未达目标的诚实结论 |
| 2026-07-19 | 完成键盘映射与卡键专项审计；确认 Windows Ctrl -> Command、tracked keyup、跨 transport reset、左右 modifier、Host per-key watchdog、fresh tunnel 控制租约和国际键盘映射仍需整改，不再把组合键与 Windows 模式标记为完整验收 |
| 2026-07-19 | 补齐键盘 v1/v2 迁移契约：Host/Viewer 版本能力协商、旧 Host 拒绝 v2 激活、legacy 单 controller 与 transport-change reset；真实 Host/Quartz 运行验收保留至 Task12 |
| 2026-07-20 | 补充手动 STUN 端口搜索：仅按钮触发最多 500 轮全量重建；成功需 selected pair + 连续 3 次解码采样；UI 只显示数字端口；不覆盖 Strict STUN，耗尽不自动 TURN/tunnel；端口仍由系统分配 |
| 2026-07-20 | 立项 TURN 全链路接入：`turn.json`/env 双源、Host 注入与会话级 relay ICE、页面选择与自检、Terminal 默认 Socket.IO + 可选 `webrtc-turn`；设计 `docs/superpowers/specs/2026-07-20-turn-integration-design.md`，计划 `docs/superpowers/plans/2026-07-20-turn-integration-plan.md` |
| 2026-07-20 | 可靠性闭环：reset barrier fail-closed + 1s/2s/4s 有界重试与 reset-blocked；端口搜索租约门禁；媒体暂停端到端（WebRTC sender/capture + tunnel JPEG + Viewer applied phase/输入门禁/健康抑制）；tunnel 自适应分辨率下外层 viewport 稳定 |
| 2026-07-20 | 可靠性闭环 review 整改：ACTIVE controller disconnect 不再 FREE 窗口、媒体绑定 connectionAttemptId、resume 需真实新帧、tunnel Host applied ack（禁 synthetic applied）、Host 媒体 apply 失败 fail-closed、launchctl fixture 修复；真实验收 P95/双 Viewer/Terminal 重新标为 NOT RUN，不以旧 synthetic 结论宣称 PASS |
| 2026-07-21 | 可靠性闭环后续：tunnel connectionAttempt 权威绑定（connectionAttemptSequence）、attempt binding 与 generation progress 拆分、Host fresh-capture false fail-closed、Viewer 有界重试/双 ack/stale frame 硬化；真实验收仍标 NOT RUN/BLOCKED，禁止伪造 PASS |
| 2026-08-01 | 可靠性 review 修复：Host 仅在 applied 成功后推进 media generation；旧 attempt 负 ack 不再消耗当前恢复预算；新 attempt/控制权丢失后输入等待当前画面；tunnel PASS 强制 attempt 不变；双 Viewer 在缺少 Signal/Host 拒绝证据时只标 PARTIAL；runtime 报告增加不可覆盖的时间戳文件与 SHA-256 |
| 2026-08-30 | Terminal 共享会话协议治理：snapshot 明确 processStatus/presence/presenter，canonical 事件集中适配并统计 legacy alias；Terminal UI 区分观察/控制、detach 与销毁；旧 `/input` relay 标记 deprecated 且启动断言保持未挂载 |
| 2026-09-02 | 增加移动远程控制跨层回归与浏览器验收 harness：触控/软键盘复用 v2 lease 和 reset barrier，验收 artifact 原子写入并在最终 rename 后生成 SHA-256；真实 Android/iPhone/iPad、实体键盘与 tunnel/public-path 仍需独立实测 |
| 2026-09-02 | 统一移动端公网入口口径：手机、Pad 与桌面均使用 `https://link.stockhub.wiki`；`trycloudflare.com` 和 `/tmp/wrd-safe-current-url.txt` 明确限定为临时排障链路，不作为长期访问地址 |
| 2026-09-03 | 修复生产 desktop bundle 未装配触控适配器、断连态网络模式入口被隐藏、延迟诊断 unavailable/0ms 混淆和状态栏指标宽度抖动；自动化验证与未执行的真实设备/公网验收见 `docs/superpowers/reports/2026-09-03-remote-desktop-input-diagnostics-stability-acceptance.md` |
| 2026-09-06 | TURN 媒体时钟、canonical FPS、恢复 identity 与 paint/编码观测完成自动化覆盖。离线 `relay-balanced-v2` 矩阵没有合格候选，默认保留 `relay-legacy-v1`，生产捕获仍为 target FPS 的 2 倍；周期清晰度脉冲、真实 TURN、正式公网和物理设备验收保持未关闭。|
| 2026-09-19 | Terminal 代码与页面 review：发现 presenter 事件回环、replay 超大 chunk 突破硬上限、startup timeout 清理不完整、WebRTC answer listener 泄漏、admin 密码普通比较、session title 无界和移动端 Terminal 布局/可访问性问题；新增优化 Spec/Plan 和验收报告，真实双浏览器与公网验收继续保持 NOT RUN |

### 2026-10-17 输入背压与 relay JPEG 工作线程（M3）

- Viewer 的键盘和可靠桌面写入共用 32 项／128 KiB 预算，单项不超过 64 KiB；预算覆盖已经提交但尚未确认的消息。先准入再分配可靠序号；容量不足沿既有控制恢复处理，不重放未知结果的业务输入。旧键盘消息在 reset 期间仍占预算，只有所属 reset 的成功 ACK 或控制租约终结才释放。up/reset 不绕过满队列。
- 鼠标 move 只保留最新一项；wheel 在编号前合并为一项，两次提交至少相隔 16 ms，非有限或超过安全整数范围的合并量显式拒绝并恢复。切换控制作用域取消旧待发 wheel。共享预算已占 16 项或达到 120 KiB 时暂停准入新的滚轮事件，桌面与触摸共用一个尚未编号的合并槽。收到有效确认释放容量后再调度。失焦、断线或复位时取消旧滚动。
- Host 同步准入可靠输入，等待队列最多 64 项／256 KiB，另一个执行项最多 64 KiB；unordered move 独立保留最新一项、最多 1 KiB。一个 drain 负责执行，过载冻结并只通知一次当前作用域，不能为拒绝洪峰创建逐消息 ACK/执行任务。旧 authority 在出队及原生完成后校验；原生完成后的序号、ACK 和输入帧候选均不可跨作用域提交。
- 权威 reset 清理旧 waiting 并等待已开始的原生输入真正完成，随后执行键盘和桌面释放。2 秒等待超时或失败保持冻结；不能以 asyncio 取消代替原生结束。`hostQueueMs` 从 adapter 入口开始，未覆盖外层准入队列等待；2026-10-25新增仅Host低频收到事件的 `hostAdmissionWaitMs`，从已有submit时刻到执行入口同钟计时，缺失/非法为null。两者不可混用或与跨进程分位相减。
- relay 抓屏、RGB 转换和 JPEG 编码使用单专属线程，MSS 仅在该线程创建、使用和关闭；只保留一个执行请求和一个最新待处理请求（请求 ≤4 KiB），没有逐帧 executor 积压。旧 generation 结果回到 Host loop 后丢弃。stop 超过 2 秒保留 stopping worker，禁止另起原生线程。
- 可计数缓冲上限：BGRA 源 256 MiB（边长 ≤8192）、RGB 中间图 192 MiB、目标图每张 64 MiB 且最多两张、JPEG 16 MiB；超限停止该媒体任务，不自动降低用户选择的分辨率。这是 payload/应用缓冲预算，不是 Python、JS 或原生库 RSS 的硬上限；实际资源开销由运行采样报告。
- 以上通过纯单元／VM／fake native 阻塞测试验证。真实抓屏、Viewer、公网路径、可见效果及长会话性能验收仍为 **NOT RUN**，不能据此宣称实际输入延迟已达标。

### 2026-10-17 联合媒体资格门禁（M5）

- 新增自适应策略门禁按媒体 spec §7.1 核对本机代码、codec/OS 与机器身份、完整策略 tuple、五场景逐帧质量/成本和至少 3 小时 runtime/资源证据。缺失、过期身份、未知资源、超时或丢帧均保持 current；Quality Lock 拒绝自适应。既有启动 fallback 和用户显式设置继续使用原路径。
- 离线 `--matrix latency-joint-v1` 固定比较 20/15/12 FPS、1152×720/1280×720/1728×1080/1920×1080 与两类 codec，PTS 按 90 kHz/FPS 推进；完整复用原始质量、options、codec 实例与 IDR 门禁。当前 joint producer 仅支持 libx264；VideoToolbox 明确标 unsupported，不能获得资格。离线结果不替代真实 loop、业务 ACK、资源及持续会话证据。
- Host 新适配器无入站消息入口，也未安装本地资格/context，当前默认 disabled；它只在资格成功后请求既有 coordinator，staged/rejected 不宣称 applied，不预先改变 capture intent/FPS/generation，不自动切换网络、TURN 或分辨率。15/12 FPS 的 peak tuple 仍未扩展到生产 resolver。
- 代码行为由纯 raw fixture、selector、fake coordinator 和 CLI/fake codec 测试覆盖；真实编码矩阵、设备、公网、光学/可见效果及每路径 3 小时验收均为 **NOT RUN**。取得真实资格并独立复核前不启用扩展自适应。


### 2026-10-17 延迟指标集成边界补充

- `hostAdapterAwaitMs` 只覆盖输入adapter入口至返回；`hostQueueMs` 只覆盖adapter内部等待至原生调用，`hostApplyMs` 覆盖原生调用区间。Host外层准入等待不在这三个阶段内，仍保留队列遥测；业务RTT减adapter总段后的剩余量不能称作网络耗时。
- `freshFrameAgeMs` 只在M2验证同scope、video stream、新captureSeq与实际rVFC关联后可用，采用原始Viewer回调时间（100ms呈现、800ms关联时年龄为700ms）。旧/重复captureSeq不刷新；暂停和scope变化清空gauge，旧scope或暂停前/期间的迟到关联不能恢复它。普通paint、ACK、frame_timing、未知关联保持缺测，不改变控制授权。
- 以上为源码与离线集成验证，实际部署、Viewer、公网、原生输入/抓屏、真实codec与长会话验收不由本次修复声明完成。证据见[最终集成修复报告](../superpowers/reports/2026-10-17-final-integration-fixes.md)。

### C5 Viewer 准入与恢复补充（2026-10-17）

- 只有用户 Start/“重新连接桌面”向认证 API 申请短期、绑定主体和 session 的显式 ticket，才能顶替其他 Viewer；自动 Socket.IO 重连、pageshow、PC refresh 只恢复服务端确认的当前 session/准入代次。
- 服务端在 Viewer map、proof epoch 和租约副作用前判定；被更新 owner 取代的旧页面在 grace 内外均不能自动夺回。当前 owner 保留独立于 grace/ticket TTL；容量满有界拒绝，不淘汰有效 ticket 的去重证据。旧版未知握手仅在服务本轮生命周期首次 zero-Viewer 时兼容，冲突或未知恢复要求显式重连。
- 当前 owner 在 grace 内仍须 Host applied ACK 完成 rebind；grace 外仍须原 reset/regrant。拒绝后停止自动抢占链并显示原手动重连入口，保留草稿；不自动切模式或修改媒体参数。
- proof 仍严格单次、zero-Viewer；proof 页面不得请求普通显式 ticket，已接纳 proof 同样阻止旧普通页面自动恢复。源码/离线证据见 [C5 实施报告](../superpowers/reports/2026-10-17-task-C5-admission-recovery.md)，生产与可见效果验收另记。


## 2026-10-17 稳定性整改补充：JPEG 来源与缺测指标

- JPEG 未收到反馈的发送槽使用 Host monotonic 2000ms TTL 退休；同来源 ACK 精确释放其槽，乱序不遗留阻塞。TTL 不是网络 SLA，不新增降分辨率或降档触发。
- 严格 Viewer 的 frame、start/resume ACK 和反馈携完整 producer/production generation、connection attempt、media generation（首次允许0）、lease epoch 来源。旧帧不能通过补当前身份作为恢复证明；只有当前来源实际 image load 才确认媒体 ready。
- JPEG 当前合格 image load 年龄达到5000ms时关闭实际输入门禁，沿既有键盘/鼠标 reset 屏障释放按住状态；新图不得清掉未确认 reset。图像 load 不是物理呈现或原生输入可见效果。
- RTT 与 jitter buffer 缺测端到端使用 number|null；合法0保留，非法/缺失不造0，不累计“持续良好”。已测得 stall/loss 的既有恢复和身份准入规则不变。JPEG反馈RTT使用 Host 同钟 matched ACK，报告2000ms TTL右截断及每间隔最新样本合并，不能充作单向或输入可见延迟。
- 代码及独立/整轮复审完成，运行已加载 `9e57bf4`、build `c30530f331a4def5`。此前 M6 build 的 JPEG/TURN暂停恢复加60秒短测通过，后续更长TURN在93秒因信令心跳超时中断；普通自动恢复、3小时、真实业务输入及可见效果未获生产认证。当前状态以[实施记录](../superpowers/reports/2026-10-17-remediation-execution.md)和[真实验收](../superpowers/reports/2026-10-17-live-acceptance.md)为准，不把连接/ACK/存活检查当最终全部验收。

### 2026-10-25 Reset ACK 回程优化

- 安全 reset 仍只发送一次 Socket 请求。Host 对当前授权下已执行成功的 schema2、单 ID 鼠标/键盘 reset，通过当前健康且归属明确的 input DataChannel 补充返回成功 ACK，同时保留原 Socket ACK；通道失效、拥塞或发送异常继续使用 Socket 兜底。
- Viewer 只允许该 reset 发送时捕获的当前通道作为第二 ACK 来源，仍核对 marker、ID/type、seq、lease/epoch、attempt 及 Socket 对象/id；首个有效 ACK 消费 pending，迟到副本不能重复完成 barrier 或推进指标。普通输入和失败 ACK 不使用此例外。
- 新增有界指标 `inputAckArrivalRttMs` 与 `inputAckValidationMs`，分别记录原发送时点到产品 ACK 入口，以及入口到 C/UI/scope 同步及 M1 提交的耗时；原 `inputAckRttMs` 不变。缺测保留缺测，处理耗时不等同纯 CPU 时间或真实可见效果。
- 前后各 20 对、40 次公网安全 reset 的原 M1 RTT p95 从鼠标 500.7 / 键盘 502.6 ms 降到 275.8 / 276.5 ms；改后 40 次均由 DC 首先完成，40 个 Socket 副本均无重复完成。200 ms 目标仍未达到，业务输入、真实可见效果与三小时连续性未由本次 reset-only 验收覆盖。完整计时边界和后续运行状态见[本轮审查报告](../superpowers/reports/2026-10-25-reset-ack-latency-review.md)。

### 2026-10-25 Reset 序号屏障与失败恢复

- Mouse reset允许跳过未到达序号，只有执行锁内原生释放成功且原authority fence有效才提交单调屏障；普通可靠写入仍严格连续。更低序号迟到输入不执行，不向生产构造乱序业务输入作为验收。
- Mouse/keyboard各保留一份有界、仅内存的成功reset证明。只有同seq、同ID且确已执行的reset副本可positive duplicate；不同ID、与普通操作碰撞或缺证明返回resync-required。lease transition清证明，失败/过期fence不写证明。
- 原生释放失败保留未释放的tracking；keyboard reset/transition失败不能宣告成功或安装新lease。Legacy适配器仅在applied且原fence有效时推进host-owned序号，失败reset不造成后续keyup永久gap。
- Host-only修复加载后正常20对安全reset通过；当前M1 p95鼠标347.4/键盘348.2ms，网络时段不同，不能据此宣称本轮降低健康RTT。排队、入口502/EOF及恢复验收边界见[实施复核](../superpowers/reports/2026-10-25-reset-fence-admission-review.md)。
