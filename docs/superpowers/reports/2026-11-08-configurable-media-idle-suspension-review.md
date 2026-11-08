# 可配置媒体空闲暂停实现复核

日期：2026-11-09（Asia/Shanghai）

## 已实现

- Viewer 默认在可见页面无鼠标、键盘或触控活动 30 分钟后设置 `user-idle`，默认在页面隐藏 5 分钟后设置 `page-hidden`。
- 两个阈值都能在 Viewer 的“更多 → 媒体空闲”设置中按分钟修改，范围为 0–1440；0 关闭对应自动暂停。配置写入当前浏览器的 `wrdMediaActivitySettings` localStorage 键。
- 自动暂停复用现有媒体活动协议，Host 只停止屏幕采集、编码和发送，信令、控制租约、ICE/DataChannel 和 Terminal 保持原有生命周期。
- 页面恢复可见或产生用户活动时清除对应自动原因；手动暂停、Terminal 和页面生命周期原因仍然独立组合。
- Signal media activity contract、诊断允许列表、README、需求文档、runbook 和项目记忆已同步。

## 验证

- `node --test js/runtime-config.test.js js/media-activity-controller.test.js js/media-activity-lifecycle.test.js`：通过。
- `node --test lib/media-activity-contract.test.js`：4 项通过。
- `node --test js/webrtc.test.js`：428 项通过。
- `node --test js/*.test.js`：1641 项通过。
- 最终补充“未连接页面也可打开 More 设置”的 capability 调整后，`chrome-layout`、媒体生命周期和 RuntimeConfig 定向回归共 56 项通过。
- `npm test`：683 项通过；构建脚本成功生成 Viewer 资产。
- `git diff --check`：通过。

## 边界

- 浏览器后台计时器可能被浏览器节流，因此阈值是最早触发时间，实际暂停可能稍晚。
- 本轮未启动或重启 Signal/Host，也未执行真实公网、移动设备或长时间媒体会话验收；这些不属于离线测试通过的范围。
