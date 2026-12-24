const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const { inspect } = require('node:util');
const { JSDOM } = require('jsdom');

const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
const source = ['d3.min.js', 'state.js', 'dom.js', 'notifications.js', 'utils.js', 'table.js', 'context-menu.js',
  'diagram.js', 'enhanced-diagram.js', 'events.js', 'table-tabs.js', 'main.js'].map(read).join('\n');
const css = read('css/30-components/diagram.css');
// The page as the extension builds it, without its script tags. The page's policy blocks onclick
// attributes, and JSDOM ignores them here too, so a button works only if it has a listener.
const body = read('../src/databaseEditorProvider.ts').match(/<body>[^]*<\/body>/)[0].replace(/<script[^>]*><\/script>/g, '');

const id = { name: 'id', type: 'INTEGER', primaryKey: true };
const diagram = {
  type: 'erDiagram', success: true,
  tables: [{ name: 'authors', columns: [id] }, { name: 'books', columns: [id, { name: 'author_id', type: 'INTEGER' }] }],
  relationships: [{ table: 'books', foreignKeys: [{ column: 'author_id', referencedTable: 'authors', referencedColumn: 'id' }] }],
};
const actions = ['Refresh', 'Zoom In', 'Zoom Out', 'Reset', 'Fit', 'Export PNG'];

/**
 * Open the page on a connected database. JSDOM has no layout: `panel` is the size of the drawing's panel, which a test can
 * change later, and `bounds` is the area that its tables cover. As in a browser, nothing on a closed tab has a size.
 */
async function openPage(t, { panel = { width: 1000, height: 700 }, bounds = { x: 100, y: 50, width: 400, height: 200 } } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  const dom = new JSDOM(`<!doctype html><head><style>${css}</style></head>${body}`, {
    url: 'https://page.test/', runScripts: 'outside-only', pretendToBeVisual: true,
  });
  t.after(() => dom.window.close());
  const win = dom.window, requests = [], errors = [];
  win.addEventListener('error', event => { errors.push(event.message); event.preventDefault(); });
  // The page watches its body for changes. Closing the window sets that off when the document is already gone.
  win.MutationObserver = class { observe() {} };
  // As in a browser, the page has the focus also when nothing on it has.
  win.document.hasFocus = () => true;
  win.debug = { debug() {}, info() {}, warn() {}, error() {} };
  win.performance.now = () => Date.now();
  win.TextEncoder = TextEncoder;
  const hidden = element => !element.isConnected || element.closest('.tab-panel:not(.active)') !== null;
  const sizeOf = element => hidden(element) ? { width: 0, height: 0 } : panel;
  win.SVGElement.prototype.getBBox = function () {
    if (hidden(this)) return { x: 0, y: 0, width: 0, height: 0 };
    return this.matches('.link-label') ? { x: this.getAttribute('x') - 20, y: this.getAttribute('y') - 10, width: 40, height: 12 } : bounds;
  };
  for (const [property, side] of [['clientWidth', 'width'], ['clientHeight', 'height']]) {
    Object.defineProperty(win.HTMLElement.prototype, property, { get() { return sizeOf(this)[side]; } });
  }
  win.HTMLElement.prototype.getBoundingClientRect = function () { return { x: 0, y: 0, left: 0, top: 0, ...sizeOf(this) }; };
  // A browser compares the sizes once a frame and reports the ones that changed.
  const observers = new Set();
  win.ResizeObserver = class {
    constructor(report) { this.report = report; }
    observe(element) { Object.assign(this, { element, known: '0 x 0' }); observers.add(this); }
    disconnect() { observers.delete(this); }
    compare() {
      const { width, height } = sizeOf(this.element), size = `${width} x ${height}`;
      if (size !== this.known) { this.known = size; this.report(); }
    }
  };
  win.acquireVsCodeApi = () => ({ getState() {}, setState() {}, postMessage: message => requests.push(message) });
  win.eval(source);
  await settled();

  const find = selector => win.document.querySelector(selector);
  const send = message => win.handleExtensionMessage({ data: message });
  const pass = ms => {
    for (let step = 0; step < ms; step += 20) {
      t.mock.timers.tick(20);
      for (const observer of observers) observer.compare();
    }
  };
  /** How the diagram is moved and zoomed: a point p of the diagram is drawn at x + k * p. */
  const view = () => {
    const transform = find('.main-group').getAttribute('transform') ?? 'translate(0,0) scale(1)';
    const [x, y, k] = transform.match(/^translate\((.+),(.+)\) scale\((.+)\)$/).slice(1).map(Number);
    return { x, y, k };
  };
  /** Where a point of the diagram is in the panel, in pixels. The browser scales the drawing to the panel and centers it. */
  const place = (pointX, pointY) => {
    const [left, top, width, height] = find('#d3-diagram svg').getAttribute('viewBox').split(' ').map(Number);
    const { x, y, k } = view(), pixels = Math.min(panel.width / width, panel.height / height);
    return { x: panel.width / 2 + pixels * (x + k * pointX - left - width / 2), y: panel.height / 2 + pixels * (y + k * pointY - top - height / 2) };
  };
  send({ type: 'databaseInfo', success: true, tables: diagram.tables });
  return {
    win, errors, find, send, pass, view, place, observers,
    openTab: name => find(`.tab[data-tab="${name}"]`).click(),
    asked: () => requests.filter(({ type }) => type === 'generateERDiagram').length,
    keys: () => requests.filter(({ type }) => type === 'generateERDiagram').map(({ key }) => key),
    button: name => Array.from(win.document.querySelectorAll('.diagram-control-btn')).find(button => button.textContent === name),
    /** The labels of the diagram's buttons that are not hidden, in order. */
    shown: () => Array.from(win.document.querySelectorAll('.diagram-control-btn')).filter(button => {
      for (let element = button; element; element = element.parentElement) {
        const { display, visibility } = win.getComputedStyle(element);
        if (display === 'none' || visibility === 'hidden') return false;
      }
      return true;
    }).map(button => button.textContent),
    /** The tables are centered and leave an eighth of the panel free on the sides that are nearest. */
    isFitted(what) {
      const start = place(bounds.x, bounds.y), end = place(bounds.x + bounds.width, bounds.y + bounds.height);
      near(start.x, panel.width - end.x, `${what}, left and right`);
      near(start.y, panel.height - end.y, `${what}, above and below`);
      near(Math.min(start.x / panel.width, start.y / panel.height), 1 / 8, `${what}, room around the tables`);
    },
  };
}

