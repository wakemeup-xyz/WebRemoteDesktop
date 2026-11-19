# 近两天输入上下文未确认诊断

日期为 2026-11-19，时区 Asia/Shanghai。源码基线为 `e75e7eb`，Viewer build 为 `574a2c88f5953c8f`。Signal/Host 进程均启动于 11 月 9 日约 01:30，与本轮读取的部署时间及诊断 build 一致。

## 实际窗口与故障链

固定分析窗口为 11 月 17 日 15:19 至 11 月 19 日 15:20:31.358。Signal 保留此窗口，Host 轮转明细仅覆盖 11 月 19 日 01:55:45 以后。诊断摘要按接收时间共 88 份，其中 7 份实际捕获于 11 月 12 日。捕获时间与接收时间分开处理，跨机器墙钟差不作为网络耗时。脱敏统计见 [summary.json](evidence/2026-11-19-input-context/summary.json)。

| 观测 | 数量与结果 |
| --- | --- |
| Signal 断开 | 65 次，ping timeout 36、transport close 24、namespace disconnect 5 |
| 租约过期 | 59 次 |
| 控制转移及复位 | 67 次转移、67 次复位完成 |
| 同页面重绑 | 成功 24 次，失败事件 0 次 |
| control-grant 重发 | 62 次重发事件，不能当作 62 个独立故障 |
| Signal 观察到的输入 reset ACK | 87 份全部 applied，键盘 78、鼠标 9 |
| Signal 转发到 Host ACK 的同钟耗时 | 中位数 5.851ms、P95 28.764ms、最大 53.14ms |
| 保留的输入门禁快照 | 24 份均无有效租约、inactive、空草稿 uncertain |

现有快照没有覆盖“持有有效控制但永久 uncertain”的运行态。源码反例与历史故障分别记录，不能用源码可复现性补成历史发生次数。

11 月 19 日 14:53:25.765 的 Engine ping timeout 发生时，Node 的滚动窗口最大 lag 为 1ms。业务心跳在断开前 2034ms 仍被服务器续租并入队 ACK。14:57:18.145 再次出现同类故障，Node 最大 lag 2ms。Host 相邻采样正常。这支持信令交付或 Viewer 处理失联，尚不能区分 Cloudflare、网络、浏览器暂停或回调处理。`flush` 和 ACK 入队仅证明服务器发送边界。

15:04:38.451，Host 确认 epoch 217 重绑。Signal 重发授权两次，后续没有收到业务心跳，15:04:50.568 租约过期。Host 重绑成功不能代替 Viewer 收到授权与恢复续租。

## 已复现的三个缺口

### A. 旧心跳拒绝撤销新租约

`signal-server/websocket/signaling.js` 的 control-heartbeat handler 仅发送 `{reason:'unauthorized'}`，未附原请求作用域。`web-client/js/webrtc.js` 对 control-heartbeat-rejected 无条件 freezeControl。

使用真实 `control-heartbeat-continuity.test.js` fixture 与注册 Signal handler 离线复现。服务器与 Viewer 已持有 epoch 3，旧 epoch 1 心跳迟到。服务器拒绝旧心跳，Viewer 随即撤销 epoch 3 并停止心跳定时器，此时服务器仍为 ACTIVE epoch 3。其后无人续租会进入过期路径。这是确定的消息身份隔离缺陷，历史每次过期是否由它触发仍缺专用日志。

### B. 底层自动 reset 没有进入上层恢复所有权

`Input.setKeyboardDataChannelAvailable(false)` 先 invalidateContext，再让 KeyboardTransport.markAdapterUnavailable 自动发送键盘 reset。Input 没有把该 reset 记为 `_mobileResetPending`。ACK 到达后传输层已经 ready，Input 的 `_acceptKeyboardAck` 没有传递 resetAcknowledged，也没有触发后续 reconcile。

真实 input-recovery fixture 的复现结果为 `keyboard.state=ready`、`pendingCount=0`、`hasPending=false`、`composing=false`、`surface=settled`，最终 gate 只剩 `draft-uncertain`。再次 setActive(true) 才启动双 reset。恢复依赖后来的激活回调，存在持续阻塞窗口。单份键盘 ACK 不足以证明鼠标安全，修复必须经统一双 reset 收敛。

### C. 可恢复的空上下文隐藏重试按钮

同一反例中 requestInputRecovery(user) 可执行，界面的 retry 资格却只认 waiting、failed、surface-uncertain，因而隐藏按钮。无有效租约时，文案仍可能显示“输入上下文未确认”，掩盖真实的等待控制或连接状态。

## 尚未定位到唯一原因的 ACK 拒收

15:15:10.361，Signal 观察到鼠标、键盘 reset 均 applied，Host ACK 约 4.5ms。Viewer 轨迹在 recovery 开始后约 268ms 记录相同 reset ACK，但 accepted=false。相同 ID/seq/epoch 在 33.161 秒后再次到达。期间控制已释放。

源码支持“较早的 DC 镜像不满足来源权限，原 Socket ACK 迟到”这一解释，日志缺少实际接收 transport、镜像标志和拒绝原因，无法唯一确认。严格的发送时 DC 捕获、当前 socket/attempt/lease/seq 检查继续作为修复约束。不能因为 Host 已执行就直接放行 Viewer 输入。

## 验证与交付范围

现有 input-recovery 121/121、control-heartbeat-continuity 28/28 通过，上述新增反例使用相同真实 fixture 单独复现。这说明现有套件缺少跨层和乱序覆盖。

本轮完成只读日志分析、离线反例和设计计划。运行代码尚未修改，也未执行真实输入或长会话验收。读取时服务健康、Host 在线，有一个 Viewer 连续出画。正式入口探针为 origin/formal 成功、边缘 4/4 可达。浏览器调试工具因 profile 已被占用未能读取当前页面，不据此改变用户浏览器。

修复设计见 [spec](../specs/2026-11-19-input-context-reconciliation-design.md)，实施及验收见 [plan](../plans/2026-11-19-input-context-reconciliation-plan.md)。
