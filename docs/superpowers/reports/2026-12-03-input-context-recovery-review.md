# 输入上下文恢复整改提交 review

日期为 2026-12-03，时区 Asia/Shanghai。本文按提交历史 review 流程检查已提交代码、架构边界和活动文档同步。

## Review 范围

仓库 review anchor 从 `76458620358652ce333be58ad547fd048c41b064` 开始，代码提交为 `167656dc56f47679fa43c3729c46555fe451f571`。该范围包含大量更早的历史提交；本次按用户当前问题聚焦审查输入上下文整改提交 `66c82da`、`934af0e`、`f78297b` 和 `167656d`，以及其依赖的 Signal、Viewer、Host 生命周期和诊断代码。与本问题无关的历史提交没有重新逐个审查，覆盖边界保持明确。

## Findings

未发现新的 P0/P1 correctness、协议兼容性或安全泄露问题。

- Heartbeat rejection 现在由 `heartbeatScopeId`、scope version、socket/attempt、lease epoch 和 sequence 共同约束；旧 rejection 不能冻结 successor scope，当前合法 rejection 仍会 fail-closed。
- Input recovery 的 pending ownership 位于 Input 层。无租约时只登记 pending，新租约后由当前 cycle 原子认领；keyboard 与 mouse reset 必须各自完成当前身份 ACK 才能解除 context barrier。
- ACK 诊断的 source、decision 和 `cycleOwned` 使用有界枚举/哈希；敏感输入、token、leaseId、文本、剪贴板和坐标没有进入持久摘要。
- Host lifecycle 摘要补在现有 LaunchAgent/helper 日志入口，没有改变 Host 启动、transport 选择或 tunnel 生命周期。

## 架构与文档同步

前端维护 heartbeat scope 与 Input recovery cycle 的事实来源，Signal 只校验并回显请求作用域，Host 仍只负责执行和 ACK；没有新增第二个租约或 reset 真相源。诊断链路保持 raw → Signal redaction → durable summary 的单向边界。

活动 spec、plan 和执行报告已同步字段、兼容路径、测试映射、部署边界和未运行门槛。计划状态明确区分“代码/离线验证完成”和“物理输入、fault injection、safe tunnel、长会话尚未完成”。

## 验证与残余门槛

Signal/Viewer、Input/recovery、diagnostic、transport、Python Host、LaunchAgent 脚本测试和 Web 构建均通过；本地 Signal/Host 重载后健康检查通过，正式固定入口 HTML、资源、登录和授权 API 探针通过。

正式固定入口 3 小时连续性会话已通过：`10800.157s`、`10801` 个样本、`missingSamples=0`、`failedObservations=0`、`identityChangeObservations=0`、`failure=null`、`firstDisconnectEvent=null`。其证据仍是 `image-load-event-not-optical-presentation`，所以物理键盘、OS 保留键、真实显示效果、reset-blocked fault injection 和 safe quick tunnel 没有自动化证据，仍不能把这些项目写成通过。

## 最近 48 小时日志复核

按 UTC 2026-11-30 19:28 至 2026-12-02 19:28 的 `WRD_SIGNAL_HEARTBEAT` 结构化事件统计，共有 2206 条快照和 51 条关闭事件。关闭中 45 条标记为当前连接，原因/transport 分布为：`transport-close/websocket` 23、`ping/websocket` 17、`ping/polling` 3、`forced/websocket` 6、`transport-error` 2。快照中的 Signal Node event-loop `missed=0`，因此这批历史断线更像浏览器/网络/Engine.IO transport 生命周期问题，而不是 Signal 主线程阻塞。

这组历史日志包含多次短连接、测试和重连窗口，不能把 51 条关闭事件直接等同于单个用户会话的 51 次故障。修复后正式入口 soak 的当前样本持续为 `missing=0`、`failedObservations=0`、`identityChangeObservations=0`、`failure=null`；在 3 小时结束前，这只是进行中的正向证据。

本轮最新 Host 日志样本中 event-loop `missedSampleCount=0`、最大观测 lag 约 19.1ms，relay 统计 `timeouts=0`。这支持“旧 heartbeat 作用域误伤和输入 reset ownership”已被代码修复，但不宣称网络层所有 ping/transport 断线已经消失；长会话和未运行的物理/fault gates 仍是关闭条件。

## 结论

提交级 review 结论为 **代码整改和正式入口 3 小时连续性通过，运行关闭仍保留明确的 `NOT RUN` 边界**。未运行门槛不能以短测或被动连续性结果覆盖。
