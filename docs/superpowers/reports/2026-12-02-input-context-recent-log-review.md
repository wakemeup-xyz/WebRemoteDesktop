# 最近两天输入上下文与连接稳定性复核

日期为 2026-12-02，时区 Asia/Shanghai。本文是只读复核记录，未修改生产代码，也未重启本地服务或 tunnel。

## 分析窗口与证据边界

Signal 结构化日志主窗口为 2026-11-30 03:23 至 2026-12-02 03:23。事件统计读取到 UTC 2026-12-01 19:23。运行态原始诊断最新样本为 UTC 2026-12-01 19:35:02.519，实时服务检查读取到 UTC 2026-12-01 20:40:46。

Host 日志轮转只覆盖本地 2026-12-01 18:07 至 2026-12-02 04:40 左右。最近两天中约 33 小时没有 Host 明细，因此 Host 侧统计不能代表完整 48 小时。诊断上传中的计数器是累计或环形状态，本文只把它们作为状态证据，不把每个上传计为独立故障。

## 最近两天的连接与控制事实

| 观测 | 结果 |
| --- | --- |
| Signal socket connected | 34 次 |
| Signal socket disconnected | 33 次，其中 ping timeout 23、transport close 5、namespace disconnect 5 |
| Engine.IO heartbeat 快照 | 1586 条，其中在线快照 1553 条、断开快照 33 条 |
| Viewer 断线 transport | websocket 26 次、polling 7 次 |
| control-grant retry | 33 次，全部为 ack-timeout |
| control heartbeat observed | 104 条，其中 lease-expired 64、socket-disconnected 27、rejected 13 |
| control transition failed closed | 39 条，其中 lease-expired 32、controller-disconnect 4、released 3 |
| reset ACK observed | 96 条，全部为 applied |
| Signal 转发输入 | 98 条，全部 accepted |
| signal input rejected | 20 条，均落在 socket、unauthorized 或 keyboard reset 路径 |
| diagnostic uploaded | 53 条，其中 signal-connect-error 15、negotiation-timeout 5、pc-failed 3、ice-disconnected 2、input-ack-timeout 2、dc-stuck 1 |

Engine.IO 在线快照的 pongReceivedMs 中位数约 12.6 秒，P95 约 24.5 秒，最大约 39.5 秒。共 6 条超过 30 秒。典型 ping timeout 断开时，pong age 约 45 秒，而 Signal Node event-loop 最大延迟通常只有 0 至 2ms，node missed 为 0，传输缓冲通常为空。这组证据把故障重点指向 Viewer、网络路径或浏览器回调处理，Signal 进程自身事件循环阻塞没有得到支持。

7 次 polling 连接说明部分重连已经降级到长轮询。长轮询期间出现 ping timeout 和 namespace close，容易放大租约变更、控制重发和输入复位的交错窗口。当前日志还缺少 transport upgrade/downgrade 与具体 attempt scope 的绑定字段。

## 输入上下文未确认的直接故障链

最近的原始诊断在 ICE 断开窗口记录了以下状态序列。DataChannel 不可用后，Viewer 通过 Socket 发送 keyboard reset，Signal 观察到请求被接受并转发，Viewer 没有在当前恢复作用域内完成 ACK 归属。随后发生 ack-timeout、recovery retry 和 lease/rebind，最终状态为无租约、无控制、recovery idle、keyboardConfirmed=false、retryAvailable=false、draft.deliveryUncertain=true。门禁同时包含 no-active-control、inactive、keyboard-transport-revoked 和 draft-uncertain。

这解释了用户看到的“输入上下文未确认”。Host 执行并回 ACK 的链路本身没有秒级延迟。最近 48 小时 Signal 观察到的 Host reset ACK 往返耗时为中位数 7.49ms、P95 28.33ms、最大 46.57ms。问题集中在 ACK 回到 Viewer 后的 socket、attempt、lease 和 reset 作用域确认，以及断线重绑后的恢复所有权。

Viewer 当前仍保留三个确定性缺口。

1. 旧 control-heartbeat 被拒绝时，Signal 只发送 reason。Viewer 对当前 socket 无条件 freezeControl，迟到的旧请求可能撤销新租约。
2. DataChannel 不可用触发的自动 keyboard reset 没有进入 Input 层的 pending recovery 所有权。ACK 到达后可能只完成传输层状态，双 reset 收敛和上下文恢复没有继续推进。
3. 空上下文、无租约状态会让恢复入口资格被隐藏。用户看到 uncertain 文案时，页面可能没有可执行的重试路径。

