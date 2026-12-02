# 输入上下文恢复与连接稳定性整改执行计划

> 状态为代码整改完成、核心运行验收通过，仍保留明确的未运行边界。Phase 0–5 的代码与离线回归已通过，Phase 6 已完成本地重载、正式固定入口健康/鉴权探针、短时浏览器协议验收和正式入口 3 小时连续性会话；物理键盘、OS 保留键、真实显示效果、reset fault injection 和 safe quick tunnel 仍保持 `NOT RUN`，不能用被动连续性证据替代。执行记录见 [2026-12-03 执行记录](../reports/2026-12-03-input-context-recovery-execution.md)。

## 目标

修复旧 heartbeat rejection 误伤新租约、自动 reset 没有进入 Input 统一恢复、空上下文恢复入口不可达三个确定性缺口，同时补齐 transport、Host 生命周期和 ACK 阶段观测。完成离线回归、本地部署验收和单独的远程接入验收。

## 全局约束

- 不改变 ACTIVE lease TTL 12 秒、heartbeat ACK deadline 2500ms 或连续两次超时的恢复预算。
- 不用 Host applied、Signal enqueue、视频帧或单份 reset ACK 代替 Viewer 当前作用域的完整确认。
- 无租约时只登记 pending recovery。新租约建立后才创建当前身份的双 reset cycle。
- 保留 socket、DC owner、attempt、lease、inputId、seq 和 appliedSeq 的 fail-closed 校验。
- 诊断数据只使用固定枚举、哈希和有界计数，不写入密码、token、leaseId、原始 inputId、文本、剪贴板、按键或坐标。
- 本地服务操作只使用 `python3 skills/webremote-service/scripts/wrd_service.py`。普通重载不操作 tunnel，公网验收在 safe URL 为空时标记 `NOT RUN`。
- 每个阶段完成离线测试和 review 后才进入下一阶段。任何回归先停在当前阶段，保留失败证据。

## Phase 0. 基线锁定与失败 fixture

**目的**是把最近两天的直接故障链固定成可重复测试。

**文件范围**

- `signal-server/websocket/control-heartbeat-continuity.test.js`
- `web-client/js/input-recovery.test.js`
- `web-client/js/input-signaling-continuity.test.js`
- `web-client/js/webrtc.signaling-fallback.test.js`

**步骤**

- [ ] 记录当前 commit、构建版本、测试命令和已知 238/238 基线。
- [ ] 增加旧 scope rejection 延迟到新 lease 的失败 fixture。断言当前 lease 不应被冻结。
- [ ] 增加 DataChannel unavailable、底层 keyboard reset、ACK 迟到、无新 focus/active 回调的失败 fixture。
- [ ] 增加 no-lease pending、new lease 后双 reset 自动启动的失败 fixture。
- [ ] 增加 websocket → polling → websocket attempt 变化的 transport fixture，并保留 attempt scope。

**门槛**

失败 fixture 必须在修复前稳定复现，且不得通过伪造 Viewer ACTIVE 状态或放宽 ACK 校验制造失败。

## Phase 1. Heartbeat scope 协议与混版兼容

**目的**是让 rejection 只作用于产生它的 heartbeat scope。

**文件范围**

- `signal-server/websocket/signaling.js`
- `signal-server/websocket/control-heartbeat-continuity.test.js`
- `signal-server/websocket/signaling.test.js`
- `web-client/js/webrtc.js`
- `web-client/js/webrtc.test.js`

**实现步骤**

- [ ] Viewer 使用 `globalThis.crypto.getRandomValues` 或 `randomUUID` 创建内存 `heartbeatScopeId` 和 `heartbeatScopeVersion: 1`，增加 deterministic test hook。安全随机源不可用时沿用 legacy fail-closed，不发送不可信 scope。scope 与 socket、attempt、lease 的创建、复用、退休时机按 spec 固化。
- [ ] heartbeat 请求携带 scope version、scope id、lease epoch、sequence、attempt id 和 attempt sequence。
- [ ] Signal 只回显请求中通过白名单校验的字段。正向 ACK 和 rejection 增加 schema、scope、epoch、attempt 和 sequence。
- [ ] Viewer 在 `control-heartbeat-rejected` handler 内校验当前 socket、scope、lease、attempt 和安全序列范围。`onCurrentSocket` 过滤仍只负责 socket 生命周期，不能代替 payload 校验。
- [ ] 旧 Viewer 请求没有 scope 时，Server 返回 reason-only legacy rejection。新 Viewer 收到缺少 scope 的 rejection 时记录 `legacy-unscoped-rejection` 并 fail-closed。
- [ ] 新 Viewer 连接旧 Server 时识别正向 ACK 缺少 scope，保持 legacy 安全路径，不把缺失字段当作当前 scope 证明。
- [ ] 增加旧 socket、同 socket 新 attempt、同 attempt 新 scope、旧 epoch、旧 seq、已确认 seq、未来 seq、重复 rejection、部分字段缺失和 invalid shape 用例。
- [ ] 增加缓存刷新检查。Viewer 资源必须与 Signal 同一构建交付，旧页面刷新后才进入 scoped rejection 路径。

