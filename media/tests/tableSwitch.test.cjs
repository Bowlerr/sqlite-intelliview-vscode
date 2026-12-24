const assert = require('node:assert/strict');
const { test } = require('node:test');
const { openDatabase, settled } = require('./openDatabase.cjs');

const MISSING = 'no such table: main.gone';
const wait = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
/** Longer than the page waits before it says that a table is loading. */
const aWhile = () => wait(350);

/** Rename a query result as a user does: right-click on its tab, Rename, and a new name. */
async function rename(win, result, name, finish) {
  const tab = () => Array.from(win.document.querySelectorAll('.table-tab')).find(element => element.dataset.tableKey === result);
  tab().querySelector('.tab-label').dispatchEvent(new win.MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
  win.document.querySelector('[data-action="rename-tab"]').click();
  await settled();
  const input = tab().querySelector('.tab-rename-input');
  if (name) {
    input.value = name;
    input.dispatchEvent(new win.Event('input', { bubbles: true }));
  }
  if (finish === '✓') tab().querySelector('.tick-tab-btn').click();
  else input.dispatchEvent(new win.KeyboardEvent('keydown', { key: finish, bubbles: true }));
  await settled();
  assert.equal(win.document.querySelector('.tab-rename-input'), null, `${finish} closes the box`);
  return tab().querySelector('.tab-label').textContent.replace('🧮', '').trim();
}

test('renaming a query result leaves the open table and its rows alone', async t => {
  const { win, openFromSidebar, runQuery, activeTab, rowsShown } = await openDatabase(t, { books: { rows: 3 } });
  const result = runQuery();
  const inSidebar = selector => win.document.querySelector(`#tables-list ${selector}`).textContent;

  // Its own tab stays open too.
  assert.equal(await rename(win, result, 'Totals', 'Enter'), 'Totals');
  assert.equal(activeTab(), result);
  assert.equal(rowsShown(), result);

  openFromSidebar('books');
  for (const [name, finish] of [['Sums', 'Enter'], ['Counts', '✓']]) {
    assert.equal(await rename(win, result, name, finish), name);
    assert.equal(activeTab(), 'books');
    assert.equal(rowsShown(), 'books');
    assert.match(inSidebar('.selected'), /books/);
    assert.match(inSidebar('.result-tab-item'), new RegExp(name));
  }
  assert.equal(await rename(win, result, 'Not this', 'Escape'), 'Counts');
  assert.equal(await rename(win, result, undefined, 'Enter'), 'Counts', 'the name may stay as it is');
});

test('rows that are about to be replaced cannot cancel the table that is being opened', async t => {
  const { win, panel, send, sent, extension, press, openFromSidebar, rowsShown, firstRow } =
    await openDatabase(t, { books: { rows: 35 }, log: { rows: 35 } });
  // What makes the page read the rows of books again.
  const causes = {
    'Next': () => press('next'),
    'a change to the file': () => win.handleTableDataDelta({ tableName: 'books', updates: [{}] }),
    'the end of a deletion': () => send({ type: 'deleteRowsSuccess', tableName: 'books', changes: 1, totalRows: 34,
      requestId: sent.findLast(({ type }) => type === 'deleteRows').requestId }),
  };
  for (const [what, happens] of Object.entries(causes)) {
    extension.waits = false;
    openFromSidebar('books');
    panel.querySelector('.row-select-checkbox').click();
    panel.querySelector('[data-action="delete-selected"]').click();
    win.document.querySelector('.confirm-dialog-btn-confirm').click();
    extension.waits = true;
    openFromSidebar('log');
    assert.equal(rowsShown(), 'books', 'the rows of books are still there');
    happens();
    extension.answer();
    assert.equal(rowsShown(), 'log', `${what} does not cancel the table being opened`);
    assert.equal(firstRow(), '1');
  }
});

test('a table that takes long to open says so instead of showing the rows of another one', async t => {
  const { panel, extension, runQuery, openFromSidebar, openTab, rowsShown, message } =
    await openDatabase(t, { books: { rows: 3 }, log: { rows: 35 }, notes: { rows: 3 } });
  const result = runQuery();
  openFromSidebar('books');
  const books = panel.querySelector('.enhanced-table-wrapper');
  await aWhile();
  assert.equal(panel.querySelector('.enhanced-table-wrapper'), books, 'nothing more happens to a table that opened at once');

  extension.waits = true;
  openFromSidebar('notes');
  openFromSidebar('log');
  await wait(50);
  assert.equal(rowsShown(), 'books', 'no flicker for tables that open quickly');
  await aWhile();
  assert.equal(message(), 'Loading "log"…');
  assert.equal(panel.querySelector('table, button, input, select, [data-action]'), null);
  extension.answer();
  assert.equal(rowsShown(), 'log');
  assert.equal(message(), undefined);

  // A query result is there at once, even if a table was still loading.
  openFromSidebar('books');
  openTab(result);
  await aWhile();
  assert.equal(rowsShown(), result);
});

test('the Schema tab never shows the columns of another table', async t => {
  const { win, send, openPanel, openFromSidebar } =
    await openDatabase(t, { books: { rows: 3 }, broken: { error: MISSING } });
  const schema = win.document.getElementById('schema-content');
  openPanel('schema');
  assert.match(schema.textContent, /books_id/);
  openFromSidebar('broken');
  assert.equal(schema.querySelector('.empty-state-title').textContent, 'Couldn\'t load "broken"');
  assert.equal(schema.querySelector('.empty-state-description').textContent, MISSING);
  assert.doesNotMatch(schema.textContent, /books/);
  openFromSidebar('books');
  assert.match(schema.textContent, /books_id/);
  assert.equal(schema.querySelector('.empty-state'), null);

  // An answer can also arrive when another table is open already.
  send({ type: 'error', message: `Failed to load table schema: Error: ${MISSING}`, failedSchema: 'broken', reason: MISSING });
  assert.match(schema.textContent, /books_id/);
  openFromSidebar('broken');
  send({ type: 'tableSchema', success: true, tableName: 'books', columns: ['cid', 'name'], data: [[0, 'books_id']], foreignKeys: [] });
  assert.equal(schema.querySelector('.empty-state-title').textContent, 'Couldn\'t load "broken"');
});