/** Open the page with a diagram on its tab, before the automatic fit after three seconds. */
async function openDiagram(t, { data = diagram, ...options } = {}) {
  const page = await openPage(t, options);
  page.openTab('diagram');
  page.find('#generate-diagram').click();
  page.send(data);
  page.pass(200);
  return page;
}

const near = (actual, expected, what) => assert.ok(Math.abs(actual - expected) < 0.001, `${what}: ${actual} instead of ${expected}`);
/** Wait for what the page does as soon as it can. */
const settled = () => new Promise(setImmediate);
/** Press Export PNG and wait for the picture. The page first shows a frame with the press. */
async function exportPicture({ button, pass }) {
  button('Export PNG').click();
  pass(60);
  await settled();
}

test('the buttons show with a diagram, and only on its tab', async t => {
  const { win, find, send, pass, openTab, shown, button } = await openPage(t);
  openTab('diagram');
  assert.deepEqual(shown(), [], 'before a diagram exists');
  find('#generate-diagram').click();
  assert.deepEqual(shown(), [], 'while it is being made');
  send(diagram);
  pass(200);
  assert.deepEqual(shown(), actions);
  assert.equal(win.getComputedStyle(button('Fit')).cursor, 'pointer', 'the style sheet applies to them');
  for (const tab of ['schema', 'query', 'data']) {
    openTab(tab);
    assert.deepEqual(shown(), [], `on the ${tab} tab`);
  }
  openTab('diagram');
  assert.deepEqual(shown(), actions, 'back on the diagram');
  send({ ...diagram, success: false, error: 'no such table' });
  assert.deepEqual(shown(), [], 'with an error in place of the diagram');
});

