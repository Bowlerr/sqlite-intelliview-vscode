const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const source = ['utils.js', 'state.js', 'table.js', 'events.js']
  .map(file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8')).join('\n');
const plain = value => JSON.parse(JSON.stringify(value));

function fixture(t, options = {}) {
  const dom = new JSDOM('<!doctype html><body><div id="data-content"></div><button id="outside">Outside</button></body>', { runScripts: 'outside-only', pretendToBeVisual: true });
  t.after(() => dom.window.close());
  const win = dom.window;
  win.tables = [];
  win.Element.prototype.scrollIntoView = () => {}; // JSDOM has no layout
  win.getCurrentTableName = () => 'items';
  const messages = [], persisted = [];
  win.debug = { debug() {}, warn() {}, error() {} };
  // What is typed in an open cell is reported all the time. cellEditTarget.test.cjs covers that.
  win.vscode = { postMessage: message => message.type === 'openCellsChanged' || messages.push(plain(message)), setState: state => persisted.push(plain(state)) };
  win.showSuccess = win.showError = () => {};
  win.getAllDOMElements = () => ({ dataContent: win.document.getElementById('data-content') });
  win.eval(source + '\nwindow.testApi = { PAGINATION_CONFIG, positivePageInteger, effectiveTablePageSize, normalizeTablePageLimit, handleUpdate, handleTableData, handleTableRowCount, handleQueryResult, displayQueryResults };');
  const pageSize = options.pageSize ?? 100;
  const page = options.page ?? 1;
  win.updateState({ selectedTable: 'items', activeTable: 'items', pageSize, currentPage: page,
    openTables: [{ key: 'items', label: 'items', viewState: { page, pageSize } }] });
  win.testApi.handleTableData({ type: 'tableData', success: true, tableName: 'items', data: [[1, 'one'], [2, 'two']], columns: ['id', 'name'],
    totalRows: 10000, totalRowsKnown: true, editable: options.editable === true,
    rowIdentities: [1, 2].map(value => ({ kind: 'primaryKey', parts: [{ column: 'id', value }] })),
    page, pageSize, maxTablePageSize: options.maximum ?? 100000 });
  const wrapper = () => win.document.querySelector('.enhanced-table-wrapper');
  const custom = () => {
    const select = wrapper().querySelector('.page-size-select');
    select.focus();
    select.value = 'custom';
    select.dispatchEvent(new win.Event('change', { bubbles: true }));
    return wrapper().querySelector('.page-size-custom-input');
  };
  const key = (element, name) => element.dispatchEvent(new win.KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true }));
  return { win, wrapper, custom, key, messages, persisted, api: win.testApi };
}

