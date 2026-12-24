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
const rowsOf = (table, first, last) => Array.from({ length: Math.max(0, last - first + 1) },
  (_, index) => [first + index, `${table} row ${first + index}`]);
const settled = () => new Promise(resolve => setTimeout(resolve, 0));

/**
 * Open the page on a database. A table has a number of `rows`. If it has a `bad` row, a page with
 * that row can't be read. If it has an `error`, none of its pages can. Pages are small, as with a
 * low Max Table Page Size, because jsdom takes long to draw many rows.
 */
async function openDatabase(t, tables, maxTablePageSize = 10) {
  const dom = new JSDOM(html, { runScripts: 'outside-only', pretendToBeVisual: true, url: 'http://localhost/' });
  t.after(() => dom.window.close());
  const win = dom.window;
  // The page watches its body for changes. Closing the window sets that off when the document is already gone.
  win.MutationObserver = class { observe() {} };
  const waiting = [], pages = [];
  let lastRequest;
  const send = message => win.handleExtensionMessage({ data: message });
  const reply = ({ tableName, page, pageSize: requestedSize }, failure = 'Failed to load table data') => {
    const { rows, bad, error } = tables[tableName];
    const pageSize = Math.min(requestedSize, maxTablePageSize);
    const data = rowsOf(tableName, (page - 1) * pageSize + 1, Math.min(rows, page * pageSize));
    const reason = error || (data.some(([id]) => id === bad) && 'malformed JSON');
    send(reason
      ? { type: 'error', message: `${failure}: Error: ${reason}`, failedTable: tableName, reason }
      : { type: 'tableData', success: true, tableName, data, columns: ['id', 'title'], page, pageSize,
        rowIdentities: data.map(([value]) => ({ kind: 'primaryKey', parts: [{ column: 'id', value }] })),
        maxTablePageSize, totalRows: rows, totalRowsKnown: true, editable: true, deletable: true });
  };
  const extension = {
    waits: false,
    answer: () => waiting.splice(0).forEach(message => reply(message)),
    // After a change to the file, the extension reads again what it was asked for last.
    fileChanged: () => reply(lastRequest, 'Failed to refresh database'),
  };
  win.debug = { debug() {}, info() {}, warn() {}, error() {} };
  win.acquireVsCodeApi = () => ({
    getState() {}, setState() {},
    postMessage(message) {
      if (message.type !== 'getTableData') return;
      lastRequest = message;
      pages.push(message.page);
      if (pages.length > 20) return; // The page keeps asking. The test sees that in `pagesAsked`.
      waiting.push(message);
      if (!extension.waits) extension.answer();
    },
  });
  win.eval(source);
  await settled();
  send({ type: 'databaseInfo', success: true, tables: Object.keys(tables).map(name => ({ name })) });

  const panel = win.document.getElementById('data-content');
  const click = (selector, key, table) => Array.from(win.document.querySelectorAll(selector))
    .find(element => element.dataset[key] === table).click();
  return {
    win, panel, send, tables, extension,
    openFromSidebar: table => click('.table-item', 'table', table),
    openTab: table => click('.table-tab', 'tableKey', table),
    press: action => panel.querySelector(`.pagination-btn[data-action="${action}"]`).click(),
    /** The pages asked for since the last call. */
    pagesAsked: () => pages.splice(0),
    activeTab: () => win.document.querySelector('.table-tab.active')?.dataset.tableKey,
    /** The table that the rows on screen belong to. */
    rowsShown: () => panel.querySelector('.enhanced-table-wrapper')?.dataset.table,
    firstRow: () => panel.querySelector('tr.resizable-row .cell-content')?.textContent.trim(),
    message: () => panel.querySelector('.empty-state-title')?.textContent,
    notices: () => Array.from(win.document.querySelectorAll('.notification.error'), notice => notice.textContent),
    canEditCells() {
      const cell = panel.querySelector('td[data-column-name="title"]');
      win.startCellEditing(cell);
      const opened = cell.classList.contains('editing');
      win.cancelCellEdit(cell);
      return opened;
    },
  };
}