现有离线基线测试仍为 238/238 通过。测试覆盖了单层行为，跨层的旧拒绝乱序、自动 reset ACK 归属、重绑后恢复和 UI 可达性仍缺少持续回归用例。

## Host、媒体和资源压力

Host 日志覆盖窗口内有 2353 条 host_input_received、2353 条 host_input_result、2353 条 host_input_ack_sent，全部 accepted/applied。这个结果支持 Host 原生输入执行和 ACK 生成稳定，输入上下文故障主要发生在 Viewer 侧确认和连接恢复阶段。

同一窗口出现 18 条 host_diagnostic_pressure。frame_timing 诊断在压力下被丢弃，capture_stats 没有被丢弃。机器负载存在明显高峰，本地 03:34 左右 systemLoad1 约 78 至 81，schedulerLoadRatio 约 6 至 7，Host event-loop maxLagMs 约 109 至 42ms，帧捕获降到约 9 FPS。当前检查时服务恢复出帧，最近一帧年龄约 182ms，但机器负载仍会放大 ICE、媒体和浏览器调度抖动。

Host 日志还记录到 4 条 TransactionTimeout、15 条 socket.send() exception，以及 10 次 ICE candidate pair 从 IN_PROGRESS 转为 FAILED。约本地 02:22 至 02:23 的 TURN channel_bind 超时与候选失败，说明 relay 路径存在并行的不稳定因素。Host 后续仍能保持连接，因此这些记录是连接风险和恢复触发因素，不能单独解释全部 45 秒 Engine.IO ping timeout。

本地 03:34:51 观察到 Host socket transport close。Viewer 在约 11 秒后上报 ice-disconnected，约 15 秒后出现新的 Host 进程并重新绑定 Signal。当前未找到明确的退出触发原因，现有 LaunchAgent 日志也没有提供停止原因。这个重启窗口需要增加进程生命周期和 supervisor reason 字段，才能区分 Host 自身退出、LaunchAgent 拉起、手工重启和网络断开后的重新连接。

## 当前状态

实时检查时 Signal PID 44270、Host PID 3814 均存活，`/health` 返回 200，`/api/status` 返回 `status=ok`、`hostOnline=true`、`mediaFresh=true`，Viewer 最近一帧年龄约 182ms，最近心跳年龄约 1194ms。当前链路可用，软件基线没有因为本轮复核而改变。最近两天的输入上下文问题仍然开放，不能宣布已经修复。

这次只确认了本地链路。服务状态中的 `safe_url` 为空且 `safe_url_reachable=false`，公网 tunnel 和远程接入没有在本轮验收。

## 系统性处理路径

现有 2026-11-19 设计和计划仍适用，实施顺序应保持以下边界。

1. 给 control heartbeat rejection 增加 schemaVersion、heartbeatScopeId、leaseEpoch、attempt 和序列水位。Viewer 只处理当前作用域且高于已确认水位的拒绝。
2. 由 Input 层统一认领底层自动 reset，按同一 recovery cycle 完成 keyboard 与 mouse 双 reset。ACK 必须同时校验 transport、socket、attempt、lease 和 seq，超时后保留可达的恢复入口。
3. 将 no-active-control、draft-uncertain、keyboardBarrierWaiting 和 retry 状态拆成可观察状态。UI 在恢复安全且具备条件时必须提供重试入口。
4. 为每次发送、接收、拒绝和超时记录有限的 scope 摘要，增加 transport、socket generation、attempt、lease、reset kind、ACK source 和 rejection reason。继续禁止记录密码、token、原始输入、剪贴板和坐标。
5. 单独治理资源压力。限制诊断帧的预算和采样，监控 Host event loop、system load、TURN transaction timeout、ICE candidate state、Signal ping/pong 和 Viewer transport downgrade。压力指标应与业务输入 ACK 分开统计。
6. 先完成离线乱序与跨层回归，再进行本地重载、长会话和远程接入验收。验收需要同时记录 ACK 往返、Host 执行、应用后帧和可见效果，缺测保持未运行。

本轮没有修改运行代码，也没有执行重启。下一步应按既有 plan 实施协议、恢复所有权和可观测性修复，然后再做真实长会话验收。