test('row limit validation accepts only positive safe sizes and only zero means unlimited', t => {
  const { api } = fixture(t);
  for (const value of ['', ' ', 0, -1, 1.5, NaN, Infinity, 'Infinity', '1x', Number.MAX_SAFE_INTEGER + 1, null, true]) {
    assert.equal(api.positivePageInteger(value), null, String(value));
  }
  assert.equal(api.positivePageInteger('1e3'), 1000);
  assert.equal(api.effectiveTablePageSize(200000, 0), 200000);
  assert.equal(api.effectiveTablePageSize(200000, 150000), 150000);
  assert.equal(api.effectiveTablePageSize(undefined, 5), 5);
  for (const value of [-1, Infinity, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(api.normalizeTablePageLimit(value), 100000);
  }
});

test('custom input has a name, instructions, an active custom option, and persistent validation', t => {
  const { win, wrapper, custom, key, messages } = fixture(t, { pageSize: 75 });
  const select = wrapper().querySelector('.page-size-select');
  assert.equal(select.value, '75');
  assert.equal(select.selectedOptions[0].textContent, 'Custom (75)');
  const input = custom();
  assert.equal(input.getAttribute('aria-label'), 'Rows per page');
  assert.match(win.document.getElementById(input.getAttribute('aria-describedby')).textContent, /Enter to apply; Escape to cancel/);
  assert.equal(win.document.activeElement, input);
  for (const value of ['', '0', '-2', '2.5', 'Infinity', '9007199254740992']) {
    input.value = value;
    key(input, 'Enter');
    assert.equal(input.isConnected, true);
    assert.equal(input.getAttribute('aria-invalid'), 'true');
    assert.equal(messages.length, 0);
  }
  input.value = '125';
  input.dispatchEvent(new win.Event('input'));
  assert.equal(input.hasAttribute('aria-invalid'), false);
});

test('Escape restores the selector and permits reopening; blur preserves the next focus target', t => {
  const { win, wrapper, custom, key, messages } = fixture(t, { pageSize: 75 });
  key(custom(), 'Escape');
  const select = wrapper().querySelector('.page-size-select');
  assert.equal(win.document.activeElement, select);
  assert.equal(select.value, '75');
  assert.equal(select.hidden, false);
  assert.ok(custom());
  win.document.getElementById('outside').focus();
  assert.equal(wrapper().querySelector('.page-size-custom-input'), null);
  assert.equal(win.document.activeElement.id, 'outside');
  assert.equal(messages.length, 0);
});

test('Enter accepts scientific notation once and restores focus after the accepted snapshot', t => {
  const { win, wrapper, custom, key, messages, api } = fixture(t, { maximum: 0 });
  const input = custom();
  input.value = '1e3';
  key(input, 'Enter');
  key(input, 'Enter');
  assert.equal(messages.length, 1);
  assert.deepEqual(messages[0], { type: 'getTableData', tableName: 'items', page: 1, pageSize: 1000, key: '' });
  api.handleTableData({ success: true, tableName: 'items', data: [[1]], columns: ['id'], page: 1, pageSize: 1000, maxTablePageSize: 0, totalRows: 10000 });
  assert.equal(win.document.activeElement, wrapper().querySelector('.page-size-select'));
  assert.equal(win.document.activeElement.value, '1000');
  assert.equal(win.getTabViewState('items').pageSize, 1000);
});

test('the cap applies before preserving the first row and is announced after rendering', t => {
  const { win, wrapper, custom, key, messages, api } = fixture(t, { page: 4, pageSize: 100, maximum: 150 });
  const input = custom();
  input.value = '1000';
  key(input, 'Enter');
  assert.equal(messages[0].page, 3, 'row offset 300 becomes page 3 at effective size 150');
  assert.equal(messages[0].pageSize, 150);
  assert.match(wrapper().querySelector('.page-size-status').textContent, /limited to 150/);
  api.handleTableData({ success: true, tableName: 'items', data: [[301]], columns: ['id'], page: 3, pageSize: 150, maxTablePageSize: 150, totalRows: 10000 });
  assert.match(wrapper().querySelector('.page-size-status').textContent, /limited to 150/);
  assert.equal(win.getCurrentState().pageSize, 150);
  assert.equal(win.getTabViewState('items').page, 3);
});

test('accepted pagination corrects stored state and ignores stale or pending background counts', t => {
  const { win, wrapper, messages, api } = fixture(t, { page: 3, pageSize: 10, maximum: 10 });
  win.handlePageSizeChange(wrapper(), 6);
  assert.equal(messages[0].page, 4);
  api.handleTableRowCount({ tableName: 'items', totalRows: 88, page: 3, pageSize: 10, maxTablePageSize: 10 });
  assert.equal(wrapper().dataset.totalRows, '10000');
  api.handleTableData({ success: true, tableName: 'items', data: [[16]], columns: ['id'], page: 4, pageSize: 5, maxTablePageSize: 5, totalRows: null, totalRowsKnown: false });
  assert.equal(wrapper().dataset.pageSize, '5');
  assert.equal(wrapper().dataset.maxTablePageSize, '5');
  assert.equal(win.getCurrentState().pageSize, 5);
  assert.equal(win.getTabViewState('items').pageSize, 5);
  api.handleTableRowCount({ tableName: 'items', totalRows: 88, page: 3, pageSize: 10, maxTablePageSize: 10 });
  assert.equal(wrapper().dataset.totalRowsKnown, 'false');
  api.handleTableRowCount({ tableName: 'items', totalRows: 123, page: 4, pageSize: 5, maxTablePageSize: 5 });
  assert.equal(wrapper().dataset.totalRows, '123');
  assert.equal(wrapper().dataset.currentPage, '4');
  assert.equal(win.getCurrentState().pageSize, 5);
  assert.equal(wrapper().querySelector('.page-size-select').value, '5');
});

test('an inactive table response cannot alter active pagination state', t => {
  const { win, wrapper, api } = fixture(t);
  api.handleTableData({ success: true, tableName: 'other', data: [[1]], columns: ['id'], page: 9, pageSize: 5, maxTablePageSize: 5 });
  assert.equal(win.getCurrentState().pageSize, 100);
  assert.equal(wrapper().dataset.table, 'items');
});

test('result limits survive local pagination and tab restoration without fetching database rows', t => {
  const { win, wrapper, messages, api } = fixture(t);
  const rows = Array.from({ length: 125 }, (_, index) => [index + 1]);
  api.displayQueryResults(rows, ['id'], 'SELECT id FROM items', { truncated: true, maxRows: 125 });
  const name = win.getCurrentState().selectedTable;
  assert.equal(wrapper().dataset.backendPaginated, 'false');
  assert.equal(wrapper().querySelectorAll('tbody tr.resizable-row').length, 100);
  assert.match(wrapper().querySelector('.query-limit-notice').textContent, /first 125 query rows/);
  win.updateTablePage(wrapper(), 2);
  assert.equal(wrapper().querySelectorAll('tbody tr.resizable-row').length, 25);
  assert.equal(wrapper().querySelector('td[data-column="0"] .cell-content').textContent, '101');
  win.handlePageSizeChange(wrapper(), 50);
  assert.equal(wrapper().dataset.currentPage, '3');
  assert.equal(messages.length, 0);
  const cached = win._resultCache.get(name);
  // main.js recreates tabs with legacy defaults; the cached tab's saved view is authoritative.
  win.document.getElementById('data-content').innerHTML = win.createDataTable(cached.data, cached.columns, name,
    { isQueryResult: true, pageSize: 100, currentPage: 1, totalRows: cached.data.length });
  assert.equal(wrapper().dataset.pageSize, '50');
  assert.equal(wrapper().dataset.currentPage, '3');
  assert.match(wrapper().querySelector('.query-limit-notice').textContent, /first 125 query rows/);
  assert.equal(wrapper().querySelector('td[data-column="0"] .cell-content').textContent, '101');
});

test('settings normalize invalid defaults and apply a small finite cap on initial bind', t => {
  const { win, api } = fixture(t);
  api.handleUpdate({ databasePath: '/tmp/example.sqlite', isConnected: true, settings: { defaultPageSize: Infinity, maxTablePageSize: 5 } });
  assert.equal(api.PAGINATION_CONFIG.defaultPageSize, 5);
  assert.equal(win.getCurrentState().pageSize, 5);
});

test('schema metadata is never paginated or truncated by a table row cap', t => {
  const { win, api } = fixture(t);
  api.PAGINATION_CONFIG.maxTablePageSize = 1;
  const holder = win.document.createElement('div');
  holder.innerHTML = win.createDataTable([['id'], ['name'], ['email']], ['name'], '', { isSchemaTable: true, pageSize: 1, page: 2 });
  assert.equal(holder.querySelectorAll('tbody tr.resizable-row').length, 3);
  assert.equal(holder.querySelector('.page-size-select'), null);
  assert.equal(holder.querySelector('.enhanced-table-wrapper').dataset.currentPage, '1');
});

test('a table that is called schema has pages like any other table', t => {
  const { win } = fixture(t);
  const holder = win.document.createElement('div');
  holder.innerHTML = win.createDataTable([[1], [2]], ['id'], 'schema', { pageSize: 2, totalRows: 5 });
  assert.equal(holder.querySelector('.visible-rows').textContent, 'Showing 1-2 of 5 rows');
  assert.ok(holder.querySelector('.page-input'));
});

test('same-second executions get separate result tabs and local restores clamp stale pages', t => {
  const { win, wrapper, api } = fixture(t);
  const RealDate = win.Date;
  win.Date = class extends RealDate { constructor(...args) { super(...(args.length ? args : ['2026-10-24T12:00:00Z'])); } };
  api.displayQueryResults(Array.from({ length: 125 }, (_, index) => [index]), ['id'], 'first');
  const first = win.getCurrentState().selectedTable;
  win.updateTablePage(wrapper(), 2);
  api.displayQueryResults([[10], [20], [30]], ['id'], 'second');
  const second = win.getCurrentState().selectedTable;
  assert.notEqual(second, first);
  assert.equal(wrapper().dataset.currentPage, '1');
  assert.equal(wrapper().querySelectorAll('tbody tr.resizable-row').length, 3);
  win.setTabViewState(second, { page: 900, pageSize: 2 });
  const cached = win._resultCache.get(second);
  win.document.getElementById('data-content').innerHTML = win.createDataTable(cached.data, cached.columns, second,
    { isQueryResult: true, totalRows: 3, allowEditing: false });
  assert.equal(wrapper().dataset.currentPage, '2');
  assert.equal(wrapper().querySelectorAll('tbody tr.resizable-row').length, 1);
});

test('Next preserves dirty edits until the blur save succeeds, without invalidating their snapshot', async t => {
  const { win, wrapper, messages } = fixture(t, { editable: true });
  const table = wrapper();
  const cell = table.querySelector('td[data-column="1"]');
  const snapshot = win.__tableDataStash.get(table.dataset.tableId);
  win.toggleRowSelection(table, 0);
  win.startCellEditing(cell);
  await new Promise(resolve => setTimeout(resolve, 20));
  const input = cell.querySelector('.cell-input');
  input.value = 'unsaved\\nvalue';
  input.dispatchEvent(new win.Event('input', { bubbles: true }));
  input.blur();
  table.querySelector('.pagination-btn[data-action="next"]').click();
  assert.equal(table.dataset.currentPage, '1');
  assert.equal(snapshot.identitiesInvalid, undefined);
  assert.equal(win.getSelectionStore(table).size, 1);
  assert.equal(win.getCurrentState().currentPage, 1);
  assert.equal(win.getTabViewState('items').page, 1);
  assert.equal(messages.length, 0);
  await new Promise(resolve => setTimeout(resolve, 180));
  assert.equal(messages.length, 1);
  assert.equal(messages[0].type, 'updateCellData');
  assert.equal(messages[0].newValue, 'unsaved\nvalue');
  table.querySelector('.pagination-btn[data-action="next"]').click();
  assert.equal(messages.length, 1, 'navigation also waits for an in-flight save');
  win.handleCellUpdateSuccess({ ...messages[0], rowIdentity: messages[0].rowIdentity });
  table.querySelector('.pagination-btn[data-action="next"]').click();
  assert.equal(messages[1].type, 'getTableData');
  assert.equal(messages[1].page, 2);
});

for (const phase of ['editing', 'saving']) {
  test(`preset and custom page-size changes do not mutate state while a cell is ${phase}`, t => {
    const { win, wrapper, messages } = fixture(t, { editable: true });
    const table = wrapper();
    const cell = table.querySelector('td[data-column="1"]');
    const snapshot = win.__tableDataStash.get(table.dataset.tableId);
    const select = table.querySelector('.page-size-select');
    win.startCellEditing(cell);
    cell.querySelector('.cell-input').value = 'changed';
    if (phase === 'saving') win.saveCellEdit(cell);
    const beforeMessages = messages.length;
    win.handlePageSizeChange(table, 500);
    assert.equal(table.dataset.pageSize, '100');
    select.value = '500';
    select.dispatchEvent(new win.Event('change', { bubbles: true }));
    assert.equal(select.value, '100');
    select.value = 'custom';
    select.dispatchEvent(new win.Event('change', { bubbles: true }));
    assert.equal(select.value, '100');
    assert.equal(table.querySelector('.page-size-custom-input'), null);
    assert.equal(win.getCurrentState().pageSize, 100);
    assert.equal(win.getTabViewState('items').pageSize, 100);
    assert.equal(snapshot.identitiesInvalid, undefined);
    assert.equal(messages.length, beforeMessages);
    assert.equal(cell.querySelector('.cell-input').value, 'changed');
    if (phase === 'saving') {
      cell.remove();
      win.updateTablePage(table, 2);
      assert.equal(messages.length, beforeMessages, 'pending save remains guarded after virtualized cell detaches');
    }
  });
}

test('an empty page keeps its wrapper until an authoritative count clamps and refetches it', t => {
  const { win, wrapper, messages, api } = fixture(t, { page: 4, pageSize: 2 });
  const empty = { success: true, tableName: 'items', data: [], columns: ['id'], page: 4, pageSize: 2, totalRows: null, totalRowsKnown: false };
  api.handleTableData(empty);
  assert.ok(wrapper(), 'the count callback must have a matching rendered wrapper');
  assert.ok(wrapper().querySelector('.table-pagination'));
  assert.ok(wrapper().querySelector('[data-action="first"]'), 'a failed count must still allow returning to the first page');
  const count = { tableName: 'items', totalRows: 3, page: 4, pageSize: 2 };
  api.handleTableRowCount(count);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].page, 2);
  assert.equal(wrapper().dataset.paginationPending, 'true');
  api.handleTableRowCount(count);
  assert.equal(messages.length, 1, 'a repeated count cannot refetch the stale page');
  api.handleTableData({ ...empty, data: [[3]], page: 2, totalRows: 3, totalRowsKnown: true });
  api.handleTableRowCount(count);
  assert.equal(messages.length, 1, 'the old page count cannot affect the replacement');
  assert.equal(wrapper().dataset.currentPage, '2');
  assert.match(wrapper().querySelector('.visible-rows').textContent, /Showing 3-3 of 3 rows/);
});