test('a diagram that arrives while another tab is open has its buttons when its tab is opened', async t => {
  const { find, send, pass, openTab, shown } = await openPage(t);
  openTab('diagram');
  find('#generate-diagram').click();
  openTab('schema');
  send(diagram);
  pass(200);
  assert.deepEqual(shown(), []);
  openTab('diagram');
  assert.deepEqual(shown(), actions);
});

test('the buttons have a bar above the drawing, so they never cover a table', async t => {
  const { win, find, button } = await openDiagram(t);
  const drawing = find('#d3-diagram'), bar = button('Fit').parentElement;
  assert.equal(bar.nextElementSibling, drawing);
  assert.doesNotMatch(win.getComputedStyle(bar).position, /absolute|fixed/);
  assert.equal(win.getComputedStyle(bar).flexWrap, 'wrap', 'in a narrow editor it takes more rows');
  const { display, flexDirection } = win.getComputedStyle(drawing.parentElement);
  assert.deepEqual({ display, flexDirection }, { display: 'flex', flexDirection: 'column' });
  assert.equal(win.getComputedStyle(drawing).flexGrow, '1', 'the drawing gets the rest of the height');
});

test('the tables start and end around the middle of the drawing', async t => {
  const width = 1000, height = 700, { win, find, send, pass, openTab } = await openPage(t, { panel: { width, height } });
  openTab('diagram');
  find('#generate-diagram').click();
  send(diagram);
  for (const [when, wait] of [['at first', 120], ['when they have stopped moving', 12000]]) {
    pass(wait);
    const middles = Array.from(win.document.querySelectorAll('.node'), node => {
      const [x, y] = node.getAttribute('transform').match(/-?[\d.]+/g).map(Number), box = node.querySelector('.node-bg');
      return [x + box.getAttribute('width') / 2, y + box.getAttribute('height') / 2];
    });
    const [left, top] = find('#d3-diagram svg').getAttribute('viewBox').split(' ').map(Number);
    for (const [axis, side, start] of [[0, width, left], [1, height, top]]) {
      const middle = middles.reduce((sum, point) => sum + point[axis], 0) / middles.length;
      assert.ok(Math.abs(middle - start - side / 2) < side / 5, `${when}: ${middle} between ${start} and ${start + side}`);
    }
  }
});

test('Zoom In, Zoom Out, Reset and Fit change the view', async t => {
  const { button, pass, view, isFitted } = await openDiagram(t);
  assert.equal(view().k, 1);
  button('Zoom In').click();
  pass(400);
  near(view().k, 1.5, 'Zoom In');
  button('Zoom Out').click();
  pass(400);
  button('Zoom Out').click();
  pass(400);
  near(view().k, 1 / 1.5, 'Zoom Out twice');
  button('Reset').click();
  pass(600);
  assert.deepEqual(view(), { x: 0, y: 0, k: 1 });
  button('Fit').click();
  pass(1100);
  isFitted('Fit');
});

test('quick presses add up', async t => {
  const { button, pass, view, isFitted } = await openDiagram(t);
  for (let press = 0; press < 3; press++) {
    button('Zoom In').click();
    pass(100);
  }
  pass(400);
  near(view().k, 1.5 ** 3, 'three times Zoom In');
  button('Fit').click();
  pass(400);
  button('Zoom Out').click();
  pass(400);
  button('Zoom In').click();
  pass(400);
  isFitted('Zoom Out during the movement of Fit, then Zoom In');
  for (const name of ['Reset', 'Reset', 'Zoom In']) {
    button(name).click();
    pass(100);
  }
  pass(400);
  near(view().k, 1.5, 'Zoom In after two quick presses of Reset');
});

test('a press goes on from the view that the wheel has left', async t => {
  for (const [when, wait] of [['right after a press', 0], ['during its movement', 100], ['after it', 400]]) {
    await t.test(when, async t => {
      const { win, find, button, pass, view } = await openDiagram(t);
      button('Zoom In').click();
      pass(wait);
      find('#d3-diagram svg').dispatchEvent(new win.WheelEvent('wheel', { deltaY: 100 }));
      const { k } = view();
      pass(400);
      near(view().k, k, 'nothing moves any more');
      button('Zoom In').click();
      pass(400);
      near(view().k, k * 1.5, 'Zoom In');
    });
  }
});

