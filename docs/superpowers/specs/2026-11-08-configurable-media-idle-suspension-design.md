# 可配置的 Viewer 媒体空闲暂停设计

日期：2026-11-08（Asia/Shanghai）

## 目标

Viewer 页面在仍保持会话、信令和控制租约的情况下，按用户可配置的两个前端阈值暂停桌面媒体生产：

- 页面可见但没有鼠标、键盘或触控活动达到阈值时，设置 `user-idle` 原因。
- 页面隐藏达到阈值时，设置 `page-hidden` 原因。

两种原因都复用现有 `MediaActivityController → Signal → Host` 链路，因此 Host 会停止屏幕抓取、编码和视频发送，但不会退出 Signal/Host 进程、销毁 Terminal 或释放 Viewer 会话。

默认值保持当前产品行为：可见空闲 30 分钟，页面隐藏 5 分钟。配置保存在当前浏览器的 `localStorage`；输入 `0` 表示关闭对应的自动暂停条件。配置只影响当前浏览器页面，不改变服务端全局策略。

## 配置模型

`RuntimeConfig` 暴露有限范围的媒体活动配置：

```text
visibleIdleMs: 0..24h，默认 1,800,000
hiddenPauseMs: 0..24h，默认 300,000
```

读取时解析失败、超范围或非有限值回退默认值；写入前统一取整并限制到范围内。页面设置弹窗使用分钟输入，保存后立即更新运行中的生命周期调度器，并持久化到 `wrdMediaActivitySettings`。

## 生命周期行为

`MediaActivityLifecycle` 增加 `user-idle` 计时器和显式会话活动开关：

1. 只有媒体会话进入 `media-pending`、`connected` 或 `media-stalled` 后才启动可见空闲计时；启动页、断开页不会在后台自行累计空闲暂停。
2. `pointerdown`、`pointermove`、`mousedown`、`mousemove`、`wheel`、`touchstart`、`touchmove`、`keydown` 任一用户活动都会清除 `user-idle` 并重新计时。
3. 页面隐藏时停止可见空闲计时，按 `hiddenPauseMs` 延迟设置 `page-hidden`；页面恢复可见时取消隐藏计时、清除 `page-hidden` 与 `user-idle`，并重新计时。
4. `pagehide` 仍立即设置 `page-hide`；`pageshow` 清除 `page-hide`。这是页面生命周期保护，不受隐藏阈值关闭影响。
5. 手动暂停、Terminal 暂停与自动原因保持可组合；清除 `user-idle` 不会清除其它原因。
6. 配置改为 `0` 时取消对应计时器并清除该自动原因；配置保存动作本身属于用户活动。

## 交互与提示

在现有 More 菜单增加“媒体空闲”入口和设置弹窗，展示两个分钟输入框、`0=关闭` 说明、当前保存值和恢复默认按钮。自动暂停时状态栏显示“空闲已暂停”或“页面隐藏，媒体暂停”；恢复活动后回到正常连接状态。设置入口不依赖桌面媒体已经连接，便于用户在连接前调整策略。

## 协议与安全边界

- Signal 的媒体活动契约新增允许原因 `user-idle`，其余字段、generation、attempt、lease 校验保持不变。
- 不新增 Socket、权限、租约或 Host 入口；Host 对 `user-idle` 与其它 suspended 原因采用相同 fail-closed 处理。
- 诊断允许列表同步新增 `user-idle`，不记录原始输入内容、坐标或配置以外的隐私数据。
- 浏览器后台计时器可能被浏览器节流，阈值表示“最早触发时间”，实际暂停可能稍晚；恢复和断开路径不依赖精确 wall clock。

## 验收

- 生命周期单测覆盖可见活动重置、可见空闲触发、隐藏计时、页面恢复、配置为 0、会话开关和停止清理。
- RuntimeConfig 单测覆盖默认值、localStorage 读写、非法/越界值归一化。
- Signal contract 单测接受 `user-idle` 并仍拒绝未知原因。
- WebRTC 相关回归确认自动原因生成的 suspended 请求仍携带当前 lease/attempt/generation，恢复需 Host applied ACK 与新帧。
- 运行构建后检查 Viewer 资产图和现有媒体暂停测试。
