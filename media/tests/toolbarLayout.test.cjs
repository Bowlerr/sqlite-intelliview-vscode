const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
const source = ['utils.js', 'table.js', 'events.js'].map(read).join('\n');
const css = ['css/30-components/form-inputs.css', 'css/30-components/tables.css'].map(read).join('\n');

// The bar sits above the table. If it changes height between the two clicks of a double-click,
// the table moves and another row opens for editing. JSDOM has no layout, so these tests check
// the rule that keeps the height fixed: only visibility may change in the bar, never a style
// that affects layout. JSDOM also ignores width queries, so each layout's block is switched on.
const layouts = { 'one line': '@media (min-width: 961px)', 'two rows': '@media (max-width: 960px)' };

function fixture(t, layout = 'one line') {
  assert.ok(css.includes(layouts[layout]), `tables.css still has ${layouts[layout]}`);
  const dom = new JSDOM('<!doctype html><head></head><body><div id="data-panel"></div></body>', {
    runScripts: 'outside-only', pretendToBeVisual: true,
  });
  t.after(() => dom.window.close());
  const win = dom.window;
  const errors = [];
  win.addEventListener('error', event => { errors.push(event.message); event.preventDefault(); });
  win.TextEncoder = TextEncoder;
  win.vscode = { postMessage() {} };
  win.getCurrentState = () => ({ selectedTable: 'books' });
  win.eval(source);
  const style = win.document.createElement('style');
  style.textContent = css.replaceAll(layouts[layout], '@media screen');
  win.document.head.append(style);
  const rows = Array.from({ length: 8 }, (_, index) => [index + 1, `Book ${index + 1}`]);
  win.document.getElementById('data-panel').innerHTML = win.createDataTable(rows, ['id', 'title'], 'books', {
    pageSize: 100, totalRows: rows.length, backendPaginated: true, allowEditing: true, virtualize: false,
    rowIdentities: rows.map(([id]) => ({ kind: 'primaryKey', parts: [{ column: 'id', value: id }] })),
  });
  const wrapper = win.document.querySelector('.enhanced-table-wrapper');
  win.initializeTableEvents(wrapper);
  const find = selector => wrapper.querySelector(selector);
  return {
    win, wrapper, errors, find,
    cell: row => find(`tr[data-row-index="${row - 1}"] td[data-column-name="title"]`),
    visible: selector => win.getComputedStyle(find(selector)).visibility === 'visible',
    // Everything about the bar that can affect its size.
    layoutOf: (...parts) => parts.flatMap(part => [find(part), ...find(part).querySelectorAll('*')]).map(element => {
      const styles = win.getComputedStyle(element);
      return [element.classList[0] || element.tagName, element.children.length ? '' : element.textContent,
        ...Array.from(styles).filter(name => name !== 'visibility').map(name => `${name}: ${styles.getPropertyValue(name)}`)].join('; ');
    }),
  };
}

for (const layout of Object.keys(layouts)) {
  test(`selecting a row swaps the counts for the row buttons without resizing the bar (${layout})`, t => {
    const { cell, visible, layoutOf } = fixture(t, layout);
    const before = layoutOf('.table-controls');
    assert.equal(visible('.table-pagination-info'), true);
    assert.equal(visible('[data-action="export-selected"]'), false);
    assert.equal(visible('[data-action="delete-selected"]'), false);
    cell(5).click();
    assert.equal(visible('.table-pagination-info'), false);
    assert.equal(visible('[data-action="export-selected"]'), true);
    assert.equal(visible('[data-action="delete-selected"]'), true);
    assert.deepEqual(layoutOf('.table-controls'), before);
    cell(5).click();
    assert.equal(visible('.table-pagination-info'), true);
    assert.equal(visible('[data-action="delete-selected"]'), false);
    assert.deepEqual(layoutOf('.table-controls'), before);
  });

  test(`focusing the search box leaves the other controls their room (${layout})`, async t => {
    const { find, visible, layoutOf } = fixture(t, layout);
    const others = ['.table-shared-slot', '.table-actions'];
    const before = layoutOf(...others);
    find('.search-input').focus();
    assert.equal(find('.table-controls').classList.contains('search-is-focused'), true);
    assert.deepEqual(layoutOf(...others), before);
    // On one line the search box covers them; in two rows it has a row of its own.
    assert.equal(visible('[data-action="export"]'), layout === 'two rows');
    find('.search-input').blur();
    await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(visible('[data-action="export"]'), true);
    assert.deepEqual(layoutOf(...others), before);
  });
}

