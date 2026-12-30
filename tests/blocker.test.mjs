// 用 Chromium 模拟 Luker 页面与模块，验证弹窗屏蔽扩展的各项行为。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const here = fileURLToPath(new URL('.', import.meta.url));
const read = (p) => fs.readFileSync(new URL(p, import.meta.url), 'utf8');

const HTML = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>Luker mock</title>
<style>body{font:16px sans-serif}</style></head><body>
<div id="extensions_settings2"></div>
<div id="extensions_settings"></div>
<div id="toast-container"></div>
<script>
window.__saves = 0;
window.__extensionSettings = {};
window.Luker = {
  getContext: () => ({
    extensionSettings: window.__extensionSettings,
    saveSettingsDebounced: () => { window.__saves++; },
  }),
};
window.__native = { alert: 0, confirm: 0, prompt: 0, open: 0 };
window.alert = (m) => { window.__native.alert++; };
window.confirm = (m) => { window.__native.confirm++; return true; };
window.prompt = (m, d) => { window.__native.prompt++; return 'x'; };
window.open = (u) => { window.__native.open++; return { opened: true }; };

// 模拟 Luker 的公告/引导对话框（openNativePopupDialog：Esc 交给文档级处理器）
window.mountDialog = ({ className = 'wn-dialog', text = '公告内容', closeBtn = true } = {}) => {
  const dlg = document.createElement('dialog');
  dlg.className = 'popup popup--flush ' + className;
  dlg.innerHTML = '<div class="popup-body"><div class="popup-content">' + text + '</div>' +
    (closeBtn ? '<div class="popup-controls"><button class="popup-button-close">x</button></div>' : '') + '</div>';
  const onKey = (e) => {
    if (e.key !== 'Escape') return;
    const top = [...document.querySelectorAll('dialog[open]')].pop();
    if (top !== dlg) return;
    e.preventDefault();
    window.__escaped = (window.__escaped || 0) + 1;
    cleanup();
  };
  const cleanup = () => {
    document.removeEventListener('keydown', onKey, true);
    if (dlg.hasAttribute('open')) dlg.close();
    dlg.remove();
    window.__dialogClosed = (window.__dialogClosed || 0) + 1;
  };
  document.addEventListener('keydown', onKey, true);
  document.body.append(dlg);
  dlg.showModal();
  return dlg;
};
</script>
</body></html>`;

const MOCK_TOAST = `
const container = () => document.getElementById('toast-container');
const add = (type, message, title) => {
  const el = document.createElement('div');
  el.className = 'toast toast-' + type;
  el.textContent = String(message ?? '') + (title ? ' ' + title : '');
  container().append(el);
  el.dataset.type = type;
  return el;
};
const api = {
  info: (m, t) => add('info', m, t),
  success: (m, t) => add('success', m, t),
  warning: (m, t) => add('warning', m, t),
  error: (m, t) => add('error', m, t),
  clear: () => { container().replaceChildren(); },
  remove: (el) => el?.remove?.(),
  getContainer: () => container(),
};
globalThis.toastr = api;
export const toastr = api;
export default api;
`;

const MOCK_POPUP = `
export const POPUP_TYPE = { TEXT: 1, CONFIRM: 2, INPUT: 3, DISPLAY: 4, CROP: 5 };
export const POPUP_RESULT = { AFFIRMATIVE: 1, NEGATIVE: 0, CANCELLED: null, CUSTOM1: 1001 };
export class Popup {
  static util = { popups: [] };
  constructor(content, type, inputValue = '', opts = {}) {
    Popup.util.popups.push(this);
    this.type = type;
    this.id = Math.random().toString(36).slice(2);
    this.onClose = opts.onClose ?? null;
    this.onOpen = opts.onOpen ?? null;
    this.result = undefined;
    this.value = undefined;
    this.dlg = document.createElement('dialog');
    this.dlg.className = 'popup';
    this.dlg.dataset.id = this.id;
    this.content = document.createElement('div');
    this.content.className = 'popup-content';
    if (typeof content === 'string') this.content.innerHTML = content;
    else if (content && content.nodeType === 1) this.content.append(content);
    this.mainInput = document.createElement('textarea');
    this.mainInput.value = inputValue;
    const ok = document.createElement('button');
    ok.className = 'popup-button-ok';
    ok.textContent = 'OK';
    const cancel = document.createElement('button');
    cancel.className = 'popup-button-cancel';
    cancel.textContent = 'Cancel';
    const controls = document.createElement('div');
    controls.className = 'popup-controls';
    controls.append(ok, cancel);
    const body = document.createElement('div');
    body.className = 'popup-body';
    body.append(this.content, this.mainInput, controls);
    this.dlg.append(body);
  }
  async show() {
    document.body.append(this.dlg);
    this.dlg.showModal();
    this._promise = new Promise((resolve) => { this._resolve = resolve; });
    return this._promise;
  }
  async complete(result) {
    let value = result;
    if (this.type === POPUP_TYPE.INPUT) {
      value = result === POPUP_RESULT.AFFIRMATIVE ? this.mainInput.value : result === POPUP_RESULT.NEGATIVE ? false : null;
    }
    if (this.type === POPUP_TYPE.CROP && result === POPUP_RESULT.AFFIRMATIVE) value = null;
    this.value = value;
    this.result = result;
    this.dlg.removeAttribute('open');
    this.dlg.remove();
    const i = Popup.util.popups.indexOf(this);
    if (i >= 0) Popup.util.popups.splice(i, 1);
    this._resolve?.(value);
    if (typeof this.onClose === 'function') await this.onClose(this);
    return value;
  }
}
export function callGenericPopup(content, type, inputValue = '', opts = {}) {
  return new Popup(content, type, inputValue, opts).show();
}
`;

const browser = await chromium.launch({
    executablePath: process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    headless: true,
});

async function openPage() {
    const page = await browser.newPage({ viewport: { width: 900, height: 700 } });
    page.on('pageerror', (err) => console.error('[pageerror]', err.message));
    await page.route('**/*', (route) => {
        const path = new URL(route.request().url()).pathname;
        if (path === '/') return route.fulfill({ contentType: 'text/html; charset=utf-8', body: HTML });
        if (path === '/scripts/luker-toast.js') return route.fulfill({ contentType: 'text/javascript', body: MOCK_TOAST });
        if (path === '/scripts/popup.js') return route.fulfill({ contentType: 'text/javascript', body: MOCK_POPUP });
        if (path === '/index.js') return route.fulfill({ contentType: 'text/javascript', body: read('../index.js') });
        return route.abort();
    });
    await page.goto('https://lpb.test/');
    return page;
}

const wait = (page, ms) => page.waitForTimeout(ms);

// 1. 首次加载：toast 被拦截
{
    const page = await openPage();
    const r = await page.evaluate(async () => {
        window.mod = await import('/index.js');
        await window.LukerPopupBlocker.ready;
        window.toastr.info('普通提示');
        window.toastr.warning('警告', '标题');
        return {
            count: LukerPopupBlocker.stats().count,
            records: LukerPopupBlocker.stats().records,
            children: document.getElementById('toast-container').children.length,
            styleDisabled: document.getElementById('lpb-style').disabled,
            panel: !!document.querySelector('#extensions_settings2 #lpb-settings'),
        };
    });
    assert.equal(r.count, 2);
    assert.equal(r.records[0].type, 'toast');
    assert.equal(r.records[0].text, '警告 标题');
    assert.equal(r.children, 0);
    assert.equal(r.styleDisabled, false);
    assert.equal(r.panel, true);
    await page.close();
    console.log('A toast 拦截 ok');
}

// 2. 通用弹窗、原生对话框、window.open、白名单、设置面板
{
    const page = await openPage();
    await page.evaluate(async () => {
        window.mod = await import('/index.js');
        await window.LukerPopupBlocker.ready;
    });

    // 2.1 确认弹窗默认取消
    const p1 = await page.evaluate(async () => {
        const { callGenericPopup, Popup } = await import('/scripts/popup.js');
        let onCloseCalled = 0;
        const started = performance.now();
        const value = await callGenericPopup('<b>要删除这一轮吗？</b>', 2, '', { onClose: () => { onCloseCalled++; } });
        return {
            value,
            elapsed: performance.now() - started,
            openDialogs: document.querySelectorAll('dialog[open]').length,
            popups: Popup.util.popups.length,
            onCloseCalled,
            count: LukerPopupBlocker.stats().count,
            last: LukerPopupBlocker.stats().records[0],
        };
    });
    assert.equal(p1.value, null);
    assert.ok(p1.elapsed < 100);
    assert.equal(p1.openDialogs, 0);
    assert.equal(p1.popups, 0);
    assert.equal(p1.onCloseCalled, 1);
    assert.equal(p1.count, 1);
    assert.equal(p1.last.type, 'popup');
    assert.ok(p1.last.text.includes('要删除这一轮吗'));

    // 2.2 INPUT / 各动作
    const p2 = await page.evaluate(async () => {
        const { callGenericPopup, POPUP_TYPE } = await import('/scripts/popup.js');
        const out = {};
        out.cancelInput = await callGenericPopup('输入名字', POPUP_TYPE.INPUT, '默认值');
        LukerPopupBlocker.update({ popupAction: 'confirm' });
        out.confirmInput = await callGenericPopup('输入名字', POPUP_TYPE.INPUT, '默认值');
        out.confirmConfirm = await callGenericPopup('继续？', POPUP_TYPE.CONFIRM);
        LukerPopupBlocker.update({ popupAction: 'reject' });
        out.rejectInput = await callGenericPopup('输入名字', POPUP_TYPE.INPUT, '默认值');
        out.rejectConfirm = await callGenericPopup('继续？', POPUP_TYPE.CONFIRM);
        LukerPopupBlocker.update({ popupAction: 'cancel' });
        return out;
    });
    assert.equal(p2.cancelInput, null);
    assert.equal(p2.confirmInput, '默认值');
    assert.equal(p2.confirmConfirm, 1);
    assert.equal(p2.rejectInput, false);
    assert.equal(p2.rejectConfirm, 0);

    // 2.3 白名单放行（通用弹窗）
    const p3 = await page.evaluate(async () => {
        LukerPopupBlocker.update({ whitelist: '保留' });
        const { callGenericPopup, POPUP_TYPE, Popup, POPUP_RESULT } = await import('/scripts/popup.js');
        const promise = callGenericPopup('请保留这个设置', POPUP_TYPE.CONFIRM);
        await new Promise((r) => setTimeout(r, 250));
        const dlg = document.querySelector('dialog.popup[data-id][open]');
        const stillOpen = !!dlg;
        const popups = Popup.util.popups.length;
        Popup.util.popups[0].complete(POPUP_RESULT.NEGATIVE);
        const value = await promise;
        LukerPopupBlocker.update({ whitelist: '' });
        return { stillOpen, popups, value };
    });
    assert.equal(p3.stillOpen, true);
    assert.equal(p3.popups, 1);
    assert.equal(p3.value, 0);

    // 2.4 原生对话框与 window.open
    const p4 = await page.evaluate(() => {
        const out = {};
        window.alert('alert 文本');
        out.confirm = window.confirm('confirm 文本');
        out.prompt = window.prompt('prompt 文本', 'def');
        out.native = { ...window.__native };
        out.open = window.open('https://example.com');
        out.nativeAfterOpen = { ...window.__native };
        LukerPopupBlocker.update({ windowOpen: true });
        out.openBlocked = window.open('https://example.com');
        out.nativeAfterBlocked = { ...window.__native };
        LukerPopupBlocker.update({ windowOpen: false, native: false });
        window.alert('a');
        out.confirm2 = window.confirm('c');
        out.prompt2 = window.prompt('p', 'd');
        out.nativeAfterToggleOff = { ...window.__native };
        LukerPopupBlocker.update({ native: true });
        return out;
    });
    assert.equal(p4.confirm, false);
    assert.equal(p4.prompt, null);
    assert.deepEqual(p4.native, { alert: 0, confirm: 0, prompt: 0, open: 0 });
    assert.equal(p4.open.ok, undefined);
    assert.deepEqual(p4.nativeAfterOpen, { alert: 0, confirm: 0, prompt: 0, open: 1 });
    assert.equal(p4.openBlocked, null);
    assert.deepEqual(p4.nativeAfterBlocked, { alert: 0, confirm: 0, prompt: 0, open: 1 });
    assert.equal(p4.confirm2, true);
    assert.equal(p4.prompt2, 'x');
    assert.deepEqual(p4.nativeAfterToggleOff, { alert: 1, confirm: 1, prompt: 1, open: 1 });

    // 2.5 设置面板交互：关掉 toast 屏蔽后 toast 重新显示并写入设置
    const p5 = await page.evaluate(async () => {
        const before = window.__saves;
        const box = document.querySelector('#lpb-settings input[name="toast"]');
        box.checked = false;
        box.dispatchEvent(new Event('change'));
        window.toastr.info('这条应该出现');
        const children = document.getElementById('toast-container').children.length;
        const styleDisabled = document.getElementById('lpb-style').disabled;
        const saved = window.__extensionSettings['luker-popup-blocker'];
        const saves = window.__saves - before;
        document.getElementById('toast-container').replaceChildren();
        const box2 = document.querySelector('#lpb-settings input[name="toast"]');
        box2.checked = true;
        box2.dispatchEvent(new Event('change'));
        return { children, styleDisabled, saved, saves };
    });
    assert.equal(p5.children, 1);
    assert.equal(p5.styleDisabled, true);
    assert.equal(p5.saved.toast, false);
    assert.ok(p5.saves >= 1);
    await page.close();
    console.log('B 通用弹窗 / 原生 / window.open / 白名单 / 设置面板 ok');
}

// 3. 其他 <dialog> 弹窗：公告自动关闭、看图灯箱不误伤、应用窗口按开关处理
{
    const page = await openPage();
    await page.evaluate(async () => {
        window.mod = await import('/index.js');
        await window.LukerPopupBlocker.ready;
    });

    // 3.1 公告对话框被 Esc 正常关闭
    const d1 = await page.evaluate(async () => {
        window.__escaped = 0; window.__dialogClosed = 0;
        window.mountDialog({ className: 'wn-dialog', text: '更新公告' });
        await new Promise((r) => setTimeout(r, 400));
        return {
            exists: !!document.querySelector('dialog.wn-dialog'),
            escaped: window.__escaped,
            closed: window.__dialogClosed,
            last: LukerPopupBlocker.stats().records[0],
            count: LukerPopupBlocker.stats().count,
        };
    });
    assert.equal(d1.exists, false);
    assert.ok(d1.closed >= 1);
    assert.equal(d1.last.type, 'dialog');
    assert.ok(d1.last.text.includes('更新公告'));
    assert.equal(d1.count, 1);

    // 3.2 没有 Esc 处理器时，通过关闭按钮 / 强制 close 兜底
    const d2 = await page.evaluate(async () => {
        const dlg = document.createElement('dialog');
        dlg.className = 'popup popup--flush custom-dialog';
        dlg.innerHTML = '<div class="popup-content">无处理器对话框</div><div class="popup-controls"><button class="popup-button-close">x</button></div>';
        document.body.append(dlg);
        dlg.showModal();
        await new Promise((r) => setTimeout(r, 900));
        return { exists: !!document.querySelector('dialog.custom-dialog'), closedCount: LukerPopupBlocker.stats().count };
    });
    assert.equal(d2.exists, false);
    assert.equal(d2.closedCount, 2);

    // 3.3 看图灯箱不误伤；应用窗口默认保留
    const d3 = await page.evaluate(async () => {
        window.mountDialog({ className: 'luker-image-lightbox', text: '放大的图' });
        window.mountDialog({ className: 'dw-layer', text: '应用窗口' });
        await new Promise((r) => setTimeout(r, 350));
        return {
            lightbox: !!document.querySelector('dialog.luker-image-lightbox'),
            appWindow: !!document.querySelector('dialog.dw-layer'),
            count: LukerPopupBlocker.stats().count,
        };
    });
    assert.equal(d3.lightbox, true);
    assert.equal(d3.appWindow, true);
    assert.equal(d3.count, 2);

    // 3.4 打开 appWindows 开关后，新应用窗口被关闭
    const d4 = await page.evaluate(async () => {
        LukerPopupBlocker.update({ appWindows: true });
        window.mountDialog({ className: 'dw-layer', text: '另一个应用窗口' });
        await new Promise((r) => setTimeout(r, 400));
        const anyAppWindow = [...document.querySelectorAll('dialog.dw-layer')].length;
        LukerPopupBlocker.update({ appWindows: false });
        return { anyAppWindow, last: LukerPopupBlocker.stats().records[0] };
    });
    assert.equal(d4.anyAppWindow, 1, '默认保留的那个应用窗口应仍在，新开的已被关闭');
    assert.equal(d4.last.type, 'app-window');
    await page.close();
    console.log('C 其他 <dialog> 弹窗 ok');
}

// 4. 停用还原与重新启用
{
    const page = await openPage();
    const r = await page.evaluate(async () => {
        window.mod = await import('/index.js');
        await window.LukerPopupBlocker.ready;
        const out = {};
        window.toastr.info('停用前');
        out.before = LukerPopupBlocker.stats().count;

        window.mod.onDisable();
        out.apiGone = !window.LukerPopupBlocker;
        out.panelGone = !document.getElementById('lpb-settings');
        out.styleGone = !document.getElementById('lpb-style');
        window.toastr.info('停用后');
        out.toastVisible = document.getElementById('toast-container').children.length;
        out.confirmAfterDisable = window.confirm('native');
        out.nativeCalled = window.__native.confirm;

        const { callGenericPopup, POPUP_TYPE, Popup, POPUP_RESULT } = await import('/scripts/popup.js');
        const promise = callGenericPopup('停用后弹窗', POPUP_TYPE.CONFIRM);
        await new Promise((res) => setTimeout(res, 60));
        out.dialogShown = !!document.querySelector('dialog.popup[data-id][open]');
        Popup.util.popups[0].complete(POPUP_RESULT.AFFIRMATIVE);
        out.dialogResult = await promise;

        // 重新启用
        window.mod.onActivate();
        await window.LukerPopupBlocker.ready;
        window.toastr.info('重新启用后');
        out.toastBlockedAgain = document.getElementById('toast-container').children.length === 0;
        out.confirmAgain = window.confirm('again');
        out.nativeStill = window.__native.confirm;
        out.statsAfter = LukerPopupBlocker.stats();
        return out;
    });
    assert.equal(r.before, 1);
    assert.equal(r.apiGone, true);
    assert.equal(r.panelGone, true);
    assert.equal(r.styleGone, true);
    assert.equal(r.toastVisible, 1, '停用前被拦截的没有出现，停用后新增一条');
    assert.equal(r.confirmAfterDisable, true);
    assert.equal(r.nativeCalled, 1);
    assert.equal(r.dialogShown, true);
    assert.equal(r.dialogResult, 1);
    assert.equal(r.toastBlockedAgain, true);
    assert.equal(r.confirmAgain, false);
    assert.equal(r.nativeStill, 1);
    assert.equal(r.statsAfter.count, 2);
    assert.equal(r.statsAfter.records[0].type, 'confirm');
    assert.equal(r.statsAfter.records[1].text, '重新启用后');
    await page.close();
    console.log('D 停用还原 / 重新启用 ok');
}

// 5. 只拦自动弹窗：用户真实点击触发的弹窗放行，自动弹窗继续拦；可切回严格模式
{
    const page = await openPage();
    await page.evaluate(async () => {
        window.mod = await import('/index.js');
        await window.LukerPopupBlocker.ready;
    });
    // 5.1 无点击时自动弹窗仍被拦
    const auto = await page.evaluate(async () => {
        const { callGenericPopup, POPUP_TYPE } = await import('/scripts/popup.js');
        return await callGenericPopup('自动公告', POPUP_TYPE.CONFIRM);
    });
    assert.equal(auto, null);

    // 5.2 真实鼠标点击后，普通确认框放行并等待用户选择
    await page.mouse.click(30, 500);
    const admitted = await page.evaluate(async () => {
        const { callGenericPopup, POPUP_TYPE, Popup, POPUP_RESULT } = await import('/scripts/popup.js');
        const promise = callGenericPopup('切回原版界面？', POPUP_TYPE.CONFIRM);
        await new Promise((r) => setTimeout(r, 200));
        const dlg = document.querySelector('dialog.popup[data-id][open]');
        const open = !!dlg;
        Popup.util.popups[0]?.complete(POPUP_RESULT.AFFIRMATIVE);
        const value = await promise;
        return { open, value, onlyAuto: LukerPopupBlocker.config.onlyAuto };
    });
    assert.equal(admitted.onlyAuto, true);
    assert.equal(admitted.open, true);
    assert.equal(admitted.value, 1);

    // 5.3 点击后的时间窗内原生 confirm 也放行；过了时间窗恢复拦截
    const native1 = await page.evaluate(() => {
        const before = window.__native.confirm;
        const r = window.confirm('用户点出来的确认');
        return { r, called: window.__native.confirm - before };
    });
    assert.equal(native1.r, true);
    assert.equal(native1.called, 1);
    await wait(page, 2800);
    const native2 = await page.evaluate(() => {
        const before = window.__native.confirm;
        const r = window.confirm('超时后的自动确认');
        return { r, called: window.__native.confirm - before };
    });
    assert.equal(native2.r, false);
    assert.equal(native2.called, 0);

    // 5.4 关掉 onlyAuto 后，点击触发的弹窗也按旧行为拦截
    await page.mouse.click(30, 500);
    const strict = await page.evaluate(async () => {
        LukerPopupBlocker.update({ onlyAuto: false });
        const { callGenericPopup, POPUP_TYPE } = await import('/scripts/popup.js');
        const v = await callGenericPopup('严格模式下的确认', POPUP_TYPE.CONFIRM);
        LukerPopupBlocker.update({ onlyAuto: true });
        return v;
    });
    assert.equal(strict, null);
    await page.close();
    console.log('E 只拦自动弹窗（点击触发放行） ok');
}

await browser.close();
console.log('全部通过');