**验证**

```bash
node --test signal-server/websocket/control-heartbeat-continuity.test.js \
  signal-server/websocket/signaling.test.js \
  web-client/js/webrtc.test.js
```

**回滚条件**

任何当前 scope 的有效 rejection 未冻结、旧 rejection 冻结新 lease、grant retry 无限增长或旧版本混接出现协议异常时，回滚 Phase 1。

## Phase 2. Input 双 reset ownership 与无租约 pending

**目的**是让 DataChannel 失效后的自动复位进入 Input 统一 recovery cycle。

**文件范围**

- `web-client/js/input.js`
- `web-client/js/input-recovery.test.js`
- `web-client/js/keyboard-transport.test.js`
- `web-client/js/mobile-text-input.test.js`
- `web-client/js/input-signaling-continuity.test.js`

**实现步骤**

- [ ] 在 Input 增加 `_transportContextRecoveryPending`。字段只保存 bounded reason、attempt hash、lease epoch 和 generation 关联，不保存原始输入内容。
- [ ] `setKeyboardDataChannelAvailable(false)` 在有租约和无租约时都登记 pending。无租约路径不发 reset、不拥有 ACK。
- [ ] `setControlLease` 和 `onConnectionAttemptChanged` 对旧 owner 做 retire 或迁移。新 lease 建立后由 `_maybeAutoRecover('lease-rebind')` 认领 pending。
- [ ] `requestInputRecovery` 原子认领底层 pending keyboard reset，建立 mouse + keyboard 双 reset cycle。传输层同步订阅不能发起新 cycle。
- [ ] `acceptKeyboardAck` 和 mouse ACK 在 source、socket、attempt、lease、inputId、seq、status 校验后更新当前 cycle。ACK 先完成身份判定，再触发 `_maybeAutoRecover`，避免递归重入。
- [ ] 双 ACK 任意顺序均可收敛。旧 owner ACK、镜像未授权、迟到 Socket ACK 和单份 ACK 均保持阻塞。
- [ ] `_finishRecoveryIfReady` 成功后才清除 pending、恢复 mobile adapter 和 `draft-uncertain` barrier。失败保留 pending 并设置一次用户可用的 retry budget。
- [ ] 增加 active-control context-only uncertainty 的 UI fixture。无租约状态显示等待控制或连接恢复入口，空草稿且有当前租约时显示可执行重试。
- [ ] 覆盖 pending draft、IME composing、surface uncertainty、visibility、background、Terminal 和显式 release。

**验证**

```bash
node --test web-client/js/input-recovery.test.js \
  web-client/js/keyboard-transport.test.js \
  web-client/js/mobile-text-input.test.js \
  web-client/js/input-signaling-continuity.test.js
```

**回滚条件**

双 reset 未完成时出现 gate allowed、旧 ACK 改变新 cycle、pending 草稿被清空或用户无法重试时，回滚 Phase 2。

## Phase 3. ACK source、decision 与持久摘要

**目的**是区分 Host 已执行、Signal 已入队、Viewer 已接收和 Viewer 已接受。

**文件范围**

- `web-client/js/input.js`
- `web-client/js/input-trace.js`
- `web-client/js/runtime-diagnostic.js`
- `web-client/js/runtime-diagnostic.test.js`
- `signal-server/lib/diagnostic.js`
- `signal-server/lib/diagnostic-store.js`
- `signal-server/lib/observability/runtime-evidence.js`
- `signal-server/test/diagnostic.test.js`
- `signal-server/test/diagnostic-store.test.js`
- `signal-server/test/runtime-evidence.test.js`

