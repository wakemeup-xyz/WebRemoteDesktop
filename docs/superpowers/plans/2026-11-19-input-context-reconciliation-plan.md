# 输入上下文确认整改实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 旧请求不能撤销新控制，空输入上下文通过当前双 reset 自动收敛，失败原因与恢复动作可见。

**Architecture:** 保留 KeyboardTransport 的顺序投递、Input 的双 reset 协调和 Signal 的控制租约。补齐既有拒绝消息身份，统一恢复边缘和 UI 资格，贯通有界诊断。

**Tech Stack:** Vanilla JavaScript、Node.js/Socket.IO、Python Host，Node test 与现有离线 fixture。

**Spec:** [2026-11-19-input-context-reconciliation-design.md](../specs/2026-11-19-input-context-reconciliation-design.md)

## Global Constraints

- ACTIVE 租约 TTL 保持 12 秒。心跳 ACK 保持 2500ms，连续两次可见超时才恢复信令。
- 空上下文恢复必须完成当前身份的 mouse 与 keyboard 双 reset ACK。旧输入不重放。
- 有草稿、IME composing、投递结果不确定的内容继续独立保留。媒体出画不能清除输入屏障。
- reset ACK 的 socket、DC owner、attempt、lease epoch、inputId 和 seq 校验保持严格。
- 生产日志不记录密码、token、leaseId、原始 inputId、文本、剪贴板、按键或坐标。
- 本地维护只涉及 Signal/Host。实施时使用既有服务流程，公共入口维护遵守现有独立授权。

本轮当前状态为诊断/设计完成、实施未开始。基线 `e75e7eb`，已有 input-recovery 121/121、heartbeat-continuity 28/28 通过，新增反例仍可复现。

## Task 1. 隔离旧心跳拒绝

文件包括 `signal-server/websocket/signaling.js`、`web-client/js/webrtc.js`，测试使用 `signal-server/websocket/control-heartbeat-continuity.test.js` 与 `signaling.test.js`。不调整 lease 的时间参数。

- [ ] 在现有 fixture 添加旧 A → 新 B → 延迟拒绝 A 的失败测试。复用 fixture、host transition ACK 与正常 request-control，不直接伪造 Viewer 的 ACTIVE 状态。核心断言如下。

```js
const h = fixture();
h.advance(0);
const oldHeartbeat = { ...h.emitted.find(row => row.event === 'control-heartbeat').payload };
h.client.emit('control-release', { reason: 'audit' });
h.host.trigger('control-transition-ack', {
  leaseEpoch: h.host.sent.filter(row => row.event === 'control-transition').at(-1).data.leaseEpoch,
  status: 'applied',
});
h.client.emit('control-acquire', { requestId: 'audit-new-grant' });
h.host.trigger('control-transition-ack', {
  leaseEpoch: h.host.sent.filter(row => row.event === 'control-transition').at(-1).data.leaseEpoch,
  status: 'applied',
});
const currentEpoch = h.viewer.controlState.lease.leaseEpoch;
assert.equal(h.lease.snapshot().state, 'ACTIVE');
assert.equal(h.viewer.hasActiveControl(), true);
// Emit the captured old heartbeat through the registered Signal handler.
h.client.emit('control-heartbeat', oldHeartbeat);
assert.equal(h.viewer.controlState.lease.leaseEpoch, currentEpoch);
assert.equal(h.viewer.hasActiveControl(), true);
assert.ok(h.viewer._controlHeartbeatTimer);
```

- [ ] 运行 `node --test signal-server/websocket/control-heartbeat-continuity.test.js`，保存新反例失败。现有 explicit rejection 用例需分成 scoped-current 与 legacy-unscoped 两类。
- [ ] 每次新建 acknowledged scope 生成独立 32 位十六进制随机 heartbeatScopeId，随请求携带。scope 复用保留此值，退休重建时换值。扩展 v1 rejection，由服务器固定写 schemaVersion=1，回显通过校验的原请求 epoch、heartbeatSeq、heartbeatScopeId、attempt 与 attemptSequence。缺失/非法 scope 不填入当前 progress。Viewer 以 captured socket/current scope、heartbeatScopeId 和 `(lastAcknowledgedSequence ?? 0) < heartbeatSeq <= scope.sequence` 的安全整数判定后再冻结。正 ACK 维持原闭包校验。伪代码如下。

