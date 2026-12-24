// @ts-check

/**
 * Event handling for the SQLite IntelliView
 */

/**
 * Shared extension -> webview message contract (type-only import for editor tooling).
 * Runtime handling still uses a local guard because this file is loaded directly in the webview.
 * @typedef {import("../src/webviewMessages").ExtensionToWebviewMessage} ExtensionToWebviewMessage
 */

/**
 * Keep this in sync with `EXTENSION_TO_WEBVIEW_TYPES` in `src/webviewMessages.ts`
 * (the canonical list used by the extension-side runtime guard).
 * Update both locations when adding/removing extension -> webview message types.
 * @type {Set<string>}
 */
const EXTENSION_TO_WEBVIEW_MESSAGE_TYPES = new Set([
  "update",
  "databaseLoadError",
  "databaseReloaded",
  "externalDatabaseChanged",
  "databaseInfo",
  "tableData",
  "tableRowCount",
  "tableColumnInfo",
  "tableDataDelta",
  "queryResult",
  "tableSchema",
  "erDiagram",
  "erDiagramProgress",
  "error",
  "cellUpdateSuccess",
  "cellUpdateError",
  "deleteRowSuccess",
  "deleteRowError",
  "deleteRowsSuccess",
  "deleteRowsError",
  "downloadBlobResult",
  "maximizeSidebar",
]);

/**
 * Narrow raw extension messages before switching on `type`.
 * @param {unknown} value
 * @returns {value is ExtensionToWebviewMessage}
 */
function isExtensionToWebviewMessage(value) {
  return (
    !!value &&
    typeof value === "object" &&
    "type" in value &&
    typeof (/** @type {{type?: unknown}} */ (value).type) === "string" &&
    EXTENSION_TO_WEBVIEW_MESSAGE_TYPES.has(
      /** @type {{type: string}} */ (value).type,
    )
  );
}

/**
 * Initialize all event listeners
 */
/**
 * Handle error message
 * @param {Object} message - Error message
 */
function handleError(message) {
  // Reset connect button state on error
  const elements = getAllDOMElements ? getAllDOMElements() : {};
  if (elements.connectBtn) {
    elements.connectBtn.disabled = false;
    elements.connectBtn.classList.remove("connecting", "connected");
    elements.connectBtn.innerHTML = "Connect with Key";
  }

  if (message.failedTable) {
    handleTableLoadError(message);
    return;
  }
  if (typeof showError !== "undefined") {
    showError(message.message);
  }
  if (message.failedSchema) {
    displaySchemaLoadError(message.failedSchema, message.reason || message.message);
  }
}

/**
 * Used to guard against duplicate global event listener registration.
 * @type {boolean|undefined}
 */
window._eventListenersInitialized;

/**
 * Initialize all event listeners
 */
function initializeEventListeners() {
  // Enhanced diagnostic: log each call, guard state, and stack trace
  if (window.debug) {
    window.debug.debug(
      `[events.js] initializeEventListeners called. Guard: ${
        window["_eventListenersInitialized"]
      }, Stack: ${new Error().stack}`,
    );
  }
  /** @type {any} */
  if (window["_eventListenersInitialized"]) {
    return;
  }
  // Register global event listeners only once per webview lifecycle
  window.addEventListener("message", handleExtensionMessage);
  // Use capture so shortcuts still work when focused components (e.g. Monaco) stop bubbling.
  document.removeEventListener("keydown", handleGlobalKeyboard);
  document.addEventListener("keydown", handleGlobalKeyboard, true);
  document.addEventListener("focusin", updateCellQuestions);
  document.addEventListener("focusout", updateCellQuestions);

  // If we previously hard-reloaded (non-VS Code fallback), restore any snapshot
  // before we start wiring up UI behaviors.
  restoreFallbackReloadSnapshotOnce();

  const elements = getAllDOMElements ? getAllDOMElements() : {};

  // Connect button
  if (elements.connectBtn) {
    elements.connectBtn.addEventListener("click", handleConnect);
  }

  // Execute query button
  if (elements.executeQueryBtn) {
    elements.executeQueryBtn.addEventListener("click", handleExecuteQuery);
  }

  // Clear query button
  if (elements.clearQueryBtn) {
    elements.clearQueryBtn.addEventListener("click", () => {
      if (
        /** @type {any} */ (window).queryEditor &&
        /** @type {any} */ (window).queryEditor.clearEditor
      ) {
        /** @type {any} */ (window).queryEditor.clearEditor();
      }
    });
  }

  // Tab switching
  if (elements.tabs) {
    elements.tabs.forEach((tab) => {
      tab.addEventListener("click", () => {
        if (typeof switchTab !== "undefined") {
          switchTab(tab.dataset.tab);
        }
        if (typeof updateState !== "undefined") {
          updateState({ activeTab: tab.dataset.tab });
        }

        // Lazy-load schema only when the Schema tab is opened.
        if (tab.dataset.tab === "schema") {
          const state =
            typeof getCurrentState === "function" ? getCurrentState() : {};
          const selected = state.selectedTable || state.activeTable || null;
          if (
            selected &&
            typeof selected === "string" &&
            !selected.startsWith("Results (") &&
            window.vscode &&
            typeof window.vscode.postMessage === "function"
          ) {
            window.vscode.postMessage({
              type: "getTableSchema",
              tableName: selected,
              key: state.encryptionKey,
            });
          }
        }
      });
    });
  }

  // Connection help button
  const connectionHelpBtn = document.getElementById("connection-help-btn");
  if (connectionHelpBtn) {
    connectionHelpBtn.addEventListener("click", () => {
      if (typeof showConnectionHelp !== "undefined") {
        showConnectionHelp();
      }
    });
  }

  // Main help button
  const mainHelpBtn = document.getElementById("main-help-btn");
  if (mainHelpBtn) {
    mainHelpBtn.addEventListener("click", () => {
      if (typeof showKeyboardShortcuts !== "undefined") {
        showKeyboardShortcuts();
      }
    });
  }

  window["_eventListenersInitialized"] = true;
  if (window.debug) {
    window.debug.debug(
      "[events.js] Event listeners registered. Guard set to true.",
    );
  }
}

/**
 * Handle global keyboard shortcuts
 * @param {KeyboardEvent} e - Keyboard event
 */
function handleGlobalKeyboard(e) {
  const isCtrlOrCmd = e.ctrlKey || e.metaKey;
  const keyLower = typeof e.key === "string" ? e.key.toLowerCase() : "";
  const isKeyR = e.code === "KeyR" || keyLower === "r";

  // Ctrl/Cmd + Enter to execute query
  const isEnter =
    e.key === "Enter" || e.code === "Enter" || e.code === "NumpadEnter";
  if (isCtrlOrCmd && isEnter) {
    e.preventDefault();
    handleExecuteQuery();
  }

  // Ctrl/Cmd + K to clear query
  const isKeyK = e.code === "KeyK" || keyLower === "k";
  if (isCtrlOrCmd && isKeyK) {
    e.preventDefault();
    // Clear query through the Monaco editor if available
    if (window.queryEditor && window.queryEditor.clearEditor) {
      window.queryEditor.clearEditor();
    }
  }

  // Ctrl/Cmd + F to focus search in active table
  const isKeyF = e.code === "KeyF" || keyLower === "f";
  if (isCtrlOrCmd && isKeyF) {
    // VS Code may also bind Cmd/Ctrl+F; best-effort capture inside the webview.
    e.preventDefault();
    e.stopPropagation();

    const findSearchInput = () => {
      const activePanel = document.querySelector(".tab-panel.active");
      if (activePanel) {
        const input = activePanel.querySelector(".search-input");
        if (input) {
          return input;
        }
      }
      const dataPanel = document.getElementById("data-panel");
      if (dataPanel) {
        const input = dataPanel.querySelector(".search-input");
        if (input) {
          return input;
        }
      }
      return document.querySelector(".search-input");
    };

    const searchInput = findSearchInput();
    if (searchInput && searchInput instanceof HTMLInputElement) {
      searchInput.focus();
      searchInput.select();
    }
  }

  // "/" to focus table search (works even when Cmd/Ctrl+F is intercepted by VS Code).
  if (!isCtrlOrCmd && !e.altKey && keyLower === "/") {
    const target = e.target instanceof HTMLElement ? e.target : null;
    if (target && target.matches("input, textarea, [contenteditable='true']")) {
      return;
    }
    const dataPanel = document.getElementById("data-panel");
    if (dataPanel && dataPanel.classList.contains("active")) {
      const searchInput = dataPanel.querySelector(".search-input");
      if (searchInput && searchInput instanceof HTMLInputElement) {
        e.preventDefault();
        e.stopPropagation();
        searchInput.focus();
        searchInput.select();
      }
    }
  }

  // Ctrl/Cmd + Shift + R to refresh database view
  if (isCtrlOrCmd && e.shiftKey && !e.altKey && isKeyR) {
    e.preventDefault();
    refreshDatabaseView();
  }

  // Ctrl/Cmd + Alt/Option + R to hard reload database connection
  if (isCtrlOrCmd && e.altKey && !e.shiftKey && isKeyR) {
    e.preventDefault();
    reloadDatabaseConnection();
  }

  // Escape to close notifications
  if (e.key === "Escape" || e.code === "Escape") {
    document.querySelectorAll(".notification").forEach((n) => n.remove());
  }
}

function refreshDatabaseView(options = {}) {
  const includeDatabaseInfo = options.includeDatabaseInfo !== false;
  const state = typeof getCurrentState === "function" ? getCurrentState() : {};
  const key =
    typeof state.encryptionKey === "string" ? state.encryptionKey : "";

  if (
    includeDatabaseInfo &&
    window.vscode &&
    typeof window.vscode.postMessage === "function"
  ) {
    window.vscode.postMessage({ type: "requestDatabaseInfo", key });
  }

  // Best-effort: refresh the currently active/selected table contents too.
  const tableName = state.selectedTable || state.activeTable || null;
  if (
    typeof tableName === "string" &&
    tableName &&
    !tableName.startsWith("Results (") &&
    typeof window.openTableTab === "function"
  ) {
    // Without a page: the table keeps its page and its place. With one, it would start at the top.
    window.openTableTab(tableName);

    // The rows wait until an open cell is saved or cancelled. That cell can be out of view.
    const wrapper = document.querySelector("#data-panel.active .enhanced-table-wrapper");
    if (wrapper && openCellInputs(wrapper).length) {
      askToFinishEditing(wrapper, "Save or cancel the cell edit to see the current rows.");
    }
  }
}

function reloadDatabaseConnection() {
  const state = typeof getCurrentState === "function" ? getCurrentState() : {};
  const key =
    typeof state.encryptionKey === "string" ? state.encryptionKey : "";

  if (window.vscode && typeof window.vscode.postMessage === "function") {
    window.vscode.postMessage({ type: "reloadDatabase", key });
    return;
  }

  // Fallback: reload the webview UI if the VS Code API isn't available.
  const doReload = () => {
    try {
      window.location.reload();
    } catch (_) {
      // ignore
    }
  };

  const persistThenReload = () => {
    const saved = persistFallbackReloadSnapshot();
    if (saved) {
      doReload();
      return;
    }

    // If we couldn't persist, require an explicit second confirmation.
    showConfirmDialog({
      message:
        "Could not save your current state before reloading.\n\nReload anyway? Unsaved query/editor content may be lost.",
      confirmText: "Reload Anyway",
      cancelText: "Cancel",
      onConfirm: doReload,
      onCancel: clearFallbackReloadSnapshot,
    });
  };

  showConfirmDialog({
    message:
      "Hard reload will refresh the UI.\n\nContinue? Non-sensitive UI state will be saved and restored when possible. For safety, encryption keys and query text are not persisted.",
    confirmText: "Reload",
    cancelText: "Cancel",
    onConfirm: persistThenReload,
    onCancel: clearFallbackReloadSnapshot,
  });
}

const FALLBACK_RELOAD_SNAPSHOT_KEY = "sqlite-intelliview:reloadSnapshot:v1";

function showConfirmDialog({
  message,
  confirmText,
  cancelText,
  onConfirm,
  onCancel,
}) {
  try {
    const overlay = document.createElement("div");
    overlay.className = "confirm-dialog-overlay";

    const dialog = document.createElement("div");
    dialog.className = "confirm-dialog";

    const messageEl = document.createElement("div");
    messageEl.className = "confirm-dialog-message";
    messageEl.textContent = String(message || "");

    const buttonsEl = document.createElement("div");
    buttonsEl.className = "confirm-dialog-buttons";

    const cancelBtn = document.createElement("button");
    cancelBtn.className = "confirm-dialog-btn confirm-dialog-btn-cancel";
    cancelBtn.textContent = cancelText || "Cancel";

    const confirmBtn = document.createElement("button");
    confirmBtn.className = "confirm-dialog-btn confirm-dialog-btn-confirm";
    confirmBtn.textContent = confirmText || "OK";

    buttonsEl.appendChild(cancelBtn);
    buttonsEl.appendChild(confirmBtn);
    dialog.appendChild(messageEl);
    dialog.appendChild(buttonsEl);
    overlay.appendChild(dialog);

    const closeDialog = () => {
      overlay.remove();
      document.removeEventListener("keydown", onKeyDown, true);
    };

    const cancel = () => {
      closeDialog();
      if (typeof onCancel === "function") {
        onCancel();
      }
    };

    const confirm = () => {
      closeDialog();
      if (typeof onConfirm === "function") {
        onConfirm();
      }
    };

    cancelBtn.addEventListener("click", cancel);
    confirmBtn.addEventListener("click", confirm);
    overlay.addEventListener("click", (e) => {
      if (e.target === overlay) {
        cancel();
      }
    });

    const onKeyDown = (e) => {
      if (e.key === "Escape") {
        e.preventDefault();
        cancel();
      }
    };
    document.addEventListener("keydown", onKeyDown, true);

    document.body.appendChild(overlay);
    confirmBtn.focus();
  } catch (_) {
    // Last resort: native confirm.
    if (typeof window.confirm === "function") {
      const ok = window.confirm(String(message || ""));
      if (ok) {
        if (typeof onConfirm === "function") {
          onConfirm();
        }
      } else if (typeof onCancel === "function") {
        onCancel();
      }
    } else if (typeof onConfirm === "function") {
      onConfirm();
    }
  }
}

function clearFallbackReloadSnapshot() {
  try {
    if (typeof sessionStorage !== "undefined") {
      sessionStorage.removeItem(FALLBACK_RELOAD_SNAPSHOT_KEY);
    }
  } catch (_) {
    // ignore
  }
}

function buildFallbackReloadSnapshot() {
  const state = typeof getCurrentState === "function" ? getCurrentState() : {};

  // `getCurrentState()` contains non-serializable caches (e.g. Maps). Persist only a safe subset.
  const safeState = {};
  [
    "databasePath",
    "openTables",
    "activeTable",
    "selectedTable",
    "activeTab",
    "isConnected",
    "connectionError",
    "queryHistory",
    "currentPage",
    "pageSize",
    "allTables",
    "tabOrder",
    "tabGroups",
  ].forEach((k) => {
    if (state && Object.prototype.hasOwnProperty.call(state, k)) {
      safeState[k] = state[k];
    }
  });

  // Capture query editor view state (cursor/selection/scroll) only.
  // Avoid persisting query text (may contain secrets).
  /** @type {any} */
  let queryEditorSnapshot = null;
  try {
    const qe = /** @type {any} */ (window).queryEditor;
    const editor = qe && qe.editor ? qe.editor : null;
    if (editor && typeof editor.getValue === "function") {
      queryEditorSnapshot = {
        viewState:
          typeof editor.saveViewState === "function"
            ? editor.saveViewState()
            : null,
      };
    } else if (qe && typeof qe.getValue === "function") {
      queryEditorSnapshot = { viewState: null };
    }
  } catch (_) {
    // ignore
  }

  // Normalize via JSON round-trip (drops unsupported types).
  let normalizedState = safeState;
  try {
    normalizedState = JSON.parse(JSON.stringify(safeState));
  } catch (_) {
    // ignore
  }

  // Ensure we never persist encryptionKey, even if it was added by future changes.
  try {
    if (normalizedState && typeof normalizedState === "object") {
      delete normalizedState.encryptionKey;
    }
  } catch (_) {
    // ignore
  }

  let normalizedQuery = queryEditorSnapshot;
  try {
    normalizedQuery = queryEditorSnapshot
      ? JSON.parse(JSON.stringify(queryEditorSnapshot))
      : null;
  } catch (_) {
    normalizedQuery = null;
  }

  return {
    version: 1,
    savedAt: Date.now(),
    state: normalizedState,
    queryEditor: normalizedQuery,
  };
}

function persistFallbackReloadSnapshot() {
  try {
    if (typeof sessionStorage === "undefined") {
      return false;
    }
    const snapshot = buildFallbackReloadSnapshot();
    sessionStorage.setItem(
      FALLBACK_RELOAD_SNAPSHOT_KEY,
      JSON.stringify(snapshot),
    );
    return true;
  } catch (_) {
    return false;
  }
}

function restoreFallbackReloadSnapshotOnce() {
  /** @type {any} */ const win = window;
  if (win.__fallbackReloadSnapshotRestored === true) {
    return;
  }
  win.__fallbackReloadSnapshotRestored = true;

  if (typeof sessionStorage === "undefined") {
    return;
  }

  let raw = "";
  try {
    raw = sessionStorage.getItem(FALLBACK_RELOAD_SNAPSHOT_KEY) || "";
  } catch (_) {
    raw = "";
  }
  if (!raw) {
    return;
  }

  /** @type {any} */
  let snapshot = null;
  try {
    snapshot = JSON.parse(raw);
  } catch (_) {
    clearFallbackReloadSnapshot();
    return;
  }

  const maxAgeMs = 10 * 60 * 1000;
  const savedAt =
    snapshot && typeof snapshot.savedAt === "number" ? snapshot.savedAt : 0;
  if (
    !snapshot ||
    snapshot.version !== 1 ||
    (savedAt && Date.now() - savedAt > maxAgeMs)
  ) {
    clearFallbackReloadSnapshot();
    return;
  }

  // Sanitize older snapshots defensively (never restore secrets).
  try {
    if (snapshot && snapshot.state && typeof snapshot.state === "object") {
      delete snapshot.state.encryptionKey;
    }
    if (
      snapshot &&
      snapshot.queryEditor &&
      typeof snapshot.queryEditor === "object"
    ) {
      delete snapshot.queryEditor.value;
    }
  } catch (_) {
    // ignore
  }

  // Remove immediately to avoid repeat restores; keep it in-memory for delayed editor init.
  clearFallbackReloadSnapshot();
  win.__pendingFallbackReloadSnapshot = snapshot;

  // Restore basic state early (query editor restores later once Monaco is ready).
  try {
    if (snapshot.state && typeof window.updateState === "function") {
      window.updateState(snapshot.state, {
        renderTabs: true,
        renderSidebar: true,
        persistState: "none",
      });
    }
  } catch (_) {
    // ignore
  }

  restorePendingQueryEditorSnapshot();
}