test('known empty pages clamp immediately and a fully emptied table settles on page one', t => {
  const { wrapper, messages, api } = fixture(t, { page: 4, pageSize: 2 });
  const empty = { success: true, tableName: 'items', data: [], columns: ['id'], page: 4, pageSize: 2, totalRows: 3, totalRowsKnown: true };
  api.handleTableData(empty);
  assert.equal(messages[0]?.page, 2);
  api.handleTableData({ ...empty, page: 2, totalRows: 0 });
  assert.equal(messages[1]?.page, 1);
  api.handleTableData({ ...empty, page: 1, totalRows: 0 });
  api.handleTableRowCount({ tableName: 'items', totalRows: 0, page: 1, pageSize: 2 });
  assert.equal(messages.length, 2, 'page one with zero rows cannot loop');
  assert.equal(wrapper().dataset.currentPage, '1');
  assert.match(wrapper().querySelector('.visible-rows').textContent, /Showing 0 of 0 rows/);
  assert.equal(wrapper().querySelector('.select-all-checkbox').disabled, true);
});

test('an empty page can return to the first page when its count never arrives', t => {
  const { wrapper, messages, api } = fixture(t, { page: 4, pageSize: 2 });
  api.handleTableData({ success: true, tableName: 'items', data: [], columns: ['id'], page: 4, pageSize: 2, totalRows: null, totalRowsKnown: false });
  wrapper().querySelector('[data-action="first"]').click();
  assert.equal(messages.length, 1);
  assert.equal(messages[0].page, 1);
});

