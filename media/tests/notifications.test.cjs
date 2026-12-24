const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const source = fs.readFileSync(path.join(__dirname, '..', 'notifications.js'), 'utf8');

function openPage(t) {
  const dom = new JSDOM('<!doctype html><body></body>', { runScripts: 'outside-only' });
  t.after(() => dom.window.close());
  dom.window.eval(source);
  return dom.window;
}
/** The message that was shown last, without its close button. */
function lastMessage(win) {
  const message = Array.from(win.document.querySelectorAll('.notification')).at(-1).cloneNode(true);
  message.querySelector('.close-btn').remove();
  return message;
}

test('messages show their text as it is, whatever characters it contains', t => {
  const win = openPage(t);
  for (const text of ['CHECK constraint failed: low<high AND length(name)<20', "name <> '<b>x</b> &amp; y'", 'R&D']) {
    for (const show of [win.showError, win.showSuccess, win.showNotification]) {
      show(text);
      assert.equal(lastMessage(win).textContent, text);
      assert.equal(lastMessage(win).childElementCount, 0);
    }
  }
});

test('the two help messages keep their headings, keys and lists', t => {
  const win = openPage(t);
  win.showKeyboardShortcuts();
  assert.equal(lastMessage(win).querySelector('.shortcuts-help > h3').textContent, 'Keyboard Shortcuts');
  assert.equal(lastMessage(win).querySelectorAll('.shortcut-item kbd').length, 11);
  win.showConnectionHelp();
  assert.equal(lastMessage(win).querySelector('.help-content > h3').textContent, 'Database Connection Help');
  assert.equal(lastMessage(win).querySelectorAll('li').length, 7);
});
