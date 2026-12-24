const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
// The page as the extension builds it: its body without the script tags, and its style sheets in their order.
const provider = read('../src/databaseEditorProvider.ts');
const body = provider.match(/<body>[^]*<\/body>/)[0].replace(/<script[^>]*><\/script>/g, '');
const css = Array.from(provider.matchAll(/'(css\/[^']+\.css)'/g), ([, file]) => read(file)).join('\n');
const source = ['utils.js', 'table.js', 'enhanced-diagram.js'].map(read).join('\n');

// What VS Code hands to the page. High contrast themes leave some of these colors out.
const themes = {
  dark: {
    'editor-background': '#1f1f1f', 'button-background': '#0078d4', 'button-border': '#3a3a3a',
    'tab-activeBackground': '#1f1f1f', 'tab-inactiveBackground': '#181818', 'tab-activeBorder': '#1f1f1f',
    'tab-activeForeground': '#ffffff', 'tab-inactiveForeground': '#9d9d9d',
  },
  light: {
    'editor-background': '#ffffff', 'button-background': '#005fb8', 'button-border': '#e5e5e5',
    'tab-activeBackground': '#ffffff', 'tab-inactiveBackground': '#f8f8f8', 'tab-activeBorder': '#f8f8f8',
    'tab-activeForeground': '#3b3b3b', 'tab-inactiveForeground': '#616161',
  },
  'dark high contrast': {
    'editor-background': '#000000', 'button-background': '#000000', 'button-border': '#6fc3df',
    'tab-activeBackground': '#000000', 'tab-activeForeground': '#ffffff', 'tab-inactiveForeground': '#ffffff',
    contrastActiveBorder: '#f38518',
  },
  'light high contrast': {
    'editor-background': '#ffffff', 'button-background': '#0f4a85', 'button-border': '#0f4a85',
    'tab-activeBackground': '#ffffff', 'tab-activeForeground': '#292929', 'tab-inactiveForeground': '#292929',
    contrastActiveBorder: '#006bbd',
  },
};

/**
 * The style sheets in a theme, for a tab bar of this width. JSDOM knows neither variables nor container
 * queries, so fill in the colors and switch the queries on or off. A color that is left out paints nothing.
 */
function stylesFor(theme, bar) {
  let filled = css.replace(/@container \(max-width: (\d+)px\)/g, (_, most) => `@media ${bar <= most ? 'screen' : 'print'}`);
  for (let before; before !== filled;) {
    before = filled;
    filled = filled.replace(/var\(--vscode-([\w-]+)(?:,\s*([^()]*))?\)/g, (_, name, other) => theme[name] ?? other ?? 'transparent');
  }
  return filled;
}

function openPage(t, { theme = 'dark', bar = 800 } = {}) {
  const dom = new JSDOM(`<!doctype html><head><style>${stylesFor(themes[theme], bar)}</style></head>${body}`, {
    url: 'https://page.test/', runScripts: 'outside-only', pretendToBeVisual: true,
  });
  t.after(() => dom.window.close());
  const win = dom.window;
  win.TextEncoder = TextEncoder;
  win.eval(source);
  const style = element => win.getComputedStyle(typeof element === 'string' ? win.document.querySelector(element) : element);
  const clear = /transparent|rgba\(0, 0, 0, 0\)/;
  return {
    win, style,
    tabs: Array.from(win.document.querySelectorAll('.tabs .tab')),
    // What shows on the page: its own background behind a clear color, and no line without a color.
    seen: color => (clear.test(color) ? style('body').backgroundColor : color),
    line: value => (value === '' || clear.test(value) ? 'no line' : value),
  };
}

// The widths of the labels in VS Code on a Mac, rounded up.
const labels = { Schema: 49, Query: 37, Data: 29, 'ER Diagram': 71 };

