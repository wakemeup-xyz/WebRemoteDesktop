# Viewer 控制恢复与操作反馈实施计划

目标是消除复查中的鼠标乱序故障、无权协商及误导性操作提示，改善入口可观测性。由独立子任务实施与交叉评审，在原有 JavaScript、Node.js、Python 和 CSS 项目内完成。执行依据见[设计](../specs/2026-12-26-viewer-recovery-design.md)。

## 全局约束

保留原始复查记录，按文件分工。保留控制租约、双确认、输入序号和不重放约束。初连 8/72/12 秒预算保持一致，已建立中继同轮最多 5 次自动重建。只使用离线测试、隔离目录与只读观测。每项先记录失败条件、修改、验证，再交叉复核。实际状态写入验收记录。

## 1. 输入与控件许可

- [x] 在 web-client/js/input-recovery.test.js 用 resetAckMirrorFixture 创建等待状态，调用 h.pointer('pointerdown') 与 h.pointer('pointerup')，断言无额外 up。重放已编号的其他事件先返回 sequence-gap 的路径，验证原复位能确认且未来序号无效。
- [x] 修改 web-client/js/input.js 和 chrome-layout.js，处理真实按下、复位上界和控件许可。覆盖双顺序、失焦、只读、移动编辑释放及两次明确的控制操作。
- [x] 运行 node --test web-client/js/{input,input-recovery,chrome-layout}.test.js，核对放行与拒绝分支。

## 2. 连接生命周期

- [x] 在 web-client/js/input-signaling-continuity.test.js、datachannel-watchdog.test.js 和 webrtc.test.js 等模拟隐藏过期、FREE、恢复前台、授权、协商超时和手动重试，确保未授权时不报协商超时。
- [x] 修改 web-client/js/webrtc.js，明确等待条件、计时器归属和中继失败预算。使用同一入口恢复按钮可见性并使失效回调无效。
- [x] 运行 node --test web-client/js/input-signaling-continuity.test.js web-client/js/datachannel-watchdog.test.js web-client/js/webrtc*.test.js，检查直连、暂停、重授和旧尝试。

## 3. 登录、手机状态与共享终端

- [x] 在 web-client/js 下覆盖加载阶段反馈、验证失败、关闭共享终端确认与取消、仅离开和目标变更。检查 web-client/css/viewer-layout.test.js 的触控状态约束。
- [x] 修改 web-client/index.html、viewer.html、css 和 js 中的 login、shell-guard、terminal、ui 文件。保留 44px 触控入口，危险操作标明作用对象。
- [x] 运行 node --test web-client/js/{login,shell-guard,terminal}.test.js web-client/css/*.test.js，确认断开与结束共享会话相互独立。

## 4. 服务端与公网加载

- [x] 在 signal-server/lib/observability 与 websocket 的测试中验证 onActiveStall 返回 false、true、抛错及新帧进展，只有实际发出时才记录发出。修改 viewer-freshness.js 及 signaling.js。
- [x] 比较 scripts/wrd_entry_health.py、wrd_watch_coordinator.py 和网页资源图。使用可控时钟测试共享截止与资源未执行的区别，避免放宽失败阈值。对本地可控的启动耗时做可验证优化。
- [x] 做入口分层复查，列出剩余外部不确定性。运行 python3 -m unittest scripts.test_entry_probe_layers scripts.test_wrd_entry_health 及受影响的 Node 测试。

## 5. 集成验收

- [x] 限制测试并发，隔离 WRD_DIAG_DIR，运行 Viewer、Signal、CSS 和相关 Python 套件。在隔离副本调用 signal-server/scripts/build-web-client.js，构建测试另用临时 outDir，检查全部资源引用和内容哈希。
- [x] 按模块复核新反例和跨模块影响，子代理独立验收。对失败项区分环境限制和实现回归，修复后复跑。
- [x] 同步需求、验收与未覆盖场景，核对 git diff --check、原有文件与生产资源状态，单独记录版本管理结果。

勾选代表该步骤已执行并记录结果。受环境限制的浏览器、端口、部署及实机会话单列在[验收记录](../reports/2026-12-26-viewer-recovery-acceptance.md)，不作为已通过项。
