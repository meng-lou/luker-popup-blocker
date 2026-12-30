# 更新记录

## 1.0.0 — 2026-12-30

首个版本。

- 接管 `toastr.info / success / warning / error` 并隐藏 `#toast-container`，屏蔽提示通知。
- 拦截 `Popup.prototype.show()`，通用弹窗（确认 / 信息 / 输入 / 裁剪）按配置返回取消、确定或否定，不闪现。
- 覆盖 `window.alert` / `confirm` / `prompt` 与 `window.open`。
- 监听并自动关闭其他 `<dialog>` 弹窗（公告、更新、引导等），排除看图灯箱；LukerWindow 应用窗口默认保留。
- 扩展设置面板：总开关、分类开关、弹窗返回值、白名单关键词、屏蔽计数与最近记录。
- 停用扩展时完整还原所有钩子。