const pause = () => new Promise(resolve => setTimeout(resolve, 20));
/** Wait for something that takes longer on a busy computer. If it never happens, the test goes on and fails. */
const until = async ready => { for (let i = 0; i < 100 && !ready(); i++) await pause(); };
const automaticData = (overrides = {}) => ({ success: true, tableName: 'items', data: [[1, 'server'], [2, 'other']], columns: ['id', 'name'], page: 1, pageSize: 100, totalRows: 2, totalRowsKnown: true, editable: true, preserveEditing: true, rowIdentities: [1, 2].map(value => ({ kind: 'primaryKey', parts: [{ column: 'id', value }] })), ...overrides });

test('automatic refresh preserves a dirty editor and its count, then cancel fetches one fresh snapshot', async t => {
  const { win, wrapper, messages, api } = fixture(t, { editable: true });
  const original = wrapper(), cell = original.querySelector('td[data-column="1"]');
  win.startCellEditing(cell);cell.querySelector('.cell-input').value = 'unsaved';
  api.handleTableData(automaticData({ page: 3, pageSize: 1 }));
  assert.equal(wrapper(), original);
  assert.equal(cell.querySelector('.cell-input').value, 'unsaved');
  assert.equal(win.getCurrentState().currentPage, 1);
  assert.equal(win.getCurrentState().pageSize, 100);
  api.handleTableRowCount({ tableName: 'items', page: 1, pageSize: 100, totalRows: 1 });
  assert.equal(original.dataset.totalRows, '10000');
  win.cancelCellEdit(cell);win.cancelCellEdit(cell);await pause();
  assert.equal(messages.length, 1);
  assert.equal(messages[0].type, 'getTableData');
  api.handleTableData(automaticData({ preserveEditing: false, data: [[1, 'fresh']] }));
  assert.notEqual(wrapper(), original);
  assert.equal(wrapper().querySelector('td[data-column="1"] .cell-content').textContent, 'fresh');
});

