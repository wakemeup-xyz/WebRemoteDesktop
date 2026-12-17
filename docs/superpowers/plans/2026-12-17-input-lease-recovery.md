# 控制租约过期与输入恢复实施计划

目标是闭合 [设计](../specs/2026-12-17-input-lease-recovery-design.md) 的两条现场路径。基线为 4ad7cf3。复查报告中的历史回放保留故障时的断言，新的预期写入回归套件。

1. 在 web-client/js/input-signaling-continuity.test.js 中复用真实 Signal 调度和 Viewer 监听，模拟 ACTIVE、REVOKING、FREE、GRANTING、ACTIVE。先验证过期后申请为零的反例，再改 webrtc.js 的 handleControlState、申请意图和生命周期。验收断言为 `assert.equal(acquires.length, 1)`、`assert.equal(acquires[0].payload.takeover, false)`。手动退出、被替代、未收到 FREE 和后台的申请数应为零。
2. 在 signal-server/websocket/signaling.js 和相邻测试覆盖拒绝协议，新增 Viewer 的严格匹配与失败处理。针对不匹配、重复和已确认请求，断言 `assert.equal(releases.length, 0)`。对当前被拒请求检查释放只发生一次且不提前写入。
3. 以 web-client/js/input-recovery.test.js 的真实输入夹具复现按住指针断线、内部复位和移动草稿。修正 input.js、keyboard-transport.js 等在恢复链中的责任，依次验证旧 ACK、单 ACK、双 ACK。只有最后一步且当前媒体已就绪、无待核对草稿时才允许 `assert.equal(h.Input.getEffectiveInputGate().allowed, true)`。
4. 用真实 trace 和 Signal 脱敏测试验证 ACK 判定、过期结束、心跳快照和日志容量。分别修订 input-trace.js、runtime-diagnostic.js、diagnostic-core.js、Signal 的 diagnostic.js 与持久化路径。复位撤销后的普通输入 deadline 仍然有效。
5. 补测滚轮将共享预算占满、触摸帧延迟、容量恢复和手动重试。用 input-backpressure.test.js 和 input-recovery.test.js 检查单个待发槽、滚轮让出容量及旧操作不回放。验证拒绝与超时原因可区分。
6. 交叉审查同标签刷新、释放丢失、重授后连续失败、乱序回执。以 viewer-admission.integration.test.js 区分同票重试和新 Start。用 input-signaling-continuity.test.js 验证新授权不继承过期状态，只有当前两份确认才重新分配下一次自动恢复预算。
7. 运行 `node --test --test-reporter=tap web-client/js/*.test.js` 和 Signal 测试，隔离测试诊断目录与临时构建，检查线上会话，再交付并验证本地健康、Host 与正式入口。将 review、测试及运行范围保存在 reports 目录，完成 git diff --check 后按本会话要求提交 main。