**实现步骤**

- [ ] 在 `peekInputAckMetadata`、`acceptKeyboardAck`、mouse ACK 分支捕获实际 receiving transport、socket hash、attempt hash、lease epoch、scope hash、cycleOwned 和 decision enum。
- [ ] 统一 `accepted`、`old-socket`、`old-attempt`、`lease-mismatch`、`source-mismatch`、`mirror-not-authorized`、`sequence-invalid`、`duplicate`、`unknown-pending`、`legacy-unscoped-rejection`、`invalid-shape`。
- [ ] 将 `signal-connect-error`、`negotiation-timeout` 等线上实际 reason 加入 Viewer 与 durable store 的白名单。旧摘要字段缺失保持 `unknown`。
- [ ] 贯通 raw → Signal redaction → diagnostic-store → runtime-evidence。每个 recovery cycle 去重，保留 ring、byte、TTL 和 incident 节流上限。
- [ ] 增加 mirror-first/socket-late fixture。合格镜像可以完成当前 mouse reset，不合格镜像只能记录拒绝并保持阻塞。
- [ ] 对 ACK 阶段时间分别记录 `hostApplyMs`、`signalEnqueueMs`、`viewerReceiveMs` 和 `viewerDecisionMs`。缺测写 `null`，不推算可见效果。
- [ ] 增加 token、leaseId、原始 inputId、文本、剪贴板、按键、坐标脱敏测试。

**验证**

```bash
node --test web-client/js/input-trace.test.js \
  web-client/js/runtime-diagnostic.test.js \
  signal-server/test/diagnostic.test.js \
  signal-server/test/diagnostic-store.test.js \
  signal-server/test/runtime-evidence.test.js
```

**回滚条件**

任何日志未受限增长、敏感字段泄露、缺测被错误填充为成功或普通高频输入产生逐条持久化时，回滚 Phase 3 的观测变更。业务恢复代码保持可单独保留。

## Phase 4. Transport、Host 生命周期与资源压力观测

**目的**是把最近两天的并行网络和资源风险变成可归因证据。

**文件范围**

- `web-client/js/webrtc.js`
- `web-client/js/webrtc.signaling-fallback.test.js`
- `scripts/passive_session_sampler.js` 或对应现有 sampler 入口
- `signal-server/lib/observability/viewer-heartbeat.js`
- `signal-server/lib/observability/runtime.js`
- `signal-server/test/viewer-heartbeat.test.js`
- Host 现有 event-loop、supervisor 和诊断日志入口
- `scripts/restart-host.sh`、`scripts/run-host-launchctl.sh` 相关测试

**实现步骤**

- [ ] 记录 websocket/polling transport、upgrade、downgrade、ping created、flush、pong received、close reason，并绑定 connection attempt sequence。
- [ ] 给 polling fallback 记录触发原因和回到 websocket 的结果。每个 attempt 只保留 bounded summary。
- [ ] Host 记录 start、ready、socket disconnect、exit、restart、exit code、signal、supervisor reason 和新旧 PID 生命周期。
- [ ] 记录 systemLoad1、schedulerLoadRatio、event-loop lag、capture FPS、frame timing drop、TURN transaction timeout、ICE candidate state。
- [ ] 诊断压力只丢弃 frame timing 等低优先级采样，不阻塞输入 ACK，不修改控制租约。
- [ ] 为 transport downgrade、Host transport close、launchd restart 和压力窗口增加离线 fixture。

**验证**

```bash
node --test web-client/js/webrtc.signaling-fallback.test.js \
  signal-server/test/viewer-heartbeat.test.js \
  signal-server/test/runtime-observability.test.js
```

Host 侧只执行仓库已有的离线日志/生命周期测试。运行时重载必须遵守 runbook，不能用 `kill` 手工替代 `scripts/restart-host.sh`。

**回滚条件**

观测新增明显 CPU/IO 压力、改变 transport 选择、阻塞输入 ACK 或导致 Host 重复拉起时，先撤回采样字段，保留不改变业务行为的基础生命周期日志。

## Phase 5. 跨层矩阵与 review

