# 弹窗屏蔽（luker-popup-blocker）

Luker 扩展：屏蔽页面里的各类弹窗与提示，默认全部拦截，可在扩展设置里逐项开关或加白名单。

## 屏蔽范围

| 类别 | 说明 | 默认 |
| --- | --- | --- |
| 提示通知（toast） | 右上角 / 底部的浮条提示，接管 `toastr.info / success / warning / error`，同时隐藏 `#toast-container` | 屏蔽 |
| 通用弹窗 | Luker 的 `Popup` / `callGenericPopup`：确认、信息、输入框、裁剪等对话框 | 屏蔽，自动取消 |
| 原生对话框 | `window.alert` / `confirm` / `prompt` | 屏蔽，`confirm` 返回 `false`、`prompt` 返回 `null` |
| 其他网页对话框 | 通过 `<dialog>` 打开的公告、更新、引导等（如更新日志 `wn-dialog`、引导 `lw-onb-dialog`、更新中心 `uc-dialog` 等），自动按 Esc 关闭，必要时点关闭按钮或强制关闭 | 屏蔽 |
| 应用窗口（LukerWindow） | `.dw-layer`，如账号窗口等完整窗口界面 | 保留（不屏蔽） |
| `window.open` | 新窗口 / 新标签页 | 保留（不屏蔽） |

始终不碰的两类：看图灯箱（`.luker-image-lightbox`）与 `Popup` 类弹窗（已按上面单独处理，不会重复关闭）。

## 安装

在 Luker 的 扩展 → 管理扩展 → 安装扩展 中填入仓库地址：

```
https://github.com/meng-lou/luker-popup-blocker
```

或手动把仓库克隆 / 解压到 `data/default-user/extensions/luker-popup-blocker`（仓库根目录就是扩展目录），刷新页面后在扩展列表里启用。

首次安装会提示第三方扩展警告，确认即可。

## 设置

扩展设置（扩展面板底部「弹窗屏蔽」）里可逐项调整，选项保存在当前账号的 `extensionSettings['luker-popup-blocker']`：

- **启用弹窗屏蔽**：总开关
- **屏蔽提示通知**：toast 浮条
- **屏蔽通用弹窗**：`Popup` / `callGenericPopup`
- **通用弹窗被屏蔽时**：`自动取消（推荐）` / `自动确定` / `自动否定`
  - 确认框返回取消时，删除、重置等操作不会执行；输入框返回取消为 `null`、确定为输入框原值、否定为 `false`
- **屏蔽原生 alert / confirm / prompt**
- **屏蔽其他网页对话框**：`<dialog>` 类公告、更新、引导、工作台表单等
- **屏蔽应用窗口（LukerWindow）**：默认关闭
- **屏蔽 window.open 新窗口 / 新标签页**：默认关闭
- **白名单关键词**：每行一个（也支持逗号分隔），弹窗文字包含任一关键词就放行（不区分大小写）

面板顶部会显示累计屏蔽次数与最近一条被屏蔽弹窗的摘要，可点「清空记录」。

## 控制台 API

扩展启用期间：

```js
LukerPopupBlocker.config;                    // 当前配置
LukerPopupBlocker.update({ toast: false }); // 修改并保存（等同于点设置面板）
LukerPopupBlocker.stats();                   // { count, records: [{ type, text, at }] }
LukerPopupBlocker.clearStats();
```

## 行为说明与取舍

- 扩展激活前已经出现的 toast 会在加载时清掉，再后续出现的直接拦截，不进入渲染队列。
- 通用弹窗在 `Popup.prototype.show()` 处截住，不会闪现再关；对应的 promise 会立刻按配置的结果 resolve，调用方的逻辑正常继续（按「取消」处理）。
- 其他 `<dialog>` 弹窗交给它们自己的 Esc / 关闭逻辑，让应用做完清理；若 200ms 内没关掉会尝试点关闭按钮，仍不行才强制 `close()` 并移除。
- **停用扩展时会完整还原所有钩子**（原生函数、`Popup.prototype.show`、`dialog.showModal`、`toastr` 方法等），无需刷新页面。
- 不处理：`<iframe>`（含酒馆助手脚本运行环境）里的弹窗、页面内嵌的自定义 `div` 面板（如世界书面板、角色面板），以及浏览器自己的权限提示。

## 开发与测试

扩展无运行时依赖，只有测试脚本用到 `playwright-core`：

```bash
npm install
npm test          # 用模拟的 Luker 页面 / popup.js / luker-toast.js 验证所有拦截与还原行为
CHROME_PATH=/path/to/chrome npm test   # 指定浏览器路径
```

## 许可

MIT