function restorePendingQueryEditorSnapshot() {
  /** @type {any} */ const win = window;
  const snapshot = win.__pendingFallbackReloadSnapshot;
  if (!snapshot || !snapshot.queryEditor) {
    return;
  }

  const attemptRestore = (attempt) => {
    const qe = /** @type {any} */ (window).queryEditor;
    const editor = qe && qe.editor ? qe.editor : null;
    if (!editor || typeof editor.getValue !== "function") {
      if (attempt < 120) {
        setTimeout(() => attemptRestore(attempt + 1), 100);
      }
      return;
    }

    try {
      if (
        snapshot.queryEditor.viewState &&
        typeof editor.restoreViewState === "function"
      ) {
        editor.restoreViewState(snapshot.queryEditor.viewState);
      }

      if (typeof editor.focus === "function") {
        editor.focus();
      }
    } catch (_) {
      // ignore
    } finally {
      win.__pendingFallbackReloadSnapshot = null;
    }
  };

  attemptRestore(0);
}

/**
 * Handle messages from the VS Code extension
 * @param {MessageEvent} event - Message event
 */
function handleExtensionMessage(event) {
  const rawMessage = event.data;
  if (!isExtensionToWebviewMessage(rawMessage)) {
    if (window.debug) {
      window.debug.debug("[Events] Ignoring invalid extension message");
    }
    return;
  }
  const message = rawMessage;
  if (window.debug) {
    window.debug.debug(`[Events] Received message: ${message.type}`);
  }

  // Some errors should force the sidebar open so the user can enter a key, etc.
  if (
    message &&
    (message.type === "maximizeSidebar" ||
      message.type === "databaseLoadError" ||
      (message.type === "error" &&
        typeof message.message === "string" &&
        message.message.includes("Database appears to be encrypted")))
  ) {
    if (
      window.resizableSidebar &&
      typeof window.resizableSidebar.setMinimized === "function"
    ) {
      window.resizableSidebar.setMinimized(false);
    }
  }

  switch (message.type) {
    case "update":
      handleUpdate(message);
      break;
    case "databaseReloaded":
      // Refresh the active table without re-requesting databaseInfo (it was just reloaded).
      refreshDatabaseView({ includeDatabaseInfo: false });
      break;
    case "databaseInfo":
      handleDatabaseInfo(message);
      break;
    case "tableData":
      handleTableData(message);
      break;
    case "tableRowCount":
      handleTableRowCount(message);
      break;
    case "tableColumnInfo":
      handleTableColumnInfo(message);
      break;
    case "tableDataDelta":
      handleTableDataDelta(message);
      break;
    case "queryResult":
      handleQueryResult(message);
      break;
    case "tableSchema":
      handleTableSchema(message);
      break;
    case "erDiagram":
      handleERDiagram(message);
      break;
    case "erDiagramProgress":
      handleERDiagramProgress(message);
      break;
    case "error":
      handleError(message);
      break;
    case "cellUpdateSuccess":
      handleCellUpdateSuccess(message);
      break;
    case "cellUpdateError":
      handleCellUpdateError(message);
      break;
    case "deleteRowsSuccess":
      handleRowsDeletionResult(message, true);
      break;
    case "deleteRowsError":
      handleRowsDeletionResult(message, false);
      break;
    case "deleteRowSuccess":
      handleDeleteRowSuccess(message);
      break;
    case "deleteRowError":
      handleDeleteRowError(message);
      break;
    case "databaseLoadError":
      if (typeof showError !== "undefined") {
        showError(message.error || "Failed to load database");
      }
      break;
    case "downloadBlobResult":
      if (typeof hideLoading === "function") {
        hideLoading();
      }
      if (message && message.canceled) {
        // no-op (user canceled save dialog)
        break;
      }
      if (message && message.success) {
        if (typeof showSuccess !== "undefined") {
          const bytes =
            typeof message.bytes === "number" ? message.bytes : undefined;
          showSuccess(
            bytes
              ? `Blob saved (${bytes.toLocaleString()} bytes)`
              : "Blob saved",
          );
        }
      } else {
        if (typeof showError !== "undefined") {
          showError(message.message || "Failed to save blob");
        }
      }
      break;
    default:
      if (window.debug) {
        window.debug.debug(`[Events] Unknown message type: ${message.type}`);
      }
  }
  // A save can be refused, or it can change the key of a row or the value in it.
  reportOpenCells();
}

/**
 * Handle database connection
 */
function handleConnect() {
  const elements = getAllDOMElements ? getAllDOMElements() : {};
  const currentState = getCurrentState ? getCurrentState() : {};

  // Update button to show connecting state
  if (elements.connectBtn) {
    elements.connectBtn.disabled = true;
    elements.connectBtn.innerHTML = `
      <div class="button-spinner"></div>
      Connecting...
    `;
    elements.connectBtn.classList.add("connecting");
  }

  // Update connection status in header
  if (typeof updateConnectionStatus !== "undefined") {
    updateConnectionStatus(false, "Connecting...");
  }

  // Get the encryption key and store it in state
  const encryptionKey = elements.encryptionKeyInput
    ? elements.encryptionKeyInput.value
    : "";

  // Update state with the encryption key
  if (typeof updateState === "function") {
    updateState({ encryptionKey: encryptionKey });
  }

  // Send connect message to extension
  if (window.vscode && typeof window.vscode.postMessage === "function") {
    window.vscode.postMessage({
      type: "requestDatabaseInfo",
      key: encryptionKey,
    });
  }
}

/**
 * Handle query execution
 */
function handleExecuteQuery() {
  const elements = getAllDOMElements ? getAllDOMElements() : {};

  // Get query from enhanced editor if available, otherwise use fallback
  let query = "";

  if (
    /** @type {any} */ (window).queryEditor &&
    /** @type {any} */ (window).queryEditor.getValue
  ) {
    query = /** @type {any} */ (window).queryEditor.getValue().trim();
  }

  if (!query) {
    if (typeof showError !== "undefined") {
      showError("Please enter a SQL query");
    }
    return;
  }

  // Send query to extension
  if (window.vscode && typeof window.vscode.postMessage === "function") {
    window.vscode.postMessage({
      type: "executeQuery",
      query: query,
    });
  }
}

/**
 * Handle update message from extension
 * @param {Object} message - Update message
 */
function handleUpdate(message) {
  const settings = message && message.settings ? message.settings : {};
  const currentState =
    typeof getCurrentState === "function" ? getCurrentState() : {};
  const isInitialDatabaseBind =
    !!message.databasePath && (!currentState || !currentState.databasePath);

  if (typeof PAGINATION_CONFIG !== "undefined") {
    if (Object.prototype.hasOwnProperty.call(settings, "maxTablePageSize")) {
      PAGINATION_CONFIG.maxTablePageSize = normalizeTablePageLimit(settings.maxTablePageSize);
    }
    PAGINATION_CONFIG.defaultPageSize = effectiveTablePageSize(settings.defaultPageSize);
  }

  // Reset connect button state
  const elements = getAllDOMElements ? getAllDOMElements() : {};
  if (elements.connectBtn) {
    elements.connectBtn.disabled = false;
    elements.connectBtn.classList.remove("connecting");
    if (message.isConnected) {
      elements.connectBtn.innerHTML = "Connected";
      elements.connectBtn.classList.add("connected");
    } else {
      elements.connectBtn.innerHTML = "Connect with Key";
      elements.connectBtn.classList.remove("connected");
    }
  }

  // Get current state to preserve encryption key
  if (typeof updateState !== "undefined") {
    updateState({
      databasePath: message.databasePath,
      isConnected: message.isConnected,
      connectionError: message.connectionError,
      ...(isInitialDatabaseBind
        ? { pageSize: PAGINATION_CONFIG.defaultPageSize }
        : {}),
      // Preserve the encryption key from current state
      encryptionKey: currentState.encryptionKey || "",
    });
  }

  if (typeof updateConnectionStatus !== "undefined") {
    updateConnectionStatus(message.isConnected, message.connectionError);
  }

  if (message.tables) {
    if (typeof window.updateState === "function") {
      window.updateState(
        { allTables: message.tables },
        { renderTabs: false, renderSidebar: false },
      );
    }
    displayTablesList(message.tables);
  }

  if (message.isConnected && typeof showSuccess !== "undefined") {
    showSuccess("Connected to database successfully!");
  } else if (
    !message.isConnected &&
    message.connectionError &&
    typeof showError !== "undefined"
  ) {
    showError(`Connection failed: ${message.connectionError}`);
  }
}

/**
 * Handle database info message
 * @param {object} message - Message object
 */
function handleDatabaseInfo(message) {
  if (window.debug) {
    window.debug.debug(
      `[Events] handleDatabaseInfo called with message: ${JSON.stringify(
        message,
      )}`,
    );
  }

  // Reset connect button state regardless of success/failure
  const elements = getAllDOMElements ? getAllDOMElements() : {};

  if (message.success) {
    if (window.debug) {
      window.debug.debug("[Events] Database connection successful");
    }

    if (typeof updateState !== "undefined") {
      updateState({ isConnected: true, connectionError: null });
    }

    // Update connect button to show connected state
    if (elements.connectBtn) {
      elements.connectBtn.disabled = false;
      elements.connectBtn.classList.remove("connecting");
      elements.connectBtn.classList.add("connected");
      elements.connectBtn.innerHTML = "Connected";
    }

    // Update connection status in header
    if (typeof updateConnectionStatus !== "undefined") {
      updateConnectionStatus(true, null);
    }

    // Hide connection section since we're connected
    if (window.debug) {
      window.debug.debug("[Events] Calling hideConnectionSection...");
    }
    hideConnectionSection();

    if (typeof window.updateState === "function") {
      window.updateState(
        { allTables: message.tables || [] },
        { renderTabs: false, renderSidebar: false },
      );
    }
    if (typeof displayTablesList !== "undefined") {
      displayTablesList(message.tables);
    }

    // Determine the active main panel tab from the DOM (source of truth on startup),
    // then sync state so table-selection logic loads the correct data/schema.
    let activeMainTab = "schema";
    try {
      const activeEl = document.querySelector(".tab.active");
      const domTab =
        activeEl && activeEl instanceof HTMLElement
          ? activeEl.dataset.tab
          : null;
      if (domTab) {
        activeMainTab = domTab;
      } else if (typeof window.getCurrentState === "function") {
        const s = window.getCurrentState();
        if (s && typeof s.activeTab === "string") {
          activeMainTab = s.activeTab;
        }
      }
    } catch (_) {
      // ignore
    }

    if (
      typeof window.getCurrentState === "function" &&
      typeof window.updateState === "function"
    ) {
      const s = window.getCurrentState();
      if (s && s.activeTab !== activeMainTab) {
        window.updateState(
          { activeTab: activeMainTab },
          {
            renderTabs: false,
            renderSidebar: false,
            persistState: "debounced",
          },
        );
      }
    }

    // Ensure the first table is opened on initial connect.
    let didOpenFirstTable = false;
    if (
      Array.isArray(message.tables) &&
      message.tables.length > 0 &&
      typeof window.getCurrentState === "function" &&
      typeof window.openTableTab === "function"
    ) {
      const state = window.getCurrentState();
      const openTables = Array.isArray(state.openTables)
        ? state.openTables
        : [];
      if (openTables.length === 0) {
        const first =
          typeof message.tables[0] === "string"
            ? message.tables[0]
            : message.tables[0].name;
        if (first) {
          window.openTableTab(first);
          didOpenFirstTable = true;
        }
      }
    }

    // If we already had persisted open tabs, nothing triggers an initial schema/data request.
    // Load what the user is currently looking at (schema/data) for the selected table.
    if (!didOpenFirstTable && typeof window.getCurrentState === "function") {
      const state = window.getCurrentState();
      const selected =
        state.selectedTable ||
        state.activeTable ||
        (Array.isArray(state.openTables) ? state.openTables[0]?.key : null) ||
        (Array.isArray(message.tables) && message.tables.length > 0
          ? typeof message.tables[0] === "string"
            ? message.tables[0]
            : message.tables[0].name
          : null);

      if (selected && typeof window.updateState === "function") {
        if (!state.selectedTable || !state.activeTable) {
          window.updateState(
            { selectedTable: selected, activeTable: selected },
            { renderTabs: false, renderSidebar: false },
          );
        }
      }

      // Only real tables have schema.
      const isResultTab =
        typeof selected === "string" && selected.startsWith("Results (");
      if (
        !isResultTab &&
        selected &&
        window.vscode &&
        typeof window.vscode.postMessage === "function"
      ) {
        if (activeMainTab === "schema") {
          window.vscode.postMessage({
            type: "getTableSchema",
            tableName: selected,
            key: state.encryptionKey || "",
          });
        } else if (activeMainTab === "data") {
          const vs =
            typeof window.getTabViewState === "function"
              ? window.getTabViewState(selected)
              : null;
          const page = vs && typeof vs.page === "number" ? vs.page : 1;
          const pageSize =
            vs && typeof vs.pageSize === "number"
              ? vs.pageSize
              : typeof state.pageSize === "number"
                ? state.pageSize
                : 100;
          window.vscode.postMessage({
            type: "getTableData",
            tableName: selected,
            key: state.encryptionKey || "",
            page,
            pageSize,
            preserveEditing: true,
          });
        }
      }
    }

    if (typeof showSuccess !== "undefined") {
      showSuccess("Database connected successfully!");
    }
  } else {
    if (window.debug) {
      window.debug.debug(
        `[Events] Database connection failed: ${message.error}`,
      );
    }

    if (typeof updateState !== "undefined") {
      updateState({ isConnected: false, connectionError: message.error });
    }

    // Reset connect button to allow retry
    if (elements.connectBtn) {
      elements.connectBtn.disabled = false;
      elements.connectBtn.classList.remove("connecting", "connected");
      elements.connectBtn.innerHTML = "Connect with Key";
    }

    // Update connection status in header
    if (typeof updateConnectionStatus !== "undefined") {
      updateConnectionStatus(false, message.error);
    }

    // Show connection section for retry when database is disconnected
    if (window.debug) {
      window.debug.debug(
        "Database connection failed, showing connection section",
      );
    }
    showConnectionSection();

    if (typeof showError !== "undefined") {
      showError(`Connection failed: ${message.error}`);
    }
  }
}

/**
 * Handle query result message
 * @param {Object} message - Query result message
 */
function handleQueryResult(message) {
  if (message.success) {
    // Show query results as a new Results tab in the data area
    // Pass the query to displayQueryResults if available
    displayQueryResults(message.data, message.columns, message.query, {
      truncated: message.truncated === true, maxRows: message.maxRows,
      largeIntegerColumns: message.largeIntegerColumns,
    });
    const rowCount = message.data.length;
    const rowText = rowCount === 1 ? "row" : "rows";
    if (typeof showSuccess !== "undefined") {
      showSuccess(
        `Query executed successfully. ${rowCount} ${rowText} returned.${message.truncated ? " Result limited by Query Max Rows." : ""} Results are available in the Data tab.`,
      );
    }
  } else {
    if (typeof showError !== "undefined") {
      showError("Query execution failed");
    }
  }

  // Dispatch event to notify query completion (for editor focus restoration)
  const event = new CustomEvent("queryExecutionComplete", {
    detail: {
      success: message.success,
      rowCount: message.success ? message.data.length : 0,
    },
  });
  document.dispatchEvent(event);

  // Improved focus restoration for Monaco editor - since we're not switching tabs,
  // the editor should remain interactive, but let's ensure it stays responsive
  setTimeout(() => {
    if (window.queryEditor && window.queryEditor.editor) {
      const editor = window.queryEditor.editor;

      try {
        if (window.debug) {
          window.debug.debug(
            "handleQueryResult: Ensuring Monaco editor responsiveness",
          );
        }

        // Check if editor is still responsive
        const model = editor.getModel();
        if (model) {
          // Force layout recalculation to ensure proper sizing
          editor.layout();

          // Only focus if the query tab is currently active
          const queryTab = document.querySelector('[data-tab="query"]');
          const queryPanel = document.getElementById("query-panel");

          if (
            queryTab &&
            queryTab.classList.contains("active") &&
            queryPanel &&
            queryPanel.classList.contains("active")
          ) {
            // Restore focus to editor if needed
            if (!editor.hasTextFocus()) {
              editor.focus();
            }
          }
        }
      } catch (error) {
        if (window.debug) {
          window.debug.error(
            "handleQueryResult: Error ensuring editor responsiveness:",
            error,
          );
        }
        // If there's an issue, try refreshing the editor
        if (window.queryEditor.refreshEditor) {
          window.queryEditor.refreshEditor();
        }
      }
    }
  }, 50); // Reduced timeout since we're not switching tabs
}

/**
 * Handle error message
 * @param {object} message - Message object
 */
/**
 * Handle table schema message
 * @param {Object} message - Table schema message
 */
function handleTableSchema(message) {
  if (message.success) {
    if (!window._tableMetaCache) {
      window._tableMetaCache = new Map();
    }
    if (message.tableName) {
      window._tableMetaCache.set(message.tableName, {
        foreignKeys: message.foreignKeys || [],
        columns: message.columns || [],
      });
    }
    // The user may have opened something else before the columns arrived.
    if (!message.tableName || isOpenTable(message.tableName)) {
      displayTableSchema(message.data, message.columns, message.foreignKeys);
    }
  } else {
    if (typeof showError !== "undefined") {
      showError(`Failed to load table schema: ${message.tableName}`);
    }
  }
}

/**
 * Handle table data message
 * @param {Object} message - Table data message
 */
function handleTableData(message) {
  if (message.success) {
    const state = typeof window.getCurrentState === "function" ? window.getCurrentState() : {};
    const active = state.activeTable || state.selectedTable || null;
    // With every tab closed, nothing is shown. The extension reloads a table after
    // saving a cell in it, which can be just after the table's tab was closed.
    if (message.tableName && message.tableName !== active) return;
    const left = tablesLeftWithOpenCell.get(message.tableName);
    tablesLeftWithOpenCell.delete(message.tableName);
    if (left && !left.isConnected) {
      rememberOpenCells(getRenderedDataTableWrapper());
      getAllDOMElements().dataContent.replaceChildren(left);
      restoreScrollPosition(left);
      const [input] = openCellInputs(left);
      if (input) showOpenCell(input);
    }
    const currentWrapper = Array.from(document.querySelectorAll(".enhanced-table-wrapper"))
      .find(candidate => candidate.dataset.table === message.tableName);
    // Rows that the user asked for wait only for an open cell.
    const hasToWait = message.preserveEditing ? tableIsInUse : tableHasUnsettledEdits;
    if (currentWrapper && hasToWait(currentWrapper)) {
      // The payload may already be stale by the time an edit finishes. Remember
      // only that a fresh read is needed, never a deferred copy of the rows.
      currentWrapper.dataset.refreshAfterEdit = "true";
      waitForPageSizeList(currentWrapper);
      return;
    }

    // Store full column info (with fk metadata) for robust FK patching
    if (
      message.columnInfo &&
      Array.isArray(message.columnInfo) &&
      message.tableName
    ) {
      if (!window.currentTableSchema) {
        window.currentTableSchema = {};
      }
      window.currentTableSchema[message.tableName] = message.columnInfo;
    }

    if (!window._tableMetaCache) {
      window._tableMetaCache = new Map();
    }
    if (message.tableName) {
      window._tableMetaCache.set(message.tableName, {
        foreignKeys: message.foreignKeys || [],
        columnInfo: message.columnInfo || null,
        columns: message.columns || [],
      });
    }

    rereadTable = null;
    const pagination = acceptTablePagination(message);
    const wrapper = displayTableData(message.data, message.columns, message.tableName, {
      ...pagination,
      totalRows: message.totalRows,
      totalRowsKnown:
        message.totalRowsKnown !== false &&
        message.totalRows !== null &&
        message.totalRows !== undefined,
      backendPaginated: true,
      foreignKeys: message.foreignKeys,
      rowIdentities: message.rowIdentities,
      largeIntegerColumns: message.largeIntegerColumns,
      allowEditing: message.editable === true,
      editError: message.editError,
      allowDeletion: message.deletable,
      deleteError: message.deleteError,
    });
    if (message.totalRowsKnown !== false) clampTablePageToCount(wrapper, message.totalRows);
  } else {
    if (typeof showError !== "undefined") {
      showError(`Failed to load data for table: ${message.tableName}`);
    }
  }
}

