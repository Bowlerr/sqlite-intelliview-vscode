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
  <div id="schema-content"></div>
  <button class="tab active" data-tab="data">Data</button>
  <div id="data-panel" class="tab-panel active"><div id="table-tabs-bar"></div><div id="data-content"></div></div>
</body>`;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
/** Rows that arrive after a press on a cell wait for a possible double-click, but not this long. */
const PRESS_OVER = 750;
/** A cell that was left is saved after 150 ms. */
const LEFT_CELL_SAVED = 200;
/** Why the database or the extension refuses a save. src/test/cellEditing.test.ts checks that the page gets exactly these texts. */
const REFUSAL = 'CHECK constraint failed: low<high AND length(name)<20';
const newerValue = name => `This cell was changed to "${name}" meanwhile. Nothing was saved.`;
/** How the page shows that while the cell is open. */
const question = name => `${newerValue(name)} Press Enter again to replace it, or Escape to keep it.`;
/** Another row can have got the number of the deleted one. */
const anotherRow = (column, text, cell) => `This may be a different row by now: its "${column}" is "${text}"${cell ? `, and this cell holds "${cell}"` : ''}. Nothing was saved.`;
const rowQuestion = (...row) => `${anotherRow(...row)} Press Enter again to save anyway, or Escape to see the current rows.`;

/** Open the page on two tables with the same keys and columns, one with only its visible rows in the page, and one that cannot be loaded. */
async function openDatabase(t, moreTables = {}) {
  // The address is for sessionStorage, which the page uses when it starts. Without one, Node 20 stops it there with an error.
  const dom = new JSDOM(html, { url: 'https://webview.test/', runScripts: 'outside-only', pretendToBeVisual: true });
  t.after(() => dom.window.close());
  const win = dom.window;
  // The page watches its body for changes. Closing the window sets that off when the document is already gone.
  win.MutationObserver = class extends win.MutationObserver {
    observe(target, options) { if (target !== win.document.body) super.observe(target, options); }
  };
  let hasFocus = true, timePassed = 0;
  win.document.hasFocus = () => hasFocus;
  const { now } = win.Date;
  win.Date.now = () => now() + timePassed;
  const later = [], { setTimeout } = win;
  win.setTimeout = (run, ms, ...values) => ms < 5000 ? setTimeout(run, ms, ...values) : later.push(run);
  const tables = { first: { 1: 'first 1', 2: 'first 2' }, second: { 1: 'second 1', 2: 'second 2' },
    long: Object.fromEntries(Array.from({ length: 300 }, (_, i) => [i + 1, `long ${i + 1}`])), notes: 'no such module: fts5', ...moreTables };
  const saves = [];
  const extension = {
    refuses: null,
    /** Why no rows can be read at the moment. */
    unreadable: null,
    pageSize: 1000,
    /** What the database changes by itself when a name is saved. */
    trigger: () => {},
    /** How often the file was read. Until it is read again, a number belongs to the same row. */
    revision: 1,
    /** Another program changes a name. */
    changeFile(tableName, id, name) {
      tables[tableName][id] = name;
      extension.revision++;
      load(tableName, true, lastLoaded.page);
    },
    /** Another program deletes a row, and its number goes to a new one. */
    replaceRow(tableName, id, title, name = tables[tableName][id]) {
      tables[tableName][id] = name;
      extension.titles[`${tableName} ${id}`] = title;
      extension.revision++;
    },
    titles: {},
    /** A big database takes a while to save. Until then, everything the page sends has to wait. */
    waiting: null,
    finish() {
      const answers = extension.waiting;
      extension.waiting = null;
      answers.forEach(answer => answer());
    },
  };
  const send = message => win.handleExtensionMessage({ data: message });
  const columns = ['id', 'name', 'title'];
  const rowOf = (tableName, id) => [id, tables[tableName][id], extension.titles[`${tableName} ${id}`] ?? null];

  // Answers like DatabaseEditorProvider: a save reloads the last table asked for.
  let lastLoaded;
  const load = (tableName, preserveEditing = false, number = 1) => {
    const rows = tables[tableName], { pageSize } = extension;
    const reason = typeof rows === 'string' ? rows : extension.unreadable;
    if (reason) return send({ type: 'error', message: `Failed to load table data: Error: ${reason}` });
    const all = Object.keys(rows).map(Number), ids = all.slice((number - 1) * pageSize, number * pageSize);
    send({ type: 'tableData', success: true, tableName, columns, data: ids.map(id => rowOf(tableName, id)),
      rowIdentities: ids.map(value => ({ revision: extension.revision, kind: 'primaryKey', parts: [{ column: 'id', value }] })),
      page: number, pageSize, totalRows: all.length, totalRowsKnown: true, editable: true, deletable: true, preserveEditing });
  };
  const save = ({ tableName, requestId, rowIdentity, columnName, newValue, expectedValue, expectedRow }) => {
    saves.push(tableName);
    const rows = tables[tableName], isKey = columnName === 'id', id = rowIdentity.parts[0].value, value = isKey ? Number(newValue) : newValue;
    const refused = !rows ? `Table ${tableName} no longer exists.` : typeof rows === 'string' ? rows : !(id in rows) ? 'No row was updated.'
      : isKey && value in rows ? 'UNIQUE constraint failed: id' : extension.refuses;
    if (refused) return send({ type: 'cellUpdateError', success: false, tableName, requestId, message: refused, outdated: false });
    const row = rowOf(tableName, id), edited = columns.indexOf(columnName), currentValue = row[edited];
    const refuse = (message, answer) => {
      send({ type: 'cellUpdateError', success: false, tableName, requestId, message, outdated: true, currentValue, currentValueIsLargeInteger: false, rowIdentity: answer });
      load(lastLoaded.tableName, true, lastLoaded.page);
    };
    // Like findObjection in src/databaseService.ts, which also wants to know whether other rows have the same text.
    const { kind, parts, revision, saved = [], texts } = rowIdentity;
    const now = texts ? row.map(value => typeof value === 'string' ? value : null) : row;
    const before = texts ? columns.map(column => new Map(texts).get(column)) : expectedRow;
    const others = revision === extension.revision ? [] : [2, 1, 0].filter(column => column !== edited && !saved.includes(columns[column]));
    const changed = others.find(column => before[column] !== undefined && now[column] !== before[column]);
    if (changed !== undefined && !others.some(column => now[column] === before[column] && now[column]?.length >= 10)) {
      return refuse(anotherRow(columns[changed], row[changed], expectedValue === currentValue ? '' : currentValue),
        { kind, parts, texts: others.map(column => [columns[column], typeof row[column] === 'string' ? row[column] : null]) });
    }
    if (expectedValue !== currentValue) return refuse(newerValue(currentValue));
    row[edited] = value;
    delete rows[id];
    [, rows[row[0]], extension.titles[`${tableName} ${row[0]}`]] = row;
    extension.trigger(rows);
    send({ type: 'cellUpdateSuccess', success: true, tableName, requestId, columnName, newValue: value, row: rowOf(tableName, row[0]),
      rowIdentity: { kind, parts: [{ column: 'id', value: row[0] }], revision: extension.revision } });
    load(lastLoaded.tableName, true, lastLoaded.page);
  };
  win.debug = { debug() {}, info() {}, warn() {}, error() {} };
  win.acquireVsCodeApi = () => ({
    getState() {}, setState() {},
    postMessage(sent) {
      // What the page changes in the row from now on does not reach the extension.
      const message = { ...sent, expectedRow: sent.expectedRow?.slice() };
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
  const messages = [], { showNotification } = win;
  win.showNotification = (message, type, ...values) => {
    if (type !== 'info') messages.push(message);
    return showNotification(message, type, ...values);
  };
  await sleep(0);
  send({ type: 'databaseInfo', success: true, tables: Object.keys(tables).map(name => ({ name })) });

  const panel = win.document.getElementById('data-content');
  const find = (selector, key, table) => Array.from(win.document.querySelectorAll(selector)).find(element => element.dataset[key] === table);
  const cellIn = (row, column) => panel.querySelector(`tr[data-row-index="${row - 1}"] td[data-column-name="${column}"]`);
  const page = {
    tables, saves, extension, panel,
    /** The focus goes to another part of VS Code. For the page, its last element is still the active one. */
    goToTextEditor() {
      hasFocus = false;
      for (const type of ['blur', 'focusout']) win.document.activeElement.dispatchEvent(new win.FocusEvent(type, { bubbles: type === 'focusout' }));
    },
    comeBack() {
      hasFocus = true;
      for (const type of ['focus', 'focusin']) win.document.activeElement.dispatchEvent(new win.FocusEvent(type, { bubbles: type === 'focusin' }));
    },
    clickNothing: () => win.document.activeElement.blur(),
    hasFocusedCell: () => win.document.activeElement.matches('.cell-input'),
    blob: (...bytes) => win.Uint8Array.from(bytes),
    openFromSidebar: table => find('.table-item', 'table', table).click(),
    openTab: table => find('.table-tab', 'tableKey', table).click(),
    openDataTab: () => win.document.querySelector('.tab[data-tab="data"]').click(),
    openSchema: tableName => send({ type: 'tableSchema', success: true, tableName, columns: ['cid', 'name'], data: [[0, 'id'], [1, 'name']], foreignKeys: [] }),
    closeTab: table => find('.table-tab', 'tableKey', table).querySelector('.close-tab-btn').click(),
    openQueryResult: () => send({ type: 'queryResult', success: true, columns: ['id', 'name'], data: [[1, 'result 1']], query: 'SELECT 1' }),
    openTabs: () => Array.from(win.document.querySelectorAll('.table-tab[data-table-key]'), tab => tab.dataset.tableKey),
    activeTab: () => win.document.querySelector('.table-tab.active')?.dataset.tableKey,
    /** The table that the rows on screen belong to, and their names. */
    shown: () => [panel.querySelector('.enhanced-table-wrapper')?.dataset.table,
      ...Array.from(panel.querySelectorAll('td[data-column-name="name"] .cell-content'), cell => cell.textContent)],
    /** The names that a search has left. */
    visible: () => Array.from(panel.querySelectorAll('tr.resizable-row')).filter(row => row.style.display !== 'none')
      .map(row => row.querySelector('td[data-column-name="name"] .cell-content').textContent),
    /** Everything that the user was told so far. */
    messages: () => messages.filter(text => !/^(Database connected|Query executed)/.test(text)),
    /** The questions that are on screen now. */
    questions: () => Array.from(win.document.querySelectorAll('.notification.error:not([style*="slideOut"])'), message => message.firstChild.textContent)
      .filter(text => /Enter/.test(text)),
    closeQuestion: () => win.document.querySelector('.notification.error').click(),
    /** Messages usually disappear after this time. */
    fiveSecondsLater: () => later.splice(0).forEach(run => run()),
    /** Rows and texts of the cells that are open for editing. */
    editors: () => Array.from(panel.querySelectorAll('.data-cell.editing'), cell => [Number(cell.closest('tr').dataset.rowIndex) + 1, cell.querySelector('.cell-input').value]),
    /** A long table draws its rows a second time a few frames after they arrive. That can take a while on a busy computer. */
    async drawnTwice() {
      for (let tries = 0; panel.querySelector('[data-viewstate-restoring-scroll]'); tries++) {
        assert.ok(tries < 1000, 'the table is still not finished');
        await sleep(10);
      }
    },
    /** Click a cell, by default the name in a row. The press takes the focus from the cell that is open. */
    click(row, column = 'name') {
      const cell = cellIn(row, column);
      cell.dispatchEvent(new win.MouseEvent('mousedown', { bubbles: true }));
      win.document.activeElement.blur();
      (cell.matches('.editing') ? cell.querySelector('.cell-input') : cell).focus();
    },
    /** Double-click it in this time. The second press takes half of it, and a browser drops the double-click if the cell is replaced meanwhile. */
    async doubleClick(row, ms = 0, column = 'name') {
      page.click(row, column);
      await sleep(ms / 2);
      const cell = cellIn(row, column);
      await sleep(ms / 2);
      if (cell.isConnected) cell.dispatchEvent(new win.MouseEvent('dblclick', { bubbles: true }));
      await sleep(20);
    },
    /**
     * Give the focus to the save or cancel button of the open cell, as Tab does, and the mouse when it is pressed down.
     * Safari gives it to the cell around the button instead, unless the button has a tabindex.
     */
    goToButton(name) {
      const button = panel.querySelector(`.data-cell.editing .cell-${name}-btn`);
      button.closest('[tabindex]').focus();
      return button;
    },
    goToText() {
      const input = panel.querySelector('.data-cell.editing .cell-input');
      input.focus();
      return input;
    },
    searchBox: () => panel.querySelector('.search-input'),
    /** Type over what is selected in the cell or search box that has the focus. Without one, the keys go nowhere. */
    type(text) {
      const input = win.document.activeElement;
      if (!input.matches('.cell-input, .search-input') || input.readOnly) return;
      input.setRangeText(text, input.selectionStart, input.selectionEnd, 'end');
      input.dispatchEvent(new win.Event('input', { bubbles: true }));
    },
    /** Press a key. On a button, a browser turns Enter and Space into a click, unless the page stops the key. */
    async press(key, details = {}) {
      const target = win.document.activeElement;
      const goesOn = target.dispatchEvent(new win.KeyboardEvent('keydown', { key, ...details, bubbles: true, cancelable: true }));
      if (goesOn && target.matches('button') && ['Enter', ' '].includes(key)) target.click();
      await sleep(20);
    },
    /** Press a key after reading a question. That takes longer than a double-click. */
    async answer(key = 'Enter', details) {
      timePassed += 1000;
      await page.press(key, details);
    },
    doubleClickButton(name) {
      const button = page.goToButton(name);
      for (const detail of [1, 2]) button.dispatchEvent(new win.MouseEvent('click', { detail, bubbles: true }));
    },
    /** Scroll a long table until this row is at the top. */
    async scrollTo(row) {
      await page.drawnTwice();
      const container = panel.querySelector('.table-scroll-container');
      container.scrollTop = (row - 1) * win.TABLE_ROW_HEIGHT_DEFAULT;
      container.dispatchEvent(new win.Event('scroll'));
      await new Promise(done => win.requestAnimationFrame(done)); // the page draws the rows in this frame, before the test goes on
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
    /**
     * Click somewhere else. The page saves a cell a moment after it loses the focus, when the click has already done its work.
     * The × of a tab does not take the focus: SortableJS, which lets the tabs be dragged, cancels the press on it.
     */
    async leaveBy(click, takesFocus = true) {
      if (takesFocus) win.document.activeElement.blur();
      click();
      await sleep(200);
    },
  };
  return page;
}

const SECOND = ['second', 'second 1', 'second 2'];
for (const [leaving, { open = ['second', 'first'], leave, takesFocus, shows }] of Object.entries({
  'opening another table from the sidebar': { open: ['first'], leave: page => page.openFromSidebar('second'), shows: SECOND },
  'going to the tab of another table': { leave: page => page.openTab('second'), shows: SECOND },
  'closing the tab, with another table to show': { leave: page => page.closeTab('first'), takesFocus: false, shows: SECOND },
  'closing the only tab': { open: ['first'], leave: page => page.openTabs().forEach(page.closeTab), takesFocus: false, shows: [undefined] },
  'opening a query result': { leave: page => page.openQueryResult(), shows: [/^Results \(/, 'result 1'] },
  'opening a table that cannot be loaded': { leave: page => page.openFromSidebar('notes') },
})) {
  test(`text typed in a cell is saved to its own table after ${leaving}`, async t => {
    const page = await openDatabase(t);
    open.forEach(page.openFromSidebar);
    await page.doubleClick(1);
    page.type('typed in first');
    await page.leaveBy(() => leave(page), takesFocus);

    assert.deepEqual(page.saves, ['first']);
    assert.deepEqual(page.tables.first, { 1: 'typed in first', 2: 'first 2' });
    assert.deepEqual(page.tables.second, { 1: 'second 1', 2: 'second 2' });
    assert.ok(page.messages().includes('Cell updated successfully'));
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
  page.extension.refuses = REFUSAL;
  await page.doubleClick(1);
  page.type('typed in first');
  await page.leaveBy(() => page.openFromSidebar('second'));

  assert.deepEqual(page.saves, ['first']);
  assert.deepEqual(page.messages(), [`Failed to update cell: ${REFUSAL}`]);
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

// The focus can rest on the two buttons of an open cell: as long as the mouse is held down, or until a key is pressed.
for (const [way, finish] of Object.entries({
  'releasing the cancel button': (page, button) => button.click(),
  'Enter on the cancel button': page => page.press('Enter'),
  'Space on the cancel button': page => page.press(' '),
  'Escape on the cancel button': page => page.press('Escape'),
})) {
  test(`${way} saves nothing, however long it had the focus`, async t => {
    const page = await openDatabase(t);
    page.openFromSidebar('first');
    await page.doubleClick(1);
    page.type('not wanted');
    const button = page.goToButton('cancel');
    await sleep(LEFT_CELL_SAVED);
    assert.deepEqual(page.editors(), [[1, 'not wanted']]);
    await finish(page, button);
    await sleep(LEFT_CELL_SAVED);

    assert.deepEqual(page.editors(), []);
    assert.deepEqual(page.saves, []);
    assert.deepEqual(page.messages(), []);
    assert.deepEqual(page.shown(), ['first', 'first 1', 'first 2']);
  });
}

for (const [way, finish] of Object.entries({
  'Enter on the save button': page => page.press('Enter'),
  'leaving the cell from the save button': page => page.click(2),
  'leaving the cell from the cancel button': page => { page.goToButton('cancel'); page.click(2); },
})) {
  test(`${way} saves the text once`, async t => {
    const page = await openDatabase(t);
    page.openFromSidebar('first');
    await page.doubleClick(1);
    page.type('typed in first');
    page.goToButton('save');
    await sleep(LEFT_CELL_SAVED);
    assert.deepEqual(page.saves, []);
    await finish(page);
    await sleep(LEFT_CELL_SAVED);

    assert.deepEqual(page.editors(), []);
    assert.deepEqual(page.saves, ['first']);
    assert.deepEqual(page.tables.first, { 1: 'typed in first', 2: 'first 2' });
    assert.deepEqual(page.messages(), ['Cell updated successfully']);
  });
}

// Another window can take the focus and give it back at once.
for (const [place, { goBack, finish, saves }] of Object.entries({
  text: { goBack: page => page.goToText(), finish: page => page.click(2), saves: ['first'] },
  'cancel button': { goBack: page => page.goToButton('cancel'), finish: page => page.press('Enter'), saves: [] },
})) {
  test(`a cell stays open each time its ${place} gets the focus back at once`, async t => {
    const page = await openDatabase(t);
    page.openFromSidebar('first');
    await page.doubleClick(1);
    page.type('typed in first');
    for (const away of [50, 80]) {
      goBack(page).blur();
      await sleep(away);
      goBack(page);
      await sleep(50);
    }
    await sleep(LEFT_CELL_SAVED);
    assert.deepEqual(page.editors(), [[1, 'typed in first']]);
    assert.deepEqual(page.saves, []);
    await finish(page);
    await sleep(LEFT_CELL_SAVED);

    assert.deepEqual(page.editors(), []);
    assert.deepEqual(page.saves, saves);
  });
}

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
      await page.drawnTwice();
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
    await page.drawnTwice();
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
  test(`a first cell that the database refuses is reported and stays open when the second is double-clicked ${moment}`, async t => {
    const page = await openDatabase(t);
    page.openFromSidebar('first');
    page.extension.refuses = REFUSAL;
    await page.doubleClick(1);
    page.type('refused');
    if (slow) page.extension.waiting = [];
    await page.doubleClick(2, ms);
    if (slow) page.extension.finish();
    assert.deepEqual(page.editors(), [[1, 'refused'], [2, 'first 2']]);
    page.extension.refuses = null;
    page.type('typed second');
    await page.press('Enter');

    assert.deepEqual(page.tables.first, { 1: 'first 1', 2: 'typed second' });
    assert.deepEqual(page.messages(), [`Failed to update cell: ${REFUSAL}`, 'Cell updated successfully']);
    assert.deepEqual(page.editors(), [[1, 'refused']]);

    page.extension.trigger = rows => { rows[2] = 'changed by a trigger'; };
    page.click(1);
    page.type(', then corrected');
    await page.press('Enter');
    await sleep(PRESS_OVER);
    assert.deepEqual(page.shown(), ['first', 'refused, then corrected', 'changed by a trigger']);
  });
}

for (const ms of [40, 200]) {
  test(`a first cell with an invalid escape is reported once and stays open when the second is double-clicked in ${ms} ms`, async t => {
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
    assert.deepEqual(page.editors(), [[1, 'not an \\escape']]);
  });
}

test('a refused cell stays open to be corrected, and one that is being saved takes no more text', async t => {
  const page = await openDatabase(t);
  page.openFromSidebar('first');
  page.extension.refuses = REFUSAL;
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

// A row is found by its key. The page learns a new key only from the answer to its save.
for (const [outcome, { key, leave = () => {}, trigger = () => {}, rows, open = [], shows = Object.values(rows) }] of Object.entries({
  'has been saved': { key: '10', rows: { 2: 'first 2', 10: 'typed here' } },
  'has been saved, and another row has got the old one': { key: '10', trigger: rows => { rows[1] = 'another row'; }, rows: { 1: 'another row', 2: 'first 2', 10: 'typed here' } },
  'has been saved, with a query result open': { key: '10', leave: page => page.openQueryResult(), rows: { 2: 'first 2', 10: 'typed here' }, shows: ['result 1'] },
  'has been refused': { key: '2', rows: { 1: 'typed here', 2: 'first 2' }, open: [[1, '2']] },
})) {
  test(`text typed in the row of a new key that is still being saved is saved once the key ${outcome}`, async t => {
    const page = await openDatabase(t);
    page.openFromSidebar('first');
    await page.doubleClick(1, 0, 'id');
    page.type(key);
    page.extension.trigger = trigger;
    page.extension.waiting = [];
    await page.doubleClick(1);
    page.type('typed here');
    await page.press('Enter');
    await page.leaveBy(() => leave(page));
    page.extension.finish();
    await sleep(PRESS_OVER);

    assert.deepEqual(page.tables.first, rows);
    assert.deepEqual(page.messages(), [open.length ? 'Failed to update cell: UNIQUE constraint failed: id' : 'Cell updated successfully', 'Cell updated successfully']);
    assert.deepEqual(page.editors(), open);
    assert.deepEqual(page.shown().slice(1), shows);
  });
}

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
      await page.drawnTwice();
      await page.doubleClick(1);
      change(page, 'changed elsewhere');
      page.type('typed here');
      await page.press('Enter');
      assert.equal(page.tables[table][1], 'changed elsewhere');
      assert.deepEqual(page.messages(), [question('changed elsewhere')]);
      assert.deepEqual(page.editors(), [[1, 'typed here']]);

      await page.press('Escape');
      assert.deepEqual(page.shown().slice(0, 2), [table, 'changed elsewhere']);
      await sleep(PRESS_OVER);
      assert.deepEqual(page.shown().slice(0, 2), [table, 'changed elsewhere']);
      await page.drawnTwice();
      await page.doubleClick(1);
      page.type('typed again');
      await page.press('Enter');
      assert.equal(page.tables[table][1], 'typed again');
    });

    test(`Enter replaces the newer value in ${table === 'long' ? 'a long' : 'a'} table once the user knows it, written there by ${how}`, async t => {
      const page = await openDatabase(t);
      page.openFromSidebar(table);
      await sleep(100);
      await page.doubleClick(1);
      change(page, 'changed elsewhere');
      page.type('typed here');
      await page.press('Enter');
      page.tables[table][1] = 'changed once more';
      await page.answer();
      assert.deepEqual(page.messages(), [question('changed elsewhere'), question('changed once more')]);
      page.type(' and there');
      await page.answer();

      assert.equal(page.tables[table][1], 'typed here and there');
      assert.deepEqual(page.editors(), []);
      await sleep(PRESS_OVER);
      assert.deepEqual(page.shown().slice(0, 2), [table, 'typed here and there']);
      assert.equal(page.messages().at(-1), 'Cell updated successfully');
    });
  }
}

for (const [key, name] of [['Enter', 'typed here'], ['Escape', 'todo']]) {
  test(`a row that may be another one is only changed after a question, and ${key} ${key === 'Enter' ? 'changes' : 'keeps'} it`, async t => {
    const page = await openDatabase(t);
    page.tables.first[1] = 'todo';
    page.openFromSidebar('first');
    await page.doubleClick(1);
    page.extension.replaceRow('first', 1, 'Pay rent');
    page.type('typed here');
    await page.press('Enter');
    page.click(2);
    await sleep(LEFT_CELL_SAVED);
    assert.deepEqual([page.tables.first[1], page.editors()], ['todo', [[1, 'typed here']]]);
    assert.deepEqual(page.messages(), [rowQuestion('title', 'Pay rent')]);

    page.click(1);
    await page.answer(key);
    await sleep(PRESS_OVER);
    assert.deepEqual(page.tables.first, { 1: name, 2: 'first 2' });
    assert.deepEqual(page.shown(), ['first', name, 'first 2']);
    assert.deepEqual(page.editors(), []);
  });
}

for (const [when, isHeld] of [['is saved at the same time', true], ['is edited while the question is open', false]]) {
  test(`the answer to a question about a row only counts for its own cell, not for another one that ${when}`, async t => {
    const page = await openDatabase(t);
    page.openFromSidebar('first');
    page.extension.replaceRow('first', 1, 'Pay rent');
    if (isHeld) page.extension.waiting = [];
    await page.doubleClick(1);
    page.type('typed here');
    await page.press('Enter');
    await page.doubleClick(1, 0, 'id');
    page.type('7');
    await page.press('Enter');
    if (isHeld) page.extension.finish();
    await sleep(PRESS_OVER);
    assert.deepEqual([page.tables.first, page.editors()], [{ 1: 'first 1', 2: 'first 2' }, [[1, '7'], [1, 'typed here']]]);
    assert.deepEqual(page.messages().map(message => message.startsWith(anotherRow('title', 'Pay rent'))), [true, true]);

    // Each of them has its own answer. The second one goes to the same row under its new key, even if that is not saved yet.
    if (isHeld) page.extension.waiting = [];
    await page.answer();
    if (!isHeld) assert.deepEqual([page.tables.first, page.editors()], [{ 2: 'first 2', 7: 'first 1' }, [[1, 'typed here']]]);
    page.click(1);
    await page.answer();
    if (isHeld) page.extension.finish();
    await sleep(PRESS_OVER);
    assert.deepEqual([page.tables.first, page.editors()], [{ 2: 'first 2', 7: 'typed here' }, []]);
  });
}

for (const [what, { title, asked, isAnswered }] of Object.entries({
  'a question about the row': { title: 'Pay rent', asked: rowQuestion('title', 'Pay rent', 'waiting for an answer') },
  'its answer': { title: 'Pay rent', asked: rowQuestion('title', 'Pay rent', 'waiting for an answer'), isAnswered: true },
  'a question about the value': { title: null, asked: question('waiting for an answer') },
})) {
  test(`if a row may be another one, ${what} does not count for its other cells`, async t => {
    const page = await openDatabase(t);
    page.openFromSidebar('first');
    await page.doubleClick(1);
    page.type('typed here');
    // Such a text would show that it is still the same row, if it had been there before.
    page.extension.replaceRow('first', 1, title, 'waiting for an answer');
    await page.press('Enter');
    assert.deepEqual(page.messages(), [asked]);
    if (isAnswered) {
      // While another cell is open, the table keeps the old rows.
      await page.doubleClick(1, 0, 'id');
      page.type('7');
      page.click(1);
      await page.answer();
      assert.equal(page.tables.first[1], 'typed here');
      page.click(1, 'id');
      page.goToText();
    } else {
      await page.doubleClick(1, 0, 'id');
      page.type('7');
    }
    await page.press('Enter');
    assert.deepEqual([Object.keys(page.tables.first), page.messages().at(-1)], [['1', '2'], rowQuestion(...title ? ['title', title] : ['name', 'waiting for an answer'])]);
    await page.answer();
    assert.deepEqual(Object.keys(page.tables.first), ['2', '7']);
  });
}

for (const order of [['name', 'id', 'title'], ['title', 'id', 'name'], ['id', 'title', 'name']]) {
  test(`each cell of a row that may be another one needs one answer, in the order ${order.join(', ')}`, async t => {
    const page = await openDatabase(t);
    page.openFromSidebar('first');
    await page.doubleClick(1);
    page.extension.replaceRow('first', 1, 'Pay rent');
    for (const [column, typed] of Object.entries({ name: 'typed as name', id: '7', title: 'typed as title' })) {
      await page.doubleClick(1, 0, column);
      page.type(typed);
      await page.press('Enter');
    }
    assert.equal(page.questions().length, 3);
    for (const column of order) {
      page.click(1, column);
      await page.answer();
    }
    assert.deepEqual([page.tables.first, page.extension.titles['first 7'], page.editors()], [{ 2: 'first 2', 7: 'typed as name' }, 'typed as title', []]);
    assert.deepEqual(page.questions(), []);
  });
}

test('what a trigger changes in a row is no reason to ask about its next cell', async t => {
  const page = await openDatabase(t);
  page.openFromSidebar('first');
  page.extension.trigger = () => { page.extension.titles['first 1'] = 'by a trigger'; };
  await page.doubleClick(1);
  page.type('typed here');
  await page.doubleClick(1, 0, 'id');
  page.type('7');
  await sleep(LEFT_CELL_SAVED);
  page.extension.revision++; // Another program has changed something else in the file.
  await page.press('Enter');
  assert.deepEqual([page.tables.first, page.editors()], [{ 2: 'first 2', 7: 'typed here' }, []]);
  assert.deepEqual(page.messages(), ['Cell updated successfully', 'Cell updated successfully']);
});

test('nor is text in another cell of the row that is saved at the same time', async t => {
  const page = await openDatabase(t);
  page.openFromSidebar('first');
  page.extension.revision++; // Another program has changed something else in the file.
  page.extension.waiting = [];
  for (const column of ['name', 'title']) {
    await page.doubleClick(1, 0, column);
    page.type(`typed as ${column}`);
    await page.press('Enter');
  }
  page.extension.finish();
  await sleep(PRESS_OVER);
  assert.deepEqual([page.tables.first[1], page.extension.titles['first 1'], page.editors()], ['typed as name', 'typed as title', []]);
  assert.deepEqual(page.messages(), ['Cell updated successfully', 'Cell updated successfully']);
});

test('after a newer value, the question about the row is not asked again', async t => {
  const page = await openDatabase(t);
  page.openFromSidebar('first');
  await page.doubleClick(1);
  page.extension.replaceRow('first', 1, 'Pay rent');
  page.type('typed here');
  await page.press('Enter');
  page.tables.first[1] = 'changed elsewhere';
  await page.answer();
  assert.equal(page.messages().at(-1), question('changed elsewhere'));
  await page.answer();
  assert.deepEqual([page.tables.first[1], page.messages().length], ['typed here', 3]);
});

test('Escape takes back the question about a row, so the next text typed there is asked about again', async t => {
  const page = await openDatabase(t);
  page.openFromSidebar('first');
  page.extension.replaceRow('first', 1, 'Pay rent');
  await page.doubleClick(1);
  page.type('typed here');
  await page.press('Enter');
  // The rows are only read again when this cell is closed, too.
  await page.doubleClick(2);
  page.type('not an \\escape');
  await page.press('Enter');
  page.click(1);
  await page.press('Escape');
  await page.doubleClick(1);
  page.type('typed again');
  await page.press('Enter');
  await sleep(PRESS_OVER);
  assert.deepEqual([page.tables.first, page.editors()], [{ 1: 'first 1', 2: 'first 2' }, [[1, 'typed again'], [2, 'not an \\escape']]]);
});

test('once Escape has shown the newer value, it can be replaced without a question, even while another cell is open', async t => {
  const page = await openDatabase(t);
  page.openFromSidebar('first');
  await page.doubleClick(1);
  page.type('typed here');
  page.extension.changeFile('first', 1, 'changed elsewhere');
  await page.press('Enter');
  await page.doubleClick(2);
  page.type('not an \\escape');
  await page.press('Enter');
  page.click(1);
  await page.press('Escape');
  await page.doubleClick(1);
  page.type('typed again');
  await page.press('Enter');
  assert.deepEqual([page.tables.first[1], page.editors()], ['typed again', [[2, 'not an \\escape']]]);
});

for (const key of ['Escape', 'Enter']) {
  test(`a cell that another program has filled with a BLOB is ${key === 'Escape' ? 'shown as one after' : 'a text again after'} ${key}, even while another cell is open`, async t => {
    const page = await openDatabase(t);
    page.openFromSidebar('first');
    await page.doubleClick(1);
    page.type('typed here');
    page.tables.first[1] = page.blob(65, 66);
    await page.press('Enter');
    await page.doubleClick(2);
    page.type('not an \\escape');
    await page.press('Enter');
    page.click(1);
    await page.answer(key);
    assert.deepEqual(page.shown(), ['first', key === 'Escape' ? '🧩BLOB 2 B' : 'typed here', 'first 2']);
    assert.equal(page.panel.querySelectorAll('[data-blob], .cell-content-blob').length, key === 'Escape' ? 1 : 0);
    // Only a text can be edited.
    await page.doubleClick(1);
    assert.deepEqual(page.editors(), [...(key === 'Escape' ? [] : [[1, 'typed here']]), [2, 'not an \\escape']]);
  });
}

test('Enter also replaces a BLOB from another program by an empty text', async t => {
  const page = await openDatabase(t);
  page.openFromSidebar('first');
  await page.doubleClick(1);
  page.type('');
  page.tables.first[1] = page.blob(65, 66);
  await page.press('Enter');
  assert.deepEqual(page.editors(), [[1, '']]);
  await page.answer();
  assert.deepEqual([page.tables.first[1], page.editors()], ['', []]);
});

for (const [what, act] of Object.entries({
  'a second Enter right after the first one': async page => { await page.press('Enter'); await page.press('Enter'); },
  'a key that is still held down': async page => { await page.press('Enter'); await page.answer('Enter', { repeat: true }); },
  'a key that is still held down on the save button': async page => { page.goToButton('save'); await page.press('Enter'); page.goToButton('save'); await page.answer('Enter', { repeat: true }); },
  'a double-click on the save button': async page => page.doubleClickButton('save'),
  'an Enter that ends the input of a character': async page => { await page.press('Enter'); await page.answer('Enter', { isComposing: true }); await page.answer('Enter', { keyCode: 229 }); },
})) {
  test(`${what} does not answer the question about a newer value, but Enter after that does`, async t => {
    const page = await openDatabase(t);
    page.openFromSidebar('first');
    await page.doubleClick(1);
    page.type('typed here');
    page.tables.first[1] = 'changed elsewhere';
    await act(page);
    assert.deepEqual([page.tables.first[1], page.editors()], ['changed elsewhere', [[1, 'typed here']]]);
    assert.deepEqual(page.messages(), [question('changed elsewhere')]);
    page.goToText();
    await page.answer();
    assert.equal(page.tables.first[1], 'typed here');
  });
}

for (const [key, name] of [['Enter', 'typed here'], ['Escape', 'changed elsewhere']]) {
  test(`a question stays on screen until it is answered with ${key}`, async t => {
    const page = await openDatabase(t);
    page.openFromSidebar('first');
    await page.doubleClick(1);
    page.type('typed here');
    page.tables.first[1] = 'changed elsewhere';
    await page.press('Enter');
    page.fiveSecondsLater();
    assert.deepEqual(page.questions(), [question('changed elsewhere')]);
    await page.answer(key);
    assert.deepEqual([page.questions(), page.tables.first[1]], [[], name]);
  });
}

for (const [how, close] of Object.entries({
  'a click on it': page => page.closeQuestion(),
  'Escape in the search box': async page => { page.searchBox().focus(); await page.press('Escape'); },
})) {
  test(`after ${how} has closed a question, Enter asks it again`, async t => {
    const page = await openDatabase(t);
    page.openFromSidebar('first');
    await page.doubleClick(1);
    page.type('typed here');
    page.tables.first[1] = 'changed elsewhere';
    await page.press('Enter');
    await close(page);
    await sleep(400); // it leaves the screen slowly
    page.goToText();
    await page.answer();
    assert.deepEqual([page.tables.first[1], page.questions()], ['changed elsewhere', [question('changed elsewhere')]]);
    await page.answer();
    assert.equal(page.tables.first[1], 'typed here');
  });
}

for (const isInTextEditor of [true, false]) {
  test(`a question ${isInTextEditor ? 'does not take the focus from another part of VS Code' : 'gives the focus back to its cell if nothing else has it'}`, async t => {
    const page = await openDatabase(t);
    page.openFromSidebar('first');
    await page.doubleClick(1);
    page.type('typed here');
    page.tables.first[1] = 'changed elsewhere';
    page.extension.waiting = [];
    await page.press('Enter');
    page.clickNothing();
    if (isInTextEditor) page.goToTextEditor();
    page.extension.finish();
    assert.deepEqual([page.hasFocusedCell(), page.questions().length], [!isInTextEditor, 1]);
  });
}

test('keys that belong to a character that is still being composed neither save nor close a cell', async t => {
  const page = await openDatabase(t);
  page.openFromSidebar('first');
  await page.doubleClick(1);
  page.type('に');
  for (const key of ['Enter', 'Escape']) await page.press(key, { isComposing: true });
  assert.deepEqual([page.saves, page.editors()], [[], [[1, 'に']]]);
  await page.press('Enter');
  assert.equal(page.tables.first[1], 'に');
});

test('only the user decides about a newer value, not a click elsewhere', async t => {
  const page = await openDatabase(t);
  page.openFromSidebar('first');
  await page.doubleClick(1);
  page.type('typed here');
  page.tables.first[1] = 'changed elsewhere';
  await page.press('Enter');
  page.click(2);
  await sleep(LEFT_CELL_SAVED);
  await page.doubleClick(2);
  page.type('typed second');
  await page.press('Enter');
  await sleep(PRESS_OVER);

  assert.deepEqual(page.tables.first, { 1: 'changed elsewhere', 2: 'typed second' });
  assert.deepEqual(page.messages(), [question('changed elsewhere'), 'Cell updated successfully']);
  assert.deepEqual(page.editors(), [[1, 'typed here']]);
  assert.ok(page.panel.querySelector('.data-cell.editing').matches('.error'), 'the cell stays marked');

  page.click(1);
  await page.answer();
  await sleep(PRESS_OVER);
  assert.deepEqual(page.tables.first, { 1: 'typed here', 2: 'typed second' });
  assert.deepEqual(page.shown(), ['first', 'typed here', 'typed second']);
  assert.equal(page.panel.querySelector('.error'), null);
});

test('after a click on another cell, the question about a newer value says where to answer it', async t => {
  const page = await openDatabase(t);
  page.openFromSidebar('first');
  await page.doubleClick(1);
  page.type('typed here');
  page.tables.first[1] = 'changed elsewhere';
  page.click(2);
  await sleep(LEFT_CELL_SAVED);
  const fromElsewhere = `${newerValue('changed elsewhere')} Go back to the cell and press Enter to replace it, or Escape to keep it.`;
  assert.deepEqual(page.messages(), [fromElsewhere]);
  await page.press('Enter');
  assert.deepEqual([page.tables.first[1], page.editors()], ['changed elsewhere', [[1, 'typed here'], [2, 'first 2']]]);

  // The question stays on screen, so it always has to say what is right now.
  page.click(1);
  assert.deepEqual(page.questions(), [question('changed elsewhere')]);
  page.goToTextEditor();
  assert.deepEqual(page.questions(), [fromElsewhere]);
  page.comeBack();
  assert.deepEqual(page.questions(), [question('changed elsewhere')]);
  page.clickNothing();
  assert.deepEqual(page.questions(), [fromElsewhere]);
  // A screen reader would read the message again if the same text was set once more.
  const { defaultView: { MutationObserver }, body } = page.panel.ownerDocument;
  const changes = new MutationObserver(() => {});
  changes.observe(body.querySelector('.notification.error'), { childList: true });
  changes.observe(body.querySelector('.notification.error').firstChild, { characterData: true });
  page.searchBox().focus();
  assert.equal(changes.takeRecords().length, 0);
  page.click(1);
  await page.answer();
  await sleep(PRESS_OVER);
  assert.deepEqual(page.tables.first, { 1: 'typed here', 2: 'first 2' });
  assert.deepEqual(page.shown(), ['first', 'typed here', 'first 2']);
  assert.deepEqual(page.editors(), []);
});

test('a newer value is reported without asking when another table was opened, because the cell is gone', async t => {
  const page = await openDatabase(t);
  page.openFromSidebar('first');
  await page.doubleClick(1);
  page.type('typed here');
  page.tables.first[1] = 'changed elsewhere';
  await page.leaveBy(() => page.openFromSidebar('second'));
  assert.deepEqual(page.messages(), [`Failed to update cell: ${newerValue('changed elsewhere')}`]);
  assert.deepEqual(page.shown(), SECOND);
  page.openFromSidebar('first');
  assert.deepEqual(page.shown(), ['first', 'changed elsewhere', 'first 2']);
});

for (const [way, { leave, takesFocus }] of Object.entries({
  'another table was opened': { leave: page => page.openFromSidebar('second') },
  'its tab was closed': { leave: page => page.closeTab('first'), takesFocus: false },
  'a query result was opened': { leave: page => page.openQueryResult() },
})) {
  test(`text is reported as not saved if ${way} instead of answering the question about it`, async t => {
    const page = await openDatabase(t);
    page.openFromSidebar('first');
    await page.doubleClick(1);
    page.type('typed here');
    page.tables.first[1] = 'changed elsewhere';
    await page.press('Enter');
    await page.leaveBy(() => leave(page), takesFocus);
    assert.deepEqual([page.messages(), page.questions()], [[question('changed elsewhere'), `Failed to update cell: ${newerValue('changed elsewhere')}`], []]);
    assert.equal(page.tables.first[1], 'changed elsewhere');
  });
}

test('a refusal for another reason ends the choice about a newer value', async t => {
  const page = await openDatabase(t);
  page.openFromSidebar('first');
  await page.doubleClick(1);
  page.type('typed here');
  page.tables.first[1] = 'changed elsewhere';
  await page.press('Enter');
  page.extension.refuses = REFUSAL;
  await page.answer();
  assert.deepEqual(page.messages(), [question('changed elsewhere'), `Failed to update cell: ${REFUSAL}`]);
  page.extension.refuses = null;
  page.type(', then corrected');
  page.click(2);
  await sleep(LEFT_CELL_SAVED);
  assert.deepEqual(page.tables.first, { 1: 'typed here, then corrected', 2: 'first 2' });
});

for (const [key, name] of [['Enter', 'typed here'], ['Escape', 'first 1']]) {
  test(`a half-typed cell stays open when another program changes the file, and ${key} still ${key === 'Enter' ? 'saves' : 'cancels'} it`, async t => {
    const page = await openDatabase(t);
    page.openFromSidebar('first');
    await page.doubleClick(1);
    page.type('typed ');
    page.extension.changeFile('first', 2, 'changed elsewhere');
    await sleep(LEFT_CELL_SAVED);
    assert.deepEqual([page.saves, page.editors()], [[], [[1, 'typed ']]]);
    page.type('here');
    await page.press(key);
    await sleep(PRESS_OVER);
    assert.deepEqual(page.saves, key === 'Enter' ? ['first'] : []);
    assert.deepEqual(page.tables.first, { 1: name, 2: 'changed elsewhere' });
    assert.deepEqual(page.shown(), ['first', name, 'changed elsewhere']);
    assert.deepEqual(page.editors(), []);
  });
}

test('a value that became NULL is shown as such after Escape', async t => {
  const page = await openDatabase(t);
  page.openFromSidebar('first');
  await page.doubleClick(1);
  page.type('typed here');
  page.tables.first[1] = null;
  await page.press('Enter');
  assert.deepEqual(page.editors(), [[1, 'typed here']]);
  await page.press('Escape');
  assert.deepEqual(page.shown(), ['first', 'NULL', 'first 2']);
});

test('a cell stays open in a table that is called schema, although the Schema view has a table too', async t => {
  const page = await openDatabase(t, { schema: { 1: 'schema 1', 2: 'schema 2' } });
  page.openSchema('schema');
  page.openFromSidebar('schema');
  await page.doubleClick(1);
  page.type('typed');
  page.extension.changeFile('schema', 2, 'changed elsewhere');
  page.type(' in full');
  await page.press('Enter');
  await sleep(PRESS_OVER);
  assert.equal(page.tables.schema[1], 'typed in full');
  assert.deepEqual(page.shown(), ['schema', 'typed in full', 'changed elsewhere']);
});

test('typing in a cell goes on when the tab of another table is closed', async t => {
  const page = await openDatabase(t);
  page.openFromSidebar('second');
  page.openFromSidebar('first');
  await page.doubleClick(1);
  page.type('typed');
  await page.leaveBy(() => page.closeTab('second'), false);
  page.type(' in full');
  await page.press('Enter');
  assert.deepEqual(page.saves, ['first']);
  assert.equal(page.tables.first[1], 'typed in full');
});

test('a query result and rows that arrive while a cell is being typed in do not close the cell', async t => {
  const page = await openDatabase(t);
  page.openFromSidebar('first');
  page.extension.waiting = [page.openQueryResult]; // a slow query
  page.openDataTab(); // asks for the rows again
  await page.doubleClick(1);
  page.type('typed ');
  page.extension.finish();
  page.type('here');
  await page.press('Enter');

  assert.deepEqual(page.tables.first, { 1: 'typed here', 2: 'first 2' });
  assert.deepEqual(page.shown(), ['first', 'typed here', 'first 2']);
  assert.equal(page.activeTab(), 'first');
  const result = page.openTabs().find(tab => /^Results \(/.test(tab));
  page.openTab(result);
  assert.deepEqual(page.shown(), [result, 'result 1']);
});

for (const table of ['first', 'second']) {
  test(`a search in ${table === 'first' ? 'the same table' : 'a table that was just opened'} goes on when its rows are read again after a cell was saved`, async t => {
    const page = await openDatabase(t);
    page.openFromSidebar('first');
    await page.doubleClick(1);
    page.type('typed in first');
    await sleep(PRESS_OVER);
    let box;
    await page.leaveBy(() => {
      if (table === 'second') page.openFromSidebar('second');
      box = page.searchBox();
      box.focus();
      page.type('? 2');
      box.setSelectionRange(0, 1);
    });
    assert.notEqual(page.searchBox(), box, 'the rows were read again');
    page.type(table);

    assert.equal(page.searchBox().value, `${table} 2`);
    assert.deepEqual(page.visible(), [`${table} 2`]);
  });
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
  await page.drawnTwice();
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
  'the database refuses': { text: 'refused', refuses: 'CHECK constraint failed: name', message: /^Failed to update cell: CHECK constraint failed: name$/ },
  'has an invalid escape': { text: 'not an \\escape', message: /not saved.*Invalid escape/i },
})) {
  test(`text in a long table that ${reason} is still in its cell after scrolling away and back`, async t => {
    const page = await openDatabase(t);
    page.openFromSidebar('long');
    await page.drawnTwice();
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

for (const [key, name] of [['Enter', 'typed here'], ['Escape', 'changed elsewhere']]) {
  test(`a cell of a long table that was scrolled away keeps its text when another program changed the same cell, and ${key} ${key === 'Enter' ? 'replaces' : 'shows'} the new value`, async t => {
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
    assert.deepEqual(page.messages(), [question('changed elsewhere')]);
    await page.answer(key);
    await sleep(600);
    await page.scrollTo(100);
    const shown = row => page.panel.querySelector(`tr[data-row-index="${row - 1}"] td[data-column-name="name"] .cell-content`).textContent;
    assert.deepEqual([shown(102), shown(103)], [name, 'also changed']);
    assert.equal(page.tables.long[102], name);
    assert.deepEqual(page.editors(), []);
  });
}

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
    await page.drawnTwice();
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
  await page.drawnTwice();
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
    await page.drawnTwice();
    page.extension.refuses = 'CHECK constraint failed: name';
    await page.doubleClick(1);
    page.type('refused');
    await page.leaveBy(() => page.search(`${table} 2`));
    assert.deepEqual(page.messages(), ['Failed to update cell: CHECK constraint failed: name']);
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