test('no-op save releases a deferred automatic refresh, but moving to another editor keeps it deferred', async t => {
  const { win, wrapper, messages, api } = fixture(t, { editable: true });
  const cells = wrapper().querySelectorAll('td[data-column="1"]');
  win.startCellEditing(cells[0]);api.handleTableData(automaticData());
  win.startCellEditing(cells[1]);await pause();
  assert.equal(messages.length, 0);
  assert.equal(cells[1].classList.contains('editing'), true);
  win.saveCellEdit(cells[1]);await pause();
  assert.equal(messages.length, 1);
  assert.equal(messages[0].type, 'getTableData');
});

test('a queued save defers the automatic refresh and uses the existing success reload without duplicating it', async t => {
  const { win, wrapper, messages, api } = fixture(t, { editable: true });
  const original = wrapper(), cell = original.querySelector('td[data-column="1"]');
  win.startCellEditing(cell);cell.querySelector('.cell-input').value = 'saved';win.saveCellEdit(cell);
  api.handleTableData(automaticData());
  assert.equal(wrapper(), original);
  win.handleCellUpdateSuccess({ ...messages[0], newValue: 'saved' });await pause();
  assert.equal(messages.length, 1, 'the provider already reloads after cell success');
  api.handleTableData(automaticData({ preserveEditing: false, data: [[1, 'saved']] }));
  assert.notEqual(wrapper(), original);
  assert.equal(wrapper().querySelector('td[data-column="1"] .cell-content').textContent, 'saved');
});

