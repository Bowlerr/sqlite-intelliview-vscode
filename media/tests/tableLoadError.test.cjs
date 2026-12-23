const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

// The page's own scripts in the order the extension loads them, so that these tests open
// tables the way a user does: a click in the sidebar or on a tab.
const source = ['state.js', 'dom.js', 'notifications.js', 'utils.js', 'table.js', 'events.js', 'table-tabs.js', 'main.js']
  .map(file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8')).join('\n');
const html = `<!doctype html><body>
  <div id="tables-list"></div>
  <button class="tab active" data-tab="data">Data</button>
  <div id="data-panel" class="tab-panel active"><div id="table-tabs-bar"></div><div id="data-content"></div></div>
</body>`;

const FTS5 = 'no such module: fts5';
const rowsOf = table => Array.from({ length: 3 }, (_, index) => [index + 1, `${table} row ${index + 1}`]);

/** Open the page on a database. A table given as text cannot be loaded, and the text says why. */
async function openDatabase(t, tables) {
  const dom = new JSDOM(html, { runScripts: 'outside-only', pretendToBeVisual: true });
  t.after(() => dom.window.close());
  const win = dom.window;
  // The page watches its body for changes. Closing the window sets that off when the document is already gone.
  win.MutationObserver = class { observe() {} };
  const waiting = [], requests = [];
  const send = message => win.handleExtensionMessage({ data: message });
  const reply = ({ tableName, page, pageSize }) => {
    const rows = tables[tableName];
    const reason = typeof rows === 'string' ? rows : rows.failingPages?.[page];
    send(reason
      ? { type: 'error', message: `Failed to load table data: Error: ${reason}`, failedTable: tableName, reason }
      : { type: 'tableData', success: true, tableName, data: rows, columns: ['id', 'title'], page, pageSize,
        rowIdentities: rows.map(([value]) => ({ kind: 'primaryKey', parts: [{ column: 'id', value }] })),
        totalRows: rows.totalRows ?? rows.length, totalRowsKnown: true, editable: true, deletable: true });
  };
  const extension = { waits: false, answer: () => waiting.splice(0).forEach(reply) };
  win.debug = { debug() {}, info() {}, warn() {}, error() {} };
  win.acquireVsCodeApi = () => ({
    getState() {}, setState() {},
    postMessage(message) {
      requests.push(message);
      if (message.type !== 'getTableData') return;
      waiting.push(message);
      if (!extension.waits) extension.answer();
    },
  });
  win.eval(source);
  await new Promise(resolve => setTimeout(resolve, 0));
  send({ type: 'databaseInfo', success: true, tables: Object.keys(tables).map(name => ({ name })) });

  const panel = win.document.getElementById('data-content');
  const click = (selector, key, table) => Array.from(win.document.querySelectorAll(selector))
    .find(element => element.dataset[key] === table).click();
  return {
    win, panel, send, requests, extension,
    openFromSidebar: table => click('.table-item', 'table', table),
    openTab: table => click('.table-tab', 'tableKey', table),
    activeTab: () => win.document.querySelector('.table-tab.active')?.dataset.tableKey,
    /** The table that the rows on screen belong to. */
    rowsShown: () => panel.querySelector('.enhanced-table-wrapper')?.dataset.table,
    notices: () => Array.from(win.document.querySelectorAll('.notification.error'), notice => notice.textContent),
  };
}

test('a table that cannot be loaded says so and why, without the previous table\'s rows or controls', async t => {
  const { panel, openFromSidebar, openTab, activeTab, rowsShown, notices } = await openDatabase(t, { books: rowsOf('books'), notes: FTS5 });
  openFromSidebar('books');
  assert.equal(rowsShown(), 'books');
  assert.ok(panel.querySelector('[data-action="delete-selected"]'), 'books can be edited, so its rows can be deleted');

  for (const open of [openFromSidebar, openTab]) {
    open('notes');
    assert.equal(activeTab(), 'notes');
    assert.equal(panel.querySelector('.empty-state-title').textContent, 'Couldn\'t load "notes"');
    assert.equal(panel.querySelector('.empty-state-description').textContent, FTS5);
    assert.doesNotMatch(panel.textContent, /books/);
    assert.equal(panel.querySelector('table, button, input, select, [data-action]'), null, 'nothing is left to edit, delete or export');
    assert.match(notices().at(-1), /Failed to load table data: Error: no such module: fts5/);

    openTab('books');
    assert.equal(rowsShown(), 'books');
    assert.equal(panel.querySelectorAll('tr.resizable-row').length, 3);
    assert.equal(panel.querySelector('.empty-state'), null, 'the message goes away with its table');
  }
});

test('the first table of a database can be the one that cannot be loaded', async t => {
  const { panel, activeTab } = await openDatabase(t, { notes: FTS5, books: rowsOf('books') });
  assert.equal(activeTab(), 'notes');
  assert.match(panel.textContent, /Couldn't load "notes"\s+no such module: fts5/);
});

test('a late failure leaves what the user opened since on screen', async t => {
  const { win, panel, send, extension, openFromSidebar, openTab, activeTab, rowsShown } =
    await openDatabase(t, { books: rowsOf('books'), notes: FTS5 });
  // A query result is shown from memory. The extension does not learn that the user left
  // the table, so it still reports the failure.
  send({ type: 'queryResult', success: true, data: rowsOf('result'), columns: ['id', 'title'], query: 'SELECT 1' });
  const result = activeTab();
  extension.waits = true;
  openFromSidebar('notes');
  openTab(result);
  const shown = panel.querySelector('.enhanced-table-wrapper');
  extension.answer();
  assert.equal(panel.querySelector('.enhanced-table-wrapper'), shown, 'the result is not even drawn again');
  assert.equal(rowsShown(), result);

  // The failure can also cross the request for the next table.
  extension.waits = false;
  openFromSidebar('books');
  send({ type: 'error', message: `Failed to load table data: Error: ${FTS5}`, failedTable: 'notes', reason: FTS5 });
  assert.equal(rowsShown(), 'books');

  extension.waits = true;
  openFromSidebar('notes');
  for (const { key } of [...win.getCurrentState().openTables]) win.closeTableTab(key);
  extension.answer();
  assert.equal(panel.innerHTML, '', 'a closed table does not come back as a message');
});

test('a failed page turn keeps the page and its paging controls', async t => {
  const log = Object.assign(rowsOf('log'), { totalRows: 250, failingPages: { 2: 'malformed JSON' } });
  const { panel, requests, openFromSidebar, rowsShown, notices } = await openDatabase(t, { books: rowsOf('books'), log });
  openFromSidebar('log');
  const shown = panel.querySelector('.enhanced-table-wrapper');
  shown.querySelector('.pagination-btn[data-action="next"]').click();
  assert.equal(requests.at(-1).page, 2);
  assert.match(notices().at(-1), /malformed JSON/);
  assert.equal(panel.querySelector('.enhanced-table-wrapper'), shown);
  assert.equal(rowsShown(), 'log');
  assert.ok(shown.querySelector('.pagination-btn[data-action="next"]'));
});

test('other errors leave the open table alone', async t => {
  const { send, openFromSidebar, rowsShown, notices } = await openDatabase(t, { books: rowsOf('books'), notes: FTS5 });
  openFromSidebar('books');
  send({ type: 'error', message: 'Query execution failed: Error: near "SELEC": syntax error' });
  assert.equal(rowsShown(), 'books');
  assert.match(notices().at(-1), /Query execution failed/);
});

test('table names and reasons are shown as text, not as HTML', async t => {
  const name = '<img src=x> & <b>notes</b>', reason = 'no such table: main.<i>gone</i>';
  const { panel, openFromSidebar } = await openDatabase(t, { books: rowsOf('books'), [name]: reason });
  openFromSidebar(name);
  assert.equal(panel.querySelector('.empty-state-title').textContent, `Couldn't load "${name}"`);
  assert.equal(panel.querySelector('.empty-state-description').textContent, reason);
  assert.equal(panel.querySelector('img, b, i'), null);
});
