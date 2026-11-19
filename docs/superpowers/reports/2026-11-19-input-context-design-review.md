# 输入上下文诊断与方案审查

日期为 2026-11-19。审查对象为同日 diagnosis、reconciliation design、reconciliation plan，以及脱敏 evidence/summary.json。

## 事实与反例

日志审查与源码审查独立进行。主线程分别运行两份使用真实 fixture 的离线反例，确认旧心跳拒绝冻结新租约、DC 自动 reset 成功后空上下文仍阻塞。existing baseline 为 input-recovery 121/121、heartbeat-continuity 28/28。源码 SHA 与结果见 [reproductions.json](evidence/2026-11-19-input-context/reproductions.json)。

报告已经区分 65 次断开、59 次租约过期、87 份 reset applied 与各自作用域。24 份 uncertain 快照均无控制，未将它们描述成恢复成功后的永久锁死。15:15 ACK 的具体拒收原因保持未知。

## 复审修正

1. 初稿拟先认领 keyboard reset 再调用现有 predicate。审查发现 `_mobileResetPending` 会触发 keyboardBarrierWaiting，抑制 context 恢复，从而只等待单键盘 ACK。设计改为 Input 持有当前身份的 `_transportContextRecoveryPending`，双 reset cycle 内原子认领 barrier。
2. heartbeat 请求没有 schemaVersion。设计明确由服务器固定写 rejection.schemaVersion=1，作用域才从原请求白名单复制。
3. 同 Socket 重连可保留 epoch/attempt，心跳 seq 重置，存在 seq=1 碰撞。设计增加每个新 scope 独立的 heartbeatScopeId，避免旧拒绝被误归属。
4. 序号范围明确为安全整数且 `(lastAcknowledgedSequence ?? 0) < heartbeatSeq <= scope.sequence`，等于已确认水位的拒绝不能撤销当前控制。

## 覆盖检查

Task 1 覆盖请求身份与协议兼容，Task 2 覆盖双 reset 收敛、可达恢复入口和草稿安全，Task 3 覆盖 ACK 实际接收来源与持久摘要，Task 4 覆盖加载及真实运行。12 秒 TTL、2500ms ACK、连续两次超时守卫和当前镜像权限保留。

本次产物为可执行整改设计。生产修复、部署、新日志现场验收及三小时长会话尚未执行，问题继续开放。
