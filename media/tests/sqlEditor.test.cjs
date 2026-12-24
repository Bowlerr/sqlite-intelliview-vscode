const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { JSDOM } = require('jsdom');

const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
const shippedWorker = read('monaco-editor/vs/base/worker/workerMain.js');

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
async function startEditor(t, workerCode) {
  const data = workerCode === undefined ? '' : `<script type="application/json" id="monaco-worker-code">${
    JSON.stringify(workerCode).replace(/</g, '\\u003c')}</script>`;
  const dom = new JSDOM(`<!doctype html><body><div id="query-editor-container"></div>${data}</body>`, { runScripts: 'outside-only' });
  t.after(() => dom.window.close());
  const win = dom.window;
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
  const editor = {};
  const monaco = {
    editor: {
      defineTheme() {}, setTheme() {},
      create(_container, options) {
        editor.options = options;
        try { editor.worker = askForWorker(); } catch (error) { editor.workerError = error; }
        return {};
      },
    },
    languages: { registerCompletionItemProvider() {}, CompletionItemKind: {}, CompletionItemInsertTextRule: {} },
  };
  win.require = Object.assign((_modules, loaded) => { win.monaco = monaco; loaded(); }, { config() {} });
  win.eval(read('query-editor-enhanced.js'));
  await new win.QueryEditor().init();
  return { ...editor, askForWorker, copies: () => blobs.size };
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
