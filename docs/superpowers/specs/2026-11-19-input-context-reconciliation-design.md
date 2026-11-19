# 输入上下文与控制确认收敛设计

## 目标与依据

修复旧心跳拒绝撤销新控制、底层复位未被 Input 协调、空上下文重试不可达三个确定缺口。另补 ACK 拒收归因，闭合慢信令下的恢复验收。依据为 [近两天诊断](../reports/2026-11-19-input-context-diagnosis.md)。本方案涉及既有 Viewer/Signal 协议，按跨组件设计处理。

## 方案比较

| 方案 | 作用与代价 | 决定 |
| --- | --- | --- |
| 修复身份归属、统一恢复协调、补足观测 | 对确定反例形成直接修复，可保留现有安全校验 | 推荐并分阶段实施 |
| 单独延长心跳或 reset 超时 | 会改变失联检测和租约预算，无法修复旧消息撤销新控制 | 本轮不采用 |
| 收到 Host applied 或视频帧就清空 uncertain | 无法证明当前输入目标、草稿与请求身份，存在重复输入风险 | 拒绝 |

## 不变量

- ACTIVE 租约 TTL 保持 12 秒。心跳 ACK 保持 2500ms，连续两次可见超时才恢复信令。
- 空上下文恢复必须完成当前身份的 mouse 与 keyboard 双 reset ACK。旧输入不重放。
- 有草稿、IME composing、投递结果不确定的内容继续独立保留。媒体出画不能清除输入屏障。
- reset ACK 的 socket、DC owner、attempt、lease epoch、inputId 和 seq 校验保持严格。
- 生产日志不记录密码、token、leaseId、原始 inputId、文本、剪贴板、按键或坐标。
- 本地维护只涉及 Signal/Host。实施时使用既有服务流程，公共入口维护遵守现有独立授权。

## 1. 心跳拒绝必须属于原请求

继续使用 controlHeartbeatAckVersion=1。服务器固定构造 rejection.schemaVersion=1，并附 reason、leaseEpoch、heartbeatSeq、heartbeatScopeId、connectionAttemptId、connectionAttemptSequence。请求自身使用 heartbeatAckVersion=1，没有 schemaVersion。作用域只复制通过格式校验的原请求字段，不得用服务器当前 progress 填充旧请求缺失字段。

每次创建新的 acknowledged 心跳 scope 时，Viewer 生成独立的 32 位十六进制随机 heartbeatScopeId，在该 scope 的每份请求中携带，Signal 只回显通过格式校验的值。它不授予权限。当前 scope 复用时保持该值，socket 重连、attempt 或 lease 改变及 scope 退休后重建时产生新值。这样同一个 Socket 对象保留租约/attempt、序号重新从 1 开始时，旧 seq=1 回复也无法冒充新 scope。现有正向 ACK 的闭包所有权和 shape 不变。旧请求未携带此值时仍按 legacy 拒绝处理，日志不持久化原 scopeId。

Viewer 验证当前 socket 对象/id、heartbeatScopeId、当前心跳 scope、lease epoch、attempt 与 sequence。只有安全整数且 `heartbeatSeq >= 1`、`(lastAcknowledgedSequence ?? 0) < heartbeatSeq <= scope.sequence` 才属于当前尚未确认的已发请求。已确认及更早的序号、未来序号、旧 scope 的拒绝均不能冻结新控制。属于当前尚未确认请求的有效拒绝立即走既有 freeze 路径。

无 scope 的旧 Server 回复保留 fail-closed 行为，明确显示 legacy-unscoped-rejection。部分字段缺失或畸形进入 invalid-shape 安全失败并记录固定枚举。两端需要一起部署并刷新 Viewer，旧 Viewer 仍有原始缺陷。可信 control-state/revoked 保持独立的服务器授权真相。

## 2. Input 统一协调恢复

继续让 KeyboardTransport 管理有序投递与 ACK，Input 管理双 reset cycle。保留底层现有自动 reset 合约，由 Input 在创建双 reset cycle 时原子认领当前 getPendingReset。requestInputRecovery 已能复用现有 barrier，不另起并行恢复器。

