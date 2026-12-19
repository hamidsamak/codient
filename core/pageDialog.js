'use strict';

const DIALOG_TIMEOUT_MS = 5 * 60 * 1000;

async function confirmInPage(page, message, lines = [], timeoutMs = DIALOG_TIMEOUT_MS) {
  if (!page || page.isClosed()) return null;

  try {
    await page.bringToFront();
  } catch {
  }

  return page.evaluate(({ title, items, limit }) => new Promise((resolve) => {
    const make = (tag, css, text) => {
      const el = document.createElement(tag);
      el.style.cssText = css;
      if (text) el.textContent = text;
      return el;
    };

    const host = make('div', 'all:initial;position:fixed;top:0;left:0;right:0;bottom:0;z-index:2147483647;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,0.55);font-family:system-ui,sans-serif;direction:ltr;');
    const box = make('div', 'box-sizing:border-box;max-width:640px;width:90%;max-height:80%;overflow:auto;background:#1e1e1e;color:#f2f2f2;border:1px solid #555;border-radius:10px;padding:20px;box-shadow:0 10px 40px rgba(0,0,0,0.6);');
    const heading = make('div', 'font-size:16px;font-weight:600;margin-bottom:12px;color:#f2f2f2;', title);
    const header = make('div', 'display:flex;align-items:center;gap:8px;margin:-20px -20px 16px;padding:12px 20px;border-bottom:1px solid #555;background:#252526;border-radius:10px 10px 0 0;font-size:13px;font-weight:700;letter-spacing:0.5px;color:#f2f2f2;', 'Codient');
    header.prepend(make('span', 'display:inline-block;width:8px;height:8px;border-radius:50%;background:#2f81f7;'));
    const details = make('pre', 'margin:0 0 16px;padding:10px;background:#111;border-radius:6px;font:13px/1.5 ui-monospace,monospace;white-space:pre-wrap;word-break:break-all;color:#d4d4d4;', items.join('\n'));
    const row = make('div', 'display:flex;gap:10px;justify-content:flex-end;');

    const deny = make('button', 'cursor:pointer;padding:8px 18px;border-radius:6px;border:1px solid #666;background:transparent;color:#f2f2f2;font:14px system-ui,sans-serif;', 'Deny');
    const allow = make('button', 'cursor:pointer;padding:8px 18px;border-radius:6px;border:1px solid #2f81f7;background:#2f81f7;color:#ffffff;font:14px system-ui,sans-serif;', 'Allow');

    let timer = null;

    const finish = (value) => {
      clearTimeout(timer);
      document.removeEventListener('keydown', onKey, true);
      host.remove();
      resolve(value);
    };

    const onKey = (event) => {
      if (event.key === 'Escape') finish(false);
    };

    deny.addEventListener('click', () => finish(false));
    allow.addEventListener('click', () => finish(true));
    document.addEventListener('keydown', onKey, true);
    timer = setTimeout(() => finish(null), limit);

    row.append(deny, allow);
    box.append(header, heading, details, row);
    host.append(box);
    document.documentElement.append(host);
  }), { title: message, items: lines, limit: timeoutMs });
}

module.exports = { confirmInPage };