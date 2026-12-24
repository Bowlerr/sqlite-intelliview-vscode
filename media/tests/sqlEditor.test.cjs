const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { JSDOM } = require('jsdom');

const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
const shippedWorker = read('monaco-editor/vs/base/worker/workerMain.js');
const shippedMonaco = read('monaco-editor/vs/editor/editor.main.js');

// Monaco's own names for keys, and its own pattern for a word: a number, or everything between these characters.
const KeyMod = { CtrlCmd: 2048, Shift: 1024, WinCtrl: 256 }, KeyCode = { Enter: 3 };
const separators = JSON.parse(shippedMonaco.match(/USUAL_WORD_SEPARATORS=("(?:[^"\\]|\\.)+")/)[1]);
const monacoWord = new RegExp(`(-?\\d*\\.\\d\\w*)|([^${separators.replace(/./g, '\\$&')}\\s]+)`, 'g');

// VS Code doesn't answer file requests from a worker in a webview, so a worker here can't load any.
const noFiles = () => { throw new Error('a worker in a webview gets no files'); };

/** Runs a worker's code in a global scope of its own, as a browser does. */
class TestWorker {
  constructor(code, name) {
    this.name = name;
    this.scope = vm.createContext({
      setTimeout, clearTimeout, setInterval, clearInterval, queueMicrotask, performance, console, URL, TextEncoder, TextDecoder,
      navigator: { language: 'en', userAgent: '' }, importScripts: noFiles, fetch: noFiles,
      postMessage: data => { queueMicrotask(() => this.onmessage({ data: structuredClone(data) })); },
    });
    vm.runInContext('globalThis.self = globalThis;', this.scope);
    vm.runInContext(code, this.scope);
  }
  postMessage(data) { queueMicrotask(() => this.scope.onmessage({ data: structuredClone(data) })); }
}

/** Starts the SQL editor of the page with a stand-in for Monaco that asks for a worker as Monaco does. */
async function startEditor(t, workerCode, { themeKind = 'vscode-dark', themeColors = {} } = {}) {
  const data = workerCode === undefined ? '' : `<script type="application/json" id="monaco-worker-code">${
    JSON.stringify(workerCode).replace(/</g, '\\u003c')}</script>`;
  const dom = new JSDOM(`<!doctype html><body><div id="query-editor-container"></div>${data}</body>`, { runScripts: 'outside-only' });
  t.after(() => dom.window.close());
  const win = dom.window;
  // VS Code gives a webview the kind of the theme as classes, and its colors as variables of the page.
  win.document.body.className = themeKind;
  for (const [name, color] of Object.entries(themeColors)) { win.document.documentElement.style.setProperty(name, color); }
  const blobs = new Map();
  win.Blob = class { constructor(parts, { type }) { this.code = parts.join(''); this.type = type; } };
  win.URL.createObjectURL = blob => { blobs.set(`blob:page/${blobs.size + 1}`, blob); return `blob:page/${blobs.size}`; };
  win.Worker = class extends TestWorker {
    constructor(url, { name }) {
      assert.equal(blobs.get(url)?.type, 'text/javascript', 'the page\'s policy allows workers from a blob of the page');
      super(blobs.get(url).code, name);
    }
  };

  const askForWorker = () => win.MonacoEnvironment.getWorker('workerMain.js', 'editorWorkerService');
  const editor = { suggesting: [], wordPattern: monacoWord, keys: [], commands: {}, changes: [] };
  const monaco = {
    KeyMod, KeyCode,
    editor: {
      defineTheme(_name, theme) { editor.theme = theme; }, setTheme() {},
      addKeybindingRule(rule) { editor.keys.push(rule); },
      registerCommand(id, run) { editor.commands[id] = run; },
      create(_container, options) {
        editor.options = options;
        try { editor.worker = askForWorker(); } catch (error) { editor.workerError = error; }
        return { updateOptions(change) { editor.changes.push(structuredClone(change)); } };
      },
    },
    languages: {
      setLanguageConfiguration(_language, { wordPattern }) { editor.wordPattern = wordPattern; },
      registerCompletionItemProvider(_language, provider) { editor.suggesting.push(provider); },
      CompletionItemKind: { Struct: 'table', Field: 'column' }, CompletionItemInsertTextRule: {},
    },
  };
  win.require = Object.assign((_modules, loaded) => { win.monaco = monaco; loaded(); }, { config() {} });
  win.eval(read('query-editor-enhanced.js'));
  await new win.QueryEditor().init();
  const offered = text => editor.suggesting
    .flatMap(provider => [...provider.provideCompletionItems({ getValueInRange: () => text }, {}).suggestions])
    .filter(({ kind }) => kind === 'table' || kind === 'column');
  /** The names of tables and columns that the page offers at the end of a text. Monaco picks the ones that fit. */
  const suggest = text => offered(text).map(({ kind, label }) => `${kind} ${label}`);
  /** The text after taking a suggestion, which Monaco writes over the word before the cursor. */
  const take = (text, name) => {
    const word = [...text.matchAll(editor.wordPattern)].find(match => match.index + match[0].length === text.length)?.[0] ?? '';
    return text.slice(0, text.length - word.length) + offered(text).find(({ label }) => label === name).insertText;
  };
  return { ...editor, win, askForWorker, suggest, take, copies: () => blobs.size };
}

/** Speaks to a worker as Monaco's page side does, and returns a function that calls one of its methods. */
async function connect(worker) {
  const waiting = new Map();
  worker.onmessage = ({ data }) => {
    if (data.err) { waiting.get(data.seq).reject(data.err); } else { waiting.get(data.seq).resolve(data.res); }
  };
  const call = (method, ...args) => new Promise((resolve, reject) => {
    const req = String(waiting.size + 1);
    waiting.set(req, { resolve, reject });
    worker.postMessage({ vsWorker: 1, req, channel: 'default', method, args, type: 0 });
  });
  worker.postMessage('vs/base/common/worker/simpleWorker');
  const loader = { baseUrl: '', paths: { vs: 'https://own-files.test/media/monaco-editor/vs' } };
  await call('$initialize', 1, loader, 'vs/editor/common/services/editorSimpleWorker');
  return call;
}

test('the editor\'s worker starts from the page\'s copy of its code and needs no other file', { timeout: 20000 }, async t => {
  const { worker, workerError } = await startEditor(t, shippedWorker);
  assert.equal(workerError, undefined);
  assert.equal(worker.name, 'editorWorkerService');

  // A real question from the editor: where are the characters that can't be seen?
  const call = await connect(worker);
  const url = 'inmemory://model/1';
  await call('$acceptNewModel', { url, versionId: 1, EOL: '\n', lines: ['SELECT\u00a0* FROM authors'] });
  const marks = await call('$computeUnicodeHighlights', url, {
    nonBasicASCII: false, ambiguousCharacters: true, invisibleCharacters: true,
    includeComments: false, includeStrings: true, allowedCodePoints: [], allowedLocales: [],
  });
  assert.deepEqual(marks.ranges, [{ startLineNumber: 1, startColumn: 7, endLineNumber: 1, endColumn: 8 }]);
});

test('Monaco gets another worker after it has stopped an idle one', async t => {
  const { worker, askForWorker, copies } = await startEditor(t, 'globalThis.started = true;');
  const next = askForWorker();
  assert.notEqual(next, worker);
  assert.equal(next.scope.started, true);
  assert.equal(copies(), 1, 'all workers share one copy of the code');
});

for (const [what, code] of [['is empty', null], ['is missing', undefined]]) {
  test(`Monaco is told at once when the page's copy ${what}, so that it can do the work itself`, async t => {
    const { options, worker, workerError } = await startEditor(t, code);
    assert.ok(options, 'the editor opens all the same');
    assert.equal(worker, undefined);
    assert.match(workerError.message, /no code for Monaco's web worker/);
  });
}

test('the editor shows no links, because a webview can\'t open them', async t => {
  const { options } = await startEditor(t, 'null');
  assert.equal(options.links, false);
});

test('tables are suggested after a word like FROM, also when the first letters are there', async t => {
  const { win, suggest } = await startEditor(t, 'null');
  win._sqlAllTables = ['authors', 'größen'];
  win._sqlTableColumns = { authors: ['name'] };
  const start = ['SELECT * FROM ', 'SELECT 1 FROM ', 'SELECT * FROM authors JOIN ', 'INSERT INTO ', 'UPDATE ', 'SELECT *\nFROM\n  '];
  for (const text of start.flatMap(text => [text, `${text}au`, `${text}grö`])) {
    assert.deepEqual(suggest(text), ['table authors', 'table größen'], text);
  }
  for (const text of ['SELECT na', 'SELECT * FROM authors WHERE na', 'SELECT 1 FROM authors ']) {
    assert.deepEqual(suggest(text), ['column name'], text);
  }
  assert.deepEqual(suggest('SELECT * FROM authors '), []);
});

test('no table is suggested where only a keyword can follow, so Enter can\'t write one there', async t => {
  const { win, suggest } = await startEditor(t, 'null');
  win._sqlAllTables = ['line_items', 'sessions', 'onboarding', 'tags'];
  for (const [text, letters] of [
    ['SELECT * FROM books ORDER BY id DESC', 'li'], ['ALTER', 'ta'], ['INSERT INTO books VALUES (1) ON CONFLICT DO UPDATE', 'se'],
    ['CREATE TRIGGER a AFTER UPDATE', 'on'], ['CREATE TRIGGER a BEFORE UPDATE', 'on'], ['CREATE TRIGGER a INSTEAD OF UPDATE', 'on'],
    ['CREATE TABLE a(b REFERENCES c ON UPDATE', 'se'],
  ]) {
    for (const end of [' ', '\n', ` ${letters}`, `\n${letters}`, `\n  ${letters}`]) { assert.deepEqual(suggest(text + end), [], text + end); }
  }
  for (const text of ['UPDATE ', 'SELECT 1; UPDATE se', 'ALTER TABLE ta', 'SELECT * FROM a_do UPDATE se']) { assert.equal(suggest(text).length, 4, text); }
});

test('a suggestion takes the place of the letters that are there, also in a name with "$"', async t => {
  const { win, take, wordPattern } = await startEditor(t, 'null');
  win._sqlAllTables = ['authors', 'größen', 'a$b'];
  for (const [letters, name] of [['', 'authors'], ['au', 'authors'], ['grö', 'größen'], ['a$', 'a$b'], ['a$b', 'a$b']]) {
    assert.equal(take(`SELECT * FROM ${letters}`, name), `SELECT * FROM ${name}`);
  }
  // Other than that, a word is what it was.
  for (const text of ['-1.5', 'ö', '\u00a0', ...Array.from({ length: 128 }, (_, code) => String.fromCharCode(code))]) {
    assert.equal(text.match(wordPattern)?.[0], text === '$' ? '$' : text.match(monacoWord)?.[0], JSON.stringify(text));
  }
});

test('the keys that run the query leave the text in the editor alone', async t => {
  const { keys } = await startEditor(t, 'null');
  assert.ok(shippedMonaco.includes('id:"hideSuggestWidget"'), 'Monaco has a command that closes the suggestions');
  const { CtrlCmd, WinCtrl, Shift } = KeyMod;
  for (const modifiers of [CtrlCmd, WinCtrl, CtrlCmd | Shift, WinCtrl | Shift]) {
    // The last rule for a key wins, also over Monaco's own, which add an empty line.
    const rule = keys.findLast(({ keybinding }) => keybinding === (modifiers | KeyCode.Enter));
    assert.equal(rule?.command, 'hideSuggestWidget');
    assert.equal(rule.when, 'editorTextFocus', 'the boxes for find and replace use the same keys for something else');
  }
});

test('characters that can break a query are marked, but not the letters of a text in quotes', async t => {
  const { options } = await startEditor(t, 'null');
  // Monaco itself marks characters that are invisible or look like others.
  assert.deepEqual(structuredClone(options.unicodeHighlight), { includeStrings: false });
});

for (const kind of ['Ambiguous', 'Invisible']) {
  test(`the button above a text with very many marked characters stops the marking (${kind.toLowerCase()})`, async t => {
    const { commands, changes } = await startEditor(t, 'null');
    const id = `editor.action.unicodeHighlight.disableHighlightingOf${kind}Characters`;
    assert.ok(shippedMonaco.includes(`"${id}"`), 'the button runs this command of Monaco');
    commands[id]();
    assert.deepEqual(changes, [{ unicodeHighlight: { [`${kind.toLowerCase()}Characters`]: false } }]);
  });
}

test('the editor\'s pop-ups may reach over the edge of the panel, which would cut them off', async t => {
  const { options } = await startEditor(t, 'null');
  assert.equal(options.fixedOverflowWidgets, true);
});

test('Monaco gets the colors of the theme in the only form that it reads', async t => {
  const names = [...new Set(read('query-editor-enhanced.js').match(/--vscode-[\w-]+/g))];
  const seeThrough = Object.fromEntries(names.map(name => [name, 'rgba(135, 139, 145, 0.5)']));
  const themeColors = {
    ...seeThrough,
    '--vscode-editor-background': '#272822',
    '--vscode-editorWidget-border': 'rgba(204, 204, 204, 0.2)',
  };
  const { theme: { colors } } = await startEditor(t, 'null', { themeColors });
  assert.equal(colors['editor.background'], '#272822');
  assert.equal(colors['editorWidget.border'], '#cccccc33');
  assert.equal(colors['editor.selectionBackground'], '#878b9180');
  // Monaco shows anything else in red.
  for (const [name, color] of Object.entries(colors)) { assert.match(color, /^#([0-9a-f]{6}|[0-9a-f]{8})$/, name); }
});

test('the suggestions have the colors of the theme for their text as well as for their background', async t => {
  // Solarized Light: Monaco would write in white on this background. The theme has no color for the icon.
  const themeColors = {
    '--vscode-editorSuggestWidget-border': 'rgba(97, 97, 97, 0.2)',
    '--vscode-editorSuggestWidget-highlightForeground': '#b58900',
    '--vscode-editorSuggestWidget-selectedBackground': 'rgba(223, 202, 136, 0.4)',
    '--vscode-editorSuggestWidget-selectedForeground': '#6c6c6c',
    '--vscode-editorSuggestWidget-focusHighlightForeground': '#b58901',
  };
  const { theme: { colors } } = await startEditor(t, 'null', { themeColors });
  const list = name => colors[`editorSuggestWidget.${name}`];
  assert.equal(list('border'), '#61616133');
  assert.equal(list('highlightForeground'), '#b58900');
  assert.equal(list('selectedBackground'), '#dfca8866');
  assert.equal(list('selectedForeground'), '#6c6c6c');
  assert.equal(list('selectedIconForeground'), '#6c6c6c');
  assert.equal(list('focusHighlightForeground'), '#b58901');
});

test('the SQL has colors that can be read on the background of the theme', async t => {
  const suitable = {
    'vscode-dark': 'vs-dark',
    'vscode-light': 'vs',
    'vscode-high-contrast': 'hc-black',
    'vscode-high-contrast-light vscode-high-contrast': 'hc-light',
  };
  const themeColors = { '--vscode-editor-foreground': '#292929' };
  for (const [themeKind, base] of Object.entries(suitable)) {
    const { theme } = await startEditor(t, 'null', { themeKind, themeColors });
    assert.equal(theme.base, base, themeKind);
    // Monaco's own colors are fine, except for its pale gray in the light high contrast theme.
    const changed = Array.from(theme.rules, ({ token, foreground }) => `${token} ${foreground}`);
    assert.deepEqual(changed, base === 'hc-light' ? ['operator.sql #292929'] : [], themeKind);
  }
});

test('the styles of the page leave the details box beside the suggestions alone', t => {
  const styles = fs.readdirSync(path.join(__dirname, '../css'), { recursive: true }).filter(file => file.endsWith('.css'));
  const [, page] = read('../src/databaseEditorProvider.ts').match(/<body>([\s\S]*?)<script/);
  const dom = new JSDOM(`<!doctype html><style>${styles.map(file => read(`css/${file}`)).join('\n')}</style><body>${page}</body>`);
  t.after(() => dom.window.close());
  const { document } = dom.window;
  // The box as Monaco builds it
  document.getElementById('query-editor-container').innerHTML = `<div class="monaco-editor"><div class="suggest-details-container">
    <div class="suggest-details"><div class="monaco-scrollable-element"><div class="body"><div class="header">
      <span class="codicon codicon-close"></span><p class="type">Table name</p></div><p class="docs"></p></div></div></div></div></div>`;
  const look = element => {
    const style = dom.window.getComputedStyle(element);
    return Array.from(style, name => `${name}: ${style.getPropertyValue(name)}`);
  };
  const box = [...document.querySelectorAll('.monaco-editor *')];
  const looks = box.map(look);
  for (const element of box) { element.removeAttribute('class'); }
  assert.deepEqual(looks, box.map(look), 'Monaco\'s class names mean nothing to the page');

  // The header of the page has a class name in common with that box, and keeps its style.
  const header = document.querySelector('.header');
  assert.equal(header.querySelector('h1').textContent, 'SQLite IntelliView');
  assert.equal(dom.window.getComputedStyle(header).zIndex, '20');
});
