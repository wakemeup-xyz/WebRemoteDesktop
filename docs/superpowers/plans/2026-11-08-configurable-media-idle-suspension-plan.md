# 可配置媒体空闲暂停执行计划

日期：2026-11-08（Asia/Shanghai）

## 任务 1：配置与生命周期

- [x] 在 `runtime-config.js` 增加默认值、归一化、localStorage 读写 API。
- [x] 扩展 `media-activity-lifecycle.js`，增加 `user-idle`、会话活动开关、动态配置更新和用户活动监听。
- [x] 更新 `media-activity-controller.js`，允许并稳定排序 `user-idle`。

## 任务 2：Viewer 接入与设置入口

- [x] 在 `webrtc.js` 使用浏览器配置创建生命周期，按 UI phase 开关会话计时，提供运行时配置更新 API。
- [x] 在 More 菜单增加媒体空闲设置按钮和弹窗，支持保存、恢复默认、关闭和 `0=关闭`。
- [x] 增加自动暂停状态提示并保持手动/Terminal/页面生命周期原因组合语义。

## 任务 3：服务端契约与文档

- [x] Signal media activity contract 和诊断允许列表增加 `user-idle`。
- [x] 同步 README、需求文档、项目记忆中的默认阈值和配置说明。

## 任务 4：验证与 review

- [x] 运行前端媒体生命周期、RuntimeConfig、Signal contract 和 UI 相关测试。
- [x] 运行 `npm test` 触发 web-client 构建并确认资产图包含修改。
- [x] 检查 diff，确认未修改服务启动、Tunnel 或密码配置。
- [x] 将实现结果、测试命令、未完成真实设备验收写入执行 review。
