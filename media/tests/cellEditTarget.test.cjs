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
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
/** Rows that arrive after a press on a cell wait for a possible double-click, but not this long. */
const PRESS_OVER = 750;

/** Open the page on two tables with the same keys and columns, one with only its visible rows in the page, and one that cannot be loaded. */
async function openDatabase(t) {
  // The address is for sessionStorage, which the page uses when it starts. Without one, Node 20 stops it there with an error.
  const dom = new JSDOM(html, { url: 'https://webview.test/', runScripts: 'outside-only', pretendToBeVisual: true });
  t.after(() => dom.window.close());
  const win = dom.window;
  // The page watches its body for changes. Closing the window sets that off when the document is already gone.
  win.MutationObserver = class { observe() {} };
  const tables = { first: { 1: 'first 1', 2: 'first 2' }, second: { 1: 'second 1', 2: 'second 2' },
    long: Object.fromEntries(Array.from({ length: 300 }, (_, i) => [i + 1, `long ${i + 1}`])), notes: 'no such module: fts5' };
  const saves = [];
  const extension = {
    refuses: null,
    /** Why no rows can be read at the moment. */
    unreadable: null,
    pageSize: 1000,
    /** What the database changes by itself when a name is saved. */
    trigger: () => {},
    /** Another program changes a name. */
    changeFile(tableName, id, name) {
      tables[tableName][id] = name;
      load(tableName, true, lastLoaded.page);
    },
    /** A big database takes a while to save. Until then, everything the page sends has to wait. */
    waiting: null,
    finish() {
      const answers = extension.waiting;
      extension.waiting = null;
      answers.forEach(answer => answer());
    },
  };
  const send = message => win.handleExtensionMessage({ data: message });

  // Answers like DatabaseEditorProvider: a save reloads its table if that is the last one asked for.
  let lastLoaded;
  const load = (tableName, preserveEditing = false, number = 1) => {
    const rows = tables[tableName], { pageSize } = extension;
    const reason = typeof rows === 'string' ? rows : extension.unreadable;
    if (reason) return send({ type: 'error', message: `Failed to load table data: Error: ${reason}` });
    const all = Object.keys(rows).map(Number), ids = all.slice((number - 1) * pageSize, number * pageSize);
    send({ type: 'tableData', success: true, tableName, columns: ['id', 'name'], data: ids.map(id => [id, rows[id]]),
      rowIdentities: ids.map(value => ({ kind: 'primaryKey', parts: [{ column: 'id', value }] })),
      page: number, pageSize, totalRows: all.length, totalRowsKnown: true, editable: true, deletable: true, preserveEditing });
  };
  const save = ({ tableName, requestId, rowIdentity, newValue, expectedValue }) => {
    saves.push(tableName);
    const rows = tables[tableName], id = rowIdentity.parts[0].value;
    const refused = !rows ? `Table ${tableName} no longer exists.` : typeof rows === 'string' ? rows : extension.refuses;
    const outdated = !refused && expectedValue !== undefined && expectedValue !== rows[id];
    const reason = outdated ? 'The cell has changed.' : refused;
    if (reason) return send({ type: 'cellUpdateError', success: false, tableName, requestId, message: `Error: ${reason}`, outdated });
    rows[id] = newValue;
    extension.trigger(rows);
    send({ type: 'cellUpdateSuccess', success: true, tableName, requestId, newValue, rowIdentity });
    if (lastLoaded.tableName === tableName) load(tableName, true, lastLoaded.page);
  };
  win.debug = { debug() {}, info() {}, warn() {}, error() {} };
  win.acquireVsCodeApi = () => ({
    getState() {}, setState() {},
    postMessage(message) {
      const answer = () => {
        if (message.type === 'getTableData') {
          lastLoaded = message;
          load(message.tableName, message.preserveEditing, message.page);
        }
        if (message.type === 'updateCellData') save(message);
      };
      if (extension.waiting) extension.waiting.push(answer);
      else answer();
    },
  });
  win.eval(source);
  await sleep(0);
  send({ type: 'databaseInfo', success: true, tables: Object.keys(tables).map(name => ({ name })) });

  const panel = win.document.getElementById('data-content');
  const find = (selector, key, table) => Array.from(win.document.querySelectorAll(selector)).find(element => element.dataset[key] === table);
  const nameCell = row => panel.querySelector(`tr[data-row-index="${row - 1}"] td[data-column-name="name"]`);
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
    /** Rows and texts of the cells that are open for editing. */
    editors: () => Array.from(panel.querySelectorAll('.data-cell.editing'), cell => [Number(cell.closest('tr').dataset.rowIndex) + 1, cell.querySelector('.cell-input').value]),
    /** Click the name in a row. The press takes the focus from the cell that is open. */
    click(row) {
      const cell = nameCell(row);
      cell.dispatchEvent(new win.MouseEvent('mousedown', { bubbles: true }));
      win.document.activeElement.blur();
      if (cell.matches('.editing')) cell.querySelector('.cell-input').focus();
    },
    /** Double-click it in this time. The second press takes half of it, and a browser drops the double-click if the cell is replaced meanwhile. */
    async doubleClick(row, ms = 0) {
      page.click(row);
      await sleep(ms / 2);
      const cell = nameCell(row);
      await sleep(ms / 2);
      if (cell.isConnected) cell.dispatchEvent(new win.MouseEvent('dblclick', { bubbles: true }));
      await sleep(20);
    },
    /** Type over what is selected in the cell that has the focus. Without one, the keys go nowhere. */
    type(text) {
      const input = win.document.activeElement;
      if (!input.matches('.cell-input') || input.readOnly) return;
      input.setRangeText(text, input.selectionStart, input.selectionEnd, 'end');
      input.dispatchEvent(new win.Event('input', { bubbles: true }));
    },
    async press(key) {
      win.document.activeElement.dispatchEvent(new win.KeyboardEvent('keydown', { key, bubbles: true }));
      await sleep(20);
    },
    /** Scroll a long table until this row is at the top. */
    async scrollTo(row) {
      const container = panel.querySelector('.table-scroll-container');
      container.scrollTop = (row - 1) * win.TABLE_ROW_HEIGHT_DEFAULT;
      container.dispatchEvent(new win.Event('scroll'));
      await sleep(50);
    },
    /** Numbers of the rows in the page, and the height that these and the empty space around them take together. */
    drawn: () => Array.from(panel.querySelectorAll('tr.resizable-row'), row => Number(row.dataset.rowIndex) + 1),
    height: () => page.drawn().length * win.TABLE_ROW_HEIGHT_DEFAULT
      + Array.from(panel.querySelectorAll('.virtual-spacer td'), space => parseInt(space.style.height, 10)).reduce((sum, height) => sum + height, 0),
    sortByName: () => panel.querySelector('th[data-column-name="name"]').click(),
    search(term) {
      const box = panel.querySelector('.search-input');
      box.value = term;
      box.dispatchEvent(new win.Event('input'));
    },
    /** What the page does after a row was given another height. */
    resizeRow: () => win.refreshVirtualTable(panel),
    /** Click somewhere else. The page saves a cell a moment after it loses the focus, when the click has already done its work. */
    async leaveBy(click) {
      win.document.activeElement.blur();
      click();
      await sleep(200);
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
    await page.doubleClick(1);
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
  await page.doubleClick(1);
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
  await page.doubleClick(1);
  page.type('not an \\escape');
  await page.leaveBy(() => page.openFromSidebar('second'));

  assert.deepEqual(page.saves, []);
  assert.equal(page.messages().length, 1);
  assert.match(page.messages()[0], /not saved.*Invalid escape/i);
  assert.deepEqual(page.shown(), SECOND);
});