/** Store the values actually read by the service, including a changed settings cap. */
function acceptTablePagination(message) {
  if (message.maxTablePageSize !== undefined) {
    PAGINATION_CONFIG.maxTablePageSize = normalizeTablePageLimit(message.maxTablePageSize);
  }
  const page = positivePageInteger(message.page) || 1;
  const pageSize = positivePageInteger(message.pageSize) || effectiveTablePageSize();
  if (message.tableName && typeof window.setTabViewState === "function") {
    window.setTabViewState(message.tableName, { page, pageSize }, { renderTabs: false, renderSidebar: false });
  }
  if (typeof window.updateState === "function") {
    window.updateState({ currentPage: page, pageSize }, { renderTabs: false, renderSidebar: false });
  }
  return { page, pageSize, maxTablePageSize: PAGINATION_CONFIG.maxTablePageSize };
}

function handleTableRowCount(message) {
  const { tableName, totalRows } = message;
  if (!tableName || !Number.isSafeInteger(totalRows) || totalRows < 0) {
    return;
  }

  const wrapper = Array.from(document.querySelectorAll(".enhanced-table-wrapper"))
    .find(candidate => candidate.dataset.table === tableName);
  if (!wrapper) {
    return;
  }

  // A background count belongs to the rendered page, never to a newer pending request.
  if (wrapper.dataset.paginationPending === "true" || wrapper.dataset.refreshAfterEdit ||
    (message.page !== undefined && message.page !== Number(wrapper.dataset.currentPage)) ||
    (message.pageSize !== undefined && message.pageSize !== Number(wrapper.dataset.pageSize))) return;
  const accepted = acceptTablePagination({ ...message,
    page: message.page ?? Number(wrapper.dataset.currentPage),
    pageSize: message.pageSize ?? Number(wrapper.dataset.pageSize),
  });
  wrapper.dataset.maxTablePageSize = String(accepted.maxTablePageSize);

  wrapper.setAttribute("data-total-rows", String(totalRows));
  wrapper.setAttribute("data-total-rows-known", "true");
  if (clampTablePageToCount(wrapper, totalRows)) return;

  const pageSize = parseInt(
    wrapper.getAttribute("data-page-size") || "100",
    10,
  );
  const currentPage = parseInt(
    wrapper.getAttribute("data-current-page") || "1",
    10,
  );
  const totalPages = Math.ceil(totalRows / pageSize);

  const statValue = wrapper.querySelector(".records-info .stat-value");
  if (statValue) {
    statValue.textContent = totalRows.toLocaleString();
  }

  const startIndex = (currentPage - 1) * pageSize;
  const pageRows = parseInt(wrapper.getAttribute("data-page-rows") || "0", 10);
  const renderedRows = wrapper.querySelectorAll(
    "tbody tr.resizable-row",
  ).length;
  const endIndex = startIndex + (pageRows || renderedRows);
  const visibleRows = wrapper.querySelector(".visible-rows");
  if (visibleRows) {
    visibleRows.textContent = totalRows === 0 ? "Showing 0 of 0 rows" : `Showing ${
      startIndex + 1
    }-${endIndex} of ${totalRows.toLocaleString()} rows`;
  }

  const paginationContainer = wrapper.querySelector(".table-pagination");
  if (paginationContainer) {
    const tableId = wrapper.getAttribute("data-table-id") || "unknown";
    if (
      totalPages > 1 &&
      typeof window.createPaginationControls === "function"
    ) {
      paginationContainer.innerHTML = window.createPaginationControls(
        currentPage,
        totalPages,
        tableId,
      );
    } else {
      paginationContainer.innerHTML = "";
    }
  }
}

/** A matching authoritative count can only move an out-of-range page backward. */
function clampTablePageToCount(wrapper, totalRows) {
  if (!wrapper || !Number.isSafeInteger(totalRows) || totalRows < 0 ||
      wrapper.dataset.paginationPending === "true") return false;
  const pageSize = positivePageInteger(wrapper.dataset.pageSize) || 100;
  const lastPage = Math.max(1, Math.ceil(totalRows / pageSize));
  if (Number(wrapper.dataset.currentPage) <= lastPage) return false;
  updateTablePage(wrapper, lastPage);
  return true;
}

function handleTableColumnInfo(message) {
  const { tableName, columnInfo } = message;
  if (!tableName || !Array.isArray(columnInfo)) {
    return;
  }
  if (!window.currentTableSchema) {
    window.currentTableSchema = {};
  }
  window.currentTableSchema[tableName] = columnInfo;
  if (!window._tableMetaCache) {
    window._tableMetaCache = new Map();
  }
  const existing = window._tableMetaCache.get(tableName) || {};
  window._tableMetaCache.set(tableName, { ...existing, columnInfo });
}

/**
 * Handle ER diagram message
 * @param {Object} message - ER diagram message
 */
function handleERDiagram(message) {
  if (window.debug) {
    window.debug.debug("Received ER diagram message:", message);
  }

  if (message.success) {
    // Add debug information about the received data
    if (typeof addDebugMessage !== "undefined") {
      addDebugMessage("Received ER diagram data from extension");
      addDebugMessage(
        `Found ${message.tables ? message.tables.length : 0} tables`,
      );
      addDebugMessage(
        `Found ${
          message.relationships ? message.relationships.length : 0
        } relationships`,
      );
    }

    if (typeof updateDiagramProgress !== "undefined") {
      updateDiagramProgress("Processing database schema information");
    }

    if (typeof handleERDiagramData !== "undefined") {
      handleERDiagramData(message);
    }
  } else {
    if (window.debug) {
      window.debug.error("ER diagram generation failed:", message);
    }

    if (typeof addDebugMessage !== "undefined") {
      addDebugMessage("ERROR: ER diagram generation failed");
      addDebugMessage(`Error details: ${message.error || "Unknown error"}`);
    }

    // Show error instead of loading
    if (typeof showDiagramError !== "undefined") {
      showDiagramError(message.error || "Unknown error");
    } else if (typeof showError !== "undefined") {
      showError(
        "Failed to generate ER diagram: " + (message.error || "Unknown error"),
      );
    }
  }
}

/**
 * Handle ER diagram progress updates
 * @param {Object} message - Progress message
 */
function handleERDiagramProgress(message) {
  if (window.debug) {
    window.debug.debug("Received ER diagram progress:", message);
  }

  if (typeof updateDiagramProgress !== "undefined") {
    updateDiagramProgress(message.message);
  }

  if (typeof addDebugMessage !== "undefined") {
    addDebugMessage(`Progress: ${message.message}`);
  }
}

function getRenderedDataTableWrapper() {
  const elements = getAllDOMElements ? getAllDOMElements() : {};
  if (!elements.dataContent) {
    return null;
  }
  return elements.dataContent.querySelector(".enhanced-table-wrapper");
}

/** Tables that were left for another one, or for a query result, while a cell was open. If its text can't be saved, it is still there on the way back. */
const tablesLeftWithOpenCell = new Map();

/** Call this when a table is left, and again when it is replaced: until then, a cell can still be opened in it. */
function rememberOpenCells(wrapper) {
  if (wrapper && tableHasUnsettledEdits(wrapper)) tablesLeftWithOpenCell.set(wrapper.dataset.table, wrapper);
}

function captureCurrentDataViewState() {
  const wrapper = getRenderedDataTableWrapper();
  if (!wrapper) {
    return;
  }

  const tableKey =
    wrapper.getAttribute("data-table") || wrapper.dataset.table || null;
  if (!tableKey || typeof window.setTabViewState !== "function") {
    return;
  }
  rememberOpenCells(wrapper);

  const currentPage = parseInt(wrapper.dataset.currentPage || "1", 10);
  const pageSize = parseInt(wrapper.dataset.pageSize || "100", 10);
  const searchInput = wrapper.querySelector(".search-input");
  const searchTerm =
    searchInput && "value" in searchInput ? searchInput.value : "";

  window.setTabViewState(
    tableKey,
    { page: currentPage, pageSize, searchTerm, ...getScrollPosition(wrapper) },
    // Tab switches also update `activeTable/selectedTable`, so avoid extra persistence work here.
    { renderTabs: false, renderSidebar: false, persistState: "none" },
  );
}

/** Nothing if the table is hidden or was replaced: it would report 0. The position is remembered before that happens. */
function getScrollPosition(wrapper) {
  if (!wrapper.isConnected || wrapper.closest(".tab-panel:not(.active)")) return {};
  const { scrollTop = 0, scrollLeft = 0 } = wrapper.querySelector(".table-scroll-container") ?? {};
  return { scrollTop, scrollLeft };
}

function restoreScrollPosition(wrapper = getRenderedDataTableWrapper()) {
  const { scrollTop, scrollLeft } = window.getTabViewState(wrapper?.dataset.table);
  wrapper?.querySelector(".table-scroll-container")?.scrollTo({ top: scrollTop, left: scrollLeft, behavior: "instant" });
}

function applyTabViewStateToWrapper(tableWrapper, tabKey) {
  if (!tableWrapper || typeof window.getTabViewState !== "function") {
    return;
  }

  const effectiveKey =
    tabKey ||
    tableWrapper.getAttribute("data-table") ||
    tableWrapper.dataset.table;
  if (!effectiveKey) {
    return;
  }

  const rawViewState = window.getTabViewState(effectiveKey);
  const viewState =
    rawViewState && typeof rawViewState === "object" ? rawViewState : {};

  // Restore persisted sort (client-side; affects current page only).
  if (viewState && viewState.sort && typeof viewState.sort === "object") {
    const dir =
      viewState.sort.dir === "asc" || viewState.sort.dir === "desc"
        ? viewState.sort.dir
        : null;
    const columnName =
      typeof viewState.sort.columnName === "string"
        ? viewState.sort.columnName
        : null;

    const table = tableWrapper.querySelector(".data-table");
    if (table && dir && columnName) {
      /** @type {any} */ const vs = /** @type {any} */ (tableWrapper)
        .__virtualTableState;
      if (vs && vs.enabled === true) {
        const idx = Array.isArray(vs.columns)
          ? vs.columns.indexOf(columnName)
          : -1;
        if (idx >= 0) {
          vs.sort = { columnName, columnIndex: idx, dir };
          table.querySelectorAll("th").forEach((th) => {
            th.dataset.sort = "none";
            const indicator = th.querySelector(".sort-indicator");
            if (indicator) {
              indicator.textContent = "⇅";
            }
          });
          const header = table.querySelector(`th[data-column="${idx}"]`);
          if (header) {
            header.dataset.sort = dir;
            const indicator = header.querySelector(".sort-indicator");
            if (indicator) {
              indicator.textContent = dir === "asc" ? "↑" : "↓";
            }
          }
          if (typeof window.refreshVirtualTable === "function") {
            window.refreshVirtualTable(tableWrapper);
          }
        }
      } else {
        const header = Array.from(table.querySelectorAll("th[data-column-name]"))
          .find(candidate => candidate.dataset.columnName === columnName);
        const colIndex = header
          ? parseInt(header.getAttribute("data-column") || "-1", 10)
          : -1;
        if (header && colIndex >= 0) {
          table.querySelectorAll("th").forEach((th) => {
            th.dataset.sort = "none";
            const indicator = th.querySelector(".sort-indicator");
            if (indicator) {
              indicator.textContent = "⇅";
            }
          });
          header.dataset.sort = dir;
          const indicator = header.querySelector(".sort-indicator");
          if (indicator) {
            indicator.textContent = dir === "asc" ? "↑" : "↓";
          }
          const tbody = table.querySelector("tbody");
          if (tbody) {
            const rows = Array.from(tbody.querySelectorAll("tr.resizable-row"));
            const snapshot = getTableSnapshot(tableWrapper);
            const cmp =
              typeof window.compareValues === "function"
                ? window.compareValues
                : (a, b, direction) =>
                    direction === "asc"
                      ? String(a).localeCompare(String(b))
                      : String(b).localeCompare(String(a));
            rows.sort((a, b) => {
              const aCell = a.querySelector(`td[data-column="${colIndex}"]`);
              const bCell = b.querySelector(`td[data-column="${colIndex}"]`);
              const aValue = getCellSnapshotText(aCell, snapshot);
              const bValue = getCellSnapshotText(bCell, snapshot);
              return cmp(aValue ?? "", bValue ?? "", dir) || Number(a.dataset.rowIndex) - Number(b.dataset.rowIndex);
            });
            rows.forEach((row) => tbody.appendChild(row));
          }
        }
      }
    }
  }

  // Restore pinned columns (before sizing/positioning).
  if (viewState && Array.isArray(viewState.pinnedColumns)) {
    const pinnedSet = new Set(viewState.pinnedColumns.filter(Boolean));
    const table = tableWrapper.querySelector(".data-table");
    if (table) {
      // Clear any existing pinned/unpinned state first.
      table.querySelectorAll("th").forEach((th) => {
        th.classList.remove("pinned", "unpinned");
        const pinBtn = th.querySelector('[data-action="pin"]');
        if (pinBtn) {
          pinBtn.setAttribute("aria-pressed", "false");
          pinBtn.textContent = "📌";
          pinBtn.style.opacity = "0.6";
          pinBtn.title = "Pin column";
        }
      });

      // Apply pinned state by column name.
      table.querySelectorAll("th[data-column-name]").forEach((th) => {
        const name = th.getAttribute("data-column-name") || "";
        const colIdx = th.getAttribute("data-column");
        const isPinned = name && pinnedSet.has(name);
        if (isPinned) {
          th.classList.add("pinned");
          const pinBtn = th.querySelector('[data-action="pin"]');
          if (pinBtn) {
            pinBtn.setAttribute("aria-pressed", "true");
            pinBtn.textContent = "📍";
            pinBtn.style.opacity = "1";
            pinBtn.title = "Unpin column";
          }
          if (colIdx) {
            table
              .querySelectorAll(`td[data-column="${colIdx}"]`)
              .forEach((cell) => {
                cell.classList.add("pinned");
                cell.classList.remove("unpinned");
              });
          }
        } else {
          th.classList.add("unpinned");
        }
      });

      if (typeof window.updatePinnedColumnPositions === "function") {
        window.updatePinnedColumnPositions(table);
      }
    }
  }

  // Restore column widths
  if (
    viewState &&
    viewState.columnWidths &&
    typeof viewState.columnWidths === "object"
  ) {
    const widths = viewState.columnWidths;
    const table = tableWrapper.querySelector(".data-table");
    const headers = tableWrapper.querySelectorAll("th[data-column-name]");
    headers.forEach((th) => {
      const colName = th.getAttribute("data-column-name");
      if (!colName) {
        return;
      }
      const width = widths[colName];
      if (!width || typeof width !== "number") {
        return;
      }
      const w = Math.max(50, Math.floor(width));
      th.style.width = `${w}px`;
      th.style.minWidth = `${w}px`;
      if (table) {
        const colIndex = th.getAttribute("data-column");
        if (colIndex) {
          const col = table.querySelector(
            `colgroup col[data-column="${colIndex}"]`,
          );
          if (col && col instanceof HTMLElement) {
            col.style.width = `${w}px`;
            col.style.maxWidth = "none";
          }
        }
      }
    });
    if (table && typeof window.updatePinnedColumnPositions === "function") {
      window.updatePinnedColumnPositions(table);
    }
    if (table && typeof window.updateTableWidthFromCols === "function") {
      window.updateTableWidthFromCols(table);
    }
  }

  // Restore row heights (only for rows that were explicitly resized)
  if (
    viewState &&
    viewState.rowHeights &&
    typeof viewState.rowHeights === "object"
  ) {
    const heights = viewState.rowHeights;
    // Iterate rendered rows (fast) instead of iterating possibly-huge persisted maps.
    tableWrapper.querySelectorAll("tr[data-row-index]").forEach((row) => {
      if (!(row instanceof HTMLElement)) {
        return;
      }
      const idx = row.getAttribute("data-row-index");
      if (!idx) {
        return;
      }
      const height = heights[idx];
      if (!height || typeof height !== "number") {
        return;
      }
      const h = Math.max(25, Math.floor(height));
      row.style.height = `${h}px`;
      row.style.minHeight = `${h}px`;
      if (typeof window.updateRowMultilineForRow === "function") {
        window.updateRowMultilineForRow(row, h);
      }
    });

    // If virtualized, spacer math depends on row heights; refresh once.
    if (typeof window.refreshVirtualTable === "function") {
      window.refreshVirtualTable(tableWrapper);
    }
  }

  // Restore search term (client-side filter)
  const searchInput = tableWrapper.querySelector(".search-input");
  if (searchInput && typeof viewState.searchTerm === "string") {
    searchInput.value = viewState.searchTerm;
    if (viewState.searchTerm && typeof window.filterTable === "function") {
      window.filterTable(tableWrapper, viewState.searchTerm);
    }
  }

  // Restore scroll position after layout.
  const scrollContainer = tableWrapper.querySelector(".table-scroll-container");
  if (!scrollContainer) {
    return;
  }

  // If the table is virtualized, ensure pinned classes are applied to currently-rendered rows.
  if (typeof window.refreshVirtualTable === "function") {
    window.refreshVirtualTable(tableWrapper);
  }

  const targetTop =
    typeof viewState.scrollTop === "number" ? viewState.scrollTop : 0;
  const targetLeft =
    typeof viewState.scrollLeft === "number" ? viewState.scrollLeft : 0;

  // Avoid smooth scrolling during restore (it feels “stuck” and triggers extra work).
  if (scrollContainer instanceof HTMLElement) {
    const prev = scrollContainer.style.scrollBehavior || "";
    scrollContainer.setAttribute("data-viewstate-prev-scroll-behavior", prev);
    scrollContainer.style.scrollBehavior = "auto";
  }

  scrollContainer.setAttribute("data-viewstate-restoring-scroll", "true");

  const applyScroll = (attempt = 0) => {
    const maxTop = Math.max(
      0,
      scrollContainer.scrollHeight - scrollContainer.clientHeight,
    );
    const maxLeft = Math.max(
      0,
      scrollContainer.scrollWidth - scrollContainer.clientWidth,
    );
    const desiredTop = Math.max(0, Math.min(maxTop, targetTop));
    const desiredLeft = Math.max(0, Math.min(maxLeft, targetLeft));
    scrollContainer.scrollTop = desiredTop;
    scrollContainer.scrollLeft = desiredLeft;
    const topDelta = Math.abs(scrollContainer.scrollTop - desiredTop);
    const leftDelta = Math.abs(scrollContainer.scrollLeft - desiredLeft);
    if ((topDelta > 2 || leftDelta > 2) && attempt < 6) {
      setTimeout(() => applyScroll(attempt + 1), 50);
    } else {
      scrollContainer.removeAttribute("data-viewstate-restoring-scroll");
      const prev = scrollContainer.getAttribute(
        "data-viewstate-prev-scroll-behavior",
      );
      if (prev !== null) {
        if (prev) {
          scrollContainer.style.scrollBehavior = prev;
        } else {
          scrollContainer.style.removeProperty("scroll-behavior");
        }
        scrollContainer.removeAttribute("data-viewstate-prev-scroll-behavior");
      }
    }
  };

  // Go there at once too, or the first rows of the table show for an instant.
  scrollContainer.scrollTop = targetTop;
  scrollContainer.scrollLeft = targetLeft;

  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      setTimeout(() => applyScroll(0), 0);
    });
  });
}