/** JSDOM has no layout, so add up what the style sheets say: the row of each tab, and where it ends. */
function placeTabs({ style, tabs }, bar) {
  const wraps = style('.tabs').flexWrap === 'wrap';
  let right = 0, row = 1;
  return tabs.map(tab => {
    const { paddingLeft, paddingRight, borderRightWidth } = style(tab), name = tab.textContent;
    const width = labels[name] + [paddingLeft, paddingRight, borderRightWidth].reduce((sum, value) => sum + parseFloat(value), 0);
    if (wraps && right && right + width > bar) {
      right = 0;
      row += 1;
    }
    right += width;
    return { name, row, right };
  });
}

test('no tab leaves the bar in a narrow editor, and four fit in one row at half the width of a screen', t => {
  // A wide list of tables gives way before the panel gets narrower than this.
  const { style } = openPage(t), least = parseFloat(style('.main-panel').minWidth);
  assert.ok(least > 0, 'the panel beside the list of tables keeps some room');
  assert.equal(style('.tabs').containerType, 'inline-size', 'the @container rules look at the width of the bar');
  for (const [bar, rows] of [[least, 2], [200, 2], [240, 1], [300, 1], [345, 1], [360, 1], [361, 1], [800, 1]]) {
    const tabs = placeTabs(openPage(t, { bar }), bar);
    assert.deepEqual(tabs.map(tab => tab.name), Object.keys(labels));
    for (const { name, right } of tabs) assert.ok(right <= bar, `${name} ends at ${right} px in a bar of ${bar} px`);
    assert.equal(tabs.at(-1).row, rows, `rows in a bar of ${bar} px`);
  }
});

test('two rows of tabs are flat, fill the bar and have a line between them', t => {
  const height = ({ style, tabs }) => ['paddingTop', 'paddingBottom'].reduce((sum, side) => sum + parseFloat(style(tabs[0])[side]), 0);
  const wide = openPage(t), narrow = openPage(t, { bar: 200 });
  assert.equal(height(narrow) * 2, height(wide), 'two rows have the padding of one');
  assert.equal(narrow.style('.tabs').rowGap, '1px');
  const [last, lastWide] = [narrow, wide].map(({ style, tabs }) => style(tabs.at(-1)));
  assert.deepEqual([last.flexGrow, lastWide.flexGrow], ['1', '']);
  assert.match(last.boxShadow, /^0 -1px /);
  assert.equal(lastWide.boxShadow, '');
});

for (const theme of Object.keys(themes)) {
  test(`the active tab looks different from the others (${theme})`, t => {
    const { win, style, seen, line, tabs } = openPage(t, { theme });
    const look = tab => {
      const { backgroundColor, color, borderBottom, textDecoration } = style(tab);
      return { background: seen(backgroundColor), color, border: line(borderBottom), underline: line(textDecoration) };
    };
    const [active, ...others] = tabs, contrast = themes[theme].contrastActiveBorder;
    assert.equal(active, win.document.querySelector('.tab.active'));
    for (const other of others) assert.notDeepEqual(look(active), look(other));
    // The underline is only for themes whose other colors don't show the active tab.
    assert.equal(look(active).underline, contrast ? `underline 2px ${contrast}` : 'no line');
    assert.equal(look(others[0]).underline, 'no line');
  });
}

for (const theme of ['dark high contrast', 'light high contrast']) {
  test(`the buttons in the ER Diagram tab have an edge (${theme})`, t => {
    const { win, style, seen } = openPage(t, { theme });
    win.initializeDiagram();
    const show = {
      'Generate ER Diagram': () => {},
      'Try Again': () => win.showDiagramError('no such table'),
      Retry: () => win.diagramManager.showError('no drawing'),
    };
    for (const [name, showButton] of Object.entries(show)) {
      showButton();
      const button = win.document.querySelector('#diagram-container button');
      assert.equal(button.textContent, name);
      const { borderTopWidth, borderTopStyle, borderTopColor } = style(button);
      assert.deepEqual([borderTopWidth, borderTopStyle], ['1px', 'solid'], name);
      assert.notEqual(seen(borderTopColor), style('body').backgroundColor, name);
    }
  });
}