test('Zoom In and Zoom Out stop at the limits', async t => {
  const { button, pass, view } = await openDiagram(t);
  for (const [name, limit] of [['Zoom In', 5], ['Zoom Out', 0.1]]) {
    for (let press = 0; press < 12; press++) button(name).click();
    pass(400);
    near(view().k, limit, name);
  }
});

test('a click before the drawing is ready does no harm', async t => {
  const { errors, find, send, pass, openTab, button, view } = await openPage(t);
  openTab('diagram');
  find('#generate-diagram').click();
  send(diagram);
  for (const action of actions) button(action).click();
  pass(200);
  assert.deepEqual(errors, []);
  assert.equal(view().k, 1);
});

const panels = { narrow: { width: 400, height: 700 }, low: { width: 1000, height: 300 }, small: { width: 300, height: 200 }, large: { width: 1600, height: 1000 } };

test('Fit centers the diagram in a panel of any shape', async t => {
  for (const [shape, panel] of Object.entries(panels)) {
    await t.test(shape, async t => {
      const { button, pass, isFitted } = await openDiagram(t, { panel });
      button('Fit').click();
      pass(1100);
      isFitted('Fit');
    });
  }
});

test('a fitted diagram stays fitted when its size changes', async t => {
  for (const [shape, from] of Object.entries(panels)) {
    await t.test(`from ${shape}`, async t => {
      const panel = { ...from }, { win, pass, isFitted } = await openDiagram(t, { panel });
      pass(4200);
      isFitted('the automatic fit');
      for (const [next, to] of [['a little narrower', { ...from, width: from.width - 5 }], ...Object.entries(panels)]) {
        Object.assign(panel, to);
        win.dispatchEvent(new win.Event('resize'));
        pass(20);
        isFitted(`after resizing the editor: ${next}`);
      }
      panel.width = 700;
      pass(20);
      isFitted('after moving the divider of the sidebar, which leaves the window as it is');
    });
  }
});

test('a view that the user has chosen keeps its middle and its zoom when the size changes', async t => {
  const panel = { width: 1000, height: 700 }, { win, button, pass, place } = await openDiagram(t, { panel });
  pass(4200);
  button('Zoom In').click();
  pass(400);
  const distance = () => { const point = place(120, 80); return [point.x - panel.width / 2, point.y - panel.height / 2]; };
  const before = distance();
  Object.assign(panel, { width: 1400, height: 900 });
  win.dispatchEvent(new win.Event('resize'));
  pass(6000);
  distance().forEach((now, axis) => near(now, before[axis], 'distance of a table from the middle'));
});

test('a new diagram is fitted after three seconds, unless a button was pressed by then', async t => {
  for (const [what, event] of Object.entries({
    'nothing happened': null,
    'the second click of a double-click on Generate zoomed in': win => new win.MouseEvent('dblclick', { clientX: 10, clientY: 10 }),
    'the wheel turned a little': win => new win.WheelEvent('wheel', { deltaY: 3 }),
  })) {
    await t.test(what, async t => {
      const { win, find, pass, view, isFitted } = await openDiagram(t);
      if (event) {
        find('#d3-diagram svg').dispatchEvent(event(win));
        pass(400);
        assert.notEqual(view().k, 1, 'the view has changed');
      }
      pass(4200);
      isFitted('the automatic fit');
    });
  }
  for (const [name, zoomed] of [['Zoom In', 1.5], ['Zoom Out', 1 / 1.5], ['Reset', 1]]) {
    await t.test(`${name} was pressed`, async t => {
      const { button, pass, view } = await openDiagram(t);
      button(name).click();
      pass(4200);
      near(view().k, zoomed, name);
    });
  }
});

test('a diagram that has no room at that moment is fitted as soon as it has some', async t => {
  for (const [what, hide, show] of [
    ['no width', ({ panel }) => { panel.width = 0; }, ({ panel }) => { panel.width = 1000; }],
    ['no height', ({ panel }) => { panel.height = 0; }, ({ panel }) => { panel.height = 700; }],
    ['another tab is open', ({ openTab }) => openTab('schema'), ({ openTab }) => openTab('diagram')],
  ]) {
    await t.test(what, async t => {
      const panel = { width: 1000, height: 700 }, page = { panel, ...await openDiagram(t, { panel }) };
      hide(page);
      page.pass(4200);
      assert.deepEqual(page.view(), { x: 0, y: 0, k: 1 }, 'the view is left alone');
      show(page);
      page.pass(20);
      page.isFitted('when there is room again');
    });
  }
});

