const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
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
const actions = ['Zoom In', 'Zoom Out', 'Reset', 'Fit', 'Export PNG'];

/** Open the page on a connected database. JSDOM has no layout: `panel` is the size of the diagram's panel, `bounds` the area its tables cover. */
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
  win.debug = { debug() {}, info() {}, warn() {}, error() {} };
  win.performance.now = () => Date.now();
  win.TextEncoder = TextEncoder;
  win.SVGElement.prototype.getBBox = () => bounds;
  for (const [property, size] of [['clientWidth', 'width'], ['clientHeight', 'height']]) {
    Object.defineProperty(win.HTMLElement.prototype, property, { get: () => panel[size] });
  }
  win.HTMLElement.prototype.getBoundingClientRect = () => ({ x: 0, y: 0, left: 0, top: 0, ...panel });
  win.acquireVsCodeApi = () => ({ getState() {}, setState() {}, postMessage: ({ type }) => requests.push(type) });
  win.eval(source);
  await new Promise(setImmediate);

  const find = selector => win.document.querySelector(selector);
  const send = message => win.handleExtensionMessage({ data: message });
  const pass = ms => { for (let step = 0; step < ms; step += 20) t.mock.timers.tick(20); };
  send({ type: 'databaseInfo', success: true, tables: diagram.tables });
  return {
    win, errors, find, send, pass,
    openTab: name => find(`.tab[data-tab="${name}"]`).click(),
    asked: () => requests.filter(type => type === 'generateERDiagram').length,
    button: name => Array.from(win.document.querySelectorAll('.diagram-controls-overlay button')).find(button => button.textContent === name),
    /** The labels of the diagram's buttons that are not hidden, in order. */
    shown: () => Array.from(win.document.querySelectorAll('.diagram-controls-overlay button')).filter(button => {
      for (let element = button; element; element = element.parentElement) {
        const { display, visibility } = win.getComputedStyle(element);
        if (display === 'none' || visibility === 'hidden') return false;
      }
      return true;
    }).map(button => button.textContent),
    /** How the diagram is moved and zoomed: a point p of the diagram is drawn at x + k * p. */
    view() {
      const transform = find('.main-group').getAttribute('transform') ?? 'translate(0,0) scale(1)';
      const [x, y, k] = transform.match(/^translate\((.+),(.+)\) scale\((.+)\)$/).slice(1).map(Number);
      return { x, y, k };
    },
  };
}

/** Open the page with a diagram on its tab, before the automatic fit after three seconds. */
async function openDiagram(t, options) {
  const page = await openPage(t, options);
  page.openTab('diagram');
  page.find('#generate-diagram').click();
  page.send(diagram);
  page.pass(200);
  return page;
}

const near = (actual, expected, what) => assert.ok(Math.abs(actual - expected) < 0.001, `${what}: ${actual} instead of ${expected}`);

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

