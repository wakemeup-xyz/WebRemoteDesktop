# 输入上下文恢复整改方案审查

日期为 2026-12-02，时区 Asia/Shanghai。审查对象为 [整改 spec](../specs/2026-12-02-input-context-recovery-remediation-design.md)、[执行计划](../plans/2026-12-02-input-context-recovery-remediation-plan.md)、最近两天日志复核，以及当前源码基线 `e75e7eb`。

## 审查结论

方案可进入编码准备阶段。三条确定性缺口已经映射到具体代码、测试和运行验收。最近两天出现的 polling 降级、Signal ping/pong 断线、Host transport close、TURN/ICE 错误、资源压力和 Host 重启原因缺失已经被纳入独立观测任务。生产代码仍未修改。

进入编码前必须保留以下门槛。

- Phase 0 先固定旧 scope rejection 和自动 reset ACK 丢归属的失败 fixture。
- Phase 1 和 Phase 2 必须分别通过 scope identity 与双 reset ownership 的跨层测试，不能只通过单模块测试。
- Phase 3 的 ACK 证据必须区分 Host applied、Signal enqueue、Viewer receive 和 Viewer decision，缺测保持 null。
- Phase 4 的 transport、Host lifecycle 和资源观测不能改变租约、输入 ACK 或 transport 选择。
- Phase 6 的公网验收与本地健康分开。safe URL 为空时保持 NOT RUN，不自动重建 tunnel。

## 发现与修正

### P0 旧 rejection 作用域不足

当前 Signal 在 `signal-server/websocket/signaling.js` 的 heartbeat rejection 只发送 reason，Viewer 在 `web-client/js/webrtc.js` 对当前 socket 无条件 freeze。现有 attempt 校验不能覆盖同一 socket 内的旧 scope 和 seq。

spec 已补 `heartbeatScopeId`、scope version、lease epoch、attempt、sequence 的回显和 Viewer 侧判定。计划已要求在包含真实 `webrtc.js` 的 `control-heartbeat-continuity.test.js` 中增加 stale rejection 用例，避免只测试 Signal 而漏掉 Viewer handler。

### P0 自动 reset 没有 Input ownership

当前 `setKeyboardDataChannelAvailable(false)` 只让 transport 进入 unavailable，底层 ACK 到达时如果不存在 recovery cycle，Input 无法完成双 reset 收敛。`setControlLease` 又会在 identity 变化时清理旧 pending，因此 pending 必须显式区分无租约、旧 owner 和当前 owner。

spec 已规定无租约只登记 pending，新租约取得后由 Input 创建当前身份双 reset cycle。计划已要求覆盖 ACK 乱序、旧 owner、mirror-first、Socket late、单份 ACK、草稿和 IME。

### P1 恢复入口和状态语义不一致

当前 UI 对空上下文和无租约状态的 retry 资格不足。spec 已把 `pending-without-lease`、`waiting`、`failed` 和 `succeeded` 分开，并要求无租约显示等待控制或连接恢复入口。有当前租约、空草稿、无 composition 的 context-only uncertainty 必须可以显式重试。

### P1 观测链缺少阶段边界

现有诊断可以看到 Host ACK applied 和 Signal relay，却不能证明 Viewer 收到并接受了当前 scope 的 ACK。计划已把 `acceptKeyboardAck`、`peekInputAckMetadata`、`_recordInputAck`、`input-trace.js`、`runtime-diagnostic.js`、`diagnostic.js`、`diagnostic-store.js` 和 `runtime-evidence.js` 放入同一任务，并明确 decision enum、source、cycleOwned 和阶段缺测规则。

### P1 近期连接与资源风险缺少实施任务

最近日志显示 websocket/polling 混用、ping timeout、TURN transaction timeout、ICE candidate failure、Host event-loop lag 和 system load 高峰。原 11 月计划只写了原则性监控。新计划增加 Phase 4，覆盖 Viewer transport upgrade/downgrade、Signal heartbeat、Host supervisor reason、进程生命周期、负载和 relay 状态。观测只读，不改变业务控制。

### P1 混版、回滚和远程验收

旧 Viewer 和新 Signal、旧 Signal 和新 Viewer 的行为已经在 spec 中固定。新字段缺失走 legacy fail-closed，不能把缺字段推断为当前 scope。计划增加同一构建交付、缓存刷新、阶段回滚、停止条件和远程入口 `NOT RUN` 规则。

### P1 验收矩阵补充

独立验收 review 要求把 websocket 与 polling 两条路径分开。新增矩阵覆盖真实 upgrade/downgrade、polling 下业务心跳续租、ping/pong blackhole、断线重连后的 lease/reset 闭环，以及 Host transport close、LaunchAgent restart、TURN channel bind timeout、ICE pair failed/recovered 和 CPU/load pressure。输入恢复通过不能替代链路稳定性通过。

## 规格与计划一致性矩阵

| 要求 | Spec 位置 | Plan 位置 | 验收证据 |
| --- | --- | --- | --- |
| 旧 rejection 不冻结新 lease | 第 4 节 | Phase 0、Phase 1 | 真实 fixture 的 stale scope 测试 |
| 新旧版本混用安全 | 第 4.1、7 节 | Phase 1、Phase 6 | legacy/invalid shape 与资源一致性 |
| scope 生命周期隔离 | 第 4.2、4.3 节 | Phase 1 | socket、attempt、lease、seq 矩阵 |
| 无租约 pending 与双 reset | 第 5 节 | Phase 0、Phase 2 | new lease 后双 ACK 收敛 |
| UI context-only retry | 第 5.3 节 | Phase 2 | 空草稿、无 composition、retry fixture |
| ACK 阶段分层 | 第 6.1 节 | Phase 3 | Host/Signal/Viewer 四阶段摘要 |
| transport 与 Host 生命周期 | 第 6.2 节 | Phase 4 | upgrade、downgrade、restart、压力 fixture |
| 敏感字段与有界日志 | 第 6 节 | Phase 3、Phase 4 | redaction、ring、byte、TTL 测试 |
| 本地部署与远程验收 | 第 7、8 节 | Phase 6 | health、Host、入口和长会话记录 |
| 回滚和停止条件 | 第 7.2、8 节 | 每个 Phase、Phase 7 | 失败保留与上一版本恢复 |

## 残余风险

- Host 日志在最近 48 小时只有约 9.5 小时覆盖，Host 重启触发原因需要新生命周期日志和下一轮现场证据。
- Signal ping timeout 仍可能来自 Viewer、浏览器调度、代理或网络路径。新观测可以缩小范围，不能预先保证单一路径修复全部断线。
- 若新观测证明合格的 DataChannel mirror 被拒收，需要另立 ACK-only 资格设计，不能在本轮放宽 owner 校验。
- 若真实链路持续超出 2500ms ACK 预算，需要另做受控时限比较，不能用临时延长 timeout 掩盖 scope 丢失。
- 当前公网 safe URL 为空，远程接入验收尚未具备运行条件。

## 审查后的决策

方案采用“协议身份隔离、Input 统一恢复、ACK 分层观测、连接与 Host 风险独立治理”的拆分。编码顺序从 Phase 0 开始，先复现再修复。任何运行时改动都必须经过对应离线矩阵、代码 review 和本地健康检查，真实长会话与远程入口结果单独记录。