test('the labels of the relationships keep their boxes while another tab is open', async t => {
  const { find, pass, openTab } = await openDiagram(t);
  openTab('schema');
  // Until the tables have stopped moving.
  pass(12000);
  openTab('diagram');
  pass(20);
  const [label, box] = ['.link-label', '.link-label-bg'].map(selector => name => Number(find(selector).getAttribute(name)));
  assert.deepEqual([box('width'), box('height')], [46, 14]);
  near(box('x'), label('x') - 23, 'the box is behind its label');
  near(box('y'), label('y') - 11, 'also from top to bottom');
});

test('zooming goes on from the fitted view of a very large or a very small diagram', async t => {
  for (const [what, size, fitted, action, zoomed] of [
    ['very large', { width: 15000, height: 8000 }, 0.05, 'Zoom Out', 0.05 / 1.5],
    ['very small', { width: 100, height: 50 }, 7.5, 'Zoom In', 7.5 * 1.5],
  ]) {
    await t.test(what, async t => {
      const { button, pass, view } = await openDiagram(t, { bounds: { x: 0, y: 0, ...size } });
      button('Fit').click();
      pass(1100);
      near(view().k, fitted, 'Fit');
      button(action).click();
      pass(400);
      near(view().k, zoomed, action);
    });
  }
});

test('one click on Generate asks for one diagram, without an onclick attribute', async t => {
  const { find, pass, openTab, asked } = await openPage(t);
  openTab('diagram');
  assert.equal(find('[onclick]'), null);
  pass(200);
  find('#generate-diagram').click();
  assert.equal(asked(), 1);
});

for (const [what, fail] of Object.entries({
  'the drawing fails': ({ win }) => win.diagramManager.showError('no drawing'),
  'the extension reports an error': ({ send }) => send({ type: 'erDiagram', success: false, error: 'no such table' }),
  'the database was locked': ({ send }) => send({ type: 'erDiagram', success: false, error: 'database is locked' }),
  'Refresh fails': ({ button, send }) => { button('Refresh').click(); send({ type: 'erDiagram', success: false, error: 'no such table' }); },
  'there is no connection for Refresh': ({ win, button }) => {
    win.updateState({ isConnected: false });
    button('Refresh').click();
    win.updateState({ isConnected: true });
  },
})) {
  test(`the button under the message makes the diagram again when ${what}`, async t => {
    const page = await openDiagram(t), first = page.win.diagramManager.currentDiagram;
    first.fitToViewport = () => assert.fail('the first diagram is fitted after it was replaced');
    fail(page);
    assert.equal(page.find('#diagram-container [onclick]'), null);
    const before = page.asked();
    page.find('.retry-button').click();
    assert.equal(page.asked(), before + 1);
    page.send(diagram);
    page.pass(200);
    assert.deepEqual(page.shown(), actions);
    page.pass(4000);
    assert.deepEqual(page.errors, []);
    assert.equal(page.observers.size, 1, 'only the new diagram is watched');
  });
}

test('Refresh reads the tables again and draws a new diagram, fitted like the first one', async t => {
  const { win, errors, observers, send, pass, isFitted, asked, button, shown } = await openDiagram(t);
  const tables = () => Array.from(win.document.querySelectorAll('.node-title'), title => title.textContent);
  pass(4200);
  button('Zoom In').click();
  pass(400);
  button('Refresh').click();
  assert.equal(asked(), 2);
  assert.deepEqual(shown(), [], 'while it is being made');
  send({ ...diagram, tables: [...diagram.tables, { name: 'loans', columns: [id] }] });
  pass(200);
  assert.deepEqual(tables(), ['authors', 'books', 'loans']);
  assert.deepEqual(shown(), actions);
  pass(4200);
  isFitted('the automatic fit');
  assert.equal(observers.size, 1, 'only the new diagram is watched');
  assert.deepEqual(errors, []);
});