function updateSidebarSelection(tableKey) {
  if (!tableKey) {
    return;
  }
  const list = document.getElementById("tables-list");
  if (!list) {
    return;
  }

  // Remove previous selection without re-rendering the entire sidebar.
  list.querySelectorAll(".table-item.selected").forEach((el) => {
    el.classList.remove("selected");
  });

  const desiredKey = String(tableKey);
  const items = list.querySelectorAll(".table-item[data-table]");
  for (const item of items) {
    if (!(item instanceof HTMLElement)) {
      continue;
    }
    if (item.dataset && item.dataset.table === desiredKey) {
      item.classList.add("selected");
      break;
    }
  }
}

// Make view-state helpers available to other modules (e.g. main.js)
if (typeof window !== "undefined") {
  /** @type {any} */ (window).announceTableLoading = announceTableLoading;
  /** @type {any} */ (window).captureCurrentDataViewState =
    captureCurrentDataViewState;
  /** @type {any} */ (window).applyTabViewStateToWrapper =
    applyTabViewStateToWrapper;
  /** @type {any} */ (window).updateSidebarSelection = updateSidebarSelection;
}

/**
 * Display list of tables
 * @param {Array} tables - Array of table names
 */
function displayTablesList(tables) {
  const elements = getAllDOMElements ? getAllDOMElements() : {};
  if (window.debug) {
    window.debug.debug(
      `[Events] displayTablesList called with: ${JSON.stringify(tables)}`,
    );
    window.debug.debug(
      `[Events] tablesListElement: ${elements.tablesListElement}`,
    );
  }

  if (!elements.tablesListElement) {
    if (window.debug) {
      window.debug.debug("[Events] tablesListElement not found!");
    }
    return;
  }

  if (!tables || tables.length === 0) {
    elements.tablesListElement.innerHTML =
      '<div class="info">No tables found</div>';
    return;
  }

  if (typeof window.updateState === "function") {
    window.updateState(
      { allTables: tables },
      { renderTabs: false, renderSidebar: false },
    );
  }

  // Render normal tables
  let html = tables
    .map((table) => {
      const state =
        typeof window.getCurrentState === "function"
          ? window.getCurrentState()
          : {};
      const isSelected = state.selectedTable === table.name;
      return `
        <div class="table-item${isSelected ? " selected" : ""}" data-table="${
          escapeHtmlFast(table.name)
        }">
          <span class="table-name">${escapeHtmlFast(table.name)}</span>
        </div>
      `;
    })
    .join("");

  // Render query result tabs under a separator
  if (typeof window.getCurrentState === "function") {
    const state = window.getCurrentState();
    const resultTabs = Array.isArray(state.openTables)
      ? state.openTables.filter((t) => t.isResultTab)
      : [];
    if (resultTabs.length > 0) {
      html += '<div class="sidebar-separator">Query Results</div>';
      const selectedTable = state.selectedTable;
      html += resultTabs
        .map((tab) => {
          const isSelected = tab.key === selectedTable;
          return `
              <div class="table-item result-tab-item${
                isSelected ? " selected" : ""
              }" data-table="${escapeHtmlFast(tab.key)}">
                <span class="table-name">${escapeHtmlFast(tab.label || tab.key)}</span>
                <span class="tab-icon" title="Query Result">🧮</span>
              </div>
            `;
        })
        .join("");
    }
  }
  elements.tablesListElement.innerHTML = html;

  if (window.debug) {
    window.debug.debug(
      "[Events] Tables HTML generated, adding event listeners...",
    );
  }

  // Add click handlers for table items (normal tables and result tabs)
  elements.tablesListElement.querySelectorAll(".table-item").forEach((item) => {
    item.addEventListener("click", (e) => {
      const tableName = item.dataset.table;
      if (tableName && typeof window.selectTable === "function") {
        window.selectTable(tableName);
        // If this is a result tab, also switch to the Data tab
        if (item.classList.contains("result-tab-item")) {
          const dataTab = document.querySelector('[data-tab="data"]');
          if (dataTab && !dataTab.classList.contains("active")) {
            const dataTabEl = /** @type {HTMLElement} */ (dataTab);
            dataTabEl.click();
          }
        }
      }
    });
  });

  // On first load, if there are tables and no openTables, initialize state
  if (
    Array.isArray(tables) &&
    tables.length > 0 &&
    typeof window.getCurrentState === "function" &&
    typeof window.updateState === "function"
  ) {
    const state = window.getCurrentState();
    let openTables = Array.isArray(state.openTables) ? state.openTables : [];
    if (openTables.length === 0) {
      // Map to string names if needed
      const tableNames = tables.map((t) =>
        typeof t === "string" ? t : t.name,
      );
      if (typeof window.openTableTab === "function" && tableNames[0]) {
        window.openTableTab(tableNames[0]);
      } else {
        window.updateState({
          openTables: [{ key: tableNames[0], label: tableNames[0] }],
          activeTable: tableNames[0],
          selectedTable: tableNames[0],
        });
      }
    }
  }

  if (window.debug) {
    window.debug.debug(
      `[Events] Event listeners added to ${tables.length} tables`,
    );
  }
}

/**
 * Detect foreign keys in query result columns by matching with known table schemas
 * @param {string[]} columns - Column names from query result
 * @param {Object} state - Current application state with table cache and schemas
 * @returns {Array} Array of foreign key information for detected columns
 */
function detectQueryResultForeignKeys(columns, state) {
  const foreignKeys = [];

  if (!columns || !Array.isArray(columns)) {
    return foreignKeys;
  }

  // Prefer metadata collected from table schema/data loads (fast + avoids state churn).
  const metaCache =
    window._tableMetaCache instanceof Map ? window._tableMetaCache : new Map();

  // Track already found foreign keys to avoid duplicates
  const foundForeignKeys = new Set();

  // For each query result column, check if it matches a foreign key column in any table
  columns.forEach((columnName, columnIndex) => {
    if (!columnName || typeof columnName !== "string") {
      return;
    }

    // Try different column name variations (original, without table prefix, etc.)
    const columnVariations = [
      columnName.trim(),
      columnName.split(".").pop()?.trim(), // Remove table prefix if present (e.g., "users.id" -> "id")
      columnName.toLowerCase().trim(),
      columnName.split(".").pop()?.toLowerCase().trim(),
    ]
      .filter(Boolean)
      .filter((v) => v && v.length > 0);

    // Check each known table's foreign keys for matching columns
    for (const [tableName, tableMeta] of metaCache) {
      if (!tableMeta || typeof tableMeta !== "object") {
        continue;
      }

      const tableForeignKeys = Array.isArray(tableMeta.foreignKeys)
        ? tableMeta.foreignKeys
        : [];

      for (const fk of tableForeignKeys) {
        if (!fk || !fk.column || !fk.referencedTable || !fk.referencedColumn) {
          continue;
        }

        // Check if any column variation matches this foreign key column
        for (const variation of columnVariations) {
          const fkColumnVariations = [
            fk.column,
            fk.column.toLowerCase(),
          ].filter(Boolean);

          if (fkColumnVariations.includes(variation)) {
            // Create a unique key to avoid duplicates
            const fkKey = `${columnName}:${fk.referencedTable}:${fk.referencedColumn}`;

            if (!foundForeignKeys.has(fkKey)) {
              foundForeignKeys.add(fkKey);
              foreignKeys.push({
                column: columnName, // Use original column name from query result
                referencedTable: fk.referencedTable,
                referencedColumn: fk.referencedColumn,
                sourceTable: tableName, // Track which table this FK came from
              });
            }
            break; // Found a match, no need to check other variations
          }
        }
      }
    }
  });

  return foreignKeys;
}

/**
 * Display query results
 * @param {Array} data - Query result data
 * @param {Array} columns - Column names
 * @param {string|null} query - The SQL query that generated these results
 */
// Replace displayQueryResults to use modal
function displayQueryResults(data, columns, query = null, metadata = {}) {
  if (typeof window.captureCurrentDataViewState === "function") {
    window.captureCurrentDataViewState();
  }

  // Generate a unique tab key: Results (DATE TIME)
  const now = new Date();
  const pad = (n) => n.toString().padStart(2, "0");
  const dateStr = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(
    now.getDate(),
  )} ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
  const baseTabKey = `Results (${dateStr})`;
  let tabKey = baseTabKey;
  let suffix = 2;
  const currentTabs = typeof window.getCurrentState === "function"
    ? window.getCurrentState().openTables || [] : [];
  while ((window._resultCache instanceof Map && window._resultCache.has(tabKey)) || currentTabs.some(tab => tab.key === tabKey)) {
    tabKey = `${baseTabKey} #${suffix++}`;
  }
  let tabLabel = tabKey;
  // Store the result data in state.tableCache under the tab key
  if (
    typeof window["getCurrentState"] === "function" &&
    typeof window["updateState"] === "function"
  ) {
    const state = window["getCurrentState"]();
    // Use window.createDataTable if available
    const createDataTableFn =
      typeof window["createDataTable"] === "function"
        ? window["createDataTable"]
        : null;

    // Try to detect foreign keys in query result columns
    const detectedForeignKeys = detectQueryResultForeignKeys(columns, state);

    // Store the result data WITH the original query and detected foreign keys
    const cacheData = {
      data,
      columns,
      isQueryResult: true,
      query: query, // Store the original query
      foreignKeys: detectedForeignKeys, // Store detected foreign keys for tab restoration
      truncated: metadata.truncated === true,
      maxRows: metadata.maxRows,
      largeIntegerColumns: metadata.largeIntegerColumns,
    };

    if (!window._resultCache) {
      window._resultCache = new Map();
    }
    window._resultCache.set(tabKey, cacheData);
    let openTables = Array.isArray(state.openTables)
      ? state.openTables.map((t) => ({ ...t }))
      : [];
    // Only add if not already present
    if (!openTables.find((t) => t.key === tabKey)) {
      const initialPageSize = effectiveTablePageSize(
        Math.min(Array.isArray(data) ? data.length : 0, 100) || 100);
      // Also store the query in the tab object for easy access
      openTables.push({
        key: tabKey,
        label: tabLabel,
        isResultTab: true,
        query: query, // Store query here too for convenience
        viewState: {
          page: 1,
          pageSize: initialPageSize,
          searchTerm: "",
          scrollTop: 0,
          scrollLeft: 0,
        },
      });
    }
    // Someone who is typing in a cell keeps their table. The result waits in its own tab.
    const inBackground = isTypingInCell();
    window["updateState"](
      inBackground
        ? { openTables }
        : { openTables, activeTable: tabKey, selectedTable: tabKey },
    );
    // Core trigger: always refresh tabs and sidebar
    if (typeof window["renderTableTabs"] === "function") {
      window["renderTableTabs"](
        openTables,
        inBackground ? state.activeTable || state.selectedTable : tabKey,
      );
    }
    if (
      typeof window["displayTablesList"] === "function" &&
      Array.isArray(state.allTables)
    ) {
      window["displayTablesList"](state.allTables);
    }
    // Don't automatically switch tabs - let the user stay in the query editor
    // The results will be available in the data tab if they want to view them
    // This keeps the Monaco editor interactive and responsive
    // Render the data in the data-content area
    if (createDataTableFn && !inBackground) {
      const tableHtml =
        data && data.length > 0
          ? createDataTableFn(data, columns, tabKey, {
              isQueryResult: true,
              query: query,
              currentPage: 1,
              totalRows: data.length,
              pageSize: Math.min(data.length, 100),
              foreignKeys: detectedForeignKeys,
              allowEditing: false, // Query results are typically read-only for data integrity
              truncated: metadata.truncated === true,
              maxRows: metadata.maxRows,
              largeIntegerColumns: metadata.largeIntegerColumns,
            })
          : `<div class="no-results"><h3>No Results</h3><p>Query executed successfully but returned no data.</p></div>`;
      const dataContent = document.getElementById("data-content");
      if (dataContent) {
        dataContent.innerHTML = `<div class="table-container">${tableHtml}</div>`;

        // Initialize table interactive features
        const tableWrapper = dataContent.querySelector(".table-container");
        if (tableWrapper && typeof initializeTableEvents === "function") {
          initializeTableEvents(tableWrapper);
        }
      }
    }
  }
}

/**
 * Restore Monaco editor state after DOM manipulation
 * @param {Object} editorState - Stored editor state
 */
function restoreEditorState(editorState) {
  if (!window.queryEditor || !window.queryEditor.editor) {
    return;
  }

  try {
    const editor = window.queryEditor.editor;
    if (window.debug) {
      window.debug.debug(
        "restoreEditorState: Restoring editor state",
        editorState,
      );
    }

    // Force layout recalculation
    editor.layout();

    // Restore position and selection
    if (editorState.position) {
      editor.setPosition(editorState.position);
    }
    if (editorState.selection) {
      editor.setSelection(editorState.selection);
    }

    // Restore scroll position
    if (editorState.scrollTop !== undefined) {
      editor.setScrollTop(editorState.scrollTop);
    }
    if (editorState.scrollLeft !== undefined) {
      editor.setScrollLeft(editorState.scrollLeft);
    }

    // Restore focus if it was focused before
    if (editorState.hasFocus) {
      editor.focus();

      // Ensure the editor's internal textarea is properly focused
      const editorDom = editor.getDomNode();
      if (editorDom) {
        const textarea = editorDom.querySelector("textarea");
        if (textarea) {
          textarea.focus();
          textarea.blur();
          editor.focus();
        }
      }
    }

    if (window.debug) {
      window.debug.debug(
        "restoreEditorState: Editor state restored successfully",
      );
    }
  } catch (error) {
    if (window.debug) {
      window.debug.debug(
        "restoreEditorState: Error restoring editor state:",
        error,
      );
    }
  }
}

/**
 * Display table schema
 * @param {Array} data - Schema data
 * @param {Array} columns - Column names
 * @param {Array} foreignKeys - Foreign key information
 */
function displayTableSchema(data, columns, foreignKeys = []) {
  const elements = getAllDOMElements ? getAllDOMElements() : {};
  const currentState = getCurrentState ? getCurrentState() : {};

  if (!elements.schemaContent) {
    return;
  }

  if (!data || data.length === 0) {
    elements.schemaContent.innerHTML =
      '<div class="info">No schema information available</div>';
    return;
  }

  const table = createDataTable
    ? createDataTable(data, columns, "", { foreignKeys, isSchemaTable: true })
    : "";
  elements.schemaContent.innerHTML = table;

  // Initialize table features for the new table
  const tableWrapper = elements.schemaContent.querySelector(
    ".enhanced-table-wrapper",
  );
  if (tableWrapper && typeof initializeTableEvents !== "undefined") {
    initializeTableEvents(tableWrapper);
  }
}

/**
 * Display table data
 * @param {Array} data - Table data
 * @param {Array} columns - Column names
 * @param {string} tableName - Table name
 * @param {Object} options - Display options including pagination
 */
function displayTableData(data, columns, tableName, options = {}) {
  const elements = getAllDOMElements ? getAllDOMElements() : {};

  if (!elements.dataContent) {
    return;
  }

  // Empty pages still need a wrapper for the later authoritative count and
  // pagination controls. A count can then clamp and reload an obsolete page.
  if (!Array.isArray(data)) return;

  const table = createDataTable
    ? createDataTable(data, columns, tableName, options)
    : "";
  const rowText = data.length === 1 ? "row" : "rows";

  // New rows must not interrupt a search that is being typed.
  const search = elements.dataContent.querySelector(".search-input:focus");
  const searchCaret =
    search?.closest(".enhanced-table-wrapper").dataset.table === tableName
      ? [search.selectionStart, search.selectionEnd]
      : null;

  const replacedWrapper = elements.dataContent.querySelector(".enhanced-table-wrapper");
  rememberOpenCells(replacedWrapper);
  elements.dataContent.innerHTML = table;

  // Initialize table features for the new table
  const tableWrapper = elements.dataContent.querySelector(
    ".enhanced-table-wrapper",
  );
  if (searchCaret) {
    // Set this first, or the search box visibly shrinks and grows again.
    tableWrapper?.querySelector(".table-controls")?.classList.add("search-is-focused");
  }
  if (tableWrapper && typeof initializeTableEvents !== "undefined") {
    initializeTableEvents(tableWrapper);
  }

  if (tableWrapper && typeof window.applyTabViewStateToWrapper === "function") {
    window.applyTabViewStateToWrapper(tableWrapper, tableName);
  }
  // Only now: to apply the search again clears the selection.
  if (tableWrapper && replacedWrapper?.dataset.table === tableName) {
    keepRowSelection(tableWrapper, replacedWrapper);
    const shown = getTableSnapshot(tableWrapper);
    if (clickedRow?.wrapper === replacedWrapper && shown?.pageData[clickedRow.index - shown.startIndex]) {
      clickedRow.wrapper = tableWrapper;
    }
  }
  if (tableWrapper) restorePageSizeFocus(tableWrapper);
  if (tableWrapper && searchCaret) {
    const searchInput = tableWrapper.querySelector(".search-input");
    searchInput.focus({ preventScroll: true });
    searchInput.setSelectionRange(...searchCaret);
  }

  // Check for pending foreign key highlight
  if (tableWrapper && typeof highlightForeignKeyTarget !== "undefined") {
    // Use setTimeout to ensure DOM is fully rendered and table is ready
    setTimeout(() => {
      highlightForeignKeyTarget(tableWrapper);
    }, 250);
  }
  return tableWrapper;
}

/** Whether the active tab is this table's. */
function isOpenTable(tableName) {
  const state = getCurrentState();
  return tableName === (state.activeTable || state.selectedTable);
}

/** The table for which a failed read was followed by another one. */
let rereadTable = null;

/**
 * The rows of a table could not be read. Fall back to a page that can be, or
 * say in the data panel that the table could not be loaded.
 * @param {Object} message - Error message with `failedTable`
 */