DC 失效先设置一个由 Input 持有、带当前 lease/attempt 归属的 `_transportContextRecoveryPending` 待协调原因。`_recoveryNeedsReset` 显式读取它，不能先设置 `_mobileResetPending` 再依赖现有 predicate，因为 keyboardBarrierWaiting 会把它当作健康 blur 的单键盘屏障并屏蔽上下文恢复。该原因只在当前双 reset 成功后清除，失败时保留阻塞，身份退休时释放旧 owner，并让新身份沿现有新租约复位流程处理。无 lease 的通知不创建恢复权威。

在 DC unavailable、可信 reset ACK 处理完成、transport-ready、当前租约恢复、窗口恢复边缘调用同一个现有恢复入口。ACK 的 reconcile 在 ACK 身份判断和 pending 处理结束后执行，不能在 subscribeState 的同步 notify 回调中发起新 reset。避免读取 getSnapshot 触发 expireBarrier 时的递归重入。

继续遵守每 incident 一次自动恢复预算。已完成的 cycle 可为后续独立故障建立新 generation。waiting 状态不再发新 cycle，失败状态只走已有释放/重新申请预算或用户显式重试。双 ACK 任意顺序都能收敛，旧 owner 回调不能更新 successor cycle。

## 3. 状态、资格与 UI 一致

重试资格复用恢复 predicate，覆盖有有效控制、空草稿、无 composition 的 context-only uncertainty。waiting 显示进行中，失败显示具体原因。无控制时优先显示连接恢复/等待控制，避免用草稿上下文替代控制状态。

有 pending 草稿或 composing 时保留检查草稿入口，不自动清空或重发。没有新 lease 时继续阻塞。恢复完成后新的实体键、鼠标 down/up 和文本可发送，旧事件计数不能增加。

## 4. 有界观测

在既有 input trace 中新增 ACK 接收来源、判定枚举和当前 reset 是否被 cycle 拥有。建议固定判定枚举为 accepted、old-socket、old-attempt、lease-mismatch、source-mismatch、mirror-not-authorized、sequence-invalid、duplicate、unknown-pending。枚举需与实际分支一致，无法区分时保留 unknown，不能推断。

增加 contextRecoveryRequired、emptyContext、recovery phase/age、source/mirror decision。只在拒收 reset、终态恢复失败或状态边缘记录，每个 cycle 去重，继续沿用现有 ring/byte/TTL 上限与节流。不得引入每次输入日志。

贯通 Input → runtime-diagnostic → Signal redactor → diagnostic-store 日摘要 → runtime-evidence。日摘要同时保留有限 input gate/control/context 字段，不能把 runtimePhase=active 表述成持有控制。当前持久摘要 reason 白名单遗漏 signal-connect-error、negotiation-timeout 等已使用原因，需与生产 incident 的枚举一致，旧摘要缺失保持 unknown。

恢复失败诊断应在状态销毁之前同步捕获当前身份，延迟上传保留 captured 与 receivedAt。Signal 的 ACK 入队只作为发送边界。不得由丢弃的诊断行推算业务丢输入。

## 验收与后续分支

先用离线真实 fixture 覆盖上述三条反例，接着做有界时序矩阵，包括正向/反向 ACK、旧拒绝延迟、新旧 epoch/socket/attempt、镜像先到、Socket ACK 迟到、草稿/IME、Terminal/后台/暂停、取消/显式释放。

本地部署后确认实际 build、health、Host 在线、现有正式入口。真实至少 30 分钟会话与至少五次受控短断线逐次记录，后续 3 小时长会话、真实输入可见效果分别验收。测试端点与输入内容需使用专用受控目标，不向正在使用的桌面自动键入。

如补充证据证明合格 reset ACK 确实因单向 DC 隔离被拒收，另行设计 scope-bound ACK-only 通道或资格契约，必须先覆盖安全反例再调整。若观测显示真实链路持续超出当前预算，另做信令路径/ACK 时限的受控比较。本轮不把未经验证的阈值调整并入确定缺陷修复。
