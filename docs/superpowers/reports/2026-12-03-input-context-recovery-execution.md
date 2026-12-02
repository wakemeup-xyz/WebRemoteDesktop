# 输入上下文恢复整改实施与验收记录

日期为 2026-12-03，时区 Asia/Shanghai。实施依据为 [spec](../specs/2026-12-02-input-context-recovery-remediation-design.md) 和 [开发计划](../plans/2026-12-02-input-context-recovery-remediation-plan.md)。

## 已完成的代码改动

- Signal heartbeat rejection 增加 scoped correlation。服务器回显合法的 scope、lease epoch、attempt 和 sequence，Viewer 只处理当前 scope 且尚未确认的序列。旧 scope、旧 attempt、旧 socket、重复和未来序列不会冻结 successor control。部分字段缺失进入 fail-closed。
- Input 在 DataChannel 失效时持有 context recovery pending。无租约时只登记 pending，新租约建立后启动当前身份的 mouse + keyboard 双 reset。已有 transport keyboard reset 会被原子认领，避免重复 reset。
- recovery 只在双 reset ACK 均通过当前 socket、attempt、lease、inputId 和 seq 校验后结束。context-only uncertainty 的 UI 入口保持可达，草稿与 IME 状态继续保留。
- ACK 诊断增加 receiving transport、decision 和 cycle ownership 的有界字段，补齐 `signal-connect-error` 与 `negotiation-timeout` reason 的持久摘要白名单。
- Host LaunchAgent 启动、预检失败、ready 和显式本地重启写入脱敏 `host_lifecycle` 摘要，便于定位进程重启来源。
- Python capture shutdown 测试 fixture 补充 `os` 依赖注入，修复原有 AST 测试的 NameError。生产 Host 逻辑未因该测试修正改变。

## 离线验证

| 验证项 | 结果 |
| --- | --- |
| Signal/Viewer 完整 Node 套件 | 691/691 PASS |
| 输入恢复、键盘传输、移动输入、信令连续性 | 291/291 PASS |
| ACK/diagnostic/runtime evidence 套件 | 112/112 PASS |
| heartbeat continuity 增量套件 | 35/35 PASS |
| transport fallback 与 passive sampler | 53/53 PASS |
| Python Host 套件 | 219/219 PASS |
| Web Viewer 构建 | PASS |
| Host LaunchAgent/restart 脚本测试 | 34/34 PASS |

## 运行验收

本地服务使用仓库 helper 完成一次 local-only 重载。Signal PID 为 52098，Host PID 为 52121。重载后 `/health` 返回 200，`/api/status` 返回 `status=ok`、`hostOnline=true`。验收结束时 Viewer 数量为 0，Host 仍在线。重载前后 `/tmp/wrd-safe-current-url.txt` 均不存在，没有发生 tunnel URL 变更。

受控浏览器协议验收结果如下。

- 20/20 媒体恢复通过，P50 为 315ms，P95 为 332ms，最大为 429ms。
- 15 秒媒体暂停期间 payload 增量为 0，帧增量为 0。
- 浏览器协议键盘矩阵通过。
- 浏览器协议鼠标矩阵通过，目标元素和 Pointer capture 均满足门槛。
- 单桌面控制权、旧控制器写入隔离和单写者约束通过。
- tunnel media 模式 20/20 恢复通过，P50 为 449.5ms，P95 为 494ms。

正式公网入口单独探针通过。`https://link.stockhub.wiki` 的 formal health 返回 200 且 `deliverable=true`。使用本机运行配置完成 `/api/auth/login`，取得临时 Viewer token 后，授权访问 `/viewer.html` 与 `/api/status` 均返回 200。该过程未把 token 写入仓库。

## 未运行项目

- 物理键盘按键、OS 保留键和真实显示器可见效果没有自动化证据，保持 `NOT RUN`。
- reset blocked fault injection 没有安全运行时 fault hook，保持 `NOT RUN`。
- safe quick tunnel 文件缺失，safe URL 验收保持 `NOT RUN`，没有重建 tunnel。
- 3 小时长会话没有在本轮执行。当前结果证明了代码套件、部署后健康、浏览器协议短测和正式入口授权探针，不能替代该长会话门槛。

## Review 结论

代码 review 重点检查了旧 rejection 的 successor scope 隔离、DataChannel reset 的 pending ownership、无租约恢复、双 ACK 完成边界、ACK source 脱敏和 Host 生命周期日志。实施中发现并修正了两个问题。服务器必须在旧 attempt rejection 时仍回显原请求 scope，部分 scoped rejection 必须 fail-closed。当前相关测试已覆盖这两个回归。

当前实现已部署到本地运行链路并通过短时受控验收。长会话、物理输入和显示效果仍按计划保持未完成状态。