function handleTableLoadError({ failedTable: tableName, message, reason }) {
  // If the second read fails too, the first failure has already been reported.
  if (rereadTable !== tableName) showError(message);
  rereadTable = null;

  // The user may have opened something else before the failure arrived.
  if (!isOpenTable(tableName)) return;

  const wrapper = getRenderedDataTableWrapper();
  if (wrapper?.dataset.table === tableName) {
    if (tableHasUnsettledEdits(wrapper)) {
      // Read the table again when the edit is finished.
      wrapper.dataset.refreshAfterEdit = "true";
      return;
    }
    const snapshot = getTableSnapshot(wrapper);
    const shown = snapshot?.options;
    const pageTurnFailed = shown &&
      (Number(wrapper.dataset.currentPage) !== shown.page || Number(wrapper.dataset.pageSize) !== shown.pageSize);
    // An empty page past the end is no page to go back to.
    if (pageTurnFailed && snapshot.pageData.length) {
      // Reading the page on screen again also makes it the one that the extension
      // reloads when the file changes.
      wrapper.dataset.currentPage = String(shown.page);
      wrapper.dataset.pageSize = String(shown.pageSize);
      captureCurrentDataViewState();
      rereadTable = tableName;
      requestTableSnapshot(wrapper);
      return;
    }
    if (snapshot) snapshot.identitiesInvalid = true;
  }

  // The tab may remember a page that can't be read, although the first one can.
  const { page, pageSize } = getTabViewState(tableName);
  const defaultPageSize = effectiveTablePageSize();
  if (page > 1 || effectiveTablePageSize(pageSize) > defaultPageSize) {
    rereadTable = tableName;
    window.selectTable(tableName, 1, Math.min(pageSize, defaultPageSize));
    return;
  }
  displayTableLoadError(tableName, reason || message);
}

/**
 * Say in the data panel that the open table could not be loaded. Otherwise the
 * previous table's rows stay under the new tab, where Delete Selected still
 * deletes from the previous table.
 * @param {string} tableName - Table or view whose rows could not be read
 * @param {string} reason - Why they could not be read
 */
function displayTableLoadError(tableName, reason) {
  displayTableMessage(getAllDOMElements().dataContent, tableName, "⚠️", `Couldn't load "${tableName}"`, reason);
}

/** Do the same in the Schema tab, where the previous table's columns would stay. */
function displaySchemaLoadError(tableName, reason) {
  if (!isOpenTable(tableName)) return;
  displayTableMessage(getAllDOMElements().schemaContent, tableName, "⚠️", `Couldn't load "${tableName}"`, reason);
}

/** How long the previous table's rows may stay on screen while another table is being opened. */
const LOADING_MESSAGE_DELAY_MS = 300;

/**
 * Most tables open at once. If one takes longer, say so instead of leaving the
 * previous table's rows under its tab.
 * @param {string} tableName - Table whose rows have been asked for
 */
function announceTableLoading(tableName) {
  setTimeout(() => {
    if (!isOpenTable(tableName)) return;
    // Its rows or the reason why there are none may have arrived.
    const { dataContent } = getAllDOMElements();
    const shown = dataContent?.querySelector(".enhanced-table-wrapper, .empty-state");
    if (shown?.dataset.table === tableName) return;
    displayTableMessage(dataContent, tableName, "⏳", `Loading "${tableName}"…`);
  }, LOADING_MESSAGE_DELAY_MS);
}

/** Show a message about a table where its rows or columns would be. */
function displayTableMessage(container, tableName, icon, title, description = "") {
  if (!container) return;
  rememberOpenCells(container.querySelector(".enhanced-table-wrapper"));
  container.innerHTML = `
    <div class="empty-state" data-table="${escapeHtmlFast(tableName)}">
      <div class="empty-state-icon">${icon}</div>
      <div class="empty-state-title">${escapeHtmlFast(title)}</div>
      <div class="empty-state-description">${escapeHtmlFast(description)}</div>
    </div>
  `;
}

/** The row that the first click of a possible double-click was on. The rows can be drawn again before the second, or another table can open. */
let clickedRow = null;

// Only a single click selects a row. The second click of a double-click puts back what the first one changed, wherever it lands.
document.addEventListener("click", event => {
  if (event.detail === 2 && clickedRow) setRowSelection(clickedRow.wrapper, clickedRow.index, clickedRow.wasSelected);
  clickedRow = null;
}, true);

/** Whether the last press, or the first one of a double-click, was in an open cell. It can end elsewhere, and the rows can be drawn again before the second. */
let pressedInEditor = false;

/**
 * Initialize table-specific events
 * @param {Element} tableWrapper - Table wrapper element
 */
function initializeTableEvents(tableWrapper) {
  if (!tableWrapper) {
    return;
  }

  // Some call sites pass a container element. Normalize to the actual wrapper.
  const normalizedWrapper =
    tableWrapper instanceof Element
      ? tableWrapper.classList.contains("enhanced-table-wrapper")
        ? tableWrapper
        : tableWrapper.querySelector(".enhanced-table-wrapper") ||
          tableWrapper.closest(".enhanced-table-wrapper")
      : null;
  if (normalizedWrapper) {
    tableWrapper = normalizedWrapper;
  }

  // Hydrate row virtualization early so view-state restore (search/scroll) works correctly.
  if (typeof window.initializeVirtualTable === "function") {
    window.initializeVirtualTable(tableWrapper);
  }

  // Guard only static elements (search, pagination, etc)
  if (tableWrapper.getAttribute("data-table-events-initialized") === "true") {
  } else {
    // Mark as initialized
    tableWrapper.setAttribute("data-table-events-initialized", "true");

    // Initialize resizing functionality
    if (typeof initializeResizing === "function") {
      initializeResizing(tableWrapper);
    }
    if (typeof addResizeObserver === "function") {
      addResizeObserver(tableWrapper);
    }
    const tableForIndicators = tableWrapper.querySelector(".data-table");
    if (
      tableForIndicators &&
      typeof window.updateRowMultilineForTable === "function"
    ) {
      window.updateRowMultilineForTable(tableForIndicators);
    }
    const searchInput = tableWrapper.querySelector(".search-input");
    const clearBtn = tableWrapper.querySelector(".search-clear");
    const controlsBar = tableWrapper.querySelector(".table-controls");
    if (searchInput) {
      // Expand search and hide other controls while focused.
      if (
        controlsBar &&
        controlsBar.getAttribute("data-search-focus") !== "true"
      ) {
        controlsBar.setAttribute("data-search-focus", "true");
        searchInput.addEventListener("focus", () => {
          controlsBar.classList.add("search-is-focused");
        });
        searchInput.addEventListener("blur", () => {
          // Delay to allow focus to move; only collapse if focus truly left the input.
          setTimeout(() => {
            const activeEl =
              document.activeElement instanceof HTMLElement
                ? document.activeElement
                : null;
            if (activeEl === searchInput) {
              return;
            }
            controlsBar.classList.remove("search-is-focused");
          }, 0);
        });
      }

      searchInput.addEventListener("input", (e) => {
        const searchTerm = e.target.value;
        if (typeof filterTable !== "undefined") {
          filterTable(tableWrapper, searchTerm);
        }
        // Clear multi-row selection when search changes
        if (typeof clearSelection === "function") {
          clearSelection(tableWrapper);
        }
        const tableKey = tableWrapper.getAttribute("data-table");
        if (tableKey && typeof window.setTabViewState === "function") {
          window.setTabViewState(
            tableKey,
            { searchTerm },
            { renderTabs: false, renderSidebar: false },
          );
        }
      });
    }
    if (clearBtn) {
      clearBtn.addEventListener("click", () => {
        if (searchInput) {
          searchInput.value = "";
          if (typeof filterTable !== "undefined") {
            filterTable(tableWrapper, "");
          }
          // Keep the expanded focused state while clearing.
          if (controlsBar && typeof searchInput.focus === "function") {
            searchInput.focus();
          }
        }
        const tableKey = tableWrapper.getAttribute("data-table");
        if (tableKey && typeof window.setTabViewState === "function") {
          window.setTabViewState(
            tableKey,
            { searchTerm: "" },
            { renderTabs: false, renderSidebar: false },
          );
        }
      });
    }

    // Scroll position persistence (throttled)
    const scrollContainer = tableWrapper.querySelector(
      ".table-scroll-container",
    );
    if (
      scrollContainer &&
      scrollContainer.getAttribute("data-viewstate-scroll") !== "true"
    ) {
      scrollContainer.setAttribute("data-viewstate-scroll", "true");
      let scrollTimer = null;
      scrollContainer.addEventListener("scroll", () => {
        if (
          scrollContainer.getAttribute("data-viewstate-restoring-scroll") ===
          "true"
        ) {
          return;
        }
        if (scrollTimer) {
          clearTimeout(scrollTimer);
        }
        tableWrapper.dataset.scrolling = "true";
        scrollTimer = setTimeout(() => {
          delete tableWrapper.dataset.scrolling;
          refreshTableAfterEdit(tableWrapper);
          const tableKey = tableWrapper.getAttribute("data-table");
          if (!tableKey || typeof window.setTabViewState !== "function") {
            return;
          }
          window.setTabViewState(
            tableKey,
            getScrollPosition(tableWrapper),
            {
              renderTabs: false,
              renderSidebar: false,
              persistState: "debounced",
            },
          );
        }, 400);
      });
    }
    // Column header clicks for sorting
    const headers = tableWrapper.querySelectorAll(".sortable-header");
    headers.forEach((header) => {
      header.addEventListener("click", (e) => {
        if (
          e.target.classList.contains("column-action-btn") ||
          e.target.classList.contains("pin-btn") ||
          e.target.classList.contains("column-resize-handle")
        ) {
          return;
        }
        const column = parseInt(header.dataset.column);
        const table = header.closest(".data-table");
        if (typeof sortTableByColumn !== "undefined") {
          sortTableByColumn(table, column);
        }
      });
    });
    // Column action buttons (including pin buttons)
    const actionBtns = tableWrapper.querySelectorAll(
      ".column-action-btn, .pin-btn",
    );
    actionBtns.forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        const action = btn.dataset.action;
        const column = btn.dataset.column;
        const table = btn.closest(".data-table");
        if (action === "pin" && typeof toggleColumnPin !== "undefined") {
          toggleColumnPin(table, parseInt(column));
        }
      });
    });
    // Pagination controls
    // Pagination (delegated so it continues working after pagination HTML is regenerated)
    if (tableWrapper.getAttribute("data-pagination-delegated") !== "true") {
      tableWrapper.setAttribute("data-pagination-delegated", "true");

      tableWrapper.addEventListener("click", (e) => {
        const target = e.target instanceof Element ? e.target : null;
        if (!target) {
          return;
        }
        const btn = target.closest("button.pagination-btn");
        if (!btn || !(btn instanceof HTMLElement)) {
          return;
        }
        if (!tableWrapper.contains(btn)) {
          return;
        }

        e.preventDefault();

        const wrapper = btn.closest(".enhanced-table-wrapper") || tableWrapper;
        const page = btn.getAttribute("data-page") || btn.dataset.page || "";
        const action =
          btn.getAttribute("data-action") || btn.dataset.action || "";

        if (page && typeof window.handlePagination === "function") {
          window.handlePagination(wrapper, "goto", page);
          return;
        }

        if (!action) {
          return;
        }

        if (action === "go") {
          const container = btn.closest(".page-input-container");
          const pageInput =
            (container && container.querySelector(".page-input")) ||
            wrapper.querySelector(".page-input");
          const raw = pageInput && "value" in pageInput ? pageInput.value : "";
          const val = parseInt(String(raw), 10);
          if (!isNaN(val) && typeof window.updateTablePage === "function") {
            window.updateTablePage(wrapper, val);
          }
          return;
        }

        if (typeof window.handlePagination === "function") {
          window.handlePagination(wrapper, action);
        }
      });

      tableWrapper.addEventListener("keydown", (e) => {
        const ke = /** @type {KeyboardEvent} */ (e);
        if (ke.key !== "Enter") {
          return;
        }
        const target = ke.target instanceof Element ? ke.target : null;
        if (!target || !target.classList.contains("page-input")) {
          return;
        }
        const wrapper =
          target.closest(".enhanced-table-wrapper") || tableWrapper;
        const val = parseInt(
          String(
            target instanceof HTMLInputElement ? target.value : target.value,
          ),
          10,
        );
        if (!isNaN(val) && typeof window.updateTablePage === "function") {
          ke.preventDefault();
          window.updateTablePage(wrapper, val);
        }
      });

      // Use focusout (bubbles) instead of blur (doesn't bubble)
      tableWrapper.addEventListener("focusout", (e) => {
        const target = e.target instanceof Element ? e.target : null;
        if (!target || !target.classList.contains("page-input")) {
          return;
        }
        const wrapper =
          target.closest(".enhanced-table-wrapper") || tableWrapper;
        const val = parseInt(
          String(
            target instanceof HTMLInputElement ? target.value : target.value,
          ),
          10,
        );
        if (
          !isNaN(val) &&
          val !== Number(wrapper.getAttribute("data-current-page")) &&
          typeof window.updateTablePage === "function"
        ) {
          // The click that has left the box gives the focus to its target first. If that is a cell,
          // it can be the first of a double-click, and its row must stay under the mouse.
          const toCell = e.relatedTarget?.closest(".data-cell");
          clearTimeout(waitingNavigation);
          waitingNavigation = setTimeout(() => window.updateTablePage(wrapper, val), toCell ? DOUBLE_CLICK_MS : 0);
        } else {
          // No other page is asked for. Loading this one again would undo the click that
          // has left the box, so do it only if rows have waited for the box.
          refreshTableAfterEdit(wrapper);
        }
      });
    }
    // Page size selector
    const pageSizeSelect = tableWrapper.querySelector(".page-size-select");
    if (pageSizeSelect) {
      pageSizeSelect.addEventListener("change", (e) => {
        const tableWrapper = e.target.closest(".enhanced-table-wrapper");
        if (e.target.value === "custom") {
          showCustomPageSizeInput(tableWrapper, e.target);
          return;
        }
        if (typeof handlePageSizeChange !== "undefined") {
          handlePageSizeChange(tableWrapper, Number(e.target.value));
        }
      });
    }
    // Export button (all visible)
    const exportBtn = tableWrapper.querySelector('[data-action="export"]');
    if (exportBtn) {
      exportBtn.addEventListener("click", (e) => {
        e.preventDefault();
        const wrapper = e.target.closest(".enhanced-table-wrapper");
        if (typeof exportTableData !== "undefined") {
          exportTableData(wrapper, { onlySelected: false });
        }
      });
    }

    // Export selected button
    const exportSelectedBtn = tableWrapper.querySelector(
      '[data-action="export-selected"]'
    );
    if (exportSelectedBtn) {
      exportSelectedBtn.addEventListener("click", (e) => {
        e.preventDefault();
        const wrapper = e.target.closest(".enhanced-table-wrapper");
        if (typeof exportTableData !== "undefined") {
          exportTableData(wrapper, { onlySelected: true });
        }
      });
    }

    // Delete selected button
    const deleteSelectedBtn = tableWrapper.querySelector(
      '[data-action="delete-selected"]'
    );
    if (deleteSelectedBtn) {
      deleteSelectedBtn.addEventListener("click", (e) => {
        e.preventDefault();
        const wrapper = e.target.closest(".enhanced-table-wrapper");
        if (typeof deleteSelectedRows !== "undefined") {
          deleteSelectedRows(wrapper);
        }
      });
    }

    // Row clicks and native checkbox changes each update selection once.
    tableWrapper.addEventListener("click", event => {
      const target = event.target instanceof Element ? event.target : null;
      const selectionCell = target?.closest(".checkbox-cell, .checkbox-th");
      if (selectionCell && !target.matches('input[type="checkbox"]')) {
        const checkbox = selectionCell.querySelector('input[type="checkbox"]');
        if (checkbox && !checkbox.disabled && !tableWrapper.dataset.deletePending) {
          checkbox.focus();
          checkbox.click();
        }
        return;
      }
      if (!target || target.closest("input, button, select, textarea, a, th, .resize-handle, .row-resize-handle, .column-resize-handle, .cell-editing-controls, .editing")) return;
      if (event.detail > 1 || pressedInEditor || window.getSelection()?.toString()) return;
      const row = target.closest("tr.resizable-row");
      if (!row) return;
      const index = Number(row.dataset.rowIndex);
      clickedRow = { wrapper: tableWrapper, index, wasSelected: getSelectionStore(tableWrapper).has(index) };
      toggleRowSelection(tableWrapper, index);
    });
    tableWrapper.addEventListener("change", event => {
      const target = event.target instanceof HTMLInputElement ? event.target : null;
      if (!target || tableWrapper.dataset.deletePending) return;
      if (target.matches(".row-select-checkbox")) {
        const row = target.closest("tr.resizable-row");
        if (row) setRowSelection(tableWrapper, Number(row.dataset.rowIndex), target.checked);
      } else if (target.matches(".select-all-checkbox")) {
        const selection = getSelectionStore(tableWrapper);
        getVisibleRowGlobalIndices(tableWrapper).forEach(index => {
          if (target.checked) selection.add(index);
          else selection.delete(index);
        });
        updateSelectedUI(tableWrapper);
      }
    });
    updateSelectedUI(tableWrapper);
  }

  // Delegated cell editing listeners (avoid attaching listeners to every cell).
  if (tableWrapper.getAttribute("data-cell-events-delegated") !== "true") {
    tableWrapper.setAttribute("data-cell-events-delegated", "true");

    // The first click of a double-click often saves another cell. The rows read after that
    // save have to wait: a browser drops the double-click if they replace the pressed cell.
    let pressTimer;
    tableWrapper.addEventListener("mousedown", (e) => {
      if (e.detail < 2) pressedInEditor = !!e.target.closest(".cell-editing-controls");
      if (!e.target.closest("tr.resizable-row")) {
        return;
      }
      tableWrapper.dataset.rowPressed = "true";
      clearTimeout(pressTimer);
      pressTimer = setTimeout(() => {
        delete tableWrapper.dataset.rowPressed;
        refreshTableAfterEdit(tableWrapper);
      }, DOUBLE_CLICK_MS);
    });

    tableWrapper.addEventListener("dblclick", (e) => {
      const target = e.target instanceof HTMLElement ? e.target : null;
      if (!target) {
        return;
      }
      const cell = target.closest(".data-cell[data-editable='true']");
      // The first click of a double-click on the save or cancel button has closed the cell.
      if (!cell || pressedInEditor) {
        return;
      }
      e.stopPropagation();
      startCellEditing(cell);
    });

    tableWrapper.addEventListener("keydown", (e) => {
      const keyEvent = /** @type {KeyboardEvent} */ (e);
      const target =
        keyEvent.target instanceof HTMLElement ? keyEvent.target : null;
      if (!target) {
        return;
      }
      if (target.matches("input, textarea, button")) {
        return;
      }
      const cell = target.closest(".data-cell[data-editable='true']");
      if (!cell) {
        return;
      }
      if (keyEvent.key === "Enter" || keyEvent.key === "F2") {
        keyEvent.preventDefault();
        if (cell.classList.contains("editing")) cell.querySelector(".cell-input").focus();
        else startCellEditing(cell);
      }
    });

    tableWrapper.addEventListener("click", (e) => {
      const target = e.target instanceof HTMLElement ? e.target : null;
      if (!target) {
        return;
      }
      const saveBtn = target.closest(".cell-save-btn");
      if (saveBtn) {
        e.stopPropagation();
        const cell = saveBtn.closest(".data-cell");
        saveCellEdit(cell);
        return;
      }
      const cancelBtn = target.closest(".cell-cancel-btn");
      if (cancelBtn) {
        e.stopPropagation();
        // A save that is already running can't be taken back. Its answer closes the cell.
        const cell = cancelBtn.closest(".data-cell:not(.saving)");
        cancelCellEdit(cell);
      }
    });

    tableWrapper.addEventListener("keydown", (e) => {
      const keyEvent = /** @type {KeyboardEvent} */ (e);
      const target =
        keyEvent.target instanceof HTMLElement ? keyEvent.target : null;
      if (!target) {
        return;
      }
      if (!target.closest(".cell-editing-controls")) {
        return;
      }
      // While Japanese or Chinese text is composed, these keys belong to the input method.
      // Safari sends the last one just after composing has ended, with only this key code.
      if (keyEvent.isComposing || keyEvent.keyCode === 229) return;

      const cell = target.closest(".data-cell");
      if (keyEvent.key === "Enter" && keyEvent.repeat && cell.hasAttribute("data-outdated")) {
        // A key that is still held down does not answer a question. On the save button, it would click again.
        keyEvent.preventDefault();
      } else if (keyEvent.key === "Enter" && !keyEvent.shiftKey && target.matches(".cell-input")) {
        keyEvent.preventDefault();
        saveCellEdit(cell);
      } else if (keyEvent.key === "Escape" && !keyEvent.defaultPrevented) {
        keyEvent.preventDefault();
        cancelCellEdit(target.closest(".data-cell:not(.saving)"));
      }
    });

    tableWrapper.addEventListener("input", (e) => {
      const target = e.target instanceof HTMLElement ? e.target : null;
      if (!target?.classList.contains("cell-input")) {
        return;
      }
      markCellEdited(target.closest(".data-cell"));
    });

    // A composition that is discarded, for example with Escape, is as if it had never started. A browser
    // does not bring back the text that it replaced: all of it in a cell that was just opened, which would
    // then be saved as an empty text.
    let beforeComposing;
    tableWrapper.addEventListener("compositionstart", ({ target }) => {
      const edited = target.closest(".data-cell.editing")?.getAttribute("data-edit-dirty");
      beforeComposing = edited && { value: target.value, selection: [target.selectionStart, target.selectionEnd], edited };
    });
    tableWrapper.addEventListener("compositionend", ({ target, data }) => {
      if (data || !beforeComposing) return;
      // Unlike setting the value, these two keep undo working.
      if (target.value !== beforeComposing.value) document.execCommand("undo");
      if (target.value !== beforeComposing.value) {
        target.select();
        document.execCommand("insertText", false, beforeComposing.value);
      }
      target.setSelectionRange(...beforeComposing.selection);
      if (beforeComposing.edited === "true") return;
      target.closest(".data-cell").setAttribute("data-edit-dirty", "false");
      reportOpenCells();
    });

    tableWrapper.addEventListener("beforeinput", (e) => showOpenCell(e.target));

    // Plain text is the decoded value for other applications. The private format
    // retains exact editor fragments, including selections inside escape sequences.
    const editorClipboardType = "application/x-sqlite-intelliview-cell-text";
    const copyEditorSelection = (event) => {
      const target = event.target;
      if (!(target instanceof HTMLInputElement) || !target.matches(".cell-input") || !event.clipboardData) return;
      const start = target.selectionStart ?? 0;
      const end = target.selectionEnd ?? start;
      if (start === end) return;
      const escaped = target.value.slice(start, end);
      let plain;
      try { plain = decodeCellText(escaped); } catch (_) { plain = escaped; }
      event.clipboardData.setData("text/plain", plain);
      event.clipboardData.setData(editorClipboardType, JSON.stringify({ version: 1, escaped, plain }));
      event.preventDefault();
      if (event.type === "cut" && !target.readOnly && !target.disabled) {
        showOpenCell(target);
        target.setRangeText("", start, end, "end");
        markCellEdited(target.closest(".data-cell"));
      }
    };
    tableWrapper.addEventListener("copy", copyEditorSelection);
    tableWrapper.addEventListener("cut", copyEditorSelection);

    tableWrapper.addEventListener("paste", (event) => {
      const target = event.target;
      if (!(target instanceof HTMLInputElement) || !target.matches(".cell-input") || !event.clipboardData || target.readOnly || target.disabled) return;
      event.preventDefault();
      const raw = event.clipboardData.getData("text/plain");
      let encoded = encodeCellText(raw);
      try {
        const editorData = JSON.parse(event.clipboardData.getData(editorClipboardType));
        if (editorData?.version === 1 && typeof editorData.escaped === "string" && editorData.plain === raw) {
          encoded = editorData.escaped;
        }
      } catch (_) {
        // Other applications supply ordinary raw clipboard text.
      }
      showOpenCell(target);
      target.setRangeText(encoded, target.selectionStart ?? 0, target.selectionEnd ?? 0, "end");
      markCellEdited(target.closest(".data-cell"));
    });

    tableWrapper.addEventListener("focusout", (e) => {
      const target = e.target instanceof HTMLElement ? e.target : null;
      const cell = target
        ?.closest(".cell-editing-controls")
        ?.closest(".data-cell.editing:not(.saving):not([data-outdated])");
      if (!cell) {
        return;
      }
      const timer = setTimeout(() => {
        // If the focus was back in the meantime and has gone again, a later timer saves the cell.
        if (cell.getAttribute("data-save-due") === String(timer)) {
          saveCellEdit(cell);
        }
      }, 150);
      cell.setAttribute("data-save-due", String(timer));
    });

    // The save and cancel buttons belong to the open cell, so it stays open while one of them has the
    // focus. The focus can also be back at once, for example after another window opened.
    tableWrapper.addEventListener("focusin", (e) => {
      if (e.target.closest(".cell-editing-controls")) {
        e.target.closest(".data-cell").removeAttribute("data-save-due");
      }
    });
  }

  // After initializing row/cell events for new rows, ensure resizing is re-initialized
  if (typeof initializeResizing === "function" && tableWrapper) {
  }
}

