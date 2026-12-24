const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

// Names, values and messages from a database must reach the page as text. These tests run the
// page's own scripts in the order the extension loads them, and use them the way a user does.
const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
const source = ['d3.min.js', 'state.js', 'dom.js', 'notifications.js', 'utils.js', 'table.js', 'context-menu.js',
  'diagram.js', 'enhanced-diagram.js', 'query-editor-enhanced.js', 'events.js', 'table-tabs.js', 'main.js'].map(read).join('\n');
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

/** Open the page on a database with these tables, which all have the same columns and one row. */
async function openDatabase(t, tables = [], columns = ['id']) {
  const dom = new JSDOM(html, { url: 'https://page.test/', runScripts: 'outside-only', pretendToBeVisual: true });
  t.after(() => dom.window.close());
  const win = dom.window;
  // The page watches its body for changes. Closing the window sets that off when the document is already gone.
  win.MutationObserver = class { observe() {} };
  win.TextEncoder = TextEncoder;
  win.debug = { debug() {}, info() {}, warn() {}, error() {} };
  const send = message => win.handleExtensionMessage({ data: message });
  const edits = [];
  win.acquireVsCodeApi = () => ({
    getState() {}, setState() {},
    postMessage(message) {
      const { type, tableName, page, pageSize } = message;
      if (type === 'updateCellData') edits.push(message);
      if (type !== 'getTableData') return;
      send({ type: 'tableData', success: true, tableName, data: [columns.map(() => 1)], columns, page, pageSize,
        totalRows: 1, totalRowsKnown: true, editable: true, rowIdentities: [{ kind: 'rowid', parts: [{ column: 'rowid', value: 1 }] }] });
    },
  });
  win.eval(source);
  await later();
  send({ type: 'databaseInfo', success: true, tables: tables.map(name => ({ name })) });

  const find = selector => win.document.querySelector(selector);
  const tabs = () => Array.from(win.document.querySelectorAll('#table-tabs-bar .table-tab:not(.add-tab)'));
  const label = tab => tab.querySelector('.tab-label').textContent;
  return {
    win, send, find, edits,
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

test('an edit goes to the column with exactly that name', async t => {
  const columns = Object.values(names);
  const { win, edits, openFromSidebar } = await openDatabase(t, ['books'], columns);
  openFromSidebar('books');
  for (const [index, column] of columns.entries()) {
    const cell = win.document.querySelectorAll('#data-content td.data-cell')[index];
    win.startCellEditing(cell);
    cell.querySelector('.cell-input').value = '2';
    cell.setAttribute('data-edit-dirty', 'true');
    win.saveCellEdit(cell);
    assert.equal(edits.length, index + 1);
    assert.equal(edits[index].columnName, column);
  }
});

test('suggestions in the query editor show and insert names as they are', async t => {
  const { win } = await openDatabase(t);
  const providers = [];
  win.monaco = { languages: { CompletionItemKind: {}, registerCompletionItemProvider: (_, provider) => providers.push(provider) } };
  win.QueryEditor.prototype.registerDynamicCompletions();
  const all = [...Object.values(names), '$(name)', 'price $(usd)'];
  win._sqlAllTables = all;
  win._sqlTableColumns = { books: all };
  for (const query of ['SELECT * FROM ', 'SELECT ']) {
    const { suggestions } = providers[0].provideCompletionItems({ getValueInRange: () => query }, { lineNumber: 1, column: query.length + 1 });
    assert.deepEqual(Array.from(suggestions, item => item.insertText), all);
    assert.deepEqual(Array.from(suggestions, item => item.filterText), all);
    // Only an invisible character may be added, where Monaco would draw an icon.
    assert.deepEqual(Array.from(suggestions, item => item.label.replaceAll('\u200B', '')), all);
    assert.ok(!suggestions.some(item => item.label.includes('$(')));
  }
});

test('messages show text from the database as it is', async t => {
  const { win, send, lastMessage } = await openDatabase(t);
  const ways = { error: message => send({ type: 'error', message }), success: win.showSuccess, info: win.showNotification };
  for (const name of Object.values(names)) {
    for (const [type, show] of Object.entries(ways)) {
      show(`${type}: ${name}`); // A text of its own for each, or an older message would do.
      assertText(lastMessage(), `${type}: ${name}`);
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

// JSDOM has no layout, so this checks the rules that keep a long text inside its box.
test('a long text wraps in its box, and only a message with text scrolls', async t => {
  const { win, find } = await openDatabase(t);
  const style = win.document.createElement('style');
  style.textContent = ['notifications.css', 'diagram.css'].map(file => read(`css/30-components/${file}`)).join('\n');
  win.document.head.append(style);
  const rule = (element, name) => win.getComputedStyle(element).getPropertyValue(name);
  const message = () => find('.notification-container').lastElementChild;
  win.showError('x'.repeat(2000));
  assert.equal(rule(message(), 'overflow-wrap'), 'anywhere');
  assert.equal(rule(message(), 'overflow-y'), 'auto');
  assert.equal(rule(message(), 'max-height'), '40vh');
  // In a narrow editor, a fixed width would push the start of the text out of the window.
  for (const width of ['min-width', 'max-width']) assert.match(rule(message(), width), /^min\(\d+px, 100vw - 20px\)$/);
  for (const help of [win.showKeyboardShortcuts, win.showConnectionHelp]) {
    help();
    assert.notEqual(rule(message(), 'max-height'), '40vh');
  }
  win.diagramManager.showError('x'.repeat(2000));
  assert.equal(rule(find('#diagram-container .error-message'), 'overflow-wrap'), 'anywhere');
});

test('diagram errors show text from the database as it is', async t => {
  const { win, send, find } = await openDatabase(t);
  const ways = { extension: error => send({ type: 'erDiagram', success: false, error }), page: text => win.diagramManager.showError(text) };
  for (const name of Object.values(names)) {
    for (const [from, show] of Object.entries(ways)) {
      show(`${from}: ${name}`);
      assertText(find('#diagram-container .error-message'), `${from}: ${name}`);
    }
  }
});

test('an error at start-up shows its text as it is, even if the other scripts are missing', t => {
  const { window: win } = new JSDOM(html, { runScripts: 'outside-only' });
  t.after(() => win.close());
  win.acquireVsCodeApi = () => { throw new Error(names['a tag']); };
  win.eval(read('main.js'));
  assertText(win.document.getElementById('startup-error'), `Failed to initialize the extension: ${names['a tag']}`);
});

test('the pop-up over a table in the diagram shows its name and keys as they are', async t => {
  const { win, send, find } = await openDatabase(t);
  const name = names['a tag'], key = names['a character reference'];
  send({ type: 'erDiagram', success: true, relationships: [],
    tables: [{ name, columns: [{ name: key, type: 'INTEGER', primaryKey: true }] }] });
  for (const end = Date.now() + 10_000; !find('.node') && Date.now() < end;) await later(); // It is drawn a moment later.
  assert.ok(find('.node'), 'the diagram was not drawn');
  find('.node').dispatchEvent(new win.MouseEvent('mouseenter'));
  assert.equal(find('.diagram-tooltip').style.getPropertyValue('overflow-wrap'), 'break-word');
  const lines = find('.diagram-tooltip').children;
  assertText(lines[0], name);
  assertText(lines[lines.length - 1], `Primary: ${key}`);
});
