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
  <button class="tab" data-tab="schema">Schema</button>
  <div id="data-panel" class="tab-panel active"><div id="table-tabs-bar"></div><div id="data-content"></div></div>
  <div id="schema-panel" class="tab-panel"></div>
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
/** How it does when the keys would go somewhere else. */
const questionFromElsewhere = name => `${newerValue(name)} Go back to the cell and press Enter to replace it, or Escape to keep it.`;
/** Another row can have got the number of the deleted one. */
const anotherRow = (column, text, cell) => `This row was changed meanwhile, or another row has taken its place: its "${column}" is now "${text}"${cell ? `, and this cell holds "${cell}"` : ''}. Nothing was saved.`;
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
  win.document.hasFocus = () => hasFocus; // JSDOM says no while no element has the focus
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
    /** Counts readings of the file and edits. Until it is read again, a number belongs to the same row. */
    revision: 1,
    /** When the file was last read */
    lastReading: 1,
    /** Another program changes a name. */
    changeFile(tableName, id, name) {
      tables[tableName][id] = name;
      extension.readAgain();
      load(tableName, true, lastLoaded.page);
    },
    /** Another program deletes a row, and its number goes to a new one. */
    replaceRow(tableName, id, title, name = tables[tableName][id]) {
      tables[tableName][id] = name;
      extension.titles[`${tableName} ${id}`] = title;
      extension.readAgain();
    },
    /** Another program has changed something in the file. */
    readAgain() { extension.lastReading = ++extension.revision; },
    /** What it knows of the texts in open cells, by the current keys of their rows. */
    knownTexts: () => Array.from(extension.openCells, ({ tableName, rowIdentity, columnName, newValue }) => [follow(tableName, rowIdentity), columnName, newValue]),
    titles: {},
    /** What it knows of the texts in open cells. It saves them if the editor is closed. src/test/cellEditing.test.ts checks how. */
    openCells: [],
    /** What the page has said each time it asked for the tables. */
    askedForTables: [],
    /** The last page of rows that it asked for. */
    askedForRows: null,
    /** A big database takes a while to save. Until then, everything the page sends has to wait. */
    waiting: null,
    /** What it has sent to the page, if that takes a moment to arrive. */
    onItsWay: null,
    arrive() {
      const messages = extension.onItsWay;
      extension.onItsWay = null;
      messages.forEach(send);
    },
    /** Answer only the waiting messages of one type. */
    answer(type) {
      const isThis = answer => answer.message.type === type, answers = extension.waiting.filter(isThis);
      assert.notEqual(answers.length, 0, `no ${type} is waiting`);
      extension.waiting = extension.waiting.filter(answer => !isThis(answer));
      answers.forEach(answer => answer());
    },
    finish() {
      while (extension.waiting.length) extension.waiting.shift()();
      extension.waiting = null;
    },
  };
  const send = message => extension.onItsWay ? extension.onItsWay.push(message) : win.handleExtensionMessage({ data: message });
  const columns = ['id', 'name', 'title'];
  const rowOf = (tableName, id) => [['id', id], ['name', tables[tableName][id]], ['title', extension.titles[`${tableName} ${id}`] ?? null]];

  /** The page knows a row as it was when it was read. Like followRow in src/databaseService.ts, this follows it through all edits since. */
  const ownChanges = [];
  const follow = (tableName, { parts, revision }, shown = new Map()) => {
    let id = parts[0].value;
    for (const change of ownChanges.filter(change => change.revision > revision && change.tableName === tableName)) {
      if (change.before.get('id') !== id) continue;
      id = change.after.get('id');
      for (const [column, value] of change.after) if (column === change.column || shown.get(column) === change.before.get(column)) shown.set(column, value);
    }
    return id;
  };

  // Answers like DatabaseEditorProvider: a save reloads the last table asked for.
  let lastLoaded;
  const load = (tableName, preserveEditing = false, number = 1) => {
    const rows = tables[tableName], { pageSize } = extension;
    const reason = typeof rows === 'string' ? rows : extension.unreadable;
    if (reason) return send({ type: 'error', message: `Failed to load table data: Error: ${reason}` });
    const all = Object.keys(rows).map(Number), ids = all.slice((number - 1) * pageSize, number * pageSize);
    send({ type: 'tableData', success: true, tableName, columns, data: ids.map(id => rowOf(tableName, id).map(([, value]) => value)),
      rowIdentities: ids.map(value => ({ revision: extension.revision, kind: 'primaryKey', parts: [{ column: 'id', value }] })),
      page: number, pageSize, totalRows: all.length, totalRowsKnown: true, editable: true, deletable: true, preserveEditing });
  };
  /** The page hears of it a moment later. So as long as it waits for the answer, the extension keeps the text by itself. */
  const refuseEdit = ({ tableName, requestId, rowIdentity, columnName, newValue }, message, details) => {
    extension.openCells = [...extension.openCells, { requestId, tableName, rowIdentity, columnName, newValue, error: message }];
    send({ type: 'cellUpdateError', success: false, tableName, requestId, message, ...details });
  };
  const save = edit => {
    const { tableName, requestId, rowIdentity, columnName, newValue, expectedValue, expectedRow } = edit;
    saves.push(tableName);
    const shown = new Map(expectedRow), id = follow(tableName, rowIdentity, shown), getIdentity = value => ({ ...rowIdentity, revision: extension.revision, parts: [{ column: 'id', value }] });
    const rows = tables[tableName], isKey = columnName === 'id', value = isKey ? Number(newValue) : newValue;
    const refused = !rows ? `Table ${tableName} no longer exists.` : typeof rows === 'string' ? rows : !(id in rows) ? 'No row was updated.'
      : isKey && value in rows ? 'UNIQUE constraint failed: id' : extension.refuses;
    if (refused) return refuseEdit(edit, refused, { outdated: false });
    const row = new Map(rowOf(tableName, id)), currentValue = row.get(columnName);
    const refuse = (message, changedColumns, mayBeOtherRow) => {
      refuseEdit(edit, message, { outdated: true, currentValue, currentValueIsLargeInteger: false, rowIdentity: getIdentity(id),
        row: Array.from(row, ([column, value]) => [column, win.shortenValue(value)]), changedColumns, mayBeOtherRow });
      load(lastLoaded.tableName, true, lastLoaded.page);
    };
    // Like findObjection in src/databaseService.ts.
    const changed = columns.filter(column => column !== columnName && shown.has(column) && shown.get(column) !== win.shortenValue(row.get(column)));
    if (changed.length && rowIdentity.revision < extension.lastReading) {
      const telling = changed.find(column => typeof row.get(column) === 'string') ?? changed[0];
      return refuse(anotherRow(telling, row.get(telling), expectedValue === currentValue ? '' : currentValue), changed, true);
    }
    if (expectedValue !== currentValue) return refuse(newerValue(currentValue), [columnName], false);
    const before = new Map(row);
    row.set(columnName, value);
    delete rows[id];
    rows[row.get('id')] = row.get('name');
    extension.titles[`${tableName} ${row.get('id')}`] = row.get('title');
    extension.trigger(rows);
    ownChanges.push({ tableName, revision: ++extension.revision, column: columnName, before, after: new Map(rowOf(tableName, row.get('id'))) });
    send({ type: 'cellUpdateSuccess', success: true, tableName, requestId, columnName, newValue: value, rowIdentity: getIdentity(row.get('id')) });
    load(lastLoaded.tableName, true, lastLoaded.page);
  };
  win.debug = { debug() {}, info() {}, warn() {}, error() {} };
  // JSDOM has no layout and no scrolling, so the tests see only which cells the page brings into view.
  const broughtIntoView = [];
  win.Element.prototype.scrollIntoView = function () { broughtIntoView.push(this); };
  win.Element.prototype.scrollTo = function ({ top, left }) { Object.assign(this, { scrollTop: top, scrollLeft: left }); };
  win.acquireVsCodeApi = () => ({
    getState() {}, setState() {},
    postMessage(message) {
      const answer = () => {
        if (message.type === 'getTableData') {
          lastLoaded = extension.askedForRows = message;
          load(message.tableName, message.preserveEditing, message.page);
        }
        if (message.type === 'requestDatabaseInfo') extension.askedForTables.push(message.pageLoaded);
        if (message.type === 'openCellsChanged') {
          const refused = extension.openCells.filter(({ requestId }) => message.pendingRequests.includes(requestId));
          extension.openCells = [...message.edits, ...refused];
        }
        if (message.type === 'updateCellData') save(message);
      };
      if (extension.waiting) extension.waiting.push(Object.assign(answer, { message }));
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
  const connect = () => send({ type: 'databaseInfo', success: true, tables: Object.keys(tables).map(name => ({ name })) });
  connect();

  const panel = win.document.getElementById('data-content');
  const find = (selector, key, table) => Array.from(win.document.querySelectorAll(selector)).find(element => element.dataset[key] === table);
  const cellIn = (row, column) => panel.querySelector(`tr[data-row-index="${row - 1}"] td[data-column-name="${column}"]`);
  const page = {
    tables, saves, extension, panel, connect, broughtIntoView, window: win,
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
    async press(key, details) {
      const target = win.document.activeElement;
      const goesOn = target.dispatchEvent(new win.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...details }));
      if (goesOn && target.matches('button') && ['Enter', ' '].includes(key)) target.click();
      await sleep(20);
    },
    /** Press a key after reading a question. That takes longer than a double-click. */
    async answer(key = 'Enter', details) {
      timePassed += 1000;
      await page.press(key, details);
    },
    /** Compose text over what is selected, and discard it with Escape. A browser does not bring back what was selected, but most can undo it. */
    async composeAndDiscard(text, canUndo = true) {
      const input = win.document.activeElement, before = input.value, commands = [];
      const report = type => input.dispatchEvent(new win.CompositionEvent(type, { data: '', bubbles: true }));
      win.document.execCommand = (command, _ui, inserted) => { // JSDOM has none
        commands.push(command);
        if (command === 'undo' && !canUndo) return;
        if (command === 'undo') input.select();
        page.type(command === 'undo' ? before : inserted);
      };
      report('compositionstart');
      page.type(text);
      await page.press('Escape', { isComposing: true, code: 'Escape' });
      input.setSelectionRange(input.selectionEnd - text.length, input.selectionEnd);
      page.type('');
      report('compositionend');
      return commands;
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

test('the rows also stay where they are during a double-click on a cell that cannot be edited', async t => {
  const page = await openDatabase(t);
  page.openFromSidebar('first');
  page.panel.querySelector('tr[data-row-index="0"] .checkbox-cell').dispatchEvent(new page.window.MouseEvent('mousedown', { bubbles: true }));
  page.extension.changeFile('first', 2, 'changed elsewhere');
  assert.deepEqual(page.shown(), ['first', 'first 1', 'first 2']);
  await sleep(PRESS_OVER);
  assert.deepEqual(page.shown(), ['first', 'first 1', 'changed elsewhere']);
});

test('the list of page sizes stays open while new rows arrive, and they are shown once it is closed', async t => {
  const page = await openDatabase(t);
  page.openFromSidebar('first');
  // JSDOM has neither such a list nor the selector for one that is open.
  let isOpen = true;
  const { prototype } = page.window.Element, { querySelector } = prototype;
  page.window.CSS = { supports: condition => condition === 'selector(:open)' };
  prototype.querySelector = function (selector) {
    if (selector === '.page-size-select:open' && !isOpen) return null;
    return querySelector.call(this, selector.replace(':open', ''));
  };
  page.extension.changeFile('first', 2, 'changed elsewhere');
  await sleep(300);
  assert.deepEqual(page.shown(), ['first', 'first 1', 'first 2']);
  isOpen = false;
  await sleep(300);
  assert.deepEqual(page.shown(), ['first', 'first 1', 'changed elsewhere']);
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

for (const [what, { title, asked, isAnswered, next }] of Object.entries({
  'a question about the row': { title: 'Pay rent', asked: rowQuestion('title', 'Pay rent', 'waiting for an answer'), next: ['name', 'waiting for an answer'] },
  'its answer': { title: 'Pay rent', asked: rowQuestion('title', 'Pay rent', 'waiting for an answer'), isAnswered: true, next: ['title', 'Pay rent'] },
  'a question about the value': { title: null, asked: question('waiting for an answer'), next: ['name', 'waiting for an answer'] },
})) {
  test(`if a row may be another one, ${what} does not count for its other cells`, async t => {
    const page = await openDatabase(t);
    page.openFromSidebar('first');
    await page.doubleClick(1);
    page.type('typed here');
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
    assert.deepEqual([Object.keys(page.tables.first), page.messages().at(-1)], [['1', '2'], rowQuestion(...next)]);
    await page.answer();
    assert.deepEqual(Object.keys(page.tables.first), ['2', '7']);
  });
}

test('however often a row was replaced, answers in one of its cells do not count for the next one', async t => {
  const page = await openDatabase(t);
  page.openFromSidebar('first');
  // While this cell is open, the table keeps the old rows.
  await page.doubleClick(2);
  page.type('not an \\escape');
  await page.press('Enter');
  await page.doubleClick(1);
  page.type('typed here');
  for (const title of ['Pay rent', 'Water the plants', 'Water the plants']) {
    page.extension.replaceRow('first', 1, title);
    await page.answer();
  }
  assert.deepEqual(page.tables.first, { 1: 'typed here', 2: 'first 2' });
  await page.doubleClick(1, 0, 'id');
  page.type('7');
  for (const title of ['Water the plants', 'Feed the cat']) {
    page.extension.replaceRow('first', 1, title);
    await page.answer();
  }
  assert.deepEqual(page.messages().filter(message => !/Invalid escape/.test(message)), [rowQuestion('title', 'Pay rent'), rowQuestion('title', 'Water the plants'),
    'Cell updated successfully', rowQuestion('title', 'Water the plants'), rowQuestion('title', 'Feed the cat')]);
  assert.deepEqual(page.tables.first, { 1: 'typed here', 2: 'first 2' });
});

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
  page.extension.readAgain(); // Another program has changed something else in the file.
  await page.press('Enter');
  assert.deepEqual([page.tables.first, page.editors()], [{ 2: 'first 2', 7: 'typed here' }, []]);
  assert.deepEqual(page.messages(), ['Cell updated successfully', 'Cell updated successfully']);
});

test('nor is text in another cell of the row that is saved at the same time', async t => {
  const page = await openDatabase(t);
  page.openFromSidebar('first');
  page.extension.readAgain(); // Another program has changed something else in the file.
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

test('nor is what the user saves in another cell while the question about this one is open, or what a trigger adds to it', async t => {
  const page = await openDatabase(t);
  page.openFromSidebar('first');
  await page.doubleClick(1);
  page.type('typed here');
  page.tables.first[1] = 'changed elsewhere';
  await page.press('Enter');
  page.extension.trigger = () => { page.extension.titles['first 7'] = 'by a trigger'; };
  await page.doubleClick(1, 0, 'id');
  page.type('7');
  await page.press('Enter');
  page.extension.readAgain(); // Another program has changed something else in the file.
  page.click(1);
  await page.answer();
  assert.deepEqual([page.tables.first, page.editors()], [{ 2: 'first 2', 7: 'typed here' }, []]);
  assert.deepEqual(page.messages(), [question('changed elsewhere'), 'Cell updated successfully', 'Cell updated successfully']);
});

test('text that the user has saved in a row does not hide that another row has taken its place', async t => {
  const page = await openDatabase(t);
  page.openFromSidebar('first');
  for (const column of ['name', 'title']) {
    await page.doubleClick(1, 0, column);
    page.type(`typed as ${column}`);
  }
  await sleep(LEFT_CELL_SAVED);
  assert.equal(page.tables.first[1], 'typed as name');
  page.extension.replaceRow('first', 1, null, 'another name');
  await page.press('Enter');
  assert.deepEqual([page.extension.titles['first 1'], page.messages().at(-1)], [null, rowQuestion('name', 'another name')]);
});

test('a program that changes a row all the time cannot prevent an edit, but another row in its place is noticed', async t => {
  const page = await openDatabase(t);
  page.openFromSidebar('first');
  await page.doubleClick(1);
  page.type('typed here');
  page.extension.replaceRow('first', 1, '12:00:01');
  await page.press('Enter');
  page.extension.replaceRow('first', 1, '12:00:02');
  await page.answer();
  page.extension.replaceRow('first', 1, '12:00:03');
  await page.answer();
  assert.deepEqual(page.messages(), [rowQuestion('title', '12:00:01'), rowQuestion('title', '12:00:02'), 'Cell updated successfully']);
  assert.equal(page.tables.first[1], 'typed here');

  await sleep(PRESS_OVER);
  await page.doubleClick(2, 0, 'title');
  page.type('typed again');
  page.extension.replaceRow('first', 2, null, 'one name');
  await page.press('Enter');
  page.extension.replaceRow('first', 2, '12:00:04', 'one name');
  await page.answer();
  page.extension.replaceRow('first', 2, '12:00:04', 'another name');
  await page.answer();
  assert.deepEqual(page.messages().slice(3), [rowQuestion('name', 'one name'), question('12:00:04'), rowQuestion('name', 'another name')]);
});

test('only what has changed again after a question about it is left out, and that stays so in later questions', async t => {
  const page = await openDatabase(t);
  page.openFromSidebar('first');
  await page.doubleClick(1);
  page.type('typed here');
  const steps = [
    [null, 'one name', question('one name')],
    ['12:00:01', undefined, rowQuestion('title', '12:00:01')],
    ['12:00:02', undefined, rowQuestion('title', '12:00:02')],
    ['12:00:03', 'another name', question('another name')],
    ['12:00:04', 'a third name', question('a third name')],
    ['12:00:05', undefined, 'Cell updated successfully'],
  ];
  for (const [index, [title, name, message]] of steps.entries()) {
    page.extension.replaceRow('first', 1, title, name);
    await (index ? page.answer() : page.press('Enter'));
    assert.equal(page.messages().at(-1), message);
  }
  assert.equal(page.tables.first[1], 'typed here');
});

test('two columns that another program changes in turn cannot prevent an edit either', async t => {
  const page = await openDatabase(t);
  page.openFromSidebar('first');
  await page.doubleClick(1, 0, 'id');
  page.type('7');
  for (const [title, name] of [[null, 'name 1'], ['title 1'], ['title 1', 'name 2'], ['title 2'], ['title 3', 'name 3']]) {
    page.extension.replaceRow('first', 1, title, name);
    await page.answer();
  }
  assert.deepEqual(page.messages(), [rowQuestion('name', 'name 1'), rowQuestion('title', 'title 1'), rowQuestion('name', 'name 2'), rowQuestion('title', 'title 2'),
    'Cell updated successfully']);
  assert.deepEqual(page.tables.first, { 2: 'first 2', 7: 'name 3' });
});

test('what the user changes in the row while a question is open does not count as a question about that column', async t => {
  const page = await openDatabase(t);
  page.openFromSidebar('first');
  await page.doubleClick(1, 0, 'id');
  page.type('7');
  page.extension.replaceRow('first', 1, null, 'one name');
  await page.answer();
  await page.doubleClick(1, 0, 'title');
  page.type('typed as title');
  await page.answer();
  await page.answer();
  assert.equal(page.extension.titles['first 1'], 'typed as title');
  page.click(1, 'id');
  page.goToText();
  for (const title of ['Pay rent', 'Water the plants', 'Feed the cat']) {
    page.extension.replaceRow('first', 1, title);
    await page.answer();
  }
  assert.deepEqual(page.messages(), [rowQuestion('name', 'one name'), rowQuestion('name', 'one name'), 'Cell updated successfully',
    rowQuestion('title', 'Pay rent'), rowQuestion('title', 'Water the plants'), 'Cell updated successfully']);
});

test('the answer to a question about a row still counts if the database refuses the text for another reason', async t => {
  const page = await openDatabase(t);
  page.openFromSidebar('first');
  await page.doubleClick(1);
  page.type('typed here');
  page.extension.replaceRow('first', 1, 'Pay rent');
  await page.press('Enter');
  page.extension.refuses = REFUSAL;
  await page.answer();
  page.extension.refuses = null;
  page.type(', then corrected');
  await page.press('Enter');
  assert.deepEqual(page.messages(), [rowQuestion('title', 'Pay rent'), `Failed to update cell: ${REFUSAL}`, 'Cell updated successfully']);
  assert.equal(page.tables.first[1], 'typed here, then corrected');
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

for (const [key, name] of [['Escape', 'first 1'], ['Enter', 'typed here']]) {
  test(`once ${key} has answered the question about a row, the next text typed there is asked about again`, async t => {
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
    page.goToText();
    await page.answer(key);
    await page.doubleClick(1);
    page.type('typed again');
    await page.press('Enter');
    await sleep(PRESS_OVER);
    assert.deepEqual([page.tables.first, page.editors()], [{ 1: name, 2: 'first 2' }, [[1, 'typed again'], [2, 'not an \\escape']]]);
    assert.equal(page.messages().at(-1), rowQuestion('title', 'Pay rent'));
  });
}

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

for (const [where, goThere] of Object.entries({
  'the cancel button': page => page.goToButton('cancel'),
  'the cell around its text': page => page.panel.querySelector('.data-cell.editing').focus(),
})) {
  test(`with the focus on ${where}, the question about a newer value does not say that Enter replaces it`, async t => {
    const page = await openDatabase(t);
    page.openFromSidebar('first');
    await page.doubleClick(1);
    page.type('typed here');
    page.tables.first[1] = 'changed elsewhere';
    await page.press('Enter');
    goThere(page);
    assert.deepEqual(page.questions(), [questionFromElsewhere('changed elsewhere')]);
    if (where === 'the cancel button') return;
    // Enter leads back to the text, as it opens a cell that is closed.
    await page.answer();
    assert.deepEqual([page.tables.first[1], page.questions(), page.hasFocusedCell()], ['changed elsewhere', [question('changed elsewhere')], true]);
    await page.answer();
    assert.equal(page.tables.first[1], 'typed here');
  });
}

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
  const fromElsewhere = questionFromElsewhere('changed elsewhere');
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

for (const [when, askBefore] of Object.entries({ 'before another table was opened': true, 'after that': false })) {
  for (const [key, name] of [['Enter', 'typed here'], ['Escape', 'changed elsewhere']]) {
    test(`a question about a newer value that came ${when} is there again when the user comes back, and ${key} answers it`, async t => {
      const page = await openDatabase(t);
      page.openFromSidebar('first');
      await page.doubleClick(1);
      page.type('typed here');
      page.tables.first[1] = 'changed elsewhere';
      if (askBefore) await page.press('Enter');
      await page.leaveBy(() => page.openFromSidebar('second'));
      assert.deepEqual([page.messages().at(-1), page.questions()], [`Failed to update cell: ${newerValue('changed elsewhere')}`, []]);
      assert.deepEqual(page.shown(), SECOND);

      await page.leaveBy(() => page.openTab('first'));
      assert.deepEqual([page.questions(), page.editors()], [[questionFromElsewhere('changed elsewhere')], [[1, 'typed here']]]);
      page.goToText();
      await page.answer(key);
      await sleep(PRESS_OVER);
      assert.deepEqual([page.tables.first[1], page.shown(), page.questions()], [name, ['first', name, 'first 2'], []]);
    });
  }
}

test('the extension knows that text in an open cell waits for an answer, so it is not saved when the editor is closed', async t => {
  const page = await openDatabase(t);
  page.openFromSidebar('first');
  await page.doubleClick(1);
  page.type('typed here');
  page.tables.first[1] = 'changed elsewhere';
  await page.press('Enter');
  const errors = () => Array.from(page.extension.openCells, ({ error }) => error);
  assert.deepEqual(errors(), [newerValue('changed elsewhere')]);
  page.type(' and there');
  assert.deepEqual(errors(), [newerValue('changed elsewhere')]);
  await page.leaveBy(() => page.openFromSidebar('second'));
  assert.deepEqual(errors(), [newerValue('changed elsewhere')]);
  await page.leaveBy(() => page.openTab('first'));
  page.goToText();
  await page.answer('Escape');
  assert.deepEqual(errors(), []);
});

test('the extension can also tell whether the row of an open cell is still the same one, but gets long values only in short with every letter', async t => {
  const page = await openDatabase(t);
  const titles = [null, 'short', 'x'.repeat(1001), page.blob(65, 66), page.blob(...Array(1001).fill(65))];
  titles.forEach((title, index) => page.extension.replaceRow('first', index + 1, title, 'name'));
  page.openFromSidebar('first');
  for (const [index, title] of titles.entries()) {
    await page.doubleClick(index + 1);
    page.type('typed');
    const [{ rowIdentity, expectedRow }] = page.extension.openCells;
    assert.equal(rowIdentity.revision, page.extension.revision);
    assert.deepEqual(Array.from(expectedRow, entry => [...entry]), [['id', index + 1], ['name', 'name'], ['title', page.window.shortenValue(title)]]);
    assert.ok(!(expectedRow[2][1]?.length > 100));
    await page.press('Escape');
  }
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

// Once the editor is closed, its page can't send anything any more.
for (const [what, { change, text }] of Object.entries({
  'is typed': { change: page => page.type('C:\\\\new'), text: 'C:\\new' },
  'is typed and then typed back': { change: page => { page.type('changed'); page.goToText().select(); page.type('first 1'); } },
  'cannot be saved': { change: page => page.type('C:\\new folder\\q'), text: 'C:\\new folder\\q' },
  'is cancelled': { change: page => { page.type('changed'); return page.press('Escape'); } },
  'is saved': { change: page => { page.type('changed'); return page.press('Enter'); } },
  'cannot be saved, and Enter was pressed': { change: page => { page.type('not an \\escape'); return page.press('Enter'); }, text: 'not an \\escape' },
  'was refused by the database': { change: page => { page.extension.refuses = REFUSAL; page.type('refused'); return page.press('Enter'); }, text: 'refused' },
})) {
  test(`the extension knows the text of an open cell, or that there is none, when it ${what}`, async t => {
    const page = await openDatabase(t);
    page.openFromSidebar('first');
    await page.doubleClick(1);
    assert.deepEqual(page.extension.openCells, []);
    await change(page);

    const [openCell] = page.extension.openCells;
    assert.equal(openCell?.newValue, text);
    if (!text) return;
    const { tableName, rowIdentity: { parts: [key] }, columnName, expectedValue } = openCell;
    assert.deepEqual([tableName, key.column, key.value, columnName, expectedValue], ['first', 'id', 1, 'name', 'first 1']);
    assert.equal(/Invalid escape/.test(openCell.error), what.startsWith('cannot be saved'));
  });
}

const knownTexts = page => page.extension.knownTexts();

test('a page says at once that it is new, before the extension could take its open cells for those of the page before it', async t => {
  const page = await openDatabase(t);
  assert.deepEqual(page.extension.askedForTables, [true]);
});

test('the extension does not count a cell as open while it is being saved, or it would save it twice', async t => {
  const page = await openDatabase(t);
  page.openFromSidebar('first');
  await page.doubleClick(1);
  page.type('typed');
  assert.deepEqual(knownTexts(page), [[1, 'name', 'typed']]);
  page.extension.waiting = [];
  await page.press('Enter');
  page.extension.answer('openCellsChanged');
  assert.deepEqual(knownTexts(page), []);
});

test('the extension keeps refused text until the page has got the refusal, also if other text is typed before that', async t => {
  const page = await openDatabase(t);
  page.openFromSidebar('first');
  page.extension.refuses = REFUSAL;
  await page.doubleClick(1);
  page.type('refused');
  page.extension.onItsWay = [];
  await page.press('Enter');
  assert.deepEqual(knownTexts(page), [[1, 'name', 'refused']]);
  await page.doubleClick(2);
  page.type('typed');
  assert.deepEqual(knownTexts(page), [[2, 'name', 'typed'], [1, 'name', 'refused']]);

  page.extension.arrive();
  assert.deepEqual(knownTexts(page), [[1, 'name', 'refused'], [2, 'name', 'typed']]);
  page.click(1);
  await page.press('Escape');
  assert.deepEqual(knownTexts(page), [[2, 'name', 'typed']]);
});

test('the extension also keeps an empty text that was refused in place of a BLOB', async t => {
  const page = await openDatabase(t);
  page.openFromSidebar('first');
  await page.doubleClick(1);
  page.type('');
  page.tables.first[1] = page.blob(65, 66);
  await page.press('Enter');
  page.extension.refuses = REFUSAL;
  await page.answer();
  await page.doubleClick(2);
  page.type('typed');
  assert.deepEqual(knownTexts(page), [[1, 'name', ''], [2, 'name', 'typed']]);
});

test('text that a page before this one has sent is reported when it is refused, but not once more when the editor is closed', async t => {
  const page = await openDatabase(t);
  page.extension.refuses = REFUSAL;
  const rowIdentity = { revision: 1, kind: 'primaryKey', parts: [{ column: 'id', value: 1 }] };
  page.window.vscode.postMessage({ type: 'updateCellData', tableName: 'first', requestId: 'sent before', rowIdentity, columnName: 'name', newValue: 'typed' });
  assert.deepEqual([page.messages(), knownTexts(page)], [[`Failed to update cell: ${REFUSAL}`], []]);
});

test('the extension still knows refused text while other text is typed in another cell', async t => {
  const page = await openDatabase(t);
  page.openFromSidebar('first');
  page.extension.refuses = REFUSAL;
  await page.doubleClick(1);
  page.type('refused');
  await page.press('Enter');
  await page.doubleClick(2);
  page.type('typed');
  assert.deepEqual(knownTexts(page), [[1, 'name', 'refused'], [2, 'name', 'typed']]);
});

test('the extension knows open text by the new key of its row, also when another cell of that row had to be sent twice', async t => {
  const page = await openDatabase(t);
  page.openFromSidebar('first');
  page.extension.waiting = [];
  await page.doubleClick(1, 0, 'id');
  page.type('7');
  await page.press('Enter');
  await page.doubleClick(1);
  page.type('sent with the old key');
  await page.press('Enter');
  await page.doubleClick(2);
  page.type('typed');
  page.extension.finish();
  await sleep(PRESS_OVER);
  assert.deepEqual(page.tables.first, { 2: 'first 2', 7: 'sent with the old key' });
  assert.deepEqual(knownTexts(page), [[2, 'name', 'typed']]);

  await page.press('Escape');
  await sleep(PRESS_OVER);
  page.extension.waiting = [];
  await page.doubleClick(1, 0, 'id');
  page.type('8');
  await page.press('Enter');
  await page.doubleClick(1);
  page.type('typed before the key was saved');
  page.extension.finish();
  assert.deepEqual(knownTexts(page), [[8, 'name', 'typed before the key was saved']]);
});

// The page asks for the rows again when one of these is clicked.
for (const [what, { readAgain, shows = 'corrected' }] of Object.entries({
  'the Data tab was opened again': { readAgain: page => page.openDataTab() },
  'its table was clicked in the sidebar': { readAgain: page => page.openFromSidebar('first'), shows: 'first 1' }, // that opens the first page
  'its own tab was clicked': { readAgain: page => page.openTab('first') },
  'another tab was closed': { readAgain: page => page.closeTab('second') },
  'the database was connected again': { readAgain: page => page.connect() },
  'a query was run': { readAgain: page => { page.openQueryResult(); assert.match(page.shown()[0], /^Results/); page.openTab('first'); } },
  'another table was opened': { readAgain: page => { page.openFromSidebar('second'); assert.equal(page.shown()[0], 'second'); page.openTab('first'); } },
})) {
  test(`text that was refused can still be corrected after ${what}`, async t => {
    const page = await openDatabase(t);
    page.openFromSidebar('second');
    page.extension.pageSize = 1;
    page.openFromSidebar('first');
    page.panel.querySelector('[data-action="next"]').click();
    assert.deepEqual(page.shown(), ['first', 'first 2']);
    page.extension.refuses = REFUSAL;
    await page.doubleClick(2);
    page.type('refused');
    await page.press('Enter');
    await sleep(PRESS_OVER);
    await page.leaveBy(() => readAgain(page));
    assert.deepEqual(page.editors(), [[2, 'refused']]);

    page.extension.refuses = null;
    page.goToText().select();
    page.type('corrected');
    await page.press('Enter');
    await sleep(PRESS_OVER);
    assert.deepEqual(page.tables.first, { 1: 'first 1', 2: 'corrected' });
    assert.deepEqual(page.shown(), ['first', shows]);
  });
}

test('refused text in a table that was left is known to the extension, and can be saved however much was shown since', async t => {
  const page = await openDatabase(t);
  page.openFromSidebar('first');
  page.extension.refuses = REFUSAL;
  await page.doubleClick(1);
  page.type('refused');
  await page.leaveBy(() => page.openFromSidebar('second'));
  assert.deepEqual(page.shown(), SECOND);
  assert.equal(page.messages().at(-1), `Failed to update cell: ${REFUSAL}`);
  assert.deepEqual(knownTexts(page), [[1, 'name', 'refused']]);

  page.extension.refuses = null;
  for (let i = 0; i < 30; i++) page.extension.changeFile('second', 1, `change ${i}`);
  await page.doubleClick(2);
  page.type('typed');
  assert.deepEqual(knownTexts(page), [[2, 'name', 'typed'], [1, 'name', 'refused']]);
  await page.press('Enter');
  assert.deepEqual(knownTexts(page), [[1, 'name', 'refused']]);

  await sleep(PRESS_OVER);
  page.openTab('first');
  assert.deepEqual(page.editors(), [[1, 'refused']]);
  assert.equal(page.broughtIntoView.at(-1), page.panel.querySelector('.data-cell.editing'));
  page.goToText().select();
  page.type('corrected');
  await page.press('Enter');
  assert.equal(page.tables.first[1], 'corrected');
  assert.deepEqual(knownTexts(page), []);
});

test('the extension hears only once of a cell that was already open when another table was asked for', async t => {
  const page = await openDatabase(t);
  page.openFromSidebar('first');
  await page.doubleClick(1);
  page.type('typed');
  page.extension.waiting = [];
  page.openFromSidebar('second');
  page.type(' on');
  page.extension.answer('openCellsChanged');
  assert.deepEqual(knownTexts(page), [[1, 'name', 'typed on']]);
});

for (const [what, ms] of [['its rows', 100], ['a message that it is loading', 400]]) {
  test(`refused text is still there in a cell that was opened after another table, before ${what} replaced its own table`, async t => {
    const page = await openDatabase(t);
    page.openFromSidebar('first');
    page.extension.refuses = REFUSAL;
    page.extension.waiting = [];
    page.openFromSidebar('second');
    await page.doubleClick(1);
    page.type('refused');
    await sleep(ms);
    assert.equal(page.shown()[0], ms < 300 ? 'first' : undefined);
    page.extension.finish();
    assert.deepEqual(page.shown(), SECOND);
    assert.deepEqual(knownTexts(page), [[1, 'name', 'refused']]);
    page.openTab('first');
    assert.deepEqual(page.editors(), [[1, 'refused']]);
  });
}

test('refused text is still there in a cell that was opened just before another table with refused text came back', async t => {
  const page = await openDatabase(t);
  page.extension.refuses = REFUSAL;
  page.openFromSidebar('first');
  await page.doubleClick(1);
  page.type('refused in first');
  await page.leaveBy(() => page.openFromSidebar('second'));
  page.extension.waiting = [];
  page.openTab('first');
  // Without a pause, as the page soon says that it is loading, in the place of this table.
  page.panel.querySelector('tr[data-row-index="1"] [data-column-name="name"]').dispatchEvent(new page.window.MouseEvent('dblclick', { bubbles: true }));
  page.goToText().select();
  page.type('refused in second');
  page.extension.finish();
  assert.deepEqual([page.shown()[0], ...page.editors()], ['first', [1, 'refused in first']]);
  assert.deepEqual(knownTexts(page), [[1, 'name', 'refused in first'], [2, 'name', 'refused in second']]);
  page.openTab('second');
  assert.deepEqual([page.shown()[0], ...page.editors()], ['second', [2, 'refused in second']]);
});

for (const isRefused of [false, true]) for (const [when, savedLate] of [['was left', false], ['was opened again', true]]) {
  test(`a table shows ${isRefused ? 'the refused text' : 'its current rows'} if its cell was still being saved when it ${when}`, async t => {
    const page = await openDatabase(t);
    page.openFromSidebar('second');
    page.openFromSidebar('first');
    await page.doubleClick(1);
    page.type('typed');
    page.extension.waiting = [];
    await page.leaveBy(() => page.openTab('second'));
    if (isRefused) page.extension.refuses = REFUSAL;
    page.extension.answer('getTableData');
    assert.deepEqual(page.shown(), SECOND);
    if (!savedLate) page.extension.answer('updateCellData');
    page.openTab('first');
    page.extension.answer('getTableData');
    page.extension.finish();
    await sleep(PRESS_OVER);
    assert.deepEqual(page.editors(), isRefused ? [[1, 'typed']] : []);
    assert.deepEqual(page.shown(), ['first', isRefused ? 'first 1' : 'typed', 'first 2']);
    await page.doubleClick(2);
    page.type('goes on');
    page.extension.refuses = null;
    await page.press('Enter');
    assert.equal(page.tables.first[2], 'goes on');
  });
}

for (const [way, cancel] of Object.entries({
  Escape: page => page.press('Escape'),
  'the cancel button': page => page.goToButton('cancel').click(),
})) {
  test(`${way} leaves a cell alone that is already being saved, so that it can be edited again afterwards`, async t => {
    const page = await openDatabase(t);
    page.openFromSidebar('first');
    await page.doubleClick(1);
    page.type('saved');
    page.extension.waiting = [];
    await page.press('Enter');
    await cancel(page);
    assert.deepEqual(page.editors(), [[1, 'saved']]);
    await page.doubleClick(1);
    page.extension.finish();
    await page.doubleClick(1);
    page.type('edited again');
    await page.press('Enter');

    assert.equal(page.tables.first[1], 'edited again');
    assert.deepEqual(page.messages(), ['Cell updated successfully', 'Cell updated successfully']);
  });
}

// Enter confirms Japanese or Chinese text that is being composed, and Escape discards it. In Safari, composing has ended just before.
for (const [browser, details] of Object.entries({ Chromium: { isComposing: true }, Safari: { keyCode: 229 } })) {
  test(`Enter and Escape do not end the edit while text is being composed (${browser})`, async t => {
    const page = await openDatabase(t);
    page.openFromSidebar('first');
    await page.doubleClick(1);
    page.type('東京');
    await page.press('Enter', details);
    await page.press('Escape', details);
    assert.deepEqual(page.editors(), [[1, '東京']]);
    assert.deepEqual(page.saves, []);

    await page.press('Enter');
    assert.equal(page.tables.first[1], '東京');
  });
}

// The whole text of a cell is selected when it is opened, so the first letter that is composed replaces it.
for (const [what, before, canUndo, commands] of [
  ['a text', 'before', true, ['undo']],
  ['a text in a browser that cannot undo this', 'before', false, ['undo', 'insertText']],
  ['NULL', null, true, []],
]) {
  test(`a composition that is discarded leaves ${what} in the cell as it was`, async t => {
    const page = await openDatabase(t, { composed: { 1: before, 2: 'other' } });
    page.openFromSidebar('composed');
    await page.doubleClick(1);
    assert.deepEqual(await page.composeAndDiscard('にほ', canUndo), commands, 'otherwise, undoing leads to an empty text');
    assert.deepEqual(page.editors(), [[1, before ?? '']]);
    assert.deepEqual(knownTexts(page), [], 'or closing the editor would save it');
    await page.leaveBy(() => {});
    assert.deepEqual(page.saves, []);
    assert.equal(page.tables.composed[1], before);
    assert.deepEqual(page.editors(), []);
  });
}

test('discarding a composition keeps what was typed before it', async t => {
  const page = await openDatabase(t);
  page.openFromSidebar('first');
  await page.doubleClick(1);
  page.type('東京');
  await page.composeAndDiscard('に');
  assert.deepEqual(page.editors(), [[1, '東京']]);
  assert.deepEqual(knownTexts(page), [[1, 'name', '東京']]);
  await page.leaveBy(() => {});
  assert.equal(page.tables.first[1], '東京');
});

for (const table of ['first', 'long']) {
  test(`rows of ${table === 'long' ? 'a long' : 'a'} table stay selected when they are read again after a save, except those that changed`, async t => {
    const page = await openDatabase(t);
    page.openFromSidebar(table);
    await page.drawnTwice();
    const select = row => page.panel.querySelector(`tr[data-row-index="${row - 1}"] .row-select-checkbox`).click();
    const selected = () => Array.from(page.panel.querySelectorAll('.row-select-checkbox:checked'), box => Number(box.closest('tr').dataset.rowIndex) + 1);
    page.tables[table][3] = `${table} 3`;
    page.openDataTab();
    await page.drawnTwice();
    await page.doubleClick(1);
    page.type('typed');
    await page.press('Enter');
    [1, 2, 3].forEach(select);
    await sleep(PRESS_OVER);
    await page.drawnTwice();
    assert.equal(page.shown()[1], 'typed');
    assert.deepEqual(selected(), [1, 2, 3]);
    assert.equal(page.panel.querySelector('.selected-info').textContent, '3 selected');

    page.extension.changeFile(table, 2, 'from outside');
    await page.drawnTwice();
    assert.deepEqual(selected(), [1, 3]);
  });
}

test('a row with a blob stays selected when it is read again, but not if the blob has changed without changing its size', async t => {
  const blob = (...bytes) => new Uint8Array(bytes);
  const page = await openDatabase(t, { blobs: { 1: blob(1, 2, 3), 2: blob(4, 5, 6), 3: blob(7, 8, 9) } });
  page.openFromSidebar('blobs');
  page.panel.querySelectorAll('.row-select-checkbox').forEach(box => box.click());
  const selected = () => Array.from(page.panel.querySelectorAll('.row-select-checkbox:checked'), box => Number(box.closest('tr').dataset.rowIndex) + 1);
  assert.deepEqual(selected(), [1, 2, 3]);
  page.tables.blobs[1] = blob(1, 2, 3);
  page.extension.changeFile('blobs', 2, blob(4, 5, 7));
  assert.deepEqual(selected(), [1, 3]);
});

test('a saved row keeps its height until the rows are read again, so that a double-click opens the row it is aimed at', async t => {
  const page = await openDatabase(t);
  page.openFromSidebar('first');
  const row = () => page.panel.querySelector('tr[data-row-index="0"]');
  await page.doubleClick(1);
  Object.defineProperty(row(), 'offsetHeight', { value: 55 });
  page.type('three lines before, one line now');
  await page.press('Enter');
  assert.equal(page.shown()[1], 'three lines before, one line now');
  assert.equal(row().style.height, '55px');

  await sleep(PRESS_OVER);
  assert.equal(row().style.height, '');
});

test('a long table takes the height of its rows from one that the user has not resized', async t => {
  const page = await openDatabase(t);
  const win = page.panel.ownerDocument.defaultView;
  Object.defineProperty(win.HTMLElement.prototype, 'offsetHeight', { get() { return parseInt(this.style.height, 10) || 30; } });
  page.openFromSidebar('long');
  await page.drawnTwice();
  win.setTabViewState('long', { rowHeights: { 0: 160 } });
  page.openDataTab();
  await page.drawnTwice();

  assert.equal(page.panel.querySelector('tr[data-row-index="0"]').offsetHeight, 160);
  assert.equal(page.panel.querySelector('.enhanced-table-wrapper').__virtualTableState.baseRowHeight, 30);
});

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

test('a cell keeps the focus when the rows of two open cells change places', async t => {
  const page = await openDatabase(t);
  page.openFromSidebar('long');
  await page.drawnTwice();
  page.sortByName();
  await page.doubleClick(1, 0, 'id');
  page.type('2'); // refused, because row 2 has this key
  await page.doubleClick(1);
  page.type('zz'); // now row 1 belongs at the end, but it is not moved while a cell is open
  await page.doubleClick(100);
  await sleep(LEFT_CELL_SAVED);
  page.type('typed ');
  assert.deepEqual(page.editors(), [[1, '2'], [100, 'typed ']]);

  page.resizeRow();
  assert.deepEqual(page.editors(), [[100, 'typed '], [1, '2']]);
  page.type('in full');
  await page.press('Enter');
  assert.equal(page.tables.long[100], 'typed in full');
  assert.deepEqual(page.editors(), [[1, '2']]);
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
    page.window.confirmRowDeletion(page.panel.querySelector('.enhanced-table-wrapper'), [1]);
    assert.equal(page.messages().at(-1), 'Finish editing before deleting rows. The search hides the open cell.');
    assert.equal(row.style.display, 'none', 'or it could be selected and deleted with the rows found');

    page.search('');
    assert.deepEqual(page.editors(), [[1, 'refused']]);
    assert.equal(row.isConnected, true);
    assert.equal(row.style.display, '');
  });
}

const refresh = page => page.window.handleGlobalKeyboard(
  new page.window.KeyboardEvent('keydown', { key: 'R', code: 'KeyR', metaKey: true, shiftKey: true, cancelable: true }));

const choosePageSize = size => page => {
  const list = page.panel.querySelector('.page-size-select');
  list.value = size;
  list.dispatchEvent(new page.window.Event('change', { bubbles: true }));
};
for (const [what, act] of Object.entries({
  'turning the page': page => page.panel.querySelector('[data-action="next"]').click(),
  'another page size': choosePageSize('50'),
  'typing a page size': choosePageSize('custom'),
  'deleting a row': page => page.window.confirmRowDeletion(page.panel.querySelector('.enhanced-table-wrapper'), [0]),
  'refreshing the table': refresh,
  'showing the table of a database that was reloaded': page => page.window.handleExtensionMessage({ data: { type: 'databaseReloaded' } }),
})) {
  test(`${what} has to wait for a cell with refused text, and shows that cell`, async t => {
    const page = await openDatabase(t);
    page.extension.pageSize = 100;
    page.openFromSidebar('long');
    await page.drawnTwice();
    page.extension.refuses = REFUSAL;
    await page.doubleClick(5);
    page.type('refused');
    await page.leaveBy(() => {});
    assert.deepEqual(page.broughtIntoView, []);

    act(page);
    assert.match(page.messages().at(-1), /^(Save or cancel|Finish)/);
    const cell = page.panel.querySelector('.data-cell.editing');
    assert.equal(page.window.document.activeElement, cell.querySelector('.cell-input'));
    assert.deepEqual(page.broughtIntoView, [cell]);
    assert.equal(page.panel.querySelector('.page-size-select').value, '100');

    // The user did not go to the cell. If they close the message with Escape, the text must not be lost with it.
    act(page);
    await page.press('Escape');
    assert.equal(page.window.document.querySelector('.notification.error'), null);
    assert.deepEqual(page.editors(), [[5, 'refused']]);

    page.extension.refuses = null;
    page.type(' no more');
    await page.press('Enter');
    assert.equal(page.tables.long[5], 'refused no more');
  });

  test(`${what} changes nothing about the question of a cell: Escape keeps the newer value, as it says`, async t => {
    const page = await openDatabase(t);
    page.extension.pageSize = 100;
    page.openFromSidebar('long');
    await page.drawnTwice();
    await page.doubleClick(5);
    page.type('typed here');
    page.tables.long[5] = 'changed elsewhere';
    await page.press('Enter');
    act(page);
    await page.answer('Escape');
    assert.deepEqual([page.editors(), page.tables.long[5]], [[], 'changed elsewhere']);
  });

  test(`${what} right after typing does not stop the text from being saved`, async t => {
    const page = await openDatabase(t);
    page.extension.pageSize = 100;
    page.openFromSidebar('long');
    await page.drawnTwice();
    await page.doubleClick(5);
    page.type('typed in long');
    await page.leaveBy(() => act(page));
    assert.equal(page.tables.long[5], 'typed in long');
    assert.deepEqual(page.editors(), []);
    // Another page, or page size, opens by itself then.
    await sleep(100);
    const asked = { 'turning the page': [2, 100], 'another page size': [1, 50] }[what] ?? [1, 100];
    assert.deepEqual([page.extension.askedForRows.page, page.extension.askedForRows.pageSize], asked);
    assert.equal(page.window.document.activeElement.matches('.page-size-custom-input'), what === 'typing a page size');
  });
}

for (const [when, meanwhile] of Object.entries({
  'after typing on': page => page.press('x'),
  'once the message is gone': page => page.window.document.querySelectorAll('.notification').forEach(message => message.remove()),
})) {
  test(`Escape cancels the edit that has to be finished first ${when}`, async t => {
    const page = await openDatabase(t);
    page.openFromSidebar('first');
    page.extension.refuses = REFUSAL;
    await page.doubleClick(1);
    page.type('refused');
    await page.leaveBy(() => {});
    refresh(page);
    await meanwhile(page);
    await page.press('Escape');
    assert.deepEqual(page.editors(), []);
  });
}

// The user can have gone on typing elsewhere, above all while a large database was reloaded.
const reloaded = page => page.window.handleExtensionMessage({ data: { type: 'databaseReloaded' } });
for (const [what, act] of Object.entries({ 'refreshing the table': refresh, 'the end of a reload': reloaded })) {
  for (const [where, { go, rest = 'ing on', check }] of Object.entries({
    'another open cell': { go: async page => { await page.doubleClick(7); page.type('typ'); }, check: page => assert.deepEqual(page.editors(), [[5, 'refused'], [7, 'typing on']]) },
    'the search box': { go: async page => { page.searchBox().focus(); page.type('l'); }, rest: 'ong', check: page => assert.equal(page.searchBox().value, 'long') },
  })) {
    test(`${what} leaves the focus in ${where} while the user is typing there`, async t => {
      const page = await openDatabase(t);
      page.openFromSidebar('long');
      await page.drawnTwice();
      page.extension.refuses = REFUSAL;
      await page.doubleClick(5);
      page.type('refused');
      await page.leaveBy(() => {});
      await go(page);
      const { activeElement } = page.window.document;
      act(page);
      assert.equal(page.messages().at(-1), 'Save or cancel the cell edit to see the current rows.');
      assert.equal(page.window.document.activeElement, activeElement);
      assert.equal(page.broughtIntoView.at(-1), activeElement.closest('.data-cell') ?? page.panel.querySelector('.data-cell.editing'));
      page.type(rest);
      check(page);
    });
  }
}

test('the extension hears that the page was loaded, after which it knows of no open cell', async t => {
  const page = await openDatabase(t);
  await sleep(150);
  refresh(page);
  assert.deepEqual(page.extension.askedForTables, [true, undefined]);
});

for (const [how, { leave, focused = '.data-cell.editing .cell-input' }] of Object.entries({
  'Enter': { leave: page => page.press('Enter') },
  'a click beside it': { leave: page => page.window.document.activeElement.blur() },
  'a click on the search box': { leave: page => page.searchBox().focus(), focused: '.search-input' },
})) {
  test(`a page number that is entered with ${how} has to wait for refused text, and ${focused.includes('search') ? 'the user can go on in the search box' : 'leads to that cell'}`, async t => {
    const page = await openDatabase(t);
    page.extension.pageSize = 100;
    page.openFromSidebar('long');
    await page.drawnTwice();
    page.extension.refuses = REFUSAL;
    await page.doubleClick(5);
    page.type('refused');
    await page.leaveBy(() => {});
    const box = page.panel.querySelector('.page-input'), focusedNext = [];
    box.focus();
    box.value = '2';
    page.panel.addEventListener('focusin', event => focusedNext.push(event.target.className));
    await leave(page);
    await sleep(20);
    assert.equal(focusedNext.length, 1, 'a browser does not give the focus to what was clicked if the page gives it to the cell at that moment');
    assert.equal(page.messages().at(-1), 'Save or cancel the cell edit before changing pages.');
    assert.equal(box.value, '1');
    assert.equal(page.window.document.activeElement, page.panel.querySelector(focused));
    assert.deepEqual(page.broughtIntoView, [page.panel.querySelector('.data-cell.editing')]);
  });
}

test('a page number that is left with a double-click does not move the row away that was aimed at', async t => {
  const page = await openDatabase(t);
  page.extension.pageSize = 100;
  page.openFromSidebar('long');
  await page.drawnTwice();
  page.extension.refuses = REFUSAL;
  await page.doubleClick(5);
  page.type('refused');
  await page.leaveBy(() => {});
  const box = page.panel.querySelector('.page-input');
  box.focus();
  box.value = '2';
  page.panel.querySelector('tr[data-row-index="7"] [data-column-name="name"]').focus(); // the first press gives the focus to the cell
  await page.doubleClick(8, 40);
  assert.deepEqual(page.broughtIntoView, []);
  assert.deepEqual(page.editors(), [[5, 'refused'], [8, 'long 8']]);
  await sleep(PRESS_OVER);
  assert.equal(page.messages().at(-1), 'Save or cancel the cell edit before changing pages.');
  assert.equal(box.value, '1');
  assert.deepEqual(page.broughtIntoView, [page.window.document.activeElement.closest('.data-cell')]);
  assert.equal(page.window.document.activeElement.value, 'long 8');
});

for (const [what, { act, opens }] of Object.entries({
  'the last page if that is asked for next': { act: page => page.panel.querySelector('[data-action="last"]').click(), opens: 'long 201' },
  'the first page if the name of the table is clicked next': { act: page => page.openFromSidebar('long'), opens: 'long 1' },
})) {
  test(`a page number that is left with a click on a cell does not replace ${what}`, async t => {
    const page = await openDatabase(t);
    page.extension.pageSize = 100;
    page.openFromSidebar('long');
    await page.drawnTwice();
    const box = page.panel.querySelector('.page-input');
    box.focus();
    box.value = '2';
    page.panel.querySelector('tr[data-row-index="7"] [data-column-name="name"]').focus(); // the press gives the focus to the cell
    act(page);
    await sleep(PRESS_OVER);
    await page.drawnTwice();
    assert.equal(page.shown()[1], opens);
  });
}

for (const [what, { act, opens }] of Object.entries({
  'another page that is asked for as soon as the cell is saved': { act: page => { page.extension.finish(); page.panel.querySelector('[data-action="last"]').click(); }, opens: 'long 201' },
  'the first page, which a click on the name of the table opens': { act: page => { page.openFromSidebar('long'); page.extension.finish(); }, opens: 'long 1' },
})) {
  test(`a page that waits for a cell to be saved does not replace ${what}`, async t => {
    const page = await openDatabase(t);
    page.extension.pageSize = 100;
    page.openFromSidebar('long');
    await page.drawnTwice();
    await page.doubleClick(5);
    page.type('typed');
    page.extension.waiting = [];
    await page.leaveBy(() => page.panel.querySelector('[data-action="next"]').click());
    act(page);
    await sleep(LEFT_CELL_SAVED);
    await page.drawnTwice();
    assert.equal(page.tables.long[5], 'typed');
    assert.equal(page.shown()[1], opens);
  });
}

for (const [how, askForLastPage] of Object.entries({
  'a click': page => page.panel.querySelector('[data-action="last"]').click(),
  'its number': async page => {
    const box = page.panel.querySelector('.page-input');
    box.focus();
    box.value = '3';
    await sleep(150);
    assert.equal(box.value, '3');
    await page.press('Enter');
  },
})) {
  test(`of several pages that wait for a cell to be saved, the last one opens that was asked for, here with ${how}`, async t => {
    const page = await openDatabase(t);
    page.extension.pageSize = 100;
    page.openFromSidebar('long');
    await page.drawnTwice();
    await page.doubleClick(5);
    page.type('typed');
    page.extension.waiting = [];
    await page.leaveBy(() => page.panel.querySelector('[data-action="next"]').click());
    await sleep(50);
    await askForLastPage(page);
    await sleep(70);
    page.extension.finish();
    await sleep(LEFT_CELL_SAVED);
    await page.drawnTwice();
    assert.equal(page.tables.long[5], 'typed');
    assert.equal(page.shown()[1], 'long 201');
    assert.deepEqual(page.messages(), ['Cell updated successfully']);
  });
}

for (const [what, { begin, end = () => {} }] of Object.entries({
  'a double-click': { begin: page => page.click(2) },
  'scrolling': { begin: page => page.panel.querySelector('.table-scroll-container').dispatchEvent(new page.window.Event('scroll')) },
  'typing a page number': { begin: page => page.panel.querySelector('.page-input').focus(), end: page => page.panel.querySelector('.page-input').blur() },
})) {
  test(`the end of a reload does not interrupt ${what}`, async t => {
    const page = await openDatabase(t);
    page.extension.pageSize = 100;
    page.openFromSidebar('long');
    await page.drawnTwice();
    begin(page);
    page.tables.long[1] = 'changed by another program';
    const row = page.panel.querySelector('tr[data-row-index="0"]');
    reloaded(page);
    assert.equal(row.isConnected, true);
    end(page);
    await sleep(PRESS_OVER);
    await page.drawnTwice();
    assert.equal(page.shown()[1], 'changed by another program');
  });
}

test('the end of a reload brings an open cell into view, but does not take the focus from another part of VS Code', async t => {
  const page = await openDatabase(t);
  page.openFromSidebar('long');
  await page.drawnTwice();
  page.extension.refuses = REFUSAL;
  await page.doubleClick(5);
  page.type('refused');
  await page.leaveBy(() => {});
  page.window.document.hasFocus = () => false;
  reloaded(page);
  assert.equal(page.window.document.activeElement, page.window.document.body);
  assert.deepEqual(page.broughtIntoView, [page.panel.querySelector('.data-cell.editing')]);
});

test('refreshing the table shows its current rows once the cell with refused text is saved', async t => {
  const page = await openDatabase(t);
  page.openFromSidebar('first');
  page.extension.refuses = REFUSAL;
  await page.doubleClick(1);
  page.type('refused');
  await page.press('Enter');
  await sleep(PRESS_OVER);
  page.tables.first[2] = 'changed by another program';
  refresh(page);
  assert.deepEqual(page.shown(), ['first', 'first 1', 'first 2']);
  assert.equal(page.messages().at(-1), 'Save or cancel the cell edit to see the current rows.');

  await page.press('Escape'); // closes the message
  await page.press('Escape');
  await sleep(PRESS_OVER);
  assert.deepEqual(page.shown(), ['first', 'first 1', 'changed by another program']);
});

test('a cell of a long table is brought into view again if the rows that are drawn there move it away', async t => {
  const page = await openDatabase(t);
  page.openFromSidebar('long');
  await page.drawnTwice();
  await page.doubleClick(5);
  // JSDOM has no layout. The first two times, the rows drawn there are higher than expected and move the cell on.
  const box = page.panel.querySelector('.table-scroll-container'), places = [100, 150].map(row => (row - 1) * page.window.TABLE_ROW_HEIGHT_DEFAULT);
  let times = 0;
  page.window.Element.prototype.scrollIntoView = () => { times++; box.scrollTop = places.shift() ?? box.scrollTop; };
  page.goToText().dispatchEvent(new page.window.InputEvent('beforeinput', { bubbles: true }));
  assert.equal(times, 3, 'until the cell stays where it is');
  assert.deepEqual([page.drawn()[0], page.drawn().includes(150)], [5, true]);

  page.window.Element.prototype.scrollIntoView = () => { times++; box.scrollTop++; };
  page.goToText().dispatchEvent(new page.window.InputEvent('beforeinput', { bubbles: true }));
  assert.ok(times < 20, 'but not without an end');
});

test('a row that is hidden while its cell is saved keeps its own height', async t => {
  // In JSDOM every row has the height 0, like a row in a browser whose tab of the page is not open.
  const page = await openDatabase(t);
  page.openFromSidebar('first');
  await page.doubleClick(1, 0, 'id');
  page.type('2'); // refused, because row 2 has this key, so the rows are not read again
  await page.doubleClick(2);
  page.type('typed');
  await page.press('Enter');
  assert.deepEqual(page.editors(), [[1, '2']]);
  assert.deepEqual(page.shown(), ['first', 'first 1', 'typed']);
  const { style } = page.panel.querySelector('tr[data-row-index="1"]');
  assert.deepEqual([style.height, style.getPropertyValue('--cell-visible-lines')], ['', '1']);
});

test('refreshing the table keeps its page and its place, also with an open cell', async t => {
  const page = await openDatabase(t);
  page.extension.pageSize = 100;
  page.openFromSidebar('long');
  page.panel.querySelector('[data-action="next"]').click();
  const box = () => page.panel.querySelector('.table-scroll-container');
  const place = () => { const { page: number, pageSize, scrollTop } = page.window.getTabViewState('long'); return [number, pageSize, scrollTop]; };
  await page.drawnTwice();
  box().scrollTop = 700;
  refresh(page);
  assert.deepEqual(place(), [2, 100, 700]);

  await page.doubleClick(110);
  page.type('typed');
  box().scrollTop = 800;
  refresh(page);
  await page.press('Enter');
  await sleep(PRESS_OVER);
  assert.equal(page.tables.long[110], 'typed');
  assert.deepEqual(place(), [2, 100, 800]);
});

for (const [what, ms, act, comeBack = () => {}] of [
  ['opened right after scrolling', 0, () => sleep(500)],
  ['open while the table was refreshed', 500, page => refresh(page)],
  ['open while a query result arrived', 500, page => page.openQueryResult(), page => page.openTab('long')],
]) {
  test(`a table is still at the same place after another tab of the page was ${what}`, async t => {
    const page = await openDatabase(t);
    // As in a browser, a hidden element reports 0 and can't be scrolled.
    const { prototype } = page.window.Element, { get, set } = Object.getOwnPropertyDescriptor(prototype, 'scrollTop');
    const isHidden = element => !element.isConnected || !!element.closest('.tab-panel:not(.active)');
    Object.defineProperty(prototype, 'scrollTop', {
      get() { return isHidden(this) ? 0 : get.call(this); },
      set(value) { if (!isHidden(this)) set.call(this, value); },
    });
    const box = () => page.panel.querySelector('.table-scroll-container');
    page.openFromSidebar('long');
    await page.drawnTwice();
    box().scrollTop = 700;
    box().dispatchEvent(new page.window.Event('scroll'));
    await sleep(ms);
    page.window.document.querySelector('.tab[data-tab="schema"]').click();
    await act(page);
    page.extension.waiting = [];
    page.openDataTab();
    if (page.shown()[0] === 'long') assert.equal(box().scrollTop, 700, 'at once, and not only when its rows have been read again');
    comeBack(page);
    page.extension.finish();
    assert.equal(page.shown()[0], 'long');
    assert.equal(box().scrollTop, 700);
  });
}

test('refreshing another tab of the page does not ask to finish an edit', async t => {
  const page = await openDatabase(t);
  page.openFromSidebar('first');
  page.extension.refuses = REFUSAL;
  await page.doubleClick(1);
  page.type('refused');
  await page.press('Enter');
  const messages = page.messages().length;
  page.window.switchTab('schema');
  page.window.updateState({ activeTab: 'schema' });
  refresh(page);
  assert.equal(page.panel.classList.contains('active'), false);
  assert.equal(page.messages().length, messages);
  assert.deepEqual(page.editors(), [[1, 'refused']]);
});

test('turning the page while a cell is being saved does not lead to another one with refused text', async t => {
  const page = await openDatabase(t);
  page.extension.pageSize = 100;
  page.openFromSidebar('long');
  await page.drawnTwice();
  page.extension.refuses = REFUSAL;
  await page.doubleClick(5);
  page.type('refused');
  await page.doubleClick(7);
  page.type('takes long');
  Object.assign(page.extension, { refuses: null, waiting: [] });
  await page.press('Enter');

  page.panel.querySelector('[data-action="next"]').click();
  assert.equal(page.messages().at(-1), 'Wait for the cell update to finish before changing pages.');
  assert.deepEqual(page.broughtIntoView, []);
  page.extension.finish();
  assert.equal(page.tables.long[7], 'takes long');
});

// VS Code gives the focus back to the page's window, for example after another window opened, and not to the cell.
for (const [moment, { ms, saved, open, back = page => page.window.dispatchEvent(new page.window.Event('focus')) }] of Object.entries({
  'at once': { ms: 50, saved: 'typed in full', open: [[1, 'typed in full']], back: (_page, input) => input.focus() },
  'at once from VS Code': { ms: 50, saved: 'typed in full', open: [[1, 'typed in full']] },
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
    back(page, input);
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

for (const table of ['first', 'long']) {
  test(`rows of ${table === 'long' ? 'a long' : 'a'} table that a search has found stay selected when they are read again`, async t => {
    const page = await openDatabase(t);
    page.openFromSidebar(table);
    await page.drawnTwice();
    page.search(`${table} `);
    const select = row => page.panel.querySelector(`tr[data-row-index="${row - 1}"] .row-select-checkbox`).click();
    const selected = () => Array.from(page.panel.querySelectorAll('.row-select-checkbox:checked'), box => Number(box.closest('tr').dataset.rowIndex) + 1);
    [1, 2].forEach(select);
    page.extension.changeFile(table, 1, 'no longer found');
    await page.drawnTwice();
    assert.deepEqual(selected(), [2]);
    assert.equal(page.panel.querySelector('.selected-info').textContent, '1 selected');
  });
}

for (const table of ['first', 'long']) {
  test(`a row of ${table === 'long' ? 'a long' : 'a'} table that an edit takes out of the search is no longer selected, so it is not deleted with the others`, async t => {
    const page = await openDatabase(t);
    page.openFromSidebar(table);
    page.openDataTab();
    await page.drawnTwice();
    page.search(`${table} `);
    [1, 2].forEach(row => page.panel.querySelector(`tr[data-row-index="${row - 1}"] .row-select-checkbox`).click());
    await page.doubleClick(1);
    page.type('corrected');
    await page.press('Enter');
    await sleep(PRESS_OVER);
    await page.drawnTwice();
    assert.equal(page.tables[table][1], 'corrected');
    assert.equal(page.panel.querySelector('.selected-info').textContent, '1 selected');
  });
}

test('rows of a view, which have no identity, stay selected when they are read again, except those that changed', async t => {
  const page = await openDatabase(t);
  page.openFromSidebar('first');
  const read = names => page.window.handleExtensionMessage({ data: { type: 'tableData', success: true, tableName: 'first', columns: ['name'], data: names.map(name => [name]),
    rowIdentities: names.map(() => null), page: 1, pageSize: 100, totalRows: names.length, totalRowsKnown: true, editable: false, deletable: false, preserveEditing: true } });
  const boxes = () => Array.from(page.panel.querySelectorAll('.row-select-checkbox'));
  read(['a', 'b', 'c']);
  [0, 1].forEach(index => boxes()[index].click());
  read(['a', 'changed', 'c', 'b']);
  assert.deepEqual(boxes().map(box => box.checked), [true, false, false, false]);
});

for (const [what, act] of Object.entries({
  'a press on a cell': async page => page.click(2),
  'scrolling': async page => page.panel.querySelector('.table-scroll-container').dispatchEvent(new page.window.Event('scroll')),
  'opening a cell without typing': async page => { await page.doubleClick(2); await sleep(PRESS_OVER); },
})) {
  test(`the name of the open table opens its first page right after ${what}`, async t => {
    const page = await openDatabase(t);
    page.extension.pageSize = 1;
    page.openFromSidebar('first');
    page.panel.querySelector('[data-action="next"]').click();
    assert.deepEqual(page.shown(), ['first', 'first 2']);
    await page.drawnTwice();
    await act(page);
    page.window.document.activeElement.blur();
    page.openFromSidebar('first');
    assert.deepEqual(page.shown(), ['first', 'first 1']);
    await sleep(PRESS_OVER);
    assert.deepEqual(page.shown(), ['first', 'first 1']);
  });
}

test('a double-click on the cancel button of an open cell does not open the cell again', async t => {
  const page = await openDatabase(t);
  page.openFromSidebar('first');
  await page.doubleClick(1);
  const { window: win } = page, button = page.goToButton('cancel'), cell = button.closest('.data-cell');
  const send = (type, target, detail) => target.dispatchEvent(new win.MouseEvent(type, { bubbles: true, detail }));
  ['mousedown', 'click'].forEach(type => send(type, button, 1));
  ['mousedown', 'click', 'dblclick'].forEach(type => send(type, cell, 2)); // the button is gone
  assert.deepEqual(page.editors(), []);
  assert.equal(page.panel.querySelectorAll('.row-select-checkbox:checked').length, 0);
});

for (const typed of [true, false]) {
  test(`the next page opens although a cell ${typed ? 'with new text' : 'in which nothing was typed'} was just left for that click`, async t => {
    const page = await openDatabase(t);
    page.extension.pageSize = 1;
    page.openFromSidebar('first');
    await page.doubleClick(1);
    if (typed) page.type('typed');
    await page.leaveBy(() => page.panel.querySelector('[data-action="next"]').click());
    await sleep(LEFT_CELL_SAVED);
    assert.equal(page.tables.first[1], typed ? 'typed' : 'first 1');
    assert.deepEqual(page.shown(), ['first', 'first 2']);
    assert.deepEqual(page.messages(), typed ? ['Cell updated successfully'] : []);
  });
}

test('a double-click during which the rows are read again leaves its row as it was', async t => {
  const page = await openDatabase(t);
  page.openFromSidebar('first');
  await page.drawnTwice();
  const row = () => page.panel.querySelector('tr[data-row-index="1"]');
  const click = detail => row().dispatchEvent(new page.window.MouseEvent('click', { bubbles: true, detail }));
  const before = row();
  click(1);
  page.extension.changeFile('first', 1, 'changed');
  await page.drawnTwice();
  assert.notEqual(row(), before);
  click(2);
  assert.equal(page.panel.querySelectorAll('.row-select-checkbox:checked').length, 0);
});

test('a double-click selects no row, wherever its second click lands', async t => {
  const page = await openDatabase(t);
  const click = (row, detail) => page.panel.querySelector(`tr[data-row-index="${row}"]`)
    .dispatchEvent(new page.window.MouseEvent('click', { bubbles: true, detail }));
  const selected = () => Array.from(page.panel.querySelectorAll('.row-select-checkbox:checked'), box => Number(box.closest('tr').dataset.rowIndex));

  // The rows that were scrolled away are not part of the page any more.
  page.openFromSidebar('long');
  await page.drawnTwice();
  click(2, 1);
  await page.scrollTo(200);
  assert.equal(page.panel.querySelector('tr[data-row-index="2"]'), null);
  click(200, 2);
  await page.scrollTo(1);
  assert.deepEqual(selected(), []);

  // A table with refused text in a cell is kept while another one is open.
  page.openFromSidebar('first');
  await page.drawnTwice();
  page.extension.refuses = REFUSAL;
  await page.doubleClick(1);
  page.type('refused');
  await page.press('Enter');
  page.openFromSidebar('second');
  click(1, 1);
  await page.drawnTwice();
  assert.equal(page.shown()[0], 'second');
  click(1, 2);
  assert.deepEqual(selected(), []);
  page.openFromSidebar('first');
  await page.drawnTwice();
  assert.equal(page.shown()[0], 'first');
  assert.deepEqual(selected(), []);
});

test('a double-click selects nothing on a page of rows that arrives between its two clicks', async t => {
  const page = await openDatabase(t);
  page.extension.pageSize = 1;
  page.openFromSidebar('first');
  page.extension.waiting = [];
  page.panel.querySelector('[data-action="next"]').click();
  const click = detail => page.panel.querySelector('tr.resizable-row').dispatchEvent(new page.window.MouseEvent('click', { bubbles: true, detail }));
  click(1);
  click(1);
  page.extension.finish();
  assert.deepEqual(page.shown(), ['first', 'first 2']);
  click(2);
  assert.equal(page.window.getSelectionStore(page.panel.querySelector('.enhanced-table-wrapper')).size, 0);
});

test('turning the page goes to a cell with refused text at the first press, also if that cell still has the focus', async t => {
  const page = await openDatabase(t);
  page.extension.pageSize = 100;
  page.openFromSidebar('long');
  await page.drawnTwice();
  page.extension.refuses = REFUSAL;
  await page.doubleClick(5);
  page.type('refused');
  await page.press('Enter');
  await page.leaveBy(() => page.panel.querySelector('[data-action="next"]').click());
  await sleep(PRESS_OVER);
  const cell = page.panel.querySelector('.data-cell.editing');
  assert.equal(page.window.document.activeElement, cell.querySelector('.cell-input'));
  assert.deepEqual(page.broughtIntoView, [cell]);
  assert.equal(page.messages().at(-1), 'Save or cancel the cell edit before changing pages.');

  // Text that was changed since is saved by itself, like that of any other cell.
  page.extension.refuses = null;
  page.goToText().select();
  page.type('corrected');
  await page.leaveBy(() => page.panel.querySelector('[data-action="next"]').click());
  await sleep(PRESS_OVER);
  assert.equal(page.tables.long[5], 'corrected');
  assert.deepEqual(page.editors(), []);
});