/**
 * Bring an open cell back into view before its text changes. For typed text, a browser shows only
 * the caret, maybe under a pinned column. For a paste or cut by the page, it does nothing.
 */
function showOpenCell(input) {
  const cell = input.closest(".data-cell.editing");
  const vs = cell?.closest(".enhanced-table-wrapper").__virtualTableState;
  // A long table draws other rows then. If they are higher or lower than it expected, they move the
  // cell out of view again. Each time it comes closer, so a few times are enough.
  for (let tries = 0; cell && tries < 10; tries++) {
    const before = vs?.scrollContainer.scrollTop;
    cell.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "instant" });
    if (!vs || vs.scrollContainer.scrollTop === before) return;
    virtualRender(vs, { force: false });
  }
}

/**
 * Start editing a cell
 * @param {Element} cell - The cell element to edit
 */
function startCellEditing(cell) {
  const wrapper = cell?.closest(".enhanced-table-wrapper");
  if (wrapper?.dataset.deletePending || getTableSnapshot(wrapper)?.identitiesInvalid) return;
  if (!cell || cell.classList.contains("editing")) {
    return;
  }

  // Only allow editing for cells marked as editable, unless another program has filled one with a BLOB meanwhile
  if (!cell.hasAttribute("data-editable") || cell.querySelector("[data-blob]")) {
    return;
  }

  // Close any other editing cells. One that has just lost the focus is still to be
  // saved, and one that is being saved closes when the answer arrives. If its text could
  // not be saved, it stays open to be corrected.
  const table = cell.closest(".data-table");
  const otherEditingCells = table.querySelectorAll(".data-cell.editing");
  otherEditingCells.forEach((otherCell) => {
    if (otherCell !== cell) {
      if (otherCell.hasAttribute("data-save-due")) {
        saveCellEdit(otherCell);
      }
      if (
        !otherCell.classList.contains("saving") &&
        otherCell.getAttribute("data-edit-dirty") !== "true"
      ) {
        cancelCellEdit(otherCell);
      }
    }
  });

  // Get current value
  const cellContent = cell.querySelector(".cell-content");
  const originalValue = getCellOriginalText(cellContent);
  const nullAttribute = cellContent.getAttribute("data-original-is-null");
  const isNull =
    nullAttribute === "true" ||
    (nullAttribute === null &&
      cellContent.querySelector("em") &&
      cellContent.textContent.trim() === "NULL");
  const currentValue = isNull ? "" : encodeCellText(originalValue);

  // Set up editing state
  cell.classList.add("editing");
  cell.setAttribute("data-edit-dirty", "false");
  const input = cell.querySelector(".cell-input");
  if (input) {
    /** @type {HTMLInputElement} */ (input).value = currentValue;
    /** @type {HTMLInputElement} */ (input).readOnly = false;
    // Use setTimeout to ensure the input is visible and focusable
    setTimeout(() => {
      /** @type {HTMLInputElement} */ (input).focus();
      /** @type {HTMLInputElement} */ (input).select();
    }, 10);
  } else {
    if (window.debug) {
      window.debug.error("Cell input not found!", cell);
    }
  }
}

function markCellEdited(cell) {
  cell.setAttribute("data-edit-dirty", "true");
  reportOpenCells();
}

let openCellsAreKnown = false;

/**
 * The page saves a cell when it is left, but not once its editor is closed. So the extension
 * always knows what is typed in the open cells, and saves it then. This leaves out those that are being saved.
 */
function reportOpenCells() {
  tablesLeftWithOpenCell.forEach((table, name) => {
    if (!tableHasUnsettledEdits(table)) tablesLeftWithOpenCell.delete(name);
  });
  const places = [document, ...Array.from(tablesLeftWithOpenCell.values()).filter(table => !table.isConnected)];
  const edits = places
    .flatMap(place => Array.from(place.querySelectorAll('.data-cell.editing[data-edit-dirty="true"]:not(.saving)'), getOpenCellEdit))
    .filter(Boolean);
  if (edits.length || openCellsAreKnown) window.vscode?.postMessage({ type: "openCellsChanged", edits });
  openCellsAreKnown = edits.length > 0;
}

/**
 * What the user knows about a row: what was read, with the user's own changes. An edit is compared with this if the row is
 * only found by a number from SQLite, because that can belong to another row once another program has changed the file.
 */
function getKnownRow(snapshot, localIndex) {
  const { columns, pageData, rowIdentities } = snapshot;
  snapshot.knownRows ||= {};
  // The other ones are about questions. They say what the row holds by now, and only their answers are compared with that.
  return (snapshot.knownRows[localIndex] ||= [{
    revision: rowIdentities[localIndex].revision,
    values: new Map(columns.map((column, index) => [column, pageData[localIndex][index]])),
  }])[0];
}

/** The part of a message that says which row an edit is for. */
function describeRow(rowIdentity, { revision, values }) {
  return { rowIdentity: { ...rowIdentity, revision }, expectedRow: [...values] };
}

function getOpenCellEdit(cell) {
  const wrapper = cell.closest(".enhanced-table-wrapper");
  const snapshot = getTableSnapshot(wrapper);
  const localIndex = Number(cell.closest("tr").dataset.localIndex);
  if (!snapshot?.rowIdentities?.[localIndex]) return null;
  const content = cell.querySelector(".cell-content");
  const { rowIdentity, expectedRow } = describeRow(snapshot.rowIdentities[localIndex], getKnownRow(snapshot, localIndex));
  const edit = {
    tableName: wrapper.dataset.table,
    rowIdentity,
    columnName: cell.dataset.columnName,
    newValue: cell.querySelector(".cell-input").value,
    expectedValue: snapshot.pageData[localIndex][cell.dataset.column],
    // This is sent with every letter that is typed. So long texts and BLOBs are left out, and not compared.
    expectedRow: expectedRow.filter(([, value]) => !(value?.length > 1000)),
    key: getCurrentState().encryptionKey,
  };
  try {
    edit.newValue = decodeCellText(edit.newValue);
  } catch (error) {
    edit.error = error.message;
  }
  // Without an answer, the text must not replace anything.
  if (cell.hasAttribute("data-outdated")) edit.error = /** @type {any} */ (cell).__question.text;
  const isOldText = !edit.error && content.dataset.originalIsNull !== "true" && edit.newValue === getCellOriginalText(content);
  return isOldText ? null : edit;
}

/**
 * Save cell edit
 * @param {Element} cell - The cell element being edited
 * @param {Object} [answered] - What the row holds according to a question that the user has already answered, if the edit is only sent again
 */
function saveCellEdit(cell, answered) {
  const wrapper = cell?.closest(".enhanced-table-wrapper");
  if (wrapper?.dataset.deletePending || getTableSnapshot(wrapper)?.identitiesInvalid) return;
  if (!cell || !cell.classList.contains("editing")) {
    return;
  }
  cell.removeAttribute("data-save-due");

  const win = /** @type {any} */ (window);
  const activeRequestId = cell.getAttribute("data-edit-request-id");
  if (
    cell.classList.contains("saving") ||
    (activeRequestId &&
      win.__pendingCellEdits instanceof Map &&
      win.__pendingCellEdits.has(activeRequestId))
  ) {
    return;
  }

  const input = cell.querySelector(".cell-input");
  if (!input) {
    return;
  }

  const question = cell.hasAttribute("data-outdated") ? /** @type {any} */ (cell).__question : null;
  if (question && !question.shown?.isConnected) {
    // The user has closed it, perhaps with an Escape somewhere else, and may not remember it.
    showCellQuestion(cell);
    return;
  }
  // A second Enter or click right after the first one was not meant as the answer.
  if (question && Date.now() - question.shownAt < DOUBLE_CLICK_MS) return;

  let newValue;
  try {
    newValue = decodeCellText(/** @type {HTMLInputElement} */ (input).value);
  } catch (error) {
    cell.classList.add("error");
    if (typeof showError === "function") {
      showError(`The cell was not saved. ${error.message}`);
    }
    return;
  }
  const cellContent = cell.querySelector(".cell-content");
  const originalValue = getCellOriginalText(cellContent);
  const nullAttribute = cellContent?.getAttribute("data-original-is-null");
  const originalIsNull =
    nullAttribute === "true" ||
    (nullAttribute === null &&
      cellContent?.querySelector("em") &&
      cellContent.textContent.trim() === "NULL");
  const editIsDirty = cell.getAttribute("data-edit-dirty") === "true";

  // Check if value actually changed. A BLOB has no original text.
  if (newValue === originalValue && (!originalIsNull || !editIsDirty) && !cellContent?.hasAttribute("data-blob")) {
    cancelCellEdit(cell);
    return;
  }

  // Get cell metadata. The table is the cell's own, not the selected one: a cell
  // is saved a moment after it loses focus, often because another table was opened.
  const tableName = wrapper?.dataset.table;
  const columnName = cell.getAttribute("data-column-name");
  const row = cell.closest("tr[data-local-index]");
  const tableId = wrapper?.getAttribute("data-table-id") || "";
  const localIndex = parseInt(row?.getAttribute("data-local-index") || "", 10);
  const tableStash = /** @type {any} */ (window).__tableDataStash;
  const stashedTable =
    tableId && tableStash instanceof Map ? tableStash.get(tableId) : null;
  const rowIdentity =
    stashedTable &&
    Array.isArray(stashedTable.rowIdentities) &&
    Number.isInteger(localIndex)
      ? stashedTable.rowIdentities[localIndex]
      : null;

  if (!tableName || !columnName || !rowIdentity) {
    if (window.debug) {
      window.debug.error("Missing stable row identity for update");
    }
    if (typeof showError !== "undefined") {
      showError(
        "The cell was not saved. Its row cannot be identified safely. Refresh the table before editing.",
      );
    }
    cancelCellEdit(cell);
    return;
  }

  // Show saving state. Text typed from now on would be lost when the cell closes.
  cell.classList.add("saving");
  cell.classList.remove("error");
  endCellQuestion(cell);
  /** @type {HTMLInputElement} */ (input).readOnly = true;
  win.__cellEditSequence = Number(win.__cellEditSequence || 0) + 1;
  const requestId = `cell-edit-${Date.now()}-${win.__cellEditSequence}`;
  cell.setAttribute("data-edit-request-id", requestId);
  if (!(win.__pendingCellEdits instanceof Map)) {
    win.__pendingCellEdits = new Map();
  }
  const columnIndex = parseInt(cell.getAttribute("data-column") || "", 10);
  const known = answered || question?.known || getKnownRow(stashedTable, localIndex);
  win.__pendingCellEdits.set(requestId, {
    cell,
    tableId,
    localIndex,
    columnIndex,
    known,
    sentValues: known.values,
  });

  // Send update request to backend
  if (window.vscode && typeof window.vscode.postMessage === "function") {
    const currentState = getCurrentState ? getCurrentState() : {};
    window.vscode.postMessage({
      type: "updateCellData",
      tableName: tableName,
      requestId: requestId,
      ...describeRow(rowIdentity, known),
      columnName: columnName,
      newValue: newValue,
      expectedValue: stashedTable.pageData?.[localIndex]?.[columnIndex],
      key: currentState.encryptionKey,
    });
    reportOpenCells();
  } else {
    if (window.debug) {
      window.debug.error("vscode API not available");
    }
    cancelCellEdit(cell);
  }
}

function findPendingEditCell(requestId) {
  if (!requestId) {
    return null;
  }
  return Array.from(
    document.querySelectorAll(".data-cell[data-edit-request-id]"),
  ).find(
    (candidate) => candidate.getAttribute("data-edit-request-id") === requestId,
  );
}

function takePendingCellEdit(requestId) {
  const win = /** @type {any} */ (window);
  const pending =
    win.__pendingCellEdits instanceof Map
      ? win.__pendingCellEdits.get(requestId)
      : null;
  if (win.__pendingCellEdits instanceof Map) {
    win.__pendingCellEdits.delete(requestId);
  }
  return pending || null;
}

function tableHasUnsettledEdits(wrapper) {
  const pending = window.__pendingCellEdits;
  // A cell that was left without a change closes by itself.
  return !!wrapper.querySelector('.data-cell.editing:not([data-save-due][data-edit-dirty="false"]), .data-cell.saving') ||
    (pending instanceof Map && Array.from(pending.values())
      .some(edit => edit.tableId === wrapper.dataset.tableId));
}

/** Systems usually allow 500 ms between the clicks of a double-click. The first press takes time too. */
const DOUBLE_CLICK_MS = 600;

function isTypingInCell() {
  return !!document.querySelector("#data-content .data-cell.editing .cell-input:focus");
}

/** New rows would close the list of page sizes. Tests run in a browser that does not know this selector. */
function isPageSizeListOpen(wrapper) {
  return !!window.CSS?.supports("selector(:open)") && !!wrapper.querySelector(".page-size-select:open");
}

/** Nothing is reported when the list closes without a choice. */
function waitForPageSizeList(wrapper) {
  if (isPageSizeListOpen(wrapper)) setTimeout(refreshTableAfterEdit, 200, wrapper);
}