// Typing in one cell and then double-clicking the next one. The first is saved 150 ms after the first press.
const SPEEDS = {
  'before the first is saved': { ms: 40 },
  'after the first was saved': { ms: 200 },
  'while the first is being saved': { ms: 200, slow: true },
};
for (const table of ['first', 'long']) {
  for (const [moment, { ms, slow }] of Object.entries(SPEEDS)) {
    test(`text typed in two cells of ${table === 'long' ? 'a long' : 'a'} table is saved in full when the second is double-clicked ${moment}`, async t => {
      const page = await openDatabase(t);
      page.openFromSidebar(table);
      await sleep(100); // the rows of a long table are drawn again in the first frames
      await page.doubleClick(1);
      page.type('typed first');
      if (slow) page.extension.waiting = [];
      await page.doubleClick(2, ms);
      page.type('typed ');
      if (slow) page.extension.finish();
      await sleep(200);
      page.type('second');
      await page.press('Enter');

      assert.deepEqual([page.tables[table][1], page.tables[table][2]], ['typed first', 'typed second']);
      assert.deepEqual(page.shown().slice(0, 3), [table, 'typed first', 'typed second']);
      assert.deepEqual(page.messages(), ['Cell updated successfully', 'Cell updated successfully']);
      assert.deepEqual(page.editors(), []);
    });
  }

  test(`${table === 'long' ? 'a long' : 'a'} table shows what was saved in the first cell when the second edit is cancelled`, async t => {
    const page = await openDatabase(t);
    page.extension.trigger = rows => { rows[2] = 'changed by a trigger'; };
    page.openFromSidebar(table);
    await sleep(100);
    await page.doubleClick(1);
    page.type('typed first');
    await page.doubleClick(2, 200);
    page.type('not wanted');
    assert.deepEqual(page.editors(), [[2, 'not wanted']]);
    assert.deepEqual(page.shown().slice(0, 2), [table, 'typed first']);
    await page.press('Escape');
    await sleep(PRESS_OVER);

    assert.deepEqual(page.saves, [table]);
    assert.deepEqual(page.shown().slice(0, 3), [table, 'typed first', 'changed by a trigger']);
  });
}

