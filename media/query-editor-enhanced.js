/**
 * Enhanced Query Editor with Monaco
 * Provides syntax highlighting, formatting, and quality of life improvements
 */

/**
 * A name as the label of a suggestion. Monaco would draw a part such as `$(name)` as an icon.
 * An invisible character keeps it text.
 * @param {string} name
 */
function plainLabel(name) {
  return name.replace(/\$(?=\()/g, "$&\u200B");
}

class QueryEditor {
  constructor() {
    this.editor = null;
    this.themeObserver = null;
    this.defaultQuery = `-- Welcome to SQL Query Editor
-- Here are some example queries to get you started:

-- Basic SELECT query
SELECT * FROM your_table LIMIT 10;

-- Query with WHERE clause
SELECT column1, column2 
FROM your_table 
WHERE column1 = 'value'
ORDER BY column2 DESC;

-- Count records
SELECT COUNT(*) as total_records 
FROM your_table;

-- INSERT example
INSERT INTO your_table (column1, column2) 
VALUES ('value1', 'value2');

-- UPDATE example
UPDATE your_table 
SET column1 = 'new_value' 
WHERE column2 = 'condition';

-- DELETE example
DELETE FROM your_table 
WHERE column1 = 'value';`;
  }

  getCssVariable(name, fallback) {
    const bodyValue = getComputedStyle(document.body)
      .getPropertyValue(name)
      .trim();
    if (bodyValue) {
      return bodyValue;
    }
    return (
      getComputedStyle(document.documentElement).getPropertyValue(name).trim() ||
      fallback
    );
  }

  withAlpha(color, alphaHex, fallback) {
    const hex = color.trim().match(/^#([0-9a-f]{3,8})$/i);
    if (hex) {
      let value = hex[1];
      if (value.length === 3 || value.length === 4) {
        value = value
          .split("")
          .map((character) => character + character)
          .join("");
      }
      if (value.length === 6 || value.length === 8) {
        return `#${value.slice(0, 6)}${alphaHex}`;
      }
    }

    const rgb = color.match(
      /^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})/i
    );
    if (rgb) {
      const toHex = (value) =>
        Math.max(0, Math.min(255, Number(value)))
          .toString(16)
          .padStart(2, "0");
      return `#${toHex(rgb[1])}${toHex(rgb[2])}${toHex(rgb[3])}${alphaHex}`;
    }

    return fallback;
  }

  /** Monaco reads only hex colors and shows any other, such as rgba(), as red. */
  toHexColor(color, fallback) {
    if (color.startsWith("#")) {
      return color;
    }
    const alpha = color.match(/^rgba\(.*,\s*([\d.]+)\s*\)$/i);
    const alphaHex = Math.round((alpha ? Number(alpha[1]) : 1) * 255)
      .toString(16)
      .padStart(2, "0");
    return this.withAlpha(color, alphaHex, fallback);
  }

  getMonacoBaseTheme() {
    // In a light high contrast theme, VS Code gives the page both classes.
    if (document.body.classList.contains("vscode-high-contrast-light")) {
      return "hc-light";
    }
    if (document.body.classList.contains("vscode-high-contrast")) {
      return "hc-black";
    }
    if (document.body.classList.contains("vscode-light")) {
      return "vs";
    }
    return "vs-dark";
  }

  defineAndApplyVSCodeTheme() {
    if (!window.monaco) {
      return;
    }

    const themeName = "sqlite-intelliview-vscode-theme";
    const color = (name, fallback) =>
      this.toHexColor(this.getCssVariable(name, fallback), fallback);
    const editorBackground = color("--vscode-editor-background", "#1e1e1e");
    const editorForeground = color("--vscode-editor-foreground", "#d4d4d4");
    const lineHighlightBackground = this.withAlpha(
      editorForeground,
      "10",
      "#80808010"
    );

    // The suggestions take their backgrounds from the theme, so they need its
    // text colors too. Monaco's own can be unreadable on them.
    const selectedForeground = color(
      "--vscode-editorSuggestWidget-selectedForeground",
      color("--vscode-list-activeSelectionForeground", "#ffffff")
    );

    const base = this.getMonacoBaseTheme();
    window.monaco.editor.defineTheme(themeName, {
      base,
      inherit: true,
      // Monaco's gray for words like AND, JOIN and NULL is too pale there.
      rules:
        base === "hc-light"
          ? [{ token: "operator.sql", foreground: editorForeground }]
          : [],
      colors: {
        "editor.background": editorBackground,
        "editor.foreground": editorForeground,
        "editorGutter.background": editorBackground,
        "editorLineNumber.foreground": color(
          "--vscode-editorLineNumber-foreground",
          editorForeground
        ),
        "editorLineNumber.activeForeground": color(
          "--vscode-editorLineNumber-activeForeground",
          editorForeground
        ),
        "editorCursor.foreground": color(
          "--vscode-editorCursor-foreground",
          editorForeground
        ),
        "editor.selectionBackground": color(
          "--vscode-editor-selectionBackground",
          "#264f78"
        ),
        "editor.inactiveSelectionBackground": color(
          "--vscode-editor-inactiveSelectionBackground",
          "#3a3d41"
        ),
        "editor.lineHighlightBackground": lineHighlightBackground,
        "editor.lineHighlightBorder": "#00000000",
        "editorWidget.background": color(
          "--vscode-editorWidget-background",
          editorBackground
        ),
        "editorWidget.foreground": color(
          "--vscode-editorWidget-foreground",
          editorForeground
        ),
        "editorWidget.border": color(
          "--vscode-editorWidget-border",
          color("--vscode-panel-border", editorForeground)
        ),
        "editorSuggestWidget.background": color(
          "--vscode-editorSuggestWidget-background",
          color("--vscode-editorWidget-background", editorBackground)
        ),
        "editorSuggestWidget.border": color(
          "--vscode-editorSuggestWidget-border",
          color("--vscode-editorWidget-border", editorForeground)
        ),
        "editorSuggestWidget.foreground": color(
          "--vscode-editorSuggestWidget-foreground",
          editorForeground
        ),
        "editorSuggestWidget.highlightForeground": color(
          "--vscode-editorSuggestWidget-highlightForeground",
          editorForeground
        ),
        "editorSuggestWidget.selectedBackground": color(
          "--vscode-editorSuggestWidget-selectedBackground",
          color("--vscode-list-activeSelectionBackground", "#264f78")
        ),
        "editorSuggestWidget.selectedForeground": selectedForeground,
        "editorSuggestWidget.selectedIconForeground": color(
          "--vscode-editorSuggestWidget-selectedIconForeground",
          selectedForeground
        ),
        "editorSuggestWidget.focusHighlightForeground": color(
          "--vscode-editorSuggestWidget-focusHighlightForeground",
          selectedForeground
        ),
      },
    });
    window.monaco.editor.setTheme(themeName);
  }

  observeVSCodeThemeChanges() {
    if (this.themeObserver) {
      return;
    }

    this.themeObserver = new MutationObserver(() => {
      this.defineAndApplyVSCodeTheme();
    });
    this.themeObserver.observe(document.body, {
      attributes: true,
      attributeFilter: ["class", "style"],
    });
  }

  /**
   * Let Monaco start its web worker from the copy of the code in the page.
   * By default the worker loads the file itself, but VS Code doesn't answer
   * requests from a worker in a webview. They fail after 30 seconds, and
   * nothing that needs the worker works, such as marking invisible characters.
   */
  provideMonacoWorker() {
    let workerUrl = "";
    window.MonacoEnvironment = {
      // Monaco stops an idle worker and asks for a new one when it needs it.
      getWorker(_moduleId, label) {
        if (!workerUrl) {
          const data = document.getElementById("monaco-worker-code");
          const code = data && JSON.parse(data.textContent);
          if (!code) {
            // Monaco catches this and does the worker's tasks in the page.
            throw new Error("The page has no code for Monaco's web worker");
          }
          workerUrl = URL.createObjectURL(
            new Blob([code], { type: "text/javascript" })
          );
        }
        return new Worker(workerUrl, { name: label });
      },
    };
  }

  async waitForRequire(maxWaitMs = 5000) {
    const startTime = Date.now();
    while (
      typeof window.require !== "function" &&
      Date.now() - startTime < maxWaitMs
    ) {
      if (window.debug) {
        window.debug.debug("Monaco", "Waiting for require function...");
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    if (typeof window.require !== "function") {
      throw new Error(
        "Monaco loader did not initialize require function within timeout"
      );
    }
  }

  async init() {
    if (this.editor) {
      return;
    }
    const editorContainer = document.getElementById("query-editor-container");
    if (!editorContainer) {
      throw new Error("Query editor container not found");
    }

    if (window.debug) {
      window.debug.info("Monaco", "Initializing Monaco Editor...");
      window.debug.debug(
        "Monaco",
        "window.require available:",
        typeof window.require
      );
      window.debug.debug(
        "Monaco",
        "window.monaco available:",
        typeof window.monaco
      );
    }

    // Wait a bit for Monaco loader to be ready
    if (typeof window.require !== "function") {
      if (window.debug) {
        window.debug.debug(
          "Monaco",
          "Require not ready, waiting for Monaco loader..."
        );
      }
      await this.waitForRequire();
    }

    if (typeof window.require === "function") {
      // Use local Monaco Editor files for offline functionality
      // The loader.js is already loaded from the correct webview URI by the backend
      // We can extract the base path from the loader script source
      const loaderScript = document.querySelector('script[src*="loader.js"]');
      let monacoBasePath = "./monaco-editor/vs"; // fallback

      if (loaderScript && loaderScript.src) {
        // Extract the vs directory path from the loader script src
        monacoBasePath = loaderScript.src.replace(/\/loader\.js.*$/, "");
      }

      if (window.debug) {
        window.debug.info(
          "Monaco",
          "Configuring Monaco with base path:",
          monacoBasePath
        );
      }
      window.require.config({
        paths: {
          vs: monacoBasePath,
        },
      });

      this.provideMonacoWorker();

      if (window.debug) {
        window.debug.info("Monaco", "Loading Monaco editor main module...");
      }
      window.require(
        ["vs/editor/editor.main"],
        () => {
          if (window.debug) {
            window.debug.info(
              "Monaco",
              "Monaco editor main module loaded successfully"
            );
          }
          this.defineAndApplyVSCodeTheme();
          this.observeVSCodeThemeChanges();

          this.editor = window.monaco.editor.create(editorContainer, {
            value: this.defaultQuery,
            language: "sql",
            theme: "sqlite-intelliview-vscode-theme",
            automaticLayout: true,
            minimap: { enabled: false },
            scrollBeyondLastLine: false,
            wordWrap: "on",
            fontSize: 14,
            lineNumbers: "on",
            // VS Code lets no webview open a window, so a link would do nothing.
            links: false,
            // Monaco places its pop-ups by the size of the whole page, but the
            // panel cuts off what sticks out of it. Fixed ones are not cut off.
            fixedOverflowWidgets: true,
            // Monaco puts a box around characters that are invisible or look like
            // others, because they break a query. In quotes, they are just text.
            unicodeHighlight: { includeStrings: false },
            readOnly: false,
          });
          this.adaptMonacoToPage();
          this.registerSQLCompletions();
          this.registerSQLSnippets();
          this.registerDynamicCompletions();
          // Immediately set tables/columns if available
          if (
            Array.isArray(window._sqlTables) &&
            window._sqlTables.length === 0 &&
            typeof window.getAllDOMElements === "function"
          ) {
            // Try to extract table names from the DOM (sidebar)
            const elements = window.getAllDOMElements();
            if (elements && elements.tablesListElement) {
              const tableEls = elements.tablesListElement.querySelectorAll(
                ".table-item[data-table]"
              );
              window._sqlTables = Array.from(tableEls)
                .map((el) => el.getAttribute("data-table"))
                .filter(Boolean);
              if (window.debug) {
                window.debug.debug(
                  "Monaco",
                  "Fallback: Extracted tables from DOM:",
                  window._sqlTables
                );
              }
            }
          }
          if (
            Array.isArray(window._sqlColumns) &&
            window._sqlColumns.length === 0 &&
            typeof window.getCurrentState === "function"
          ) {
            // Try to extract columns from state (if available)
            const state = window.getCurrentState();
            if (state && Array.isArray(state.currentColumns)) {
              window._sqlColumns = state.currentColumns;
              if (window.debug) {
                window.debug.debug(
                  "Monaco",
                  "Fallback: Extracted columns from state:",
                  window._sqlColumns
                );
              }
            }
          }
          // Log what we have
          if (window.debug) {
            window.debug.debug(
              "Monaco",
              "Tables after init:",
              window._sqlTables
            );
            window.debug.debug(
              "Monaco",
              "Columns after init:",
              window._sqlColumns
            );
          }
        },
        (error) => {
          if (window.debug) {
            window.debug.error(
              "Monaco",
              "Failed to load Monaco editor:",
              error
            );
            window.debug.error("Monaco", "Base path was:", monacoBasePath);
          }
          throw new Error(
            `Failed to load Monaco Editor: ${error.message || error}`
          );
        }
      );
    } else {
      if (window.debug) {
        window.debug.warn(
          "Monaco",
          "window.require not available, Monaco Editor will not be initialized"
        );
        window.debug.debug(
          "Monaco",
          "Available globals:",
          Object.keys(window).filter((k) => k.toLowerCase().includes("monaco"))
        );
      }
      throw new Error("Monaco Editor require function not available");
    }
  }

  /** Change what Monaco does by default where it doesn't fit this page. */
  adaptMonacoToPage() {
    const { editor, languages, KeyCode, KeyMod } = window.monaco;

    // The page runs the query for these keys (see events.js). For two of them,
    // Monaco would also add an empty line. Let it only close its suggestions.
    const { CtrlCmd, WinCtrl, Shift } = KeyMod;
    for (const keys of [CtrlCmd, WinCtrl, CtrlCmd | Shift, WinCtrl | Shift]) {
      editor.addKeybindingRule({
        keybinding: keys | KeyCode.Enter,
        command: "hideSuggestWidget",
        when: "editorTextFocus",
      });
    }

    // In SQLite, a name can contain "$". Monaco would end the word there and
    // write a suggestion for "a$" behind these letters instead of over them.
    // This is Monaco's own pattern for a word, with "$" allowed.
    languages.setLanguageConfiguration("sql", {
      wordPattern: /(-?\d*\.\d\w*)|([^\s`~!@#%^&*()\-=+[{\]}\\|;:'",.<>/?]+)/g,
    });

    // Above a text with over 1000 marked characters, Monaco shows a button that
    // stops the marking. It would only change a setting that nothing reads.
    for (const kind of ["Ambiguous", "Invisible"]) {
      editor.registerCommand(
        `editor.action.unicodeHighlight.disableHighlightingOf${kind}Characters`,
        () => {
          const option = `${kind.toLowerCase()}Characters`;
          this.editor.updateOptions({ unicodeHighlight: { [option]: false } });
        }
      );
    }
  }

  registerSQLCompletions() {
    if (!window.monaco) {
      return;
    }
    const keywords = [
      "SELECT",
      "FROM",
      "WHERE",
      "INSERT",
      "INTO",
      "VALUES",
      "UPDATE",
      "SET",
      "DELETE",
      "CREATE",
      "TABLE",
      "ALTER",
      "DROP",
      "JOIN",
      "LEFT",
      "RIGHT",
      "INNER",
      "OUTER",
      "ON",
      "AS",
      "AND",
      "OR",
      "NOT",
      "NULL",
      "ORDER",
      "BY",
      "GROUP",
      "HAVING",
      "LIMIT",
      "OFFSET",
      "DISTINCT",
      "COUNT",
      "AVG",
      "MIN",
      "MAX",
      "SUM",
      "PRIMARY",
      "KEY",
      "FOREIGN",
      "REFERENCES",
      "DEFAULT",
      "UNIQUE",
      "CHECK",
      "INDEX",
      "VIEW",
      "TRIGGER",
      "IF",
      "EXISTS",
      "CASE",
      "WHEN",
      "THEN",
      "ELSE",
      "END",
    ];
    window.monaco.languages.registerCompletionItemProvider("sql", {
      provideCompletionItems: () => {
        const suggestions = keywords.map((word) => ({
          label: word,
          kind: window.monaco.languages.CompletionItemKind.Keyword,
          insertText: word,
        }));
        return { suggestions };
      },
      triggerCharacters: [" ", ".", "(", ","],
    });
  }

  registerSQLSnippets() {
    if (!window.monaco) {
      return;
    }
    const snippets = [
      {
        label: "SELECT * FROM ...",
        kind: window.monaco.languages.CompletionItemKind.Snippet,
        insertText: "SELECT * FROM ${1:table} WHERE ${2:condition};",
        insertTextRules:
          window.monaco.languages.CompletionItemInsertTextRule.InsertAsSnippet,
        documentation: "Basic SELECT statement",
      },
      {
        label: "INSERT INTO ...",
        kind: window.monaco.languages.CompletionItemKind.Snippet,
        insertText:
          "INSERT INTO ${1:table} (${2:columns}) VALUES (${3:values});",
        insertTextRules:
          window.monaco.languages.CompletionItemInsertTextRule.InsertAsSnippet,
        documentation: "Basic INSERT statement",
      },
      {
        label: "UPDATE ... SET ...",
        kind: window.monaco.languages.CompletionItemKind.Snippet,
        insertText:
          "UPDATE ${1:table} SET ${2:column} = ${3:value} WHERE ${4:condition};",
        insertTextRules:
          window.monaco.languages.CompletionItemInsertTextRule.InsertAsSnippet,
        documentation: "Basic UPDATE statement",
      },
      {
        label: "DELETE FROM ...",
        kind: window.monaco.languages.CompletionItemKind.Snippet,
        insertText: "DELETE FROM ${1:table} WHERE ${2:condition};",
        insertTextRules:
          window.monaco.languages.CompletionItemInsertTextRule.InsertAsSnippet,
        documentation: "Basic DELETE statement",
      },
    ];
    window.monaco.languages.registerCompletionItemProvider("sql", {
      provideCompletionItems: () => ({ suggestions: snippets }),
    });
  }

  /**
   * Register dynamic completions for table and column names
   * Uses window._sqlTables and window._sqlColumns (populated from events.js)
   */
  registerDynamicCompletions() {
    if (!window.monaco) {
      return;
    }
    window.monaco.languages.registerCompletionItemProvider("sql", {
      triggerCharacters: [" ", ".", "(", ","],
      provideCompletionItems: (model, position) => {
        const textUntilPosition = model.getValueInRange({
          startLineNumber: 1,
          startColumn: 1,
          endLineNumber: position.lineNumber,
          endColumn: position.column,
        });
        // Table name completions after FROM, JOIN, INTO, UPDATE, etc.
        // The first letters of the name can be there already. A keyword follows
        // after DESC, ALTER, and an UPDATE as in "DO UPDATE SET" or "AFTER UPDATE ON".
        const tableTriggers =
          /\b(FROM|JOIN|INTO|(?<!\b(DO|ON|OF|AFTER|BEFORE)\s+)UPDATE|TABLE|DESCRIBE|TRUNCATE|REFERENCES)\s+[\w$\u0080-\uffff]*$/i;
        if (tableTriggers.test(textUntilPosition)) {
          const tables = Array.isArray(window._sqlAllTables)
            ? window._sqlAllTables
            : [];
          if (window.debug) {
            window.debug.debug(
              "Monaco",
              "Table completions triggered. Tables:",
              tables
            );
          }
          return {
            suggestions: tables.map((name) => ({
              label: plainLabel(name),
              filterText: name,
              kind: window.monaco.languages.CompletionItemKind.Struct,
              insertText: name,
              detail: "Table name",
            })),
          };
        }
        // Column name completions after SELECT, WHERE, ON, etc.
        const columnTriggers =
          /\b(SELECT|WHERE|ON|AND|OR|ORDER BY|GROUP BY|HAVING|SET)\s+([\w, ]*)$/i;
        if (columnTriggers.test(textUntilPosition)) {
          // Always aggregate all columns from all tables for completions
          let columns = Object.values(window._sqlTableColumns || {}).flat();
          // Remove duplicates
          columns = Array.from(new Set(columns));
          if (window.debug) {
            window.debug.debug(
              "Monaco",
              "Column completions triggered. Columns (all tables):",
              columns
            );
          }
          return {
            suggestions: columns.map((name) => ({
              label: plainLabel(name),
              filterText: name,
              kind: window.monaco.languages.CompletionItemKind.Field,
              insertText: name,
              detail: "Column name",
            })),
          };
        }
        return { suggestions: [] };
      },
    });
  }

  clearEditor() {
    if (this.editor) {
      this.editor.setValue("");
    }
  }

  getValue() {
    return this.editor ? this.editor.getValue() : "";
  }

  setValue(value) {
    if (this.editor) {
      this.editor.setValue(value);
    }
  }
}

// Export for use in other modules
window.QueryEditor = QueryEditor;

// Function to connect existing query buttons to the enhanced editor
// (events.js runs the query for the Execute button and for Ctrl+Enter)
function connectQueryButtons() {
  if (window.debug) {
    window.debug.debug(
      "QueryEditor",
      "Connecting query buttons to enhanced editor..."
    );
  }

  // Clear button
  const clearBtn = document.getElementById("clear-query");
  if (clearBtn) {
    clearBtn.addEventListener("click", () => {
      if (window.debug) {
        window.debug.debug("QueryEditor", "Clear button clicked");
      }
      if (window.queryEditor && window.queryEditor.clearEditor) {
        window.queryEditor.clearEditor();
      }
    });
    if (window.debug) {
      window.debug.debug("QueryEditor", "Clear button connected");
    }
  }
}

// Export for use in main.js
window.connectQueryButtons = connectQueryButtons;

// Global helper functions for debugging and manual fixes
window.refreshQueryEditor = function () {
  if (window.queryEditor && window.queryEditor.refreshEditor) {
    window.queryEditor.refreshEditor();
  } else {
    if (window.debug) {
      window.debug.warn(
        "QueryEditor",
        "Query editor not available for refresh"
      );
    }
  }
};

window.focusQueryEditor = function () {
  if (window.queryEditor && window.queryEditor.focusEditor) {
    return window.queryEditor.focusEditor();
  } else {
    if (window.debug) {
      window.debug.warn("QueryEditor", "Query editor not available for focus");
    }
    return false;
  }
};

window.getQueryEditorStatus = function () {
  if (window.queryEditor) {
    return {
      hasEditor: !!window.queryEditor.editor,
      hasFocus: window.queryEditor.editor
        ? window.queryEditor.editor.hasTextFocus()
        : false,
      isInitialized: window.queryEditor.isInitialized,
      value: window.queryEditor.editor
        ? window.queryEditor.editor.getValue()
        : null,
    };
  }
  return { error: "Query editor not available" };
};

if (window.debug) {
  window.debug.debug("QueryEditor", "Global helper functions loaded");
  window.debug.debug(
    "QueryEditor",
    "  - window.refreshQueryEditor() - Refresh the editor if unresponsive"
  );
  window.debug.debug(
    "QueryEditor",
    "  - window.focusQueryEditor() - Focus the editor"
  );
  window.debug.debug(
    "QueryEditor",
    "  - window.getQueryEditorStatus() - Get editor status"
  );
  window.debug.debug(
    "QueryEditor",
    "  - window.refreshQueryEditor() - Manual refresh helper"
  );
}

// Emergency global function to fix unresponsive editor
window.emergencyFixEditor = function () {
  if (window.debug) {
    window.debug.error(
      "QueryEditor",
      "EMERGENCY: Attempting to fix unresponsive Monaco editor"
    );
  }
  if (window.queryEditor) {
    if (window.queryEditor.nuclearEditorRestore) {
      window.queryEditor.nuclearEditorRestore();
    } else if (window.queryEditor.refreshEditor) {
      window.queryEditor.refreshEditor();
    } else {
      if (window.debug) {
        window.debug.error(
          "QueryEditor",
          "EMERGENCY: No recovery methods available"
        );
      }
    }
  } else {
    if (window.debug) {
      window.debug.error("QueryEditor", "EMERGENCY: Query editor not found");
    }
  }
};

if (window.debug) {
  window.debug.debug("QueryEditor", "Emergency functions loaded");
  window.debug.debug(
    "QueryEditor",
    "  - window.emergencyFixEditor() - Nuclear editor restoration"
  );
  window.debug.debug(
    "QueryEditor",
    "  - window.emergencyFixEditor() - Emergency recovery helper"
  );
}

// Listen for table/column info from events.js
window._sqlTables = [];
window._sqlColumns = [];

// --- Robust SQL Completion State ---
window._sqlAllTables = [];
window._sqlTableColumns = {};
window._sqlCurrentTable = null;

(function ensureCompletionsSync() {
  // Patch displayTablesList
  const origDisplayTablesList = window.displayTablesList;
  window.displayTablesList = function (tables) {
    window._sqlAllTables = Array.isArray(tables)
      ? tables.map((t) => (typeof t === "string" ? t : t.name))
      : [];
    if (typeof origDisplayTablesList === "function") {
      return origDisplayTablesList.apply(this, arguments);
    }
  };
  // Patch displayTableSchema
  const origDisplayTableSchema = window.displayTableSchema;
  window.displayTableSchema = function (data, columns, foreignKeys) {
    // Try to get the current table name from state
    let tableName = null;
    if (typeof window.getCurrentTableName === "function") {
      tableName = window.getCurrentTableName();
      window._sqlCurrentTable = tableName;
    }
    if (tableName && Array.isArray(columns)) {
      window._sqlTableColumns[tableName] = columns;
    }
    if (typeof origDisplayTableSchema === "function") {
      return origDisplayTableSchema.apply(this, arguments);
    }
  };
})();

// --- Update completions to use all tables and current table columns ---

// Listen for databaseInfo and use tableColumns for completions
window.addEventListener("message", function (event) {
  const message = event.data;
  if (message && message.type === "databaseInfo" && message.tableColumns) {
    window._sqlAllTables = Array.isArray(message.tables)
      ? message.tables.map((t) => (typeof t === "string" ? t : t.name))
      : [];
    window._sqlTableColumns = message.tableColumns;
    // Optionally set current table to first table
    if (window._sqlAllTables.length > 0) {
      window._sqlCurrentTable = window._sqlAllTables[0];
    }
    if (window.debug) {
      window.debug.debug(
        "Monaco",
        "Populated completions from backend (event listener):",
        window._sqlAllTables,
        window._sqlTableColumns
      );
    }
  }
});