test('a second answer takes the place of the first', async t => {
  const { win, errors, observers, send, pass, shown } = await openDiagram(t);
  send(diagram);
  const { currentDiagram: second } = win.diagramManager;
  pass(40);
  send(diagram);
  pass(4200);
  assert.equal(second.svg, null, 'a diagram that is replaced before it is drawn stays undrawn');
  assert.deepEqual(shown(), actions);
  assert.equal(observers.size, 1, 'only the new diagram is watched');
  assert.deepEqual(errors, []);
});

test('nothing of the old diagram is left while Refresh waits for the answer', async t => {
  const { win, errors, find, pass, button } = await openDiagram(t);
  let moves = 0;
  win.diagramManager.currentDiagram.simulation.on('tick.test', () => { moves++; });
  pass(100);
  assert.notEqual(moves, 0, 'the tables are still moving to their places');
  find('.node').dispatchEvent(new win.MouseEvent('mouseenter'));
  assert.notEqual(find('.diagram-tooltip'), null, 'the pointer is on a table');
  button('Refresh').click();
  moves = 0;
  pass(4200);
  assert.equal(moves, 0);
  assert.equal(find('.diagram-tooltip'), null);
  assert.deepEqual(errors, []);
});

test('the keyboard focus stays on Refresh, unless the user has gone elsewhere', async t => {
  for (const [what, leave, stays] of [
    ['waiting for the diagram', () => {}, true],
    ['trying again after an error', ({ find, send }) => {
      send({ type: 'erDiagram', success: false, error: 'no such table' });
      find('.retry-button').focus();
      find('.retry-button').click();
    }, true],
    ['on another tab', ({ find }) => find('.tab[data-tab="schema"]').focus(), false],
    ['on something that is gone by now', ({ find }) => { const tab = find('.tab[data-tab="schema"]'); tab.focus(); tab.blur(); }, false],
    ['pressing Generate after there were no tables', ({ find, send }) => {
      send({ ...diagram, tables: [] });
      find('#generate-diagram').focus();
      find('#generate-diagram').click();
    }, false],
    ['in another part of VS Code', ({ win }) => { win.document.hasFocus = () => false; }, false],
  ]) {
    await t.test(what, async t => {
      const page = await openDiagram(t), { win, send, pass, button } = page;
      assert.equal(win.document.activeElement, win.document.body, 'the first diagram doesn\'t take it');
      button('Refresh').focus();
      button('Refresh').click();
      leave(page);
      send(diagram);
      pass(200);
      assert.equal(win.document.activeElement === button('Refresh'), stays);
    });
  }
});

test('every request for a diagram has the key of the database, and the log never shows it', async t => {
  const { win, find, send, pass, openTab, button, keys } = await openPage(t), key = 'typed by the user', log = [];
  for (const level of Object.keys(win.debug)) win.debug[level] = (...parts) => log.push(inspect(parts, { depth: 5 }));
  find('#encryption-key').value = key;
  find('#connect-btn').click();
  send({ type: 'databaseInfo', success: true, tables: diagram.tables });
  openTab('diagram');
  find('#generate-diagram').click();
  send({ type: 'erDiagram', success: false, error: 'no such table' });
  find('.retry-button').click();
  send(diagram);
  pass(200);
  button('Refresh').click();
  assert.deepEqual(keys(), [key, key, key], 'Generate, Try Again and Refresh');
  assert.equal(log.filter(line => /ER diagram with encryption key.*PROVIDED/s.test(line)).length, 3);
  assert.deepEqual(log.filter(line => line.includes(key)), []);
});

test('a database without tables gets a message instead of an empty drawing with buttons', async t => {
  const { find, send, pass, openTab, shown, asked, errors } = await openPage(t);
  openTab('diagram');
  find('#generate-diagram').click();
  send({ ...diagram, tables: [], relationships: [] });
  pass(4200);
  assert.deepEqual(shown(), []);
  assert.match(find('#diagram-container').textContent, /No tables found/);
  find('#generate-diagram').click();
  assert.equal(asked(), 2, 'the user can try again when there is a table');
  send(diagram);
  pass(200);
  assert.deepEqual(shown(), actions);
  assert.deepEqual(errors, []);
});