for (const [moment, { ms, slow }] of Object.entries(SPEEDS)) {
  test(`a first cell that the database refuses is reported when the second is double-clicked ${moment}`, async t => {
    const page = await openDatabase(t);
    page.openFromSidebar('first');
    page.extension.refuses = 'CHECK constraint failed: name';
    await page.doubleClick(1);
    page.type('refused');
    if (slow) page.extension.waiting = [];
    await page.doubleClick(2, ms);
    if (slow) page.extension.finish();
    page.extension.refuses = null;
    page.type('typed second');
    await page.press('Enter');

    assert.deepEqual(page.tables.first, { 1: 'first 1', 2: 'typed second' });
    assert.deepEqual(page.messages(), ['Failed to update cell: Error: CHECK constraint failed: name', 'Cell updated successfully']);
  });
}

for (const ms of [40, 200]) {
  test(`a first cell with an invalid escape is reported once when the second is double-clicked in ${ms} ms`, async t => {
    const page = await openDatabase(t);
    page.openFromSidebar('first');
    await page.doubleClick(1);
    page.type('not an \\escape');
    await page.doubleClick(2, ms);
    page.type('typed second');
    await page.press('Enter');
    await sleep(150);

    assert.deepEqual(page.tables.first, { 1: 'first 1', 2: 'typed second' });
    assert.equal(page.messages().length, 2);
    assert.match(page.messages()[0], /not saved.*Invalid escape/i);
    assert.equal(page.messages()[1], 'Cell updated successfully');
  });
}

test('a refused cell stays open to be corrected, and one that is being saved takes no more text', async t => {
  const page = await openDatabase(t);
  page.openFromSidebar('first');
  page.extension.refuses = 'CHECK constraint failed: name';
  await page.doubleClick(1);
  page.type('refused');
  page.extension.waiting = [];
  await page.doubleClick(2, 40);
  page.click(1);
  page.type(' and more');
  assert.deepEqual(page.editors(), [[1, 'refused'], [2, 'first 2']]);

  page.extension.finish();
  page.extension.refuses = null;
  page.type(', then corrected');
  await page.press('Enter');
  assert.deepEqual(page.tables.first, { 1: 'refused, then corrected', 2: 'first 2' });
  assert.deepEqual(page.shown(), ['first', 'refused, then corrected', 'first 2']);
});

test('a table is not drawn again when a refused edit is cancelled', async t => {
  const page = await openDatabase(t);
  page.openFromSidebar('first');
  page.extension.refuses = 'CHECK constraint failed: name';
  await page.doubleClick(1);
  const drawn = page.panel.querySelector('.enhanced-table-wrapper');
  page.type('refused');
  await page.press('Enter');
  await page.press('Escape');
  await sleep(PRESS_OVER);

  assert.deepEqual(page.shown(), ['first', 'first 1', 'first 2']);
  assert.equal(page.panel.querySelector('.enhanced-table-wrapper') === drawn, true);
});