test('a table that cannot be loaded says so and why, without the previous table\'s rows or controls', async t => {
  const { panel, openFromSidebar, openTab, activeTab, pagesAsked, rowsShown, message, notices } =
    await openDatabase(t, { books: { rows: 3 }, notes: { error: FTS5 } });
  openFromSidebar('books');
  assert.equal(rowsShown(), 'books');
  assert.ok(panel.querySelector('[data-action="delete-selected"]'), 'books can be edited, so its rows can be deleted');

  for (const [index, open] of [openFromSidebar, openTab].entries()) {
    pagesAsked();
    open('notes');
    assert.deepEqual(pagesAsked(), [1]);
    assert.equal(activeTab(), 'notes');
    assert.equal(message(), 'Couldn\'t load "notes"');
    assert.equal(panel.querySelector('.empty-state-description').textContent, FTS5);
    assert.doesNotMatch(panel.textContent, /books/);
    assert.equal(panel.querySelector('table, button, input, select, [data-action]'), null, 'nothing is left to edit, delete or export');
    assert.equal(notices().length, index + 1);
    assert.match(notices()[index], /Failed to load table data: Error: no such module: fts5/);

    openTab('books');
    assert.equal(rowsShown(), 'books');
    assert.equal(panel.querySelectorAll('tr.resizable-row').length, 3);
    assert.equal(message(), undefined, 'the message goes away with its table');
  }
});