test('the custom page size box takes the menu\'s place without resizing the bar', t => {
  const { win, wrapper, find } = fixture(t);
  const select = find('.page-size-select');
  select.getBoundingClientRect = () => ({ width: 83.5 });
  win.showCustomPageSizeInput(wrapper, select);
  const input = win.getComputedStyle(find('.page-size-custom-input'));
  assert.equal(input.width, '83.5px');
  assert.equal(input.marginTop, '0px');
  assert.equal(input.marginBottom, '0px');
  assert.equal(input.height, win.getComputedStyle(select).height);
  assert.equal(win.getComputedStyle(find('.page-size-help')).position, 'absolute');
});

test('the footer keeps room for the selection count while it is empty', t => {
  const { win, find, cell } = fixture(t);
  const room = () => win.getComputedStyle(find('.selected-info')).minWidth;
  assert.equal(find('.selected-info').textContent, '');
  assert.match(room(), /^[1-9]\d*ch$/);
  const empty = room();
  cell(5).click();
  assert.equal(find('.selected-info').textContent, '1 selected');
  assert.equal(room(), empty);
});

test('double-clicking a cell opens that cell for editing without a page error', async t => {
  const { win, wrapper, errors, cell } = fixture(t);
  const target = cell(5);
  target.click();
  target.click();
  target.dispatchEvent(new win.MouseEvent('dblclick', { bubbles: true }));
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.deepEqual(errors, []);
  assert.deepEqual(Array.from(wrapper.querySelectorAll('.data-cell.editing')), [target]);
  assert.equal(win.document.activeElement, target.querySelector('.cell-input'));
});

test('the cancel button of an open cell ends before the strip that resizes the column', t => {
  const { win, cell } = fixture(t);
  win.startCellEditing(cell(5));
  // The strip lies over the right edge of the cell. A press on it takes the focus from the cell, which saves the text.
  // Chromium also counts presses up to a pixel before the strip as presses on it.
  const strip = Array.from(win.document.styleSheets[0].cssRules).find(rule => rule.selectorText === '.data-table td::after').style.width;
  const room = win.getComputedStyle(cell(5).querySelector('.cell-editing-controls')).paddingRight;
  assert.ok(parseInt(room, 10) > parseInt(strip, 10), `${room} of room for a strip of ${strip}`);
});

// JSDOM has no layout. These tests check the rules that the layout depends on.
test('a row keeps its height while one of its cells is open, so that the rows below it do not move', t => {
  const { win, cell, visible, layoutOf } = fixture(t);
  const text = 'tr[data-row-index="4"] td[data-column-name="title"] .cell-content';
  const style = element => win.getComputedStyle(element);
  const before = [layoutOf(text), style(cell(5)).padding];
  win.startCellEditing(cell(5));
  assert.equal(visible(text), false);
  assert.deepEqual([layoutOf(text), style(cell(5)).padding], before);
  assert.equal(style(cell(5).querySelector('.cell-editing-controls')).position, 'absolute');

  // JSDOM doesn't know that padding-block sets a padding. Of a border between two cells, each has half in it.
  const edge = (selector, padding, border) => {
    const { style } = Array.from(win.document.styleSheets[0].cssRules).find(rule => rule.selectorText?.replace(/\s+/g, ' ') === selector);
    return parseFloat(style.getPropertyValue(padding)) + parseFloat(style.getPropertyValue(border)) / 2;
  };
  const closed = edge('.data-table th, .data-table td', 'padding', 'border-bottom'), open = edge('.data-table .data-cell.editing', 'padding-block', 'border');
  assert.ok(open === closed, `${open}px around the text of an open cell, ${closed}px around that of a closed one`);
});

test('the editor of a cell stays inside the cell after its column was pinned and unpinned', t => {
  const { win, find, cell } = fixture(t);
  // The editor is as wide as the nearest element around it that has a position. JSDOM does not weigh rules against each other.
  const positions = () => new Set(Array.from(win.document.styleSheets[0].cssRules)
    .filter(rule => rule.style?.position && !rule.selectorText.includes('::') && cell(5).matches(rule.selectorText)).map(rule => rule.style.position));
  win.toggleColumnPin(find('table'), 1);
  assert.deepEqual(positions(), new Set(['relative', 'sticky']));
  win.toggleColumnPin(find('table'), 1);
  assert.deepEqual(positions(), new Set(['relative']));
});