/** Whether new rows would get in the way of an open editor, a double-click, scrolling, or choosing or typing a page number or size. */
function tableIsInUse(wrapper) {
  if (tableHasUnsettledEdits(wrapper)) return true;
  // Another page of rows never waits: until it arrives, no cell can be opened.
  if (wrapper.dataset.paginationPending === "true") return false;
  return !!wrapper.dataset.rowPressed || !!wrapper.dataset.scrolling || isPageSizeListOpen(wrapper) ||
    !!wrapper.querySelector(".page-input:focus, .page-size-custom-input:focus");
}

/** Settled edits need a new read; successful saves already reload in the provider. */
function refreshTableAfterEdit(wrapper) {
  if (!wrapper?.dataset.refreshAfterEdit) return;
  setTimeout(() => {
    if (!wrapper.isConnected || !wrapper.dataset.refreshAfterEdit ||
        wrapper.dataset.paginationPending === "true") return;
    if (tableIsInUse(wrapper)) return waitForPageSizeList(wrapper);
    const state = typeof getCurrentState === "function" ? getCurrentState() : {};
    const active = state.activeTable || state.selectedTable;
    if (active && active !== wrapper.dataset.table) return;
    // The read can fail, so cells can still be edited until the new rows are there: a save is
    // refused if its cell has changed. Rows can't be deleted until then.
    const snapshot = getTableSnapshot(wrapper);
    if (snapshot) snapshot.outdated = true;
    delete wrapper.dataset.refreshAfterEdit;
    requestTableSnapshot(wrapper, undefined, true);
  }, 0);
}

/**
 * Cancel cell edit
 * @param {Element} cell - The cell element being edited
 */
function cancelCellEdit(cell) {
  if (!cell) {
    return;
  }

  const requestId = cell.getAttribute("data-edit-request-id");
  const win = /** @type {any} */ (window);
  if (requestId && win.__pendingCellEdits instanceof Map) {
    win.__pendingCellEdits.delete(requestId);
  }
  cell.classList.remove("editing", "saving", "error");
  cell.removeAttribute("data-edit-request-id");
  cell.removeAttribute("data-edit-dirty");
  cell.removeAttribute("data-save-due");
  endCellQuestion(cell);
  const input = cell.querySelector(".cell-input");
  if (input) {
    /** @type {HTMLInputElement} */ (input).value = "";
  }
  reportOpenCells();
  refreshTableAfterEdit(cell.closest(".enhanced-table-wrapper"));
}

/** Find the cell of an answered save, and its place in the rows that the page keeps. */
function takeSavedCell(requestId) {
  const pending = takePendingCellEdit(requestId);
  const cell = pending?.cell || findPendingEditCell(requestId);
  const tableId =
    pending?.tableId ||
    cell?.closest(".enhanced-table-wrapper")?.getAttribute("data-table-id") ||
    "";
  const localIndex = Number.isInteger(pending?.localIndex)
    ? pending.localIndex
    : parseInt(
        cell
          ?.closest("tr[data-local-index]")
          ?.getAttribute("data-local-index") || "",
        10,
      );
  const columnIndex = Number.isInteger(pending?.columnIndex)
    ? pending.columnIndex
    : parseInt(cell?.getAttribute("data-column") || "", 10);
  const wrapper = Array.from(
    document.querySelectorAll(".enhanced-table-wrapper[data-table-id]"),
  ).find((candidate) => candidate.getAttribute("data-table-id") === tableId);
  const tableStash = /** @type {any} */ (window).__tableDataStash;
  const stashedTable =
    tableId && tableStash instanceof Map ? tableStash.get(tableId) : null;
  return { ...pending, cell, wrapper, stashedTable, localIndex, columnIndex };
}

/** Show the value that the database holds, and keep it for the next time the row is drawn. */
function storeCellValue({ cell, wrapper, stashedTable, localIndex, columnIndex }, value, isLargeInteger) {
  if (
    stashedTable &&
    Array.isArray(stashedTable.pageData) &&
    Array.isArray(stashedTable.pageData[localIndex]) &&
    Number.isInteger(columnIndex)
  ) {
    stashedTable.pageData[localIndex][columnIndex] = value;
    if (typeof isLargeInteger === "boolean") {
      const setStorageType = (map, rowIndex) => {
        const columns = new Set(map[rowIndex] || []);
        if (isLargeInteger) columns.add(columnIndex);
        else columns.delete(columnIndex);
        if (columns.size) map[rowIndex] = Array.from(columns);
        else delete map[rowIndex];
      };
      stashedTable.largeIntegerColumns ||= {};
      setStorageType(stashedTable.largeIntegerColumns, localIndex);
      stashedTable.options ||= {};
      stashedTable.options.largeIntegerColumns ||= {};
      setStorageType(stashedTable.options.largeIntegerColumns,
        stashedTable.localData ? stashedTable.startIndex + localIndex : localIndex);
    }
  }
  const virtualState = /** @type {any} */ (wrapper)?.__virtualTableState;
  if (
    virtualState &&
    Array.isArray(virtualState.pageData) &&
    Array.isArray(virtualState.pageData[localIndex]) &&
    Number.isInteger(columnIndex)
  ) {
    virtualState.pageData[localIndex][columnIndex] = value;
  }
  const cellContent = cell?.querySelector(".cell-content");
  if (cellContent) {
    // A text with more or fewer lines must not move the rows below between the two clicks of
    // a double-click. The rows that are read after each save get their own height again.
    const row = cell.closest("tr");
    const height = row.offsetHeight;
    // A row that is hidden, by another tab or a search, has no height.
    if (height) {
      row.style.height = `${height}px`;
      updateRowMultilineForRow(row, height);
    }
    setCellContentValue(cellContent, value);
  }
}

/**
 * Handle successful cell update
 * @param {Object} message - Success message from backend
 */
function handleCellUpdateSuccess(message) {
  const { requestId, newValue, rowIdentity } = message;

  const saved = takeSavedCell(requestId);
  const { cell, wrapper, stashedTable, localIndex, known, sentValues } = saved;
  if (
    rowIdentity &&
    stashedTable &&
    Array.isArray(stashedTable.rowIdentities) &&
    Number.isInteger(localIndex)
  ) {
    stashedTable.rowIdentities[localIndex] = rowIdentity;
  }
  const knownRows = stashedTable?.knownRows?.[localIndex];
  if (known && knownRows) {
    // What the user has changed, and what a trigger has added to it, is no change by another program. But after an answer,
    // the other cells can still show an older row, or even another one. So they have to ask as well.
    const changes = new Map(message.row?.filter(([column, value]) => !isSameValue(value, sentValues.get(column))));
    for (const row of knownRows) {
      row.values = new Map([...row.values].map(([column, value]) => [column, changes.has(column) ? changes.get(column) : value]));
    }
  }
  storeCellValue(saved, newValue, message.newValueIsLargeInteger);
  const virtualState = /** @type {any} */ (wrapper)?.__virtualTableState;

  if (cell) {
    // Remove editing state
    cell.classList.remove("editing", "saving", "error");
    cell.removeAttribute("data-edit-request-id");
    cell.removeAttribute("data-edit-dirty");

    // Show success feedback
    cell.style.backgroundColor = "var(--vscode-list-activeSelectionBackground)";
    setTimeout(() => {
      cell.style.backgroundColor = "";
    }, 1000);
  }

  if (
    virtualState &&
    wrapper &&
    !tableIsInUse(wrapper) &&
    typeof window.refreshVirtualTable === "function"
  ) {
    window.refreshVirtualTable(wrapper);
  }

  if (typeof showSuccess !== "undefined") {
    showSuccess(`Cell updated successfully`);
  }
}

/** Say which keys to press. Only the text of a cell and its save button take them: on the cancel button, for example, Enter cancels. */
function addKeysForCell(cell, text, keys) {
  return document.hasFocus() && cell.contains(document.activeElement) && document.activeElement.matches(".cell-input, .cell-save-btn")
    ? `${text} Press ${keys}.` : `${text} Go back to the cell and press ${keys.replace("Enter again", "Enter")}.`;
}

/**
 * Show the question of a cell. It stays until the user has decided, because Enter replaces a newer value until then.
 * While another table is open, there is nothing to answer, so this only says what has happened.
 */
function showCellQuestion(cell) {
  const { __question: question } = /** @type {any} */ (cell);
  if (question.shown) removeNotification(question.shown);
  question.isOnPage = cell.isConnected;
  question.shown = cell.isConnected
    ? showError(addKeysForCell(cell, question.text, question.keys), Infinity) : showError(`Failed to update cell: ${question.text}`);
  question.shownAt = Date.now();
}

/** Say in all questions on screen where the keys go now. */
function updateCellQuestions({ type, relatedTarget }) {
  // If something else gets the focus, that is reported next.
  if (type === "focusout" && relatedTarget) return;
  for (const cell of document.querySelectorAll(".data-cell[data-outdated]")) {
    const { __question: question } = /** @type {any} */ (cell);
    const text = addKeysForCell(cell, question.text, question.keys);
    // A screen reader reads a message again whenever its text is set.
    if (question.shown.firstChild.textContent !== text) question.shown.firstChild.textContent = text;
  }
}

function endCellQuestion(cell) {
  if (!cell.hasAttribute("data-outdated")) return;
  const { __question: question } = /** @type {any} */ (cell);
  cell.removeAttribute("data-outdated");
  question.observer.disconnect();
  removeNotification(question.shown);
}

/**
 * Ask whether the text of an open cell is to replace what the database holds by now.
 * @param {Object} question - What has changed, what the keys do, and what the row holds now
 */
function askAboutCell(cell, question) {
  // Without the focus, the keys that follow belong to something else, for example to a text editor beside this one.
  if (document.hasFocus() && document.activeElement === document.body) cell.querySelector(".cell-input").focus();
  cell.__question = question;
  cell.setAttribute("data-outdated", "true");
  showCellQuestion(cell);
  // Another table can be opened meanwhile. When this one comes back, its cell is still open.
  question.observer = new MutationObserver(() => {
    if (cell.isConnected !== question.isOnPage) showCellQuestion(cell);
  });
  question.observer.observe(document.getElementById("data-content"), { childList: true });
}

/** Keep what the row of a refused edit holds now. The user's answer counts for exactly this row. */
function addKnownRow({ stashedTable, localIndex, known, sentValues }, { rowIdentity, row = [] }) {
  // A program that changes something in the row all the time would prevent the edit. So a column that was already
  // different in the last question, and is again in this one, is left out from now on.
  const isLeftOut = ([column, value]) => !sentValues.has(column) || (known.before &&
    !isSameValue(known.before.get(column), sentValues.get(column)) && !isSameValue(sentValues.get(column), value));
  const current = { revision: rowIdentity.revision, values: new Map(row.filter(entry => !isLeftOut(entry))), before: sentValues };
  stashedTable.knownRows[localIndex].push(current);
  return current;
}

/**
 * Handle failed cell update
 * @param {Object} message - Error message from backend
 */
function handleCellUpdateError(message) {
  const { requestId } = message;

  // Find the cell that failed to update
  const refused = takeSavedCell(requestId);
  const { cell, stashedTable, known, sentValues } = refused;
  const wrapper = cell?.closest(".enhanced-table-wrapper") || refused.wrapper;

  if (cell) {
    const input = /** @type {HTMLInputElement} */ (cell.querySelector(".cell-input"));
    cell.classList.remove("saving");
    cell.removeAttribute("data-edit-request-id");
    input.readOnly = false;

    // Another cell of the row was saved while this request waited. So the key was out of date, or the user's own
    // text in the other cell looked like a change by another program.
    if (known?.values !== sentValues) {
      saveCellEdit(cell, known);
      return;
    }

    cell.classList.add("error");

    // Keep editing mode active so user can retry
    setTimeout(() => {
      if (!cell.hasAttribute("data-outdated")) cell.classList.remove("error");
    }, 3000);
  }
  // If the cell shows an older value, the rows are read again once it is closed.
  if (wrapper && message.outdated) wrapper.dataset.refreshAfterEdit = "true";
  refreshTableAfterEdit(wrapper);

  if (known && stashedTable && message.currentValue !== undefined) {
    storeCellValue(refused, message.currentValue, message.currentValueIsLargeInteger);
    askAboutCell(cell, {
      text: message.message,
      keys: message.mayBeOtherRow ? "Enter again to save anyway, or Escape to see the current rows" : "Enter again to replace it, or Escape to keep it",
      known: addKnownRow(refused, message),
    });
  } else if (cell?.isConnected && message.outdated) {
    showError(addKeysForCell(cell, message.message, "Escape to see the current rows"));
  } else if (typeof showError !== "undefined") {
    showError(`Failed to update cell: ${message.message}`);
  }
}

/**
 * Handle successful row deletion
 * @param {Object} message - Success message from backend
 */
function handleDeleteRowSuccess(message) {
  const { tableName, rowId } = message;

  // Single-row delete: delegate to context-menu.js handler
  if (
    typeof window !== "undefined" &&
    typeof (/** @type {any} */ (window).handleDeleteSuccess) === "function"
  ) {
    /** @type {any} */ (window).handleDeleteSuccess(message);
  }

  if (window.debug) {
    window.debug.debug(
      `[Events] Row deleted successfully from ${tableName}: ${JSON.stringify(
        rowId,
      )}`,
    );
  }
}

/**
 * Handle failed row deletion
 * @param {Object} message - Error message from backend
 */
function handleDeleteRowError(message) {
  const { tableName, rowId } = message;

  if (
    typeof window !== "undefined" &&
    typeof (/** @type {any} */ (window).handleDeleteError) === "function"
  ) {
    /** @type {any} */ (window).handleDeleteError(message);
  }

  if (window.debug) {
    window.debug.debug(
      `[Events] Failed to delete row from ${tableName}: ${message.message}`,
    );
  }
}

/**
 * Get the current table name from the selected state
 * @returns {string|null} Current table name
 */
function getCurrentTableName() {
  const currentState = getCurrentState ? getCurrentState() : {};
  return currentState.selectedTable || null;
}

/**
 * Show connection section for key input
 */
function showConnectionSection() {
  const elements = getAllDOMElements ? getAllDOMElements() : {};
  if (elements.connectionSection) {
    elements.connectionSection.classList.remove("hidden");
    elements.connectionSection.classList.add("visible");
  } else {
    if (window.debug) {
      window.debug.debug("Connection section element not found");
    }
  }
}

/**
 * Hide connection section after successful connection
 */
function hideConnectionSection() {
  const elements = getAllDOMElements ? getAllDOMElements() : {};
  if (elements.connectionSection) {
    elements.connectionSection.classList.remove("visible");
    elements.connectionSection.classList.add("hidden");
  } else {
    if (window.debug) {
      window.debug.debug("Connection section element not found");
    }
  }
}

/**
 * Try initial connection without key
 */
function tryInitialConnection() {
  if (window.vscode && typeof window.vscode.postMessage === "function") {
    window.vscode.postMessage({
      type: "requestDatabaseInfo",
      key: "", // Try without key first
      pageLoaded: true,
    });
  } else {
    if (window.debug) {
      window.debug.debug("vscode API not available");
    }
  }
}

/**
 * Force hide query editor in non-query tabs
 */
function enforceQueryEditorVisibility() {
  const queryEditor = document.querySelector(".query-editor");
  const schemaPanel = document.getElementById("schema-panel");
  const dataPanel = document.getElementById("data-panel");

  if (queryEditor && schemaPanel && dataPanel) {
    // If query editor is somehow in schema or data panel, hide it
    if (schemaPanel.contains(queryEditor) || dataPanel.contains(queryEditor)) {
      queryEditor.style.display = "none";
      queryEditor.style.visibility = "hidden";
    }

    // Double-check by looking for any textareas in wrong places
    const schemaTextareas = schemaPanel.querySelectorAll("textarea");
    const dataTextareas = dataPanel.querySelectorAll("textarea");

    schemaTextareas.forEach((textarea) => {
      textarea.style.display = "none";
      textarea.style.visibility = "hidden";
    });

    dataTextareas.forEach((textarea) => {
      textarea.style.display = "none";
      textarea.style.visibility = "hidden";
    });
  }
}

/**
 * Initialize query editor visibility enforcement
 */
function initializeQueryEditorVisibility() {
  enforceQueryEditorVisibility();

  // Also enforce on tab changes
  const tabs = document.querySelectorAll(".tab");
  tabs.forEach((tab) => {
    tab.addEventListener("click", () => {
      setTimeout(enforceQueryEditorVisibility, 10);
    });
  });

  // And on any DOM changes
  const observer = new MutationObserver(enforceQueryEditorVisibility);
  observer.observe(document.body, { childList: true, subtree: true });
}

/**
 * Apply inserts, updates and deletes directly to the visible <tbody>
 * without disturbing your existing pagination/sizing/pinning
 */