test('failed save preserves deferred refresh through retry and protects a newly opened editor from the save reload', async t => {
  const { win, wrapper, messages, api } = fixture(t, { editable: true });
  const original = wrapper(), cells = original.querySelectorAll('td[data-column="1"]');
  win.startCellEditing(cells[0]);cells[0].querySelector('.cell-input').value = 'saved';win.saveCellEdit(cells[0]);
  api.handleTableData(automaticData());
  win.handleCellUpdateError({ ...messages[0], message: 'retry' });await pause();
  assert.equal(cells[0].classList.contains('editing'), true);assert.equal(messages.length, 1);
  win.saveCellEdit(cells[0]);assert.equal(messages.length, 2);
  win.handleCellUpdateSuccess({ ...messages[1], newValue: 'saved' });
  win.startCellEditing(cells[1]);cells[1].querySelector('.cell-input').value = 'next edit';
  api.handleTableData(automaticData({ preserveEditing: false, data: [[1, 'saved'], [2, 'new server']] }));
  assert.equal(wrapper(), original);assert.equal(cells[1].querySelector('.cell-input').value, 'next edit');
  win.cancelCellEdit(cells[1]);await pause();
  assert.equal(messages.length, 3);assert.equal(messages[2].type, 'getTableData');
});

test('a detached saving cell still defers automatic data until its pending request settles', async t => {
  const { win, wrapper, messages, api } = fixture(t, { editable: true });
  const original = wrapper(), cell = original.querySelector('td[data-column="1"]');
  win.startCellEditing(cell);cell.querySelector('.cell-input').value = 'saved';win.saveCellEdit(cell);
  cell.remove();
  api.handleTableData(automaticData());
  assert.equal(wrapper(), original, 'pending-save metadata must protect a cell outside the rendered viewport');
  win.handleCellUpdateError({ ...messages[0], message: 'failed' });await pause();
  assert.equal(messages.length, 2, 'with no connected editor left to retry, fetch a fresh snapshot');
  assert.equal(messages[1].type, 'getTableData');
});