test('changing the text of a cell that was scrolled away shows the cell, and not under the header or the pinned columns', t => {
  const { win, wrapper, find, cell } = fixture(t);
  Object.defineProperty(find('th[data-column="0"]'), 'offsetWidth', { value: 150 });
  win.toggleColumnPin(find('table'), 0);
  assert.equal(wrapper.style.getPropertyValue('--pinned-columns-width'), '150px');

  const input = cell(5).querySelector('.cell-input');
  win.startCellEditing(cell(5));
  const shown = [];
  win.Element.prototype.scrollIntoView = function () { shown.push(this); };
  input.dispatchEvent(new win.InputEvent('beforeinput', { bubbles: true }));
  for (const type of ['paste', 'cut']) {
    input.select();
    const event = new win.Event(type, { bubbles: true, cancelable: true });
    event.clipboardData = { getData: () => 'pasted', setData() {} };
    input.dispatchEvent(event);
  }
  assert.equal(input.value, '');
  assert.deepEqual(shown, [cell(5), cell(5), cell(5)]);
});

// A browser keeps this much free at the edges of the table when it brings something into view.
const LEFT = 'var(--pinned-columns-width)';
for (const [what, { pinned, column, left }] of Object.entries({
  'after a pinned column': { pinned: 0, column: 1, left: [LEFT] },
  // Such a cell does not move sideways with the table. The browser would scroll on and on, with every letter typed.
  'of a pinned column itself': { pinned: 1, column: 1, left: [] },
  'of a pinned column beside another one': { pinned: [0, 1], column: 1, left: [] },
  'before a pinned column, which can never cover it': { pinned: 1, column: 0, left: [] },
})) {
  test(`the table makes room for the header, and at the left only for what covers a cell ${what}`, t => {
    const { win, find } = fixture(t);
    [pinned].flat().forEach(number => win.toggleColumnPin(find('table'), number));
    const cell = find(`tr[data-row-index="4"] td[data-column="${column}"]`);
    const roomFor = (element, property) => ['top', 'left'].map(side => Array.from(win.document.styleSheets[0].cssRules)
      .filter(rule => rule.style?.getPropertyValue(`${property}-${side}`) && element.matches(rule.selectorText))
      .map(rule => rule.style.getPropertyValue(`${property}-${side}`)));
    const room = () => [roomFor(find('.table-scroll-container'), 'scroll-padding'), roomFor(cell, 'scroll-margin')];
    assert.deepEqual(room(), [[[], []], [[], []]]);
    // If the table made room while the focus is in the header, the browser would scroll it on every step from
    // header to header. The page can bring an open cell into view at that time, so then the cell itself has it.
    win.startCellEditing(cell);
    assert.deepEqual(room(), [[[], []], [['64px'], left]]);
    for (const part of ['.cell-save-btn', '.cell-input']) {
      cell.querySelector(part).focus();
      assert.deepEqual(room(), [[['64px'], left], [[], []]], part);
    }
  });
}

test('the strip that resizes a row lies above the cells of a column that was pinned and unpinned', t => {
  const { win, find, cell } = fixture(t);
  const rules = Array.from(win.document.styleSheets[0].cssRules).filter(rule => rule.style?.getPropertyValue('z-index'));
  const layer = rule => Number(rule.style.getPropertyValue('z-index'));
  const strip = layer(rules.find(rule => rule.selectorText === '.data-table tr::after'));
  const above = () => rules.filter(rule => !rule.selectorText.includes('::') && cell(5).matches(rule.selectorText)).map(layer).filter(z => z >= strip);
  win.toggleColumnPin(find('table'), 1);
  assert.equal(above().length, 1, 'a pinned cell has to cover the others');
  win.toggleColumnPin(find('table'), 1);
  assert.deepEqual(above(), []);
});

test('a long table does not scroll by itself when its rows are drawn again', t => {
  const { win, find } = fixture(t);
  assert.equal(win.getComputedStyle(find('.table-scroll-container')).getPropertyValue('overflow-anchor'), 'none');
});