test('the first cell can be edited again before its table is drawn again', async t => {
  const page = await openDatabase(t);
  page.openFromSidebar('first');
  await page.doubleClick(1);
  page.type('typed first');
  await page.doubleClick(2, 40);
  await page.doubleClick(1, 40);
  page.type('typed again');
  await page.press('Enter');

  assert.deepEqual(page.tables.first, { 1: 'typed again', 2: 'first 2' });
  assert.deepEqual(page.messages(), ['Cell updated successfully', 'Cell updated successfully']);
});

test('rows changed by another program do not get in the way of a double-click or of typing', async t => {
  const page = await openDatabase(t);
  page.openFromSidebar('first');
  setTimeout(() => page.extension.changeFile('first', 2, 'changed elsewhere'), 90);
  await page.doubleClick(1, 120);
  page.type('typed ');
  page.extension.changeFile('first', 2, 'changed again');
  page.type('here');
  await page.press('Enter');
  await sleep(PRESS_OVER);

  assert.deepEqual(page.tables.first, { 1: 'typed here', 2: 'changed again' });
  assert.deepEqual(page.shown(), ['first', 'typed here', 'changed again']);
});

test('rows that had to wait for a double-click are shown after a single click', async t => {
  const page = await openDatabase(t);
  page.extension.trigger = rows => { rows[2] = 'changed by a trigger'; };
  page.openFromSidebar('first');
  await page.doubleClick(1);
  page.type('typed first');
  page.click(2);
  await sleep(200);
  assert.deepEqual(page.shown(), ['first', 'typed first', 'first 2']);
  await sleep(PRESS_OVER);
  assert.deepEqual(page.shown(), ['first', 'typed first', 'changed by a trigger']);
});

test('a click does not hold back another page of rows', async t => {
  const page = await openDatabase(t);
  page.extension.pageSize = 1;
  page.openFromSidebar('first');
  page.click(1);
  page.extension.changeFile('first', 1, 'changed elsewhere');
  page.panel.querySelector('[data-action="next"]').click();

  assert.deepEqual(page.shown(), ['first', 'first 2']);
  await page.doubleClick(2);
  assert.deepEqual(page.editors(), [[2, 'first 2']]);
});

test('a cell can be opened while new rows are on their way, and they wait for it', async t => {
  const page = await openDatabase(t);
  page.openFromSidebar('first');
  await page.doubleClick(1);
  page.extension.changeFile('first', 2, 'changed elsewhere');
  await sleep(PRESS_OVER);
  page.extension.waiting = [];
  await page.press('Escape');
  await page.doubleClick(1);
  page.type('typed ');
  page.extension.finish();
  page.type('in full');
  await page.press('Enter');
  await sleep(PRESS_OVER);

  assert.deepEqual(page.tables.first, { 1: 'typed in full', 2: 'changed elsewhere' });
  assert.deepEqual(page.shown(), ['first', 'typed in full', 'changed elsewhere']);
});

test('cells can still be edited when their rows cannot be read again, but no rows can be deleted', async t => {
  const page = await openDatabase(t);
  page.openFromSidebar('first');
  await page.doubleClick(1);
  page.extension.changeFile('first', 2, 'changed elsewhere');
  await sleep(PRESS_OVER);
  page.extension.unreadable = 'database is locked';
  await page.press('Escape');
  assert.deepEqual(page.messages(), ['Failed to load table data: Error: database is locked']);
  assert.deepEqual(page.shown(), ['first', 'first 1', 'first 2']);
  page.panel.querySelector('.row-select-checkbox').click();
  page.panel.querySelector('[data-action="delete-selected"]').click();
  assert.match(page.messages().at(-1), /^Row identities changed or are unavailable/);

  page.extension.unreadable = null;
  await page.doubleClick(1);
  page.type('typed here');
  await page.press('Enter');
  await sleep(PRESS_OVER);
  assert.deepEqual(page.tables.first, { 1: 'typed here', 2: 'changed elsewhere' });
  assert.deepEqual(page.shown(), ['first', 'typed here', 'changed elsewhere']);
});