```js
// Both branches preserve existing authorization and never install a lease.
if (legacyUnscoped || invalidShape) {
  freezeControl(specificFailureReason);
} else if (matchesCurrentScope && isUnacknowledgedSentSequence) {
  freezeControl('control-heartbeat-rejected');
} else {
  // Record a bounded stale rejection decision only.
}
```

- [ ] 增加旧 socket 对象、同对象新 id、同 socket/lease/attempt 重建 scope 后新旧 seq 均为 1、旧 epoch/attempt/attemptSequence、已 ACK seq、未来 seq、重复迟到、legacy、部分字段缺失用例。验证当前拒绝立即冻结且不自动争抢，heartbeatScopeId 不进入持久日志。
- [ ] 运行 `node --test signal-server/websocket/control-heartbeat-continuity.test.js signal-server/websocket/signaling.test.js`。核对 2400ms 成功、两次 2500ms 超时、后台守卫、blackhole→重绑、grant retry 保持通过。
- [ ] review 后提交 `fix(control): scope heartbeat rejection to its request`。

## Task 2. 让自动 reset 进入统一恢复并提供重试

文件包括 `web-client/js/input.js`，测试为 `input-recovery.test.js`、`keyboard-transport.test.js`、`mobile-text-input.test.js`。尽量复用 `_captureKeyboardReset`、`requestInputRecovery`、`_maybeAutoRecover`，保留 transport 当前调用合约。

- [ ] 在 loadRecoveryFixture 中补充 DC 不可用、底层自动发 reset、正向 ACK、没有新 setActive/focus/video 回调的测试。初始复现中 ACK 后只剩 draft-uncertain，且按钮隐藏。

```js
const h = loadRecoveryFixture();
h.Input.setKeyboardDataChannelAvailable(false);
// Acknowledge every current reset; collect again because ACK processing may
// start the owned dual-reset cycle and reuse the existing keyboard barrier.
const acknowledged = new Set();
for (let pass = 0; pass < 3; pass += 1) {
  for (const reset of h.inputs().filter(p => p.action === 'reset')) {
    const id = reset.inputIds[0];
    if (acknowledged.has(id)) continue;
    acknowledged.add(id);
    h.ack(reset);
  }
}
assert.equal(h.Input.getDiagnosticState().draft.hasPending, false);
assert.equal(h.Input.getEffectiveInputGate().allowed, true);
```

- [ ] 另写 context-only uncertainty 的 UI 测试，在双 reset 等待前断言重试可达，waiting 时不可重复点击。加入有 pending 草稿、composition、旧 owner ACK、同 scope 二次 incident、失败后用户重试的反例。
- [ ] DC 失效时记录由 Input 持有且绑定当前 lease/attempt 的 `_transportContextRecoveryPending`，纳入 `_recoveryNeedsReset`。创建双 reset cycle 时原子认领底层 pending reset，避免提前设置 `_mobileResetPending` 被 keyboardBarrierWaiting 当健康 blur 屏障而跳过双 reset。当前双 ACK 成功清除该原因，身份退休释放旧 owner，失败保持阻塞。ACK 完整处理后调用既有 `_maybeAutoRecover`，transport 的同步订阅回调不重新发 reset。waiting cycle 与失败预算保持现有守卫。
- [ ] 将 retry 资格与 `_recoveryNeedsReset`、hasActiveControl、composing/hasPending 一致化。文案优先区分断线、等待控制、双 reset 等待、ACK 校验失败、草稿待核对。
- [ ] 用双 ACK 正反顺序验证，任何单份 ACK 都不能提前放行。确认恢复后的新 key/mouse down/up 可发送，旧事件与草稿发送计数保持原值。
- [ ] 运行 `node --test web-client/js/input-recovery.test.js web-client/js/keyboard-transport.test.js web-client/js/mobile-text-input.test.js web-client/js/input-signaling-continuity.test.js`。
- [ ] review 后提交 `fix(input): reconcile transport reset ownership and context recovery`。