test('Zoom In, Zoom Out, Reset and Fit change the view', async t => {
  const { button, pass, view } = await openDiagram(t);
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
  near(view().k, 1.875, 'Fit fills three quarters of the panel');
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

test('Fit centers the diagram in a panel smaller than the drawing', async t => {
  // The drawing is never less than 800 x 600 units, so 400 pixels show 800 of them.
  const { button, pass, view, find } = await openDiagram(t, { panel: { width: 400, height: 700 } });
  assert.equal(find('#d3-diagram svg').getAttribute('viewBox'), '0 0 800 700');
  button('Fit').click();
  pass(1100);
  const { x, y, k } = view();
  near(k, 1.5, 'the tables cover three quarters of the width');
  near(x + k * 300, 400, 'their middle is in the middle of the drawing');
  near(y + k * 150, 350, 'also from top to bottom');
});

test('a new diagram is fitted after three seconds, unless the user has chosen a view by then', async t => {
  await t.test('nothing was pressed', async t => {
    const { pass, view } = await openDiagram(t);
    pass(4200);
    near(view().k, 1.875, 'fitted');
  });
  await t.test('Zoom In was pressed', async t => {
    const { button, pass, view } = await openDiagram(t);
    button('Zoom In').click();
    pass(4200);
    near(view().k, 1.5, 'still zoomed in');
  });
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

test('a panel without room leaves the view alone', async t => {
  for (const side of ['width', 'height']) {
    await t.test(`no ${side}`, async t => {
      const panel = { width: 1000, height: 700 }, size = panel[side];
      const { button, pass, view } = await openDiagram(t, { panel });
      panel[side] = 0;
      pass(4200);
      assert.deepEqual(view(), { x: 0, y: 0, k: 1 }, 'after the automatic fit');
      panel[side] = size;
      button('Fit').click();
      pass(1100);
      near(view().k, 1.875, 'Fit when there is room again');
    });
  }
});

test('one click on Generate asks for one diagram, without an onclick attribute', async t => {
  const { find, openTab, asked } = await openPage(t);
  openTab('diagram');
  assert.equal(find('[onclick]'), null);
  find('#generate-diagram').click();
  assert.equal(asked(), 1);
});

for (const [what, fail] of Object.entries({
  'the drawing fails': ({ win }) => win.diagramManager.showError('no drawing'),
  'the extension reports an error': ({ send }) => send({ type: 'erDiagram', success: false, error: 'no such table' }),
  'the database was locked': ({ send }) => send({ type: 'erDiagram', success: false, error: 'database is locked' }),
})) {
  test(`the button under the message makes the diagram again when ${what}`, async t => {
    const page = await openDiagram(t);
    fail(page);
    assert.equal(page.find('#diagram-container [onclick]'), null);
    page.find('.retry-button').click();
    assert.equal(page.asked(), 2);
    page.send(diagram);
    page.pass(200);
    assert.deepEqual(page.shown(), actions);
    page.pass(4000);
    assert.deepEqual(page.errors, [], 'the first diagram is not fitted any more');
  });
}

/** Watch what Export PNG does. JSDOM can't draw, so say whether the picture can be read and turned into a file. */
function watchExport(win, { readable = true, file = { png: true } } = {}) {
  const watched = { drawn: [], saved: [], errors: [] };
  win.Blob = class { constructor(parts, { type }) { Object.assign(this, { text: parts.join(''), type }); } };
  win.URL.createObjectURL = blob => { watched.picture = new win.DOMParser().parseFromString(blob.text, blob.type.split(';')[0]).documentElement; return 'blob:picture'; };
  win.URL.revokeObjectURL = () => {};
  win.Image = class { set src(url) { if (readable) this.onload(); else this.onerror(); } };
  win.HTMLCanvasElement.prototype.getContext = function () {
    watched.canvas = this;
    return { set fillStyle(color) { watched.background = color; }, fillRect() {}, drawImage: (_image, ...area) => watched.drawn.push(...area) };
  };
  win.HTMLCanvasElement.prototype.toBlob = (done, type) => { watched.type = type; done(file); };
  win.downloadFile = (content, name, type) => watched.saved.push({ content, name, type });
  win.showError = message => watched.errors.push(message);
  return watched;
}

test('Export PNG saves the whole diagram in the colors of the theme, wherever the view is', async t => {
  const { win, find, button, pass } = await openDiagram(t);
  // The theme's values. JSDOM neither inherits variables nor fills them in, so they are set on the drawing itself.
  find('#d3-diagram svg').style.cssText = 'background-color: rgb(1, 2, 3); --vscode-foreground: rgb(4, 5, 6); --vscode-font-family: "Some Font", serif';
  button('Zoom In').click();
  pass(400);
  const watched = watchExport(win);
  button('Export PNG').click();

  assert.deepEqual(watched.saved, [{ content: { png: true }, name: 'er-diagram.png', type: 'image/png' }]);
  const { picture, canvas } = watched;
  assert.equal(picture.getAttribute('viewBox'), '60 10 480 280', 'the tables with a margin around them');
  assert.deepEqual([picture.getAttribute('width'), picture.getAttribute('height')], ['480', '280']);
  assert.equal(picture.querySelector('.main-group').hasAttribute('transform'), false, 'not zoomed in');
  assert.equal(picture.querySelectorAll('.node').length, 2);
  assert.deepEqual([canvas.width, canvas.height, ...watched.drawn], [960, 560, 0, 0, 960, 560], 'twice the size, for sharp text');
  assert.deepEqual([watched.type, watched.background], ['image/png', 'rgb(1, 2, 3)']);
  assert.equal(picture.style.getPropertyValue('--vscode-foreground').trim(), 'rgb(4, 5, 6)');
  assert.equal(picture.style.getPropertyValue('--vscode-font-family').trim(), '"Some Font", serif');
  assert.notEqual(find('.main-group').getAttribute('transform'), null, 'the page keeps its own view');
});

test('a very large diagram is exported at a size that a canvas can hold', async t => {
  const { win, button } = await openDiagram(t, { bounds: { x: 0, y: 0, width: 16304, height: 4016 } });
  const watched = watchExport(win);
  button('Export PNG').click();
  assert.deepEqual([watched.canvas.width, watched.canvas.height], [8192, 2048]);
});

for (const [what, problem] of Object.entries({
  'can\'t be read': { readable: false },
  'is too large for a file': { file: null },
})) {
  test(`Export PNG says so when the picture ${what}`, async t => {
    const { win, button } = await openDiagram(t);
    const watched = watchExport(win, problem);
    button('Export PNG').click();
    assert.deepEqual(watched.errors, ['The diagram could not be exported as PNG.']);
    assert.deepEqual(watched.saved, []);
  });
}
