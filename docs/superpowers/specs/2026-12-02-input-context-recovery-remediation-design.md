# 输入上下文恢复与连接稳定性整改设计

日期为 2026-12-02，时区 Asia/Shanghai。本文在 [2026-11-19 输入上下文与控制确认收敛设计](2026-11-19-input-context-reconciliation-design.md) 的基础上吸收最近两天日志证据，作为整改实现的增量 spec。当前源码基线为 `e75e7eb`，设计提交为 `f78297b`。实施和 review 记录见 [2026-12-03 执行记录](../reports/2026-12-03-input-context-recovery-execution.md)。

## 1. 问题定义与证据

最近两天 Signal 结构化日志记录了 33 次 Viewer socket 断开，其中 23 次为 ping timeout，Viewer 连接有 7 次降级到 polling。Engine.IO 的典型 ping timeout 发生时，Signal Node event-loop 最大延迟通常为 0 至 2ms，说明服务端事件循环阻塞不是主要解释。

输入上下文故障的直接链路是 DataChannel 失效、Socket reset 已转发、Viewer 未在当前 socket/attempt/lease 作用域完成 ACK 归属，随后发生 ACK timeout、recovery retry 和 lease/rebind，最终进入无租约、无控制、recovery idle、`draft.deliveryUncertain=true`、`keyboardConfirmed=false`、`retryAvailable=false`。Signal 观察到的 Host reset ACK 往返中位数为 7.49ms，P95 为 28.33ms，最大为 46.57ms。

代码审查仍确认三个确定性缺口。

1. Signal 的 `control-heartbeat-rejected` 只包含 reason，Viewer 对当前 socket 无条件冻结控制。旧请求的拒绝可能影响新租约。
2. DataChannel 不可用触发的底层 keyboard reset 没有由 Input 层完整认领。传输层 ACK 到达后可能只完成单层状态，双 reset recovery 没有继续推进。
3. 空上下文与无租约状态可能隐藏恢复入口。用户看到 uncertain 状态时没有可靠的下一步操作。

Host 日志窗口还出现高系统负载、TURN channel bind timeout、ICE candidate failure 和一次 Host transport close 后的进程重启。这些是需要独立观测和治理的并行风险。它们不能替代输入恢复协议的确定性修复。

## 2. 目标与边界

### 2.1 目标

- 旧 heartbeat rejection 只能影响产生它的 heartbeat scope，不能撤销后续有效租约。
- 任何当前租约下的空上下文恢复都由 Input 持有一个有界 recovery cycle，并完成同一身份的 mouse 与 keyboard 双 reset ACK。
- 没有租约时只登记待恢复意图，不发送或放行没有当前控制身份的 reset。拿到新租约后再启动双 reset。
- ACK 证据分层记录 Host applied、Signal enqueue、Viewer receive 和 Viewer decision。缺测使用 `null` 或 `NOT RUN`。
- Viewer transport、Signal ping/pong、Host 生命周期、系统负载、event loop、TURN 和 ICE 状态具备脱敏且有界的关联摘要。
- 旧版本混用时保持 fail-closed，部署、回滚和远程验收均可独立停止。

### 2.2 边界

- ACTIVE lease TTL 保持 12 秒，heartbeat ACK deadline 保持 2500ms，连续两次可见超时才进入信令恢复。
- 不用延长超时、收到 Host applied 或视频帧就清除 uncertain，也不放宽 socket、DC owner、attempt、lease、inputId 和 seq 校验。
- 旧输入、草稿和 IME composition 不自动重放或清空。媒体出帧不构成输入安全证明。
- 不记录密码、token、原始 inputId、leaseId、文本、剪贴板、按键、坐标或完整 socket id。日志只保存随机 hash、有限枚举和时间摘要。
- 本地维护只操作 Signal/Host。公网 tunnel 只有用户明确授权重建时才可操作。

## 3. 设计不变量

| 不变量 | 约束 |
| --- | --- |
| 租约安全 | 只有当前 Viewer、当前 lease epoch、当前 connection attempt 的有效状态可以续租和改变控制 gate |
| 心跳顺序 | ACK 或 rejection 必须属于当前 socket、scope、attempt、lease 和已发 sequence |
| 复位完整性 | 空上下文恢复只有 mouse 与 keyboard 两份当前 reset 均被确认后才能清除 context barrier |
| 旧消息隔离 | 旧 socket、旧 attempt、旧 scope、旧 lease、已确认 seq、未来 seq 和重复消息只记录判定，不更新当前状态 |
| 失败安全 | reset ACK 不确定时继续阻塞输入，保留草稿并提供可达恢复入口 |
| 观测分层 | Host applied、Signal enqueue、Viewer receive、Viewer decision、可见效果分别建模，任何阶段缺失保持缺测 |
| 资源隔离 | 诊断采样预算和 frame timing 丢弃不能改变业务输入 ACK 或恢复判定 |

## 4. 心跳拒绝协议