/** Watch what Export PNG does. JSDOM can't draw, so say whether the picture can be read and what it becomes. A `slow` one waits for `finish`. */
function watchExport(win, { readable = true, file = `data:image/png;base64,${btoa('a picture')}`, slow = false } = {}) {
  const watched = { drawn: [], saved: [], errors: [], released: [] };
  win.Blob = class { constructor(parts, { type }) { Object.assign(this, { text: parts.join(''), type }); } };
  win.URL.createObjectURL = blob => { watched.picture = new win.DOMParser().parseFromString(blob.text, blob.type.split(';')[0]).documentElement; return 'blob:picture'; };
  win.URL.revokeObjectURL = url => watched.released.push(url);
  win.Image = class {
    async decode() {
      if (slow) await new Promise(resolve => { watched.finish = resolve; });
      if (!readable) throw new Error('not a picture');
    }
  };
  win.HTMLCanvasElement.prototype.getContext = function () {
    watched.canvas = this;
    let color;
    return {
      set fillStyle(value) { color = value; },
      fillRect: (...area) => { watched.background = [color, ...area]; },
      drawImage: (_image, ...area) => watched.drawn.push(...area),
    };
  };
  win.HTMLCanvasElement.prototype.toDataURL = type => { watched.type = type; return file; };
  win.downloadFile = (content, name, type) => watched.saved.push({ content: String.fromCharCode(...content), name, type });
  win.showError = message => watched.errors.push(message);
  return watched;
}

test('Export PNG saves the whole diagram in the colors of the theme, wherever the view is', async t => {
  const page = await openDiagram(t), { win, find, button, pass } = page;
  // The theme's values. JSDOM neither inherits variables nor fills them in, so they are set on the drawing itself.
  const { style } = find('#d3-diagram svg');
  for (const [name, value] of [['background-color', 'rgb(1, 2, 3)'], ['--vscode-foreground', 'rgb(4, 5, 6)'], ['--vscode-font-family', '"Some Font", serif']]) {
    style.setProperty(name, value);
  }
  assert.equal(style.width, '100%');
  button('Zoom In').click();
  pass(400);
  const watched = watchExport(win);
  await exportPicture(page);

  assert.deepEqual(watched.saved, [{ content: 'a picture', name: 'er-diagram.png', type: 'image/png' }]);
  assert.deepEqual(watched.released, ['blob:picture'], 'its memory is free again');
  const { picture, canvas } = watched;
  assert.equal(picture.getAttribute('viewBox'), '60 10 480 280', 'the tables with a margin around them');
  assert.deepEqual([picture.getAttribute('width'), picture.getAttribute('height')], ['480', '280']);
  assert.equal(picture.style.width, '', 'not as wide as the drawing on the page');
  assert.equal(picture.querySelector('.main-group').hasAttribute('transform'), false, 'not zoomed in');
  assert.equal(picture.querySelectorAll('.node').length, 2);
  assert.deepEqual([canvas.width, canvas.height, ...watched.drawn], [960, 560, 0, 0, 960, 560], 'twice the size, for sharp text');
  assert.equal(watched.type, 'image/png');
  assert.deepEqual(watched.background, ['rgb(1, 2, 3)', 0, 0, 960, 560], 'the background of the theme');
  assert.equal(picture.style.getPropertyValue('--vscode-foreground').trim(), 'rgb(4, 5, 6)');
  assert.equal(picture.style.getPropertyValue('--vscode-font-family').trim(), '"Some Font", serif');
  assert.notEqual(find('.main-group').getAttribute('transform'), null, 'the page keeps its own view');
});

for (const [what, next] of Object.entries({
  'another tab is opened': ({ openTab }) => openTab('data'),
  'Refresh is pressed': ({ button }) => button('Refresh').click(),
})) {
  test(`Export PNG saves the diagram as it was at the press, even if ${what} at once`, async t => {
    const page = await openDiagram(t), watched = watchExport(page.win);
    page.button('Export PNG').click();
    next(page);
    page.pass(60);
    await settled();
    assert.equal(watched.picture.getAttribute('viewBox'), '60 10 480 280');
    assert.equal(watched.saved.length, 1);
  });
}

