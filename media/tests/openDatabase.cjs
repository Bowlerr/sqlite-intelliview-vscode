// The extension's page with a database that exists only here, shared by several test files.
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

// The page's own scripts in the order the extension loads them, so that the tests open tables
// the way a user does: a click in the sidebar or on a tab.
const source = ['state.js', 'dom.js', 'notifications.js', 'utils.js', 'table.js', 'context-menu.js', 'events.js', 'table-tabs.js', 'main.js']
  .map(file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8')).join('\n');
const html = `<!doctype html><body>
  <div id="tables-list"></div>
  <button class="tab" data-tab="schema">Schema</button>
  <button class="tab active" data-tab="data">Data</button>
  <div id="schema-panel" class="tab-panel"><div id="schema-content"></div></div>
  <div id="data-panel" class="tab-panel active"><div id="table-tabs-bar"></div><div id="data-content"></div></div>
</body>`;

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
  const waiting = [], sent = [], pages = [];
  let lastRequest;
  const send = message => win.handleExtensionMessage({ data: message });
  const answers = {
    getTableData({ tableName, page, pageSize: requestedSize }, failure = 'Failed to load table data') {
      const { rows, bad, error } = tables[tableName];
      const pageSize = Math.min(requestedSize, maxTablePageSize);
      const data = rowsOf(tableName, (page - 1) * pageSize + 1, Math.min(rows, page * pageSize));
      const reason = error || (data.some(([id]) => id === bad) && 'malformed JSON');
      send(reason
        ? { type: 'error', message: `${failure}: Error: ${reason}`, failedTable: tableName, reason }
        : { type: 'tableData', success: true, tableName, data, columns: ['id', 'title'], page, pageSize,
          rowIdentities: data.map(([value]) => ({ kind: 'primaryKey', parts: [{ column: 'id', value }] })),
          maxTablePageSize, totalRows: rows, totalRowsKnown: true, editable: true, deletable: true });
    },
    getTableSchema({ tableName }) {
      const { error: reason } = tables[tableName];
      send(reason
        ? { type: 'error', message: `Failed to load table schema: Error: ${reason}`, failedSchema: tableName, reason }
        : { type: 'tableSchema', success: true, tableName, columns: ['cid', 'name'], data: [[0, `${tableName}_id`]], foreignKeys: [] });
    },
  };
  const extension = {
    waits: false,
    // Of several requests for rows, the extension answers only the last one.
    answer: () => waiting.splice(0).filter(message => message.type !== 'getTableData' || message === lastRequest)
      .forEach(message => answers[message.type](message)),
    // After a change to the file, the extension reads again what it was asked for last.
    fileChanged: () => answers.getTableData(lastRequest, 'Failed to refresh database'),
  };
  win.debug = { debug() {}, info() {}, warn() {}, error() {} };
  win.acquireVsCodeApi = () => ({
    getState() {}, setState() {},
    postMessage(message) {
      sent.push(message);
      if (!answers[message.type]) return;
      if (message.type === 'getTableData') {
        lastRequest = message;
        pages.push(message.page);
        if (pages.length > 20) return; // The page keeps asking. The test sees that in `pagesAsked`.
      }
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
    win, panel, send, sent, tables, extension,
    openFromSidebar: table => click('.table-item', 'table', table),
    openTab: table => click('.table-tab', 'tableKey', table),
    openPanel: name => click('.tab', 'tab', name),
    press: action => panel.querySelector(`.pagination-btn[data-action="${action}"]`).click(),
    /** Show the result of a query and return the key of its tab. */
    runQuery() {
      send({ type: 'queryResult', success: true, data: rowsOf('result', 1, 3), columns: ['id', 'title'], query: 'SELECT 1' });
      return win.getCurrentState().activeTable;
    },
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

module.exports = { openDatabase, settled };