### 4.1 版本与混用行为

保留现有 `heartbeatAckVersion: 1` 和正向 ACK 的 `schemaVersion: 1`。新增可选的 `heartbeatScopeVersion: 1` 与 `heartbeatScopeId`。

- 新 Viewer 在确认控制租约后创建 scope，并在 heartbeat 请求中携带 `heartbeatScopeVersion: 1`、`heartbeatScopeId`、`heartbeatSeq`、`leaseEpoch`、`connectionAttemptId` 和 `connectionAttemptSequence`。
- 新 Signal 对带有合法 scope 的请求，在正向 ACK 和 rejection 中回显经过白名单校验的 scope、epoch、attempt 和 sequence。rejection 固定带 `schemaVersion: 1` 与 `reason`。
- 旧 Viewer 不带 scope。新 Signal 对 legacy 请求继续返回 reason-only rejection，新 Viewer 收到缺少 scope 的 rejection 时进入明确的 `legacy-unscoped-rejection` fail-closed 路径。
- 新 Viewer 连接旧 Signal 时，正向 ACK 缺少 scope 回显。Viewer 只启用旧协议兼容路径并保留 fail-closed 行为，不把缺少 scope 的消息当作当前 scope 的证明。
- 不通过隐式的服务器当前 progress 填补请求缺失字段。服务端只能回显请求中通过格式校验的字段。

### 4.2 Scope 生命周期

Viewer 在当前 socket、attempt、lease 稳定且首次控制 grant 安装后创建随机 32 位十六进制 `heartbeatScopeId`。随机值使用 `globalThis.crypto.getRandomValues` 或 `randomUUID` 的安全来源，测试通过显式 deterministic hook 注入。未能取得安全随机值时不发送 scoped heartbeat，沿用 legacy fail-closed 路径。同一个 scope 的 heartbeat sequence 从 1 单调递增，scope 内保留 `lastAcknowledgedSequence`。

以下事件退休当前 scope 并创建新 scope。

- socket 对象或 socket id 变化
- connection attempt id 或 sequence 变化
- lease epoch 变化、控制释放、控制冻结或控制 grant 被替换
- 当前 scope 被确认的有效 rejection 终止

scope id 只存在内存和脱敏 hash。Scope 退休后，旧 ACK 和 rejection 永远不能写入 successor cycle。

### 4.3 Viewer 判定

Viewer 处理 rejection 前依次校验当前 socket 对象和 id、scope id、scope version、lease epoch、attempt id、attempt sequence，以及安全整数序列范围。

只有满足以下条件的 rejection 才能触发既有 freeze 路径。

```text
current socket
current heartbeat scope
current lease epoch
current attempt and attempt sequence
lastAcknowledgedSequence < heartbeatSeq <= scope.sequence
```

旧 scope、旧 socket、旧 attempt、旧 lease、已确认序列、未来序列、重复 rejection 和 invalid shape 只写入固定判定枚举，不冻结当前控制。legacy-unscoped-rejection 保持 fail-closed，并显示连接恢复或等待控制状态。

## 5. Input 双 reset 恢复

### 5.1 Pending 语义

DataChannel unavailable 时，Input 写入 `contextRecoveryPending`。记录原因和可脱敏的当前 attempt/lease 关联。若当前无租约，pending 只表示“新租约取得后需要复位”，不拥有任何 ACK，也不发送 reset。若当前有租约，pending 等待 `_canAutoRecover()` 条件满足后由 Input 认领。

`requestInputRecovery` 是唯一的双 reset cycle 创建入口。它原子认领底层 pending keyboard reset 或建立新的 mouse 与 keyboard reset，生成 recovery generation，并绑定 lease epoch、attempt id、socket identity 和 deadline。传输层订阅回调不能直接启动新的 cycle。

### 5.2 Cycle 状态

```text
idle
  -> pending-without-lease
  -> waiting
  -> succeeded
  -> failed

pending-without-lease --new active lease--> waiting
waiting --both owned ACK--> succeeded
waiting --timeout or owned rejection--> failed
failed --explicit user retry with current lease--> waiting
any active cycle --identity change--> idle with pending marker retained
```

只有 current cycle 的 mouse reset 和 keyboard reset 都满足 source、socket、attempt、lease、inputId、seq、status 和 appliedSeq 校验，才清除 context barrier。ACK 到达顺序可以任意。单份 ACK、Host applied、Signal enqueue 或视频帧都不能单独放行输入。

### 5.3 UI 资格

- `waiting` 显示双 reset 进行中，禁止重复启动。
- `failed` 显示失败枚举并提供一次显式重试。
- 无租约时显示等待控制或连接恢复入口，保留草稿，不显示已经恢复。
- 有当前租约、空草稿、无 composition 且只剩 context uncertainty 时，重试入口必须可达。
- 有 pending 草稿或 composition 时保留草稿检查入口，不自动发送或清空。
- 新实体 key、mouse down/up 或文本只有在当前 cycle succeeded 后允许发送。