for (const table of ['first', 'long']) {
  for (const [how, change] of Object.entries({
    'another program': (page, name) => page.extension.changeFile(table, 1, name),
    'something the page was not told about': (page, name) => { page.tables[table][1] = name; },
  })) {
    test(`text typed in a cell of ${table === 'long' ? 'a long' : 'a'} table does not replace a newer value written there by ${how}`, async t => {
      const page = await openDatabase(t);
      page.openFromSidebar(table);
      await sleep(100);
      await page.doubleClick(1);
      change(page, 'changed elsewhere');
      page.type('typed here');
      await page.press('Enter');
      assert.equal(page.tables[table][1], 'changed elsewhere');
      assert.deepEqual(page.messages(), ['Failed to update cell: Error: The cell has changed.']);
      assert.deepEqual(page.editors(), [[1, 'typed here']]);

      await page.press('Escape');
      await sleep(PRESS_OVER);
      assert.deepEqual(page.shown().slice(0, 2), [table, 'changed elsewhere']);
      await page.doubleClick(1);
      page.type('typed again');
      await page.press('Enter');
      assert.equal(page.tables[table][1], 'typed again');
    });
  }
}

// A long table keeps only the rows around the visible ones in the page, and draws them again whenever it is scrolled.
for (const [distance, to] of Object.entries({ 'by one row': 101, 'far down': 290, 'to the top': 1 })) {
  test(`a cell of a long table stays open and takes more text when the table is scrolled ${distance}`, async t => {
    const page = await openDatabase(t);
    page.openFromSidebar('long');
    await page.scrollTo(100);
    const height = page.height();
    await page.doubleClick(102);
    page.type('typed ');
    await page.scrollTo(to);
    assert.deepEqual(page.editors(), [[102, 'typed ']]);
    assert.ok(page.drawn().includes(to), 'the rows scrolled to are drawn');
    assert.deepEqual(page.drawn(), [...new Set(page.drawn())].sort((a, b) => a - b), 'each row is drawn once, in order');
    assert.equal(page.height(), height);

    page.type('in full');
    await page.press('Enter');
    assert.deepEqual(page.saves, ['long']);
    assert.equal(page.tables.long[102], 'typed in full');
    assert.deepEqual(page.messages(), ['Cell updated successfully']);
  });
}

test('a cell of a long table that is scrolled away while it is being saved shows the saved text later', async t => {
  const page = await openDatabase(t);
  page.openFromSidebar('long');
  await sleep(100);
  await page.doubleClick(1);
  page.type('typed in long');
  page.extension.waiting = [];
  await page.press('Enter');
  await page.scrollTo(200);
  page.extension.finish();
  await page.scrollTo(1);

  assert.equal(page.tables.long[1], 'typed in long');
  assert.deepEqual(page.shown().slice(0, 3), ['long', 'typed in long', 'long 2']);
  assert.deepEqual(page.editors(), []);
  assert.deepEqual(page.messages(), ['Cell updated successfully']);
});

for (const [reason, { text, refuses = null, message }] of Object.entries({
  'the database refuses': { text: 'refused', refuses: 'CHECK constraint failed: name', message: /^Failed to update cell: Error: CHECK constraint failed: name$/ },
  'has an invalid escape': { text: 'not an \\escape', message: /not saved.*Invalid escape/i },
})) {
  test(`text in a long table that ${reason} is still in its cell after scrolling away and back`, async t => {
    const page = await openDatabase(t);
    page.openFromSidebar('long');
    await sleep(100);
    page.extension.refuses = refuses;
    await page.doubleClick(1);
    page.type(text);
    await page.press('Enter');
    await page.scrollTo(200);
    await page.scrollTo(1);
    assert.deepEqual(page.editors(), [[1, text]]);
    assert.equal(page.messages().length, 1);
    assert.match(page.messages()[0], message);

    page.extension.refuses = null;
    page.panel.querySelector('.data-cell.editing .cell-input').select();
    page.type('corrected');
    await page.press('Enter');
    assert.equal(page.tables.long[1], 'corrected');
  });
}

test('a cell of a long table that was scrolled away keeps its text when another program changed the same cell, and shows the new value after Escape', async t => {
  const page = await openDatabase(t);
  page.openFromSidebar('long');
  await page.scrollTo(100);
  await page.doubleClick(102);
  page.type('typed here');
  await sleep(PRESS_OVER);
  page.extension.changeFile('long', 102, 'changed elsewhere');
  await page.scrollTo(250);
  page.extension.changeFile('long', 103, 'also changed');
  await page.press('Enter');
  await page.scrollTo(100);
  assert.equal(page.tables.long[102], 'changed elsewhere');
  assert.deepEqual(page.editors(), [[102, 'typed here']]);
  assert.equal(page.messages().length, 1);
  page.panel.querySelector('.data-cell.editing .cell-input').focus();
  await page.press('Escape');
  await sleep(600);
  await page.scrollTo(100);
  const shown = row => page.panel.querySelector(`tr[data-row-index="${row - 1}"] td[data-column-name="name"] .cell-content`).textContent;
  assert.deepEqual([shown(102), shown(103)], ['changed elsewhere', 'also changed']);
});

