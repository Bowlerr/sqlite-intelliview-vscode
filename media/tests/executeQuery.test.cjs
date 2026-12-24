const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');

/** The page's own query buttons and shortcuts, with a stand-in for the text editor. */
function startPage(t, text) {
  const dom = new JSDOM(`<!doctype html><body>
    <div id="query-panel"><button id="execute-query">Execute Query</button><button id="clear-query">Clear</button></div>
  </body>`, { runScripts: 'outside-only', url: 'https://page.test/' });
  t.after(() => dom.window.close());
  const win = dom.window;
  const page = { win, sent: [], rewrites: 0, errors: [] };
  win.addEventListener('error', event => { page.errors.push(event.message); event.preventDefault(); });
  win.vscode = { postMessage: message => page.sent.push(structuredClone(message)) };
  for (const file of ['dom.js', 'query-editor-enhanced.js', 'events.js']) { win.eval(read(file)); }

  // As main.js does when the page opens.
  win.initializeDOMElements();
  win.initializeEventListeners();
  win.queryEditor = new win.QueryEditor();
  win.queryEditor.editor = { getValue: () => text, setValue: value => { page.rewrites++; text = value; } };
  win.connectQueryButtons();
  page.sent.length = 0;
  return page;
}

for (const [how, run] of [
  ['the button', win => win.document.getElementById('execute-query').click()],
  ['Ctrl+Enter', win => win.document.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true }))],
]) {
  test(`${how} runs the query once and does not rewrite the text in the editor`, t => {
    const page = startPage(t, 'SELECT * FROM authors');
    run(page.win);
    assert.deepEqual(page.errors, []);
    assert.equal(page.rewrites, 0, 'a rewrite moves the cursor and empties the undo history');
    assert.deepEqual(page.sent, [{ type: 'executeQuery', query: 'SELECT * FROM authors' }]);
  });
}