## 6. 有界观测与日志

### 6.1 ACK 证据链

为 reset 和 heartbeat 记录有限摘要。

| 阶段 | 字段 |
| --- | --- |
| Viewer send | transport、socket hash、attempt hash、lease epoch、scope hash、seq、reset kind |
| Signal receive/enqueue | receive time、enqueue time、reason、accepted、scope decision |
| Host apply | apply time、status、appliedSeq、input type |
| Viewer receive | receiving transport、socket hash、attempt hash、scope hash、receive time |
| Viewer decision | accepted、decision enum、cycleOwned、current phase、decision time |

固定 decision enum 至少包含 `accepted`、`old-socket`、`old-attempt`、`lease-mismatch`、`source-mismatch`、`mirror-not-authorized`、`sequence-invalid`、`duplicate`、`unknown-pending`、`legacy-unscoped-rejection` 和 `invalid-shape`。无法唯一归因时使用 `unknown-pending`。

### 6.2 连接与 Host 观测

- Signal 记录 Engine.IO transport、upgrade/downgrade、ping created、ping flush、pong received、close reason、event-loop lag 和 missed heartbeat 的同一窗口摘要。
- Viewer 记录 socket generation、connection attempt sequence、当前 transport、polling fallback 原因和 upgrade 结果的 hash 化摘要。
- Host supervisor 记录 start、ready、socket disconnect、process exit、restart、exit code、signal、supervisor reason 和新旧进程生命周期。日志中不写环境变量值和凭据。
- Host 记录 event-loop lag、systemLoad1、schedulerLoadRatio、capture FPS、frame timing drop、TURN transaction timeout、ICE candidate state。诊断压力只影响诊断采样，不改变输入路径。
- 所有 ring、byte、TTL 和每 incident 节流上限保持有界。旧字段缺失读为 `unknown`，不回填历史成功。

## 7. 发布、回滚与停止条件

### 7.1 发布顺序

1. 先合入并运行 Signal/Viewer 离线协议与恢复套件。
2. 同一发布窗口构建 Viewer 并重载 Signal，使托管的 HTML 与资源一致。
3. 观察本地 health、Host 在线、Viewer transport、heartbeat 和 reset 证据。
4. 仅在用户明确授权且已有公网入口可用时做远程验收。safe URL 为空或不可达时标记 `NOT RUN`，不重建 tunnel。

### 7.2 回滚条件

出现以下任一条件时停止继续扩大范围并回滚当前本地 Signal/Viewer 发布。

- 当前 scope 的有效 heartbeat rejection 误判为 stale，导致租约无法续期。
- 双 reset 未完成却出现输入 gate allowed。
- 旧 Viewer 或旧 Signal 连接出现未预期的协议错误、无限 grant retry 或 lease churn。
- 日志出现未脱敏的凭据、原始输入或未受限增长。
- Host、Signal 或公网入口的健康指标低于部署前基线。

回滚只恢复上一份已验证的本地 Signal/Viewer 资源。Host 与 tunnel 按既有 runbook 独立管理，诊断阶段不停止整个 safe 链路。

## 8. 验收门槛

### 离线门槛

- 旧 scope rejection 不能冻结新 lease。
- 新旧 socket、attempt、lease、scope、seq 的乱序矩阵全部通过。
- DataChannel unavailable、Socket ACK late、mirror-first、双 ACK 正反顺序、无租约 pending、新租约自动收敛全部通过。
- UI context-only uncertainty 有可达重试，pending/composing 保留。
- ACK source、decision enum、scope hash、transport 和累计计数器的持久摘要通过脱敏测试。
- 现有受影响测试全通过，基线测试不能下降。

### 运行门槛

- 本地至少 30 分钟媒体与控制会话，至少 5 次受控短断线，逐次记录 recovery generation、终态 gate 和 ACK 阶段。
- 后续 3 小时长会话单独验收，保留所有失败证据，不用成功重跑覆盖。
- websocket 与 polling 两条路径都要经过 transport upgrade/downgrade、ping/pong blackhole、断线重连、业务心跳续租和 lease/reset 恢复矩阵。Host transport close、TURN channel bind timeout、ICE pair failed/recovered 和压力窗口需要有可追溯的 supervisor reason 或 `NOT RUN`。
- 正式公网入口或用户明确提供的现有 safe URL 单独做远程健康、刷新、控制和断线恢复验收。公网入口缺少有效 URL 时保持 `NOT RUN`。
- 分别报告源码测试、服务加载、Host 在线、远程入口、输入可见效果和长会话结果。

## 9. 仍需独立验证的分支

若新增观测证明合格的 DataChannel mirror 被错误拒绝，另立 scope-bound ACK-only 资格设计。若 Signal/Viewer transport 持续超过当前 ACK 预算，另立受控的信令时限和 relay 路径比较。未经实测的阈值调整不并入本次确定性缺陷修复。