function handleTableDataDelta({
  tableName,
  inserts = [],
  updates = [],
  deletes = [],
  totalCount = null,
}) {
  if (window.debug) {
    window.debug.debug("[events.js] handleTableDataDelta called", {
      tableName,
      inserts,
      updates,
      deletes,
      totalCount,
    });
  }

  if (inserts.length || updates.length || deletes.length) {
    const affected = Array.from(document.querySelectorAll(".enhanced-table-wrapper"))
      .find(candidate => candidate.dataset.table === tableName);
    if (affected) {
      const snapshot = getTableSnapshot(affected);
      if (snapshot) snapshot.identitiesInvalid = true;
      clearSelection(affected);
      requestTableSnapshot(affected);
    }
    return;
  }

  // Capture old total count BEFORE updating anything (for notification)
  let oldTotalCountForNotification = 0;
  const wrapperForOldCount = Array.from(document.querySelectorAll(".enhanced-table-wrapper"))
    .find(candidate => candidate.dataset.table === tableName);
  if (wrapperForOldCount) {
    oldTotalCountForNotification = parseInt(
      wrapperForOldCount.getAttribute("data-total-rows") || "0",
      10,
    );
  }

  // Update the total count display if provided
  if (totalCount !== null) {
    const wrapper = Array.from(document.querySelectorAll(".enhanced-table-wrapper"))
      .find(candidate => candidate.dataset.table === tableName);
    if (wrapper) {
      // Update the header "125 RECORDS" count
      const statValue = wrapper.querySelector(".records-info .stat-value");
      if (statValue) {
        statValue.textContent = totalCount.toLocaleString();
        if (window.debug) {
          window.debug.debug("[events.js] Updated total count display", {
            tableName,
            totalCount,
          });
        }
      }

      // Update the footer "Showing 1-100 of 125 rows" count
      const visibleRows = wrapper.querySelector(".visible-rows");
      if (visibleRows) {
        const currentText = visibleRows.textContent || "";
        const match = currentText.match(/Showing (\d+)-(\d+) of/);
        if (match) {
          const start = match[1];
          const end = match[2];
          visibleRows.textContent = `Showing ${start}-${end} of ${totalCount.toLocaleString()} rows`;
        }
      }

      // Update the data-total-rows attribute
      wrapper.setAttribute("data-total-rows", totalCount.toString());

      // Update pagination controls to reflect new total count
      const currentPage = parseInt(
        wrapper.getAttribute("data-current-page") || "1",
        10,
      );
      const pageSize = parseInt(
        wrapper.getAttribute("data-page-size") || "100",
        10,
      );
      const totalPages = Math.ceil(totalCount / pageSize);

      // Update data attributes first
      wrapper.setAttribute("data-total-rows", totalCount.toString());
      wrapper.setAttribute("data-current-page", currentPage.toString());
      wrapper.setAttribute("data-page-size", pageSize.toString());

      // Regenerate pagination HTML
      const paginationContainer = wrapper.querySelector(".table-pagination");
      if (paginationContainer && totalPages > 1) {
        const tableId = wrapper.getAttribute("data-table-id") || "unknown";
        if (typeof window.createPaginationControls === "function") {
          paginationContainer.innerHTML = window.createPaginationControls(
            currentPage,
            totalPages,
            tableId,
          );

          if (window.debug) {
            window.debug.debug("[events.js] Updated pagination controls", {
              tableName,
              totalCount,
              currentPage,
              pageSize,
              totalPages,
            });
          }
        }
      } else if (paginationContainer && totalPages <= 1) {
        // Clear pagination if only one page
        paginationContainer.innerHTML = "";
      }
    }
  }

  // Show notification about the update
  const ins = inserts.length;
  const upd = updates.length;
  const del = deletes.length;
  const visibleChanges = ins + upd + del;

  // Check if total count changed even if no visible changes (use captured old value)
  const totalCountChanged =
    totalCount !== null && totalCount !== oldTotalCountForNotification;

  let summary = `Table updated externally: `;

  if (visibleChanges === 0 && !totalCountChanged) {
    summary += `no changes detected in ${tableName} table.`;
  } else if (visibleChanges === 0 && totalCountChanged) {
    // Total count changed but no visible changes on current page
    const diff = totalCount - oldTotalCountForNotification;
    if (diff > 0) {
      summary += `${diff} row${
        Math.abs(diff) === 1 ? "" : "s"
      } added (on other pages). Total: ${totalCount.toLocaleString()} rows.`;
    } else {
      summary += `${Math.abs(diff)} row${
        Math.abs(diff) === 1 ? "" : "s"
      } removed (from other pages). Total: ${totalCount.toLocaleString()} rows.`;
    }
  } else {
    // Visible changes on current page
    summary +=
      (ins > 0 ? `${ins} row${ins === 1 ? "" : "s"} inserted. ` : "") +
      (upd > 0 ? `${upd} row${upd === 1 ? "" : "s"} updated. ` : "") +
      (del > 0 ? `${del} row${del === 1 ? "" : "s"} deleted. ` : "");

    if (totalCountChanged) {
      summary += `Total: ${totalCount.toLocaleString()} rows.`;
    }
  }

  // Replace noisy no-op notifications (common after WAL checkpoint triggers
  // multiple file watcher events) with a deduped explanatory message.
  if (typeof window.showNotification === "function") {
    if (visibleChanges === 0 && !totalCountChanged) {
      const dedupeWindowMs = 3000;
      const dedupeKey = `noopExternalDelta:${tableName}`;
      const now = Date.now();
      const store =
        /** @type {any} */ (window).__externalDeltaNotificationTimes ||
        /** @type {any} */ (window.__externalDeltaNotificationTimes = {});
      const lastAt =
        typeof store[dedupeKey] === "number" ? store[dedupeKey] : 0;

      if (now - lastAt > dedupeWindowMs) {
        store[dedupeKey] = now;
        window.showNotification(
          `Database files changed (likely WAL checkpoint/refresh), but no visible changes were detected in ${tableName} table.`,
          "info",
          5000,
        );
      }
    } else {
      window.showNotification(summary, "info", 6000);
    }
  }

  const wrapper = Array.from(document.querySelectorAll(".enhanced-table-wrapper"))
    .find(candidate => candidate.dataset.table === tableName);
  if (!wrapper) {
    if (window.debug) {
      window.debug.debug("[events.js] No wrapper found for table", tableName);
    }
    return;
  }

  // Virtualized tables can't be patched reliably by mutating the DOM because most rows aren't rendered.
  // Instead update the in-memory pageData and trigger a virtual refresh.
  /** @type {any} */ const vs = /** @type {any} */ (wrapper)
    .__virtualTableState;
  if (vs && vs.enabled === true && Array.isArray(vs.pageData)) {
    const pageStart =
      parseInt(wrapper.getAttribute("data-start-index") || "0", 10) ||
      (typeof vs.startIndex === "number" ? vs.startIndex : 0);
    const pageSize =
      parseInt(wrapper.getAttribute("data-page-size") || "100", 10) || 100;

    const toLocal = (globalRowIndex) => globalRowIndex - pageStart;

    // Get stash to keep rowIdentities in sync with pageData
    const tableId = wrapper.getAttribute("data-table-id") || wrapper.dataset.tableId || "";
    const stash = (typeof window.__tableDataStash !== "undefined" && window.__tableDataStash instanceof Map)
      ? window.__tableDataStash.get(tableId) || null
      : null;

    // Deletes are indices in the OLD page; apply from bottom to top.
    const deleteLocals = deletes
      .map((rowIndex) => toLocal(rowIndex))
      .filter(
        (local) =>
          Number.isFinite(local) && local >= 0 && local < vs.pageData.length,
      )
      .sort((a, b) => b - a);
    deleteLocals.forEach((local) => {
      vs.pageData.splice(local, 1);
      if (Array.isArray(stash?.rowIdentities)) {
        stash.rowIdentities.splice(local, 1);
      }
    });

    // Inserts are indices in the NEW page; apply from top to bottom.
    const insertLocals = inserts
      .map((ins) => ({
        local: toLocal(ins.rowIndex),
        rowData: ins.rowData,
      }))
      .filter(
        (x) =>
          Number.isFinite(x.local) &&
          x.local >= 0 &&
          x.local <= pageSize &&
          Array.isArray(x.rowData),
      )
      .sort((a, b) => a.local - b.local);
    insertLocals.forEach(({ local, rowData }) => {
      const clamped = Math.max(0, Math.min(vs.pageData.length, local));
      vs.pageData.splice(clamped, 0, rowData);
      if (Array.isArray(stash?.rowIdentities)) {
        stash.rowIdentities.splice(clamped, 0, null);
      }
    });

    // Updates are indices in the NEW page.
    updates.forEach(({ rowIndex, rowData }) => {
      const local = toLocal(rowIndex);
      if (!Number.isFinite(local) || local < 0 || local >= vs.pageData.length) {
        return;
      }
      if (!Array.isArray(rowData)) {
        return;
      }
      vs.pageData[local] = rowData;
    });

    // Keep wrapper metadata in sync (used by other UI updates).
    wrapper.setAttribute("data-start-index", String(pageStart));
    wrapper.setAttribute("data-page-rows", String(vs.pageData.length));
    if (typeof vs.startIndex === "number") {
      vs.startIndex = pageStart;
    }

    // Update the base "Showing …" label for the unfiltered state.
    const currentPage =
      parseInt(wrapper.getAttribute("data-current-page") || "1", 10) || 1;
    const startIndex = (currentPage - 1) * pageSize;
    const endIndex = startIndex + vs.pageData.length;
    const totalRowsText =
      totalCount !== null
        ? totalCount.toLocaleString()
        : wrapper.getAttribute("data-total-rows") || "…";
    const visibleRows = wrapper.querySelector(".visible-rows");
    if (visibleRows) {
      const nextText = `Showing ${
        startIndex + 1
      }-${endIndex} of ${totalRowsText} rows`;
      visibleRows.textContent = nextText;
      vs.originalVisibleLabelText = nextText;
    }

    if (typeof window.refreshVirtualTable === "function") {
      window.refreshVirtualTable(wrapper);
    }
    if ((inserts.length > 0 || deletes.length > 0) &&
        typeof clearSelection === "function") {
        clearSelection(wrapper);
    }
    // Reconcile selection: remove stale global indices for deleted rows
    if (Array.isArray(stash?.rowIdentities)) {
      const sel = typeof getSelectionStore === "function" ? getSelectionStore(wrapper) : null;
      if (sel && sel.size > 0) {
        const validIds = new Set();
        stash.rowIdentities.forEach((id) => {
          if (id) validIds.add(JSON.stringify(id));
        });
        for (const gIdx of sel) {
          const local = gIdx - pageStart;
          const id = stash.rowIdentities[local];
          if (!id || !validIds.has(JSON.stringify(id))) {
            sel.delete(gIdx);
          }
        }
        if (typeof updateSelectedUI === "function") updateSelectedUI(wrapper);
      }
    }
    return;
  }

  const tbody = wrapper.querySelector("tbody");
  if (!tbody) {
    if (window.debug) {
      window.debug.debug("[events.js] No tbody found for table", tableName);
    }
    return;
  }

  // Get stash for syncing rowIdentities with DOM row order
  const tableId = wrapper.getAttribute("data-table-id") || wrapper.dataset.tableId || "";
  const domStash = (typeof window.__tableDataStash !== "undefined" && window.__tableDataStash instanceof Map)
    ? window.__tableDataStash.get(tableId) || null
    : null;
  const startIndex = parseInt(wrapper.getAttribute("data-start-index") || "0", 10) || 0;

  //–– 1) APPLY UPDATES ––
  updates.forEach(({ rowIndex, rowData }) => {
    const row = tbody.querySelector(`tr[data-row-index="${rowIndex}"]`);
    if (!row) {
      if (window.debug) {
        window.debug.debug("[events.js] No row found for update", rowIndex);
      }
      return;
    }
    rowData.forEach((val, colIdx) => {
      const cell = row.querySelector(`td[data-column="${colIdx}"]`);
      if (cell) {
        const cc = cell.querySelector(".cell-content");
        if (cc) {
          setCellContentValue(cc, val);
        }
      }
    });
  });

  //–– 2) APPLY INSERTS –– (in reverse so indices stay valid)
  inserts
    .sort((a, b) => b.rowIndex - a.rowIndex)
    .forEach(({ rowIndex, rowData }) => {
      // bump all existing ≥ rowIndex
      Array.from(tbody.querySelectorAll("tr")).forEach((r) => {
        const idxAttr = r.getAttribute("data-row-index");
        if (idxAttr !== null && !isNaN(+idxAttr)) {
          const idx = +idxAttr;
          if (idx >= rowIndex) {
            r.setAttribute("data-row-index", String(idx + 1));
          }
        }
      });
      // Keep stash rowIdentities aligned with the bumped indices
      if (Array.isArray(domStash?.rowIdentities)) {
        const insLocal = rowIndex - startIndex;
        if (insLocal >= 0 && insLocal <= domStash.rowIdentities.length) {
          domStash.rowIdentities.splice(insLocal, 0, null);
        }
      }
      // Use renderTableRows to generate the new row HTML, but robustly patch FK cells after creation
      let columns = Array.from(wrapper.querySelectorAll("thead th[data-column-name]")).map((th) =>
        th.getAttribute("data-column-name"),
      );
      // Fallback: if any column name is missing, try to get from global schema (handle window typing)
      /** @type {any} */ const win =
        typeof window !== "undefined" ? window : {};
      if (columns.some((c) => !c)) {
        if (
          win.currentTableSchema &&
          win.currentTableSchema[tableName] &&
          Array.isArray(win.currentTableSchema[tableName])
        ) {
          columns = win.currentTableSchema[tableName].map((col) => col.name);
          if (!columns || columns.length === 0) {
            if (window.debug) {
              window.debug.debug(
                "[events.js] No columns found in global schema for table",
                tableName,
              );
            }
          }
        } else {
          if (window.debug) {
            window.debug.debug(
              "[events.js] Some column names missing in <th> for table",
              tableName,
              columns,
            );
          }
        }
      }
      // Final fallback: replace any null/undefined with placeholder
      columns = columns.map((c, i) => c || `col_${i}`);
      const rowHtml = win.renderTableRows
        ? win.renderTableRows([rowData], rowIndex, columns)
        : "";
      // Parse the HTML string into a DOM node
      const temp = document.createElement("tbody");
      temp.innerHTML = rowHtml.trim();
      const newRow = temp.firstElementChild;
      // --- PATCH: Add FK cell attributes if foreign key info is available ---
      // Robustly detect FK metadata from all available sources
      let fkMeta = {};
      // 1. Try currentTableSchema[tableName] (preferred)
      if (
        win.currentTableSchema &&
        win.currentTableSchema[tableName] &&
        Array.isArray(win.currentTableSchema[tableName])
      ) {
        win.currentTableSchema[tableName].forEach((col) => {
          if (col && col.name && col.fk) {
            fkMeta[col.name] = col.fk;
          }
        });
      }
      // 2. Try options.foreignKeys if available (from displayTableData)
      if (
        fkMeta &&
        Object.keys(fkMeta).length === 0 &&
        wrapper &&
        wrapper.dataset &&
        wrapper.dataset.foreignKeys
      ) {
        try {
          const parsed = JSON.parse(wrapper.dataset.foreignKeys);
          if (Array.isArray(parsed)) {
            parsed.forEach((fk) => {
              if (fk && fk.from && fk.to && fk.table) {
                fkMeta[fk.from] = {
                  referencedTable: fk.table,
                  referencedColumn: fk.to,
                };
              }
            });
          }
        } catch (e) {
          // ignore
        }
      }
      // 3. Try columns with _id suffix as a last resort (convention)
      if (Object.keys(fkMeta).length === 0) {
        columns.forEach((col) => {
          if (col && /(_id|Id|ID)$/.test(col)) {
            // Heuristic: treat as FK, but no referenced table/column
            fkMeta[col] = { referencedTable: "", referencedColumn: "id" };
          }
        });
      }
      // Patch each cell in the new row (skip checkbox cell, use data-column attribute)
      if (newRow) {
        newRow.querySelectorAll("td[data-column]").forEach((cell) => {
          const colIdx = parseInt(cell.getAttribute("data-column") || "", 10);
          if (!Number.isFinite(colIdx) || colIdx < 0) return;
          const colName = columns[colIdx];
          // Always set data-column-name for robust context menu detection
          if (colName) {
            cell.setAttribute("data-column-name", colName);
          }
          if (fkMeta[colName]) {
            cell.classList.add("fk-cell");
            // Always set both attributes, even if empty string (for debug)
            const fkTable = fkMeta[colName].referencedTable || "";
            const fkColumn = fkMeta[colName].referencedColumn || "";
            cell.setAttribute("data-fk-table", fkTable);
            cell.setAttribute("data-fk-column", fkColumn);
          }
          // --- PATCH: Attach context menu event to every cell ---
          if (typeof window.showContextMenu === "function") {
            cell.addEventListener("contextmenu", function (e) {
              e.preventDefault();
              // Ensure MouseEvent is passed (cast for linting)
              window.showContextMenu(/** @type {MouseEvent} */ (e), cell);
            });
          }
        });
      }
      if (newRow) {
        // insert at correct spot
        const ref = tbody.querySelector(`tr[data-row-index="${rowIndex + 1}"]`);
        if (ref) {
          tbody.insertBefore(newRow, ref);
        } else {
          tbody.appendChild(newRow);
        }
      } else {
        if (window.debug) {
          window.debug.debug(
            "[events.js] Failed to create new row for insert",
            rowIndex,
            rowData,
          );
        }
      }
    });

  // After all inserts, re-initialize table events for the wrapper
  if (typeof initializeTableEvents === "function") {
    initializeTableEvents(wrapper);
  }

  //–– 3) APPLY DELETES –– (also in reverse)
  deletes
    .sort((a, b) => b - a)
    .forEach((rowIndex) => {
      const row = tbody.querySelector(`tr[data-row-index="${rowIndex}"]`);
      if (!row) {
        if (window.debug) {
          window.debug.debug("[events.js] No row found for delete", rowIndex);
        }
        return;
      }
      row.remove();
      // Keep stash rowIdentities aligned with the removed row
      if (Array.isArray(domStash?.rowIdentities)) {
        const delLocal = rowIndex - startIndex;
        if (delLocal >= 0 && delLocal < domStash.rowIdentities.length) {
          domStash.rowIdentities.splice(delLocal, 1);
        }
      }

      // decrement all > rowIndex
      Array.from(tbody.querySelectorAll("tr")).forEach((r) => {
        const idxAttr = r.getAttribute("data-row-index");
        if (idxAttr !== null && !isNaN(+idxAttr)) {
          const idx = +idxAttr;
          if (idx > rowIndex) {
            r.setAttribute("data-row-index", String(idx - 1));
          }
        }
      });
    });

  // After all new rows are inserted via delta, re-initialize table events for the wrapper
  // Diagnostic: log new rows and wrapper state before and after initialization
  const newRows = wrapper.querySelectorAll(
    "tr[data-rowid]:not([data-initialized])",
  );
  if (window.debug) {
    window.debug.debug("[Delta Debug] New rows before init:", newRows);
    window.debug.debug("[Delta Debug] Wrapper before init:", wrapper);
    window.debug.debug(
      "[Delta Debug] Guard before table event init:",
      window["_eventListenersInitialized"],
      "Stack:",
      new Error().stack,
    );
  }
  // Only initialize table events, never global events here
  initializeTableEvents(wrapper);
  // After initialization, mark new rows and log again
  newRows.forEach((row) => row.setAttribute("data-initialized", "true"));
  if (window.debug) {
    window.debug.debug("[Delta Debug] New rows after init:", newRows);
    window.debug.debug("[Delta Debug] Wrapper after init:", wrapper);
    window.debug.debug(
      "[Delta Debug] Guard after table event init:",
      window["_eventListenersInitialized"],
      "Stack:",
      new Error().stack,
    );
  }
  clearSelection(wrapper);
}

// Remove all export statements for browser compatibility
// Functions that need to be global can be attached to window if needed

// Example:
// window.initializeEventListeners = initializeEventListeners;

// Make functions available globally for cross-module access
if (typeof window !== "undefined") {
  /** @type {any} */ (window).displayTablesList = displayTablesList;
  /** @type {any} */ (window).displayQueryResults = displayQueryResults;
  /** @type {any} */ (window).displayTableSchema = displayTableSchema;
  /** @type {any} */ (window).displayTableData = displayTableData;
  /** @type {any} */ (window).initializeTableEvents = initializeTableEvents;
  /** @type {any} */ (window).startCellEditing = startCellEditing;
  /** @type {any} */ (window).saveCellEdit = saveCellEdit;
  /** @type {any} */ (window).cancelCellEdit = cancelCellEdit;
  /** @type {any} */ (window).handleCellUpdateSuccess = handleCellUpdateSuccess;
  /** @type {any} */ (window).handleCellUpdateError = handleCellUpdateError;
  /** @type {any} */ (window).getCurrentTableName = getCurrentTableName;
  /** @type {any} */ (window).showConnectionSection = showConnectionSection;
  /** @type {any} */ (window).hideConnectionSection = hideConnectionSection;
  /** @type {any} */ (window).tryInitialConnection = tryInitialConnection;
  /** @type {any} */ (window).handleExecuteQuery = handleExecuteQuery;
  /** @type {any} */ (window).handleExtensionMessage = handleExtensionMessage;

  // After another window or part of VS Code had the focus, VS Code gives it back to the page, but not
  // to the cell that had it. What the user typed on would be lost.
  window.addEventListener("focus", () => {
    document.querySelector(".data-cell.editing[data-save-due] .cell-input")?.focus();
  });
}