- [ ] 运行现有完整 Node test suite，并单独记录受影响套件结果。
- [ ] 运行协议身份矩阵。覆盖旧 scope rejection、同 socket 新 scope 的 seq=1、旧 socket、旧 attempt、旧 epoch、已确认/未来/重复 seq、legacy rejection 和 invalid shape。当前 rejection 立即 freeze，stale rejection 只记录。
- [ ] 运行 recovery 矩阵。覆盖 DataChannel unavailable、自动 keyboard reset、ACK 丢失、双 ACK 正反序、Socket late、mirror-first、rebind 后新 lease、无租约 pending、草稿、IME、后台返回和显式 retry。
- [ ] 运行 Engine.IO 矩阵。覆盖 websocket 正常 upgrade、强制 polling、polling → websocket upgrade、upgrade 失败保持 polling、ping/pong blackhole、断线重连、polling 下业务心跳续租和 lease/reset 闭环。记录 manager、engine、transport 和 attempt scope。
- [ ] 运行 Host/relay 矩阵。覆盖 Host transport close 后 LaunchAgent 拉起、TURN channel_bind timeout、ICE pair failed/recovered 和 CPU/load pressure。记录 Host restart reason、ACK、media freshness 和恢复时长。
- [ ] 检查 `git diff --check`、敏感字段扫描、诊断上限、构建产物 hash 和 HTML 资源一致性。
- [ ] 独立 review 代码、spec、plan 和测试映射。发现遗漏时回到对应 phase，不在部署阶段临时改变协议。
- [ ] 分组提交建议如下。`fix(control): scope heartbeat rejection to request`、`fix(input): own transport context recovery`、`fix(diagnostics): retain scoped recovery decisions`、`feat(observability): correlate transport and host lifecycle`。

## Phase 6. 本地部署与远程验收

### 本地部署

- [ ] 读取 README、runbook 和 `webremote-service` skill，确认维护窗口和当前进程。
- [ ] 完成构建后使用 `python3 skills/webremote-service/scripts/wrd_service.py restart-local` 重载 Signal/Host。密码只从本机运行配置读取并在运行回报中按仓库约定处理，密码不写入 commit。
- [ ] 核对 `/health`、`/api/status`、Host 在线、当前 Viewer build、mediaFresh、heartbeat、transport 和日志轮转。
- [ ] 记录部署前后 PID、构建 hash、服务健康和未运行项目。

### 受控运行

- [ ] 至少 30 分钟媒体加控制会话。
- [ ] 至少 5 次受控短断线，覆盖 ICE disconnected、Socket reconnect、polling fallback、后台返回、DC 上行失联和 control rebind。
- [ ] 每次记录 scope、attempt、lease、cycle generation、ACK 四阶段、最终 gate、草稿和可见效果。缺测保持 `null`。
- [ ] 之后单独运行 3 小时长会话。所有失败证据保留，不能用成功重跑覆盖。

### 远程接入

- [ ] 首选正式固定域名，或使用用户明确指定且当前仍有效的 safe URL。
- [ ] safe URL 为空、解析失败或 `deliverable=false` 时记录 `NOT RUN`，不调用重建 tunnel 的脚本。
- [ ] 远程验收单独确认 HTML、资源、登录、视频、控制、刷新、短断线恢复和输入上下文恢复。
- [ ] 远程结果与本地结果分开记录，不能用本地 health 代替公网可达性。

## Phase 7. 关闭或回滚

关闭条件需要同时满足源码测试、构建加载、本地服务、Host 在线、ACK 阶段证据、30 分钟会话和 3 小时会话。远程接入按实际运行结果记录通过或 `NOT RUN`。

以下任一情况保持问题开放并回滚最近发布。

- 任一旧消息改变 successor scope 或 successor recovery cycle。
- 双 reset 未完成时 gate 放行。
- input context uncertainty 出现不可达的恢复入口。
- Host/Signal/TURN/ICE 压力导致 ACK 或媒体长期超出预算。
- 观测缺测被误写成成功，或出现敏感数据。
- 远程入口健康失败且没有独立的用户授权恢复入口。

## 计划自审

spec 的协议身份对应 Phase 1，Input ownership 对应 Phase 2，ACK 证据对应 Phase 3，日志中暴露的 transport/Host/资源风险对应 Phase 4，离线与真实验收对应 Phase 5 和 Phase 6。TTL、ACK 时限、旧输入安全和 tunnel 操作边界均保持原约束。真实传输故障的最终归因仍以新观测和长会话结果为准。
