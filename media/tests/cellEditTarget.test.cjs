const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

// The page's own scripts in the order the extension loads them, so that these tests open and
// close tables the way a user does: a click in the sidebar, on a tab or on its close button.
const source = ['state.js', 'dom.js', 'notifications.js', 'utils.js', 'table.js', 'events.js', 'table-tabs.js', 'main.js']
  .map(file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8')).join('\n');
const html = `<!doctype html><body>
  <div id="tables-list"></div>
  <button class="tab active" data-tab="data">Data</button>
  <div id="data-panel" class="tab-panel active"><div id="table-tabs-bar"></div><div id="data-content"></div></div>
</body>`;

/** Open the page on two tables with the same keys and columns, and one that cannot be loaded. */
async function openDatabase(t) {
  // The address is for sessionStorage, which the page uses when it starts. Without one, Node 20 stops it there with an error.
  const dom = new JSDOM(html, { url: 'https://webview.test/', runScripts: 'outside-only', pretendToBeVisual: true });
  t.after(() => dom.window.close());
  const win = dom.window;
  // The page watches its body for changes. Closing the window sets that off when the document is already gone.
  win.MutationObserver = class { observe() {} };
  const tables = { first: { 1: 'first 1', 2: 'first 2' }, second: { 1: 'second 1', 2: 'second 2' }, notes: 'no such module: fts5' };
  const saves = [];
  const extension = { refuses: null };
  const send = message => win.handleExtensionMessage({ data: message });

  // Answers like DatabaseEditorProvider: a save reloads its table if that is the last one asked for.
  let lastLoaded;
  const load = tableName => {
    const rows = tables[tableName];
    if (typeof rows === 'string') return send({ type: 'error', message: `Failed to load table data: Error: ${rows}` });
    const ids = Object.keys(rows).map(Number);
    send({ type: 'tableData', success: true, tableName, columns: ['id', 'name'], data: ids.map(id => [id, rows[id]]),
      rowIdentities: ids.map(value => ({ kind: 'primaryKey', parts: [{ column: 'id', value }] })),
      page: 1, pageSize: 100, totalRows: ids.length, totalRowsKnown: true, editable: true, deletable: true });
  };
  const save = ({ tableName, requestId, rowIdentity, newValue }) => {
    saves.push(tableName);
    const rows = tables[tableName];
    const reason = !rows ? `Table ${tableName} no longer exists.` : typeof rows === 'string' ? rows : extension.refuses;
    if (reason) return send({ type: 'cellUpdateError', success: false, tableName, requestId, message: `Error: ${reason}` });
    rows[rowIdentity.parts[0].value] = newValue;
    send({ type: 'cellUpdateSuccess', success: true, tableName, requestId, newValue, rowIdentity });
    if (lastLoaded === tableName) load(tableName);
  };
  win.debug = { debug() {}, info() {}, warn() {}, error() {} };
  win.acquireVsCodeApi = () => ({
    getState() {}, setState() {},
    postMessage(message) {
      if (message.type === 'getTableData') load(lastLoaded = message.tableName);
      if (message.type === 'updateCellData') save(message);
    },
  });
  win.eval(source);
  await new Promise(resolve => setTimeout(resolve, 0));
  send({ type: 'databaseInfo', success: true, tables: Object.keys(tables).map(name => ({ name })) });

  const panel = win.document.getElementById('data-content');
  const find = (selector, key, table) => Array.from(win.document.querySelectorAll(selector)).find(element => element.dataset[key] === table);
  const page = {
    tables, saves, extension, panel,
    openFromSidebar: table => find('.table-item', 'table', table).click(),
    openTab: table => find('.table-tab', 'tableKey', table).click(),
    closeTab: table => find('.table-tab', 'tableKey', table).querySelector('.close-tab-btn').click(),
    openQueryResult: () => send({ type: 'queryResult', success: true, columns: ['id', 'name'], data: [[1, 'result 1']], query: 'SELECT 1' }),
    openTabs: () => Array.from(win.document.querySelectorAll('.table-tab[data-table-key]'), tab => tab.dataset.tableKey),
    activeTab: () => win.document.querySelector('.table-tab.active')?.dataset.tableKey,
    /** The table that the rows on screen belong to, and their names. */
    shown: () => [panel.querySelector('.enhanced-table-wrapper')?.dataset.table,
      ...Array.from(panel.querySelectorAll('td[data-column-name="name"] .cell-content'), cell => cell.textContent)],
    messages: () => Array.from(win.document.querySelectorAll('.notification.success, .notification.error'), message => message.firstChild.textContent)
      .filter(text => !/^(Database connected|Query executed)/.test(text)),
    /** Type in row 1 of the table on screen. */
    type(text) {
      const cell = panel.querySelector('td[data-column-name="name"]');
      cell.dispatchEvent(new win.MouseEvent('dblclick', { bubbles: true }));
      const input = cell.querySelector('.cell-input');
      input.focus();
      input.value = text;
      input.dispatchEvent(new win.Event('input', { bubbles: true }));
    },
    /** Click somewhere else. The page saves a cell a moment after it loses the focus, when the click has already done its work. */
    async leaveBy(click) {
      win.document.activeElement.blur();
      click();
      await new Promise(resolve => setTimeout(resolve, 200));
    },
  };
  return page;
}

const SECOND = ['second', 'second 1', 'second 2'];
for (const [leaving, { open = ['second', 'first'], leave, shows }] of Object.entries({
  'opening another table from the sidebar': { open: ['first'], leave: page => page.openFromSidebar('second'), shows: SECOND },
  'going to the tab of another table': { leave: page => page.openTab('second'), shows: SECOND },
  'closing the tab, with another table to show': { leave: page => page.closeTab('first'), shows: SECOND },
  'closing the only tab': { open: ['first'], leave: page => page.openTabs().forEach(page.closeTab), shows: [undefined] },
  'opening a query result': { leave: page => page.openQueryResult(), shows: [/^Results \(/, 'result 1'] },
  'opening a table that cannot be loaded': { leave: page => page.openFromSidebar('notes') },
})) {
  test(`text typed in a cell is saved to its own table after ${leaving}`, async t => {
    const page = await openDatabase(t);
    open.forEach(page.openFromSidebar);
    page.type('typed in first');
    await page.leaveBy(() => leave(page));

    assert.deepEqual(page.saves, ['first']);
    assert.deepEqual(page.tables.first, { 1: 'typed in first', 2: 'first 2' });
    assert.deepEqual(page.tables.second, { 1: 'second 1', 2: 'second 2' });
    assert.match(page.messages().at(-1), /^Cell updated successfully$/);
    if (shows) {
      const [table, ...names] = page.shown();
      assert.deepEqual(names, shows.slice(1), 'what the user opened stays on screen');
      if (shows[0] instanceof RegExp) assert.match(table, shows[0]);
      else assert.equal(table, shows[0]);
      assert.equal(page.activeTab(), table);
    }

    page.openFromSidebar('first');
    assert.deepEqual(page.shown(), ['first', 'typed in first', 'first 2']);
  });
}

test('a save that fails after another table was opened is reported and changes neither table', async t => {
  const page = await openDatabase(t);
  page.openFromSidebar('first');
  page.extension.refuses = 'CHECK constraint failed: name';
  page.type('typed in first');
  await page.leaveBy(() => page.openFromSidebar('second'));

  assert.deepEqual(page.saves, ['first']);
  assert.deepEqual(page.messages(), ['Failed to update cell: Error: CHECK constraint failed: name']);
  assert.deepEqual(page.tables.first, { 1: 'first 1', 2: 'first 2' });
  assert.deepEqual(page.tables.second, { 1: 'second 1', 2: 'second 2' });
  assert.deepEqual(page.shown(), SECOND);
});

test('text that cannot be saved is reported as not saved, because its cell is gone once another table is open', async t => {
  const page = await openDatabase(t);
  page.openFromSidebar('first');
  page.type('not an \\escape');
  await page.leaveBy(() => page.openFromSidebar('second'));

  assert.deepEqual(page.saves, []);
  assert.equal(page.messages().length, 1);
  assert.match(page.messages()[0], /not saved.*Invalid escape/i);
  assert.deepEqual(page.shown(), SECOND);
});