for (const [action, act] of Object.entries({
  'sorting the table': page => page.sortByName(),
  'a search that finds its row': page => page.search('long 5'),
  'a search that leaves its row out': page => page.search('long 20'),
  'a search that finds nothing': page => page.search('nowhere'),
  'giving a row another height': page => page.resizeRow(),
})) {
  test(`text typed in a cell of a long table is saved to its own row after ${action}`, async t => {
    const page = await openDatabase(t);
    page.openFromSidebar('long');
    await sleep(100);
    await page.doubleClick(5);
    page.type('typed in long');
    await page.leaveBy(() => act(page));

    assert.deepEqual(page.saves, ['long']);
    assert.equal(page.tables.long[5], 'typed in long');
    assert.equal(page.messages().at(-1), 'Cell updated successfully');
    assert.deepEqual(page.editors(), []);
  });
}

test('a cell of a long table that is being saved and the open one after it are both saved when sorting swaps their rows', async t => {
  const page = await openDatabase(t);
  page.openFromSidebar('long');
  await sleep(100);
  await page.doubleClick(1);
  page.type('typed first');
  page.extension.waiting = [];
  await page.doubleClick(5, 200);
  page.type('typed second');
  await page.leaveBy(() => { page.sortByName(); page.sortByName(); });
  assert.deepEqual(page.drawn().filter(row => row === 1 || row === 5), [5, 1]);
  assert.deepEqual(page.editors(), [[5, 'typed second'], [1, 'typed first']]);

  page.extension.finish();
  assert.deepEqual([page.tables.long[1], page.tables.long[5]], ['typed first', 'typed second']);
  await sleep(PRESS_OVER);
  assert.deepEqual(page.shown().slice(0, 3), ['long', 'typed second', 'typed first']);
});

for (const table of ['first', 'long']) {
  test(`refused text in ${table === 'long' ? 'a long' : 'a'} table is still in its cell after a search that hid its row`, async t => {
    const page = await openDatabase(t);
    page.openFromSidebar(table);
    await sleep(100);
    page.extension.refuses = 'CHECK constraint failed: name';
    await page.doubleClick(1);
    page.type('refused');
    await page.leaveBy(() => page.search(`${table} 2`));
    assert.deepEqual(page.messages(), ['Failed to update cell: Error: CHECK constraint failed: name']);
    const row = page.panel.querySelector('.data-cell.editing').closest('tr');
    assert.equal(row.style.display, 'none');

    page.search('');
    assert.deepEqual(page.editors(), [[1, 'refused']]);
    assert.equal(row.isConnected, true);
    assert.equal(row.style.display, '');
  });
}

for (const [moment, { ms, saved, open }] of Object.entries({
  'at once': { ms: 50, saved: 'typed in full', open: [[1, 'typed in full']] },
  'after it was saved': { ms: 200, saved: 'typed ', open: [] },
})) {
  test(`a cell that gets the focus back ${moment} ${open.length ? 'takes more text' : 'stays closed'}`, async t => {
    const page = await openDatabase(t);
    page.openFromSidebar('first');
    await page.doubleClick(1);
    page.type('typed ');
    const input = page.panel.querySelector('.data-cell.editing .cell-input');
    input.blur();
    await sleep(ms);
    input.focus();
    await sleep(200);
    page.type('in full');
    assert.deepEqual(page.editors(), open);
    await page.press('Enter');
    assert.equal(page.tables.first[1], saved);
    assert.deepEqual(page.messages(), ['Cell updated successfully']);
  });
}

test('text in a cell that has lost its row is reported as not saved', async t => {
  const page = await openDatabase(t);
  page.openFromSidebar('first');
  await page.doubleClick(1);
  page.type('typed in first');
  const cell = page.panel.querySelector('.data-cell.editing');
  await page.leaveBy(() => cell.remove());

  assert.deepEqual(page.saves, []);
  assert.equal(page.messages().length, 1);
  assert.match(page.messages()[0], /^The cell was not saved\./);
});