## Task 3. 补足 ACK 拒收证据和持久摘要

文件包括 Input ACK 接收及 trace 分支、`input-trace.js`、`runtime-diagnostic.js`、`signal-server/lib/diagnostic.js`、`diagnostic-store.js`、`lib/observability/runtime-evidence.js` 和各自测试。

- [ ] 添加 mirror-first/socket-late fixture。让合格镜像在原 Socket ACK 晚到时完成当前恢复，不合格镜像必须精确记录拒绝来源且保持阻塞。测试不能通过放松 owner/attempt/epoch/seq 来成功。
- [ ] 在 ACK source 检查前后保留实际 receivingTransport、判定枚举、cycleOwned、contextRecoveryRequired/emptyContext/phaseAge。一次当前 reset 的去重结果与迟到 duplicate 分开。保持既有 ring、byte、TTL 和节流上限。
- [ ] 覆盖当前已使用但 durable summary 遗漏的 `signal-connect-error`、`negotiation-timeout` 原因，将有限 gate/control/context 状态贯通 raw 与日摘要。旧文件字段缺失读为 unknown，不回填历史成功。
- [ ] 添加真实 ingest→私有目录持久化→raw 淘汰→摘要读回测试。必须在模块导入前注入唯一临时目录，继承生产目录 canary 不得被修改。
- [ ] 测试 canary 文本、token、leaseId、原始 inputId、坐标均不进入日志。普通高频输入不增加逐条持久化工作。
- [ ] 运行 `node --test web-client/js/input-trace.test.js web-client/js/runtime-diagnostic.test.js signal-server/test/diagnostic.test.js signal-server/test/diagnostic-store.test.js signal-server/test/runtime-evidence.test.js`，再跑受影响输入/心跳 suite。
- [ ] review 后提交 `fix(diagnostics): retain scoped input recovery decisions`。

## Task 4. 运行验收与问题关闭

- [ ] 读取 README、runbook 和 service skill，检查活跃 Viewer/Terminal，记录源版本、运行进程与待部署 build。
- [ ] 在已有运行验收授权与合适维护窗口按 helper 重载本地 Signal/Host，完整刷新验收 Viewer。核对 health、hostOnline、当前资源 build、正式入口可达。按仓库约定报告本机运行配置中的两种密码，密码不落入版本化文档。
- [ ] 用专用受控目标完成至少 30 分钟媒体+控制，至少五次短断线、后台返回、DC 上行失联/Socket 延迟恢复。逐次保存当前 epoch、恢复时长、gate 终态和业务 ACK。现场必须同时确认重新获得输入与本地草稿安全。
- [ ] 后续 3 小时真实长会话独立验收，不能把 30 分钟或健康探针替代它。原始失败保留，不用重跑成功覆盖。
- [ ] 对 15:15 类 ACK 拒收，根据新固定枚举决定下一修复。若仍为合格镜像被拒收或传输长期迟到，另立 ACK-only 资格/路径设计与时限对照。任务 1–3 通过也不自动关闭真实传输故障。
- [ ] 更新需求/执行报告，将源码、离线通过、已部署、长会话和可见效果分别记录。

## 计划自审

- 设计的身份隔离对应 Task 1，恢复收敛与 UI 对应 Task 2，拒收与历史留存对应 Task 3，运行证据对应 Task 4。
- 未改变租约 TTL、ACK 时限、自动争抢边界或镜像权限。
- 历史日志能证明的统计与离线反例分开。真实传输的唯一故障跳仍待补测。
