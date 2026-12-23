const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

// Names, values and messages from a database must reach the page as text. These tests run the
// page's own scripts in the order the extension loads them, and use them the way a user does.
const source = ['d3.min.js', 'state.js', 'dom.js', 'notifications.js', 'utils.js', 'table.js', 'context-menu.js',
  'diagram.js', 'enhanced-diagram.js', 'events.js', 'table-tabs.js', 'main.js']
  .map(file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8')).join('\n');
const html = `<!doctype html><body>
  <div id="tables-list"></div>
  <button class="tab active" data-tab="data">Data</button>
  <div id="data-panel" class="tab-panel active"><div id="table-tabs-bar"></div><div id="data-content"></div></div>
  <div id="diagram-panel" class="tab-panel"><div id="diagram-container"></div></div>
</body>`;

const names = {
  'a double quote': 'say "hi"',
  'a single quote': 'it\'s',
  'a less-than sign': 'low<high',
  'a tag': '"><b>bold</b>',
  'an ampersand': 'R&D',
  'a character reference': 'R&amp;D',
  'a backslash': 'a\\b',
  'a backslash at the end': 'folder\\',
  'brackets': 'x"] [y',
  'a line break': 'two\nlines',
  'a carriage return': 'two\r\nlines',
};
const later = () => new Promise(resolve => setTimeout(resolve, 0));

/** Open the page on a database with these tables. */
async function openDatabase(t, tables = []) {
  const dom = new JSDOM(html, { url: 'https://page.test/', runScripts: 'outside-only', pretendToBeVisual: true });
  t.after(() => dom.window.close());
  const win = dom.window;
  // The page watches its body for changes. Closing the window sets that off when the document is already gone.
  win.MutationObserver = class { observe() {} };
  win.TextEncoder = TextEncoder;
  win.debug = { debug() {}, info() {}, warn() {}, error() {} };
  const send = message => win.handleExtensionMessage({ data: message });
  win.acquireVsCodeApi = () => ({
    getState() {}, setState() {},
    postMessage({ type, tableName, page, pageSize }) {
      if (type !== 'getTableData') return;
      send({ type: 'tableData', success: true, tableName, data: [[1]], columns: ['id'], page, pageSize, totalRows: 1, totalRowsKnown: true });
    },
  });
  win.eval(source);
  await later();
  send({ type: 'databaseInfo', success: true, tables: tables.map(name => ({ name })) });

  const find = selector => win.document.querySelector(selector);
  const tabs = () => Array.from(win.document.querySelectorAll('#table-tabs-bar .table-tab:not(.add-tab)'));
  const label = tab => tab.querySelector('.tab-label').textContent;
  return {
    win, send, find,
    labels: () => tabs().map(label),
    tab: name => tabs().find(tab => label(tab) === name),
    openFromSidebar: name => Array.from(win.document.querySelectorAll('#tables-list .table-item'))
      .find(item => item.querySelector('.table-name').textContent === name).click(),
    assertOpen(name) {
      assert.deepEqual(tabs().filter(tab => tab.classList.contains('active')).map(label), [name]);
      assert.equal(find('.enhanced-table-wrapper').dataset.table, name, 'the rows on screen belong to the marked tab');
    },
    lastMessage() {
      const message = Array.from(win.document.querySelectorAll('.notification')).at(-1).cloneNode(true);
      message.querySelector('.close-btn').remove();
      return message;
    },
  };
}

function assertText(element, text) {
  assert.equal(element.textContent.trim(), text);
  assert.equal(element.childElementCount, 0, element.innerHTML);
}

for (const [what, name] of Object.entries(names)) {
  test(`a table with ${what} in its name opens, switches and closes like any other`, async t => {
    const { find, labels, tab, openFromSidebar, assertOpen } = await openDatabase(t, ['books', name]);
    openFromSidebar('books');
    openFromSidebar(name);
    assertOpen(name);
    tab('books').click();
    assertOpen('books');
    tab(name).click();
    assertOpen(name);
    openFromSidebar('books');
    openFromSidebar(name);
    assertOpen(name);
    assert.deepEqual(labels().sort(), ['books', name].sort(), 'no table is open twice');

    tab(name).querySelector('.close-tab-btn').click();
    assertOpen('books');
    assert.deepEqual(labels(), ['books']);
    find('#add-table-tab').click();
    assertOpen(name);
    assert.equal(find('b'), null);
  });
}

test('the tab of a query result can be renamed to any of these names, and again', async t => {
  const { win, send, find } = await openDatabase(t);
  send({ type: 'queryResult', success: true, data: [[1]], columns: ['id'], query: 'SELECT 1' });
  const label = () => find('.tab-label').textContent.replace('🧮 ', '');
  // The box has a single line, so nobody can type a line break into it.
  for (const name of Object.values(names).filter(text => !text.includes('\n'))) {
    const previous = label();
    find('.tab-label').dispatchEvent(new win.MouseEvent('contextmenu', { bubbles: true }));
    find('[data-action="rename-tab"]').click();
    await later();
    const box = find('.tab-rename-input');
    assert.equal(box.value, previous, 'the box starts with the present name');
    box.value = name;
    find('.tick-tab-btn').click();
    await later();
    assert.equal(label(), name);
  }
});

test('messages show text from the database as it is', async t => {
  const { win, send, lastMessage } = await openDatabase(t);
  for (const text of Object.values(names)) {
    send({ type: 'error', message: text });
    assertText(lastMessage(), text);
    for (const show of [win.showSuccess, win.showNotification]) {
      show(text);
      assertText(lastMessage(), text);
    }
  }
});

test('the two help messages keep their layout', async t => {
  const { win, lastMessage } = await openDatabase(t);
  win.showKeyboardShortcuts();
  assert.equal(lastMessage().querySelector('.shortcuts-help > h3').textContent, 'Keyboard Shortcuts');
  assert.equal(lastMessage().querySelectorAll('.shortcut-item kbd').length, 11);
  win.showConnectionHelp();
  assert.equal(lastMessage().querySelector('.help-content > h3').textContent, 'Database Connection Help');
  assert.equal(lastMessage().querySelectorAll('li').length, 7);
});

test('diagram errors show text from the database as it is', async t => {
  const { win, send, find } = await openDatabase(t);
  for (const text of Object.values(names)) {
    send({ type: 'erDiagram', success: false, error: text });
    assertText(find('#diagram-container .error-message'), text);
    win.diagramManager.showError(text);
    assertText(find('#diagram-container .error-message'), text);
  }
});

test('the pop-up over a table in the diagram shows its name and keys as they are', async t => {
  const { win, send, find } = await openDatabase(t);
  const name = names['a tag'], key = names['a character reference'];
  send({ type: 'erDiagram', success: true, relationships: [],
    tables: [{ name, columns: [{ name: key, type: 'INTEGER', primaryKey: true }] }] });
  while (!find('.node')) await later(); // The diagram is drawn a moment later.
  find('.node').dispatchEvent(new win.MouseEvent('mouseenter'));
  const lines = find('.diagram-tooltip').children;
  assertText(lines[0], name);
  assertText(lines[lines.length - 1], `Primary: ${key}`);
});