test('an automatic refresh waits until the table is no longer being scrolled', async t => {
  const { win, wrapper, messages, api } = fixture(t);
  const original = wrapper();
  const scroller = original.querySelector('.table-scroll-container');
  await until(() => !scroller.hasAttribute('data-viewstate-restoring-scroll')); // the table goes to its last position first
  scroller.dispatchEvent(new win.Event('scroll'));
  api.handleTableData(automaticData());
  assert.equal(wrapper(), original);
  await until(() => messages.length);
  assert.equal(original.dataset.scrolling, undefined, 'not before the scrolling is over');
  assert.deepEqual(messages.map(({ type, page, pageSize }) => [type, page, pageSize]), [['getTableData', 1, 100]]);
});

test('rows that are read again do not show the top of a scrolled table first', t => {
  const { win, wrapper, api } = fixture(t);
  win.setTabViewState('items', { scrollTop: 500, scrollLeft: 40 });
  api.handleTableData(automaticData());
  const { scrollTop, scrollLeft } = wrapper().querySelector('.table-scroll-container');
  assert.deepEqual([scrollTop, scrollLeft], [500, 40]);
});

test('leaving the page number box loads a page only if the number has changed', async t => {
  const { win, wrapper, messages, api } = fixture(t);
  const box = wrapper().querySelector('.page-input');
  const leave = async () => { win.document.getElementById('outside').focus(); await pause(); };
  box.focus();
  await leave();
  assert.deepEqual(messages, [], 'new rows would undo the click that has left the box');

  box.focus();
  api.handleTableData(automaticData());
  await leave();
  assert.deepEqual(messages.map(({ type, page }) => [type, page]), [['getTableData', 1]], 'rows that waited for the box are read again');

  box.focus();
  box.value = '7';
  await leave();
  assert.deepEqual([messages.length, messages[1].type, messages[1].page], [2, 'getTableData', 7]);
});

for (const [name, find] of [['page number', ({ wrapper }) => wrapper().querySelector('.page-input')], ['custom page size', ({ custom }) => custom()]]) {
  test(`a ${name} can be typed while an automatic refresh waits for it`, async t => {
    const page = fixture(t);
    const { win, wrapper, messages, key, api } = page;
    const input = find(page);
    input.focus();
    input.value = '7';
    api.handleTableData(automaticData());
    assert.equal(win.document.activeElement, input);
    key(input, 'Enter');
    assert.deepEqual(messages.map(({ page, pageSize }) => [page, pageSize]), [name === 'page number' ? [7, 100] : [1, 7]]);
    api.handleTableData(automaticData({ ...messages[0], data: [[1, 'fresh']], totalRows: 1000, preserveEditing: false }));
    assert.equal(wrapper().querySelector('td[data-column="1"] .cell-content').textContent, 'fresh', 'the rows that were asked for do not wait');
  });

  test(`rows that waited for the ${name} are read again when nothing was typed in it`, async t => {
    const page = fixture(t);
    const { win, messages, api } = page;
    const input = find(page);
    input.focus();
    input.value = '';
    api.handleTableData(automaticData());
    win.document.getElementById('outside').focus();
    await pause();
    assert.deepEqual(messages.map(({ type, page, pageSize }) => [type, page, pageSize]), [['getTableData', 1, 100]]);
  });
}

test('table deletion capability is separate from editability and only omitted capability defaults to editable', t => {
  const { wrapper, api } = fixture(t, { editable: true });
  for (const [deletable, expected] of [[false, false], [null, false], [true, true], [undefined, true]]) {
    api.handleTableData(automaticData({ deletable, deleteError: 'Cannot delete virtual table rows.', preserveEditing: false }));
    assert.equal(wrapper().dataset.editable, 'true');
    assert.equal(wrapper().dataset.deletable, String(expected));
    assert.equal(!!wrapper().querySelector('[data-action="delete-selected"]'), expected);
    assert.ok(wrapper().querySelector('.data-cell[data-editable="true"]'));
  }
});