test('the first table of a database can be the one that cannot be loaded', async t => {
  const { panel, activeTab } = await openDatabase(t, { notes: { error: FTS5 }, books: { rows: 3 } });
  assert.equal(activeTab(), 'notes');
  assert.match(panel.textContent, /Couldn't load "notes"\s+no such module: fts5/);
});

test('a late failure leaves what the user opened since on screen', async t => {
  const { win, panel, send, extension, openFromSidebar, openTab, activeTab, rowsShown } =
    await openDatabase(t, { books: { rows: 3 }, notes: { error: FTS5 } });
  // A query result is shown from memory. The extension does not learn that the user left
  // the table, so it still reports the failure.
  send({ type: 'queryResult', success: true, data: rowsOf('result', 1, 3), columns: ['id', 'title'], query: 'SELECT 1' });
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

test('if the next page cannot be read, the page on screen stays in use', async t => {
  const { win, panel, press, openFromSidebar, openTab, pagesAsked, rowsShown, firstRow, canEditCells, message, notices } =
    await openDatabase(t, { books: { rows: 3 }, log: { rows: 35, bad: 15 } });
  openFromSidebar('log');
  panel.querySelector('.table-scroll-container').scrollTop = 200;
  pagesAsked();
  press('next');
  assert.equal(notices().length, 1);
  assert.match(notices()[0], /malformed JSON/);
  assert.equal(firstRow(), '1');
  assert.equal(panel.querySelector('.page-input').value, '1');
  assert.ok(canEditCells());
  assert.equal(win.getTabViewState('log').scrollTop, 200);
  assert.deepEqual(pagesAsked(), [2, 1], 'page 1 is read again, so that a change to the file reloads it and not page 2');

  press('next');
  assert.deepEqual(pagesAsked(), [2, 1], 'Next does not skip the failed page');
  assert.equal(notices().length, 2, 'every failed click is reported');

  openFromSidebar('books');
  openTab('log');
  assert.equal(message(), undefined);
  assert.equal(rowsShown(), 'log', 'the tab does not remember the failed page');

  press('last');
  press('prev');
  assert.equal(firstRow(), '21');
  press('prev');
  assert.equal(firstRow(), '21', 'the page on screen need not be the first one');
});

test('if a page size cannot be read, the one before stays in use', async t => {
  const { win, panel, firstRow, canEditCells } =
    await openDatabase(t, { books: { rows: 3 }, log: { rows: 120, bad: 110 } }, 1000);
  const pageSize = () => panel.querySelector('.page-size-select').value;
  win.selectTable('log', 1, 50);
  const select = panel.querySelector('.page-size-select');
  select.value = '200';
  select.dispatchEvent(new win.Event('change', { bubbles: true }));
  assert.equal(pageSize(), '50');
  assert.equal(panel.querySelectorAll('tr.resizable-row').length, 50);
  assert.equal(firstRow(), '1');
  assert.ok(canEditCells());

  // A tab can also remember a size that could be read once.
  win.selectTable('books');
  win.selectTable('log', 1, 200);
  assert.equal(pageSize(), '100', 'the default size is tried');
});

test('a table that was left on a page that broke since opens on its first page', async t => {
  const { tables, press, openFromSidebar, openTab, pagesAsked, firstRow, message, notices } =
    await openDatabase(t, { books: { rows: 3 }, log: { rows: 35 } });
  openFromSidebar('log');
  press('next');
  press('next');
  assert.equal(firstRow(), '21');
  openFromSidebar('books');
  tables.log.bad = 25;
  pagesAsked();
  openTab('log');
  assert.deepEqual(pagesAsked(), [3, 1]);
  assert.equal(firstRow(), '1');
  assert.equal(notices().length, 1);

  // Only if the first page can't be read either, the table can't be loaded.
  press('last');
  openFromSidebar('books');
  tables.log.error = 'no such table: log';
  pagesAsked();
  openTab('log');
  assert.deepEqual(pagesAsked(), [4, 1]);
  assert.equal(message(), 'Couldn\'t load "log"');
  assert.equal(notices().length, 2, 'two failed reads with the same cause are reported once');
});

test('a page past the end does not lead to endless reading if the last page cannot be read', async t => {
  const { win, pagesAsked, firstRow } = await openDatabase(t, { log: { rows: 35, bad: 32 } });
  pagesAsked();
  win.selectTable('log', 9, 10);
  assert.deepEqual(pagesAsked(), [9, 4, 1]);
  assert.equal(firstRow(), '1');
});

test('the open table says so as soon as it can no longer be read, and comes back when it can', async t => {
  const { panel, tables, extension, press, openFromSidebar, firstRow, rowsShown, canEditCells, message, notices } =
    await openDatabase(t, { books: { rows: 3 }, log: { rows: 35 } });
  openFromSidebar('books');
  tables.books.error = 'no such table: books';
  extension.fileChanged();
  assert.equal(message(), 'Couldn\'t load "books"');
  assert.equal(panel.querySelector('[data-action="delete-selected"]'), null);
  assert.match(notices().at(-1), /Failed to refresh database: Error: no such table: books/);
  delete tables.books.error;
  extension.fileChanged();
  assert.equal(rowsShown(), 'books');

  openFromSidebar('log');
  press('last');
  tables.log.bad = 35;
  extension.waits = true;
  extension.fileChanged();
  assert.ok(!canEditCells(), 'the rows on screen are out of date');
  extension.answer();
  assert.equal(firstRow(), '1', 'if only the page on screen broke, the first page opens');
});

test('a failed refresh waits until the open cell is finished', async t => {
  const { win, panel, tables, extension, openFromSidebar, message } = await openDatabase(t, { books: { rows: 3 } });
  openFromSidebar('books');
  const cell = panel.querySelector('td[data-column-name="title"]');
  win.startCellEditing(cell);
  cell.querySelector('.cell-input').value = 'half-typed';
  tables.books.error = 'no such table: books';
  extension.fileChanged();
  assert.ok(cell.isConnected && cell.classList.contains('editing'));
  assert.equal(cell.querySelector('.cell-input').value, 'half-typed');
  win.cancelCellEdit(cell);
  await settled();
  assert.equal(message(), 'Couldn\'t load "books"');
});

test('a table that is left right after scrolling keeps its scroll position', async t => {
  const { win, panel, openFromSidebar } = await openDatabase(t, { books: { rows: 60 }, notes: { error: FTS5 } });
  openFromSidebar('books');
  const container = panel.querySelector('.table-scroll-container');
  // The page puts the scroll position back after it has drawn a table, and ignores scrolling until then.
  while (container.hasAttribute('data-viewstate-restoring-scroll')) await new Promise(resolve => setTimeout(resolve, 5));
  container.scrollTop = 700;
  container.dispatchEvent(new win.Event('scroll'));
  openFromSidebar('notes');
  container.scrollTop = 0; // What a browser reports for rows that are no longer on the page.
  await new Promise(resolve => setTimeout(resolve, 450)); // The position is saved 400 ms after scrolling.
  assert.equal(win.getTabViewState('books').scrollTop, 700);
});

test('other errors leave the open table alone', async t => {
  const { send, openFromSidebar, rowsShown, notices } = await openDatabase(t, { books: { rows: 3 }, notes: { error: FTS5 } });
  openFromSidebar('books');
  send({ type: 'error', message: 'Query execution failed: Error: near "SELEC": syntax error' });
  assert.equal(rowsShown(), 'books');
  assert.match(notices().at(-1), /Query execution failed/);
});

test('table names and reasons are shown as text, not as HTML', async t => {
  const name = '<img src=x> & <b>notes</b>', reason = 'no such table: main.<i>gone</i>';
  const { panel, openFromSidebar, message } = await openDatabase(t, { books: { rows: 3 }, [name]: { error: reason } });
  openFromSidebar(name);
  assert.equal(message(), `Couldn't load "${name}"`);
  assert.equal(panel.querySelector('.empty-state-description').textContent, reason);
  assert.equal(panel.querySelector('img, b, i'), null);
});