test('a very large diagram is exported at a size that a canvas can hold', async t => {
  const page = await openDiagram(t, { bounds: { x: 0, y: 0, width: 16304, height: 4016 } });
  const watched = watchExport(page.win);
  await exportPicture(page);
  assert.deepEqual([watched.canvas.width, watched.canvas.height], [8192, 2048]);
});

for (const [what, problem] of Object.entries({
  'can\'t be read': { readable: false },
  'is too large for a file': { file: 'data:,' },
})) {
  test(`Export PNG says so when the picture ${what}`, async t => {
    const page = await openDiagram(t), watched = watchExport(page.win, problem);
    await exportPicture(page);
    assert.deepEqual(watched.errors, ['The diagram could not be exported as PNG.']);
    assert.deepEqual(watched.saved, []);
    assert.deepEqual(watched.released, ['blob:picture']);
    page.pass(20);
    await settled();
    assert.equal(page.button('Export PNG').hasAttribute('aria-disabled'), false, 'it can be tried again');
  });
}

test('Export PNG saves one picture at a time', async t => {
  const page = await openDiagram(t), { win, button, pass } = page, watched = watchExport(win, { slow: true });
  button('Export PNG').click();
  assert.equal(button('Export PNG').getAttribute('aria-disabled'), 'true', 'as soon as it is pressed');
  assert.equal(win.getComputedStyle(button('Export PNG')).opacity, '0.5', 'and it looks like that');
  assert.equal(watched.finish, undefined, 'the picture waits until the browser has shown that');
  pass(60);
  await settled();
  const { finish } = watched;
  await exportPicture(page);
  assert.equal(watched.finish, finish, 'a press while the picture is being made');
  finish();
  await settled();
  button('Export PNG').click();
  pass(60);
  await settled();
  button('Export PNG').dispatchEvent(new win.MouseEvent('click', { bubbles: true, detail: 2 }));
  pass(60);
  await settled();
  assert.equal(watched.finish, finish, 'a press that waited until the page was free, and the second click of a double-click');
  assert.equal(watched.saved.length, 1);
  await exportPicture(page);
  watched.finish();
  await settled();
  assert.equal(watched.saved.length, 2, 'the next press');
});

test('a table is highlighted only while the pointer is on it, and never in the picture', async t => {
  // Six tables point to authors, so it has a border of its own.
  const others = ['articles', 'books', 'essays', 'letters', 'novels', 'poems'], { columns } = diagram.tables[1];
  const page = await openDiagram(t, { data: {
    ...diagram, tables: [diagram.tables[0], ...others.map(name => ({ name, columns }))],
    relationships: others.map(table => ({ ...diagram.relationships[0], table })),
  } });
  const { win, find } = page, watched = watchExport(win);
  const look = drawing => Array.from(drawing.querySelectorAll('.node, .node-bg, .link, .link-line'),
    ({ style }) => ['stroke', 'stroke-width', 'opacity', 'filter'].map(name => style.getPropertyValue(name)).join(' '));
  const point = what => find('.node').dispatchEvent(new win.MouseEvent(what));
  const before = look(find('.main-group'));
  const [red, blue] = ['charts-red', 'focusBorder'].map(color => before.filter(style => style.includes(`var(--vscode-${color})`)));
  assert.deepEqual([red.length, blue.length], [1, 6], 'authors has another color');
  assert.equal(before.filter(style => style.trim() === '').length, 7 + 6, 'no table and no relationship is faded');
  assert.deepEqual([red[0], blue[0]].map(style => style.split(' ')[1]), ['3', '2'], 'and a wider border');

  point('mouseenter');
  assert.notDeepEqual(look(find('.main-group')), before, 'highlighted');
  assert.match(find('.diagram-tooltip').textContent, /authors/);
  await exportPicture(page);
  assert.deepEqual(look(watched.picture), before, 'a picture that was asked for with the keyboard');

  point('mouseenter');
  point('mouseleave');
  assert.deepEqual(look(find('.main-group')), before, 'every border and line has its own look again');
  assert.equal(find('.diagram-tooltip'), null);
});
