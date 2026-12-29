// @ts-check

/**
 * Table creation and management functionality with pagination
 */

// Pagination settings
const PAGINATION_CONFIG = {
  defaultPageSize: 100,
  maxTablePageSize: 100000,
  pageSizeOptions: [50, 100, 200, 500, 1000, 10000, 100000],
  maxVisiblePages: 5,
};

function positivePageInteger(value) {
  if (typeof value === "string" && !value.trim()) return null;
  if (typeof value !== "number" && typeof value !== "string") return null;
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? number : null;
}

function normalizeTablePageLimit(value) {
  return value === 0 ? 0 : positivePageInteger(value) || 100000;
}

function effectiveTablePageSize(value, maximum = PAGINATION_CONFIG.maxTablePageSize) {
  const size = positivePageInteger(value) || positivePageInteger(PAGINATION_CONFIG.defaultPageSize) || 100;
  const limit = normalizeTablePageLimit(maximum);
  return limit === 0 ? size : Math.min(size, limit);
}

function createPageSizeOptions(pageSize, maximum = PAGINATION_CONFIG.maxTablePageSize) {
  const limit = normalizeTablePageLimit(maximum);
  const presets = PAGINATION_CONFIG.pageSizeOptions.filter(size => limit === 0 || size <= limit);
  return presets.map(size => `<option value="${size}"${size === pageSize ? " selected" : ""}>${size}</option>`).join("") +
    (presets.includes(pageSize) ? "" : `<option value="${pageSize}" selected>Custom (${pageSize})</option>`) +
    '<option value="custom">Custom…</option>';
}

let pendingPageSizeFocus = null;

function restorePageSizeFocus(wrapper) {
  const pending = pendingPageSizeFocus;
  if (!pending || pending.tableName !== wrapper.dataset.table) return;
  pendingPageSizeFocus = null;
  const status = wrapper.querySelector(".page-size-status");
  if (status && pending.notice) status.textContent = pending.notice;
  const focused = document.activeElement;
  if (focused === pending.source || focused === document.body) {
    wrapper.querySelector(".page-size-select")?.focus();
  }
}

/** Keep the custom action separate from the active size so it can be reopened. */
function showCustomPageSizeInput(wrapper, select) {
  if (!wrapper || !select || wrapper.querySelector(".page-size-custom-input")) return;
  if (tableNavigationBlockedByEdit(wrapper, shown => showCustomPageSizeInput(shown, shown.querySelector(".page-size-select")))) return;
  const currentSize = positivePageInteger(wrapper.dataset.pageSize) || 100;
  const maximum = normalizeTablePageLimit(Number(wrapper.dataset.maxTablePageSize));
  select.value = String(currentSize);
  const input = document.createElement("input");
  input.type = "text";
  input.inputMode = "numeric";
  input.className = "page-size-custom-input";
  input.style.width = `${select.getBoundingClientRect().width}px`;
  select.hidden = true;
  input.value = String(currentSize);
  input.setAttribute("aria-label", "Rows per page");
  const help = document.createElement("span");
  help.id = `${select.id}-help`;
  help.className = "page-size-help";
  help.setAttribute("role", "status");
  const instructions = `Enter a positive whole number. Enter to apply; Escape to cancel.${maximum ? ` Maximum ${maximum.toLocaleString()} rows per page.` : ""}`;
  help.textContent = instructions;
  input.setAttribute("aria-describedby", help.id);
  select.after(input, help);
  let finished = false;
  const close = (focusSelect) => {
    if (finished) return false;
    finished = true;
    input.remove();
    help.remove();
    select.hidden = false;
    select.value = String(currentSize);
    if (focusSelect) select.focus();
    if (typeof refreshTableAfterEdit === "function") refreshTableAfterEdit(wrapper);
    return true;
  };
  input.addEventListener("input", () => {
    input.removeAttribute("aria-invalid");
    help.textContent = instructions;
  });
  input.addEventListener("keydown", event => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close(true);
    } else if (event.key === "Enter") {
      event.preventDefault();
      const requested = positivePageInteger(input.value);
      if (requested === null) {
        input.setAttribute("aria-invalid", "true");
        help.textContent = "Enter a positive whole number within the safe integer range.";
        return;
      }
      if (!close(true)) return;
      handlePageSizeChange(wrapper, requested, { restoreFocus: true });
    }
  });
  input.addEventListener("blur", () => close(false));
  input.focus();
  input.select();
}

// Rendering limits to keep the UI responsive on wide/large-text tables.
// Set to Infinity to avoid truncating visible values by default.
const CELL_RENDER_LIMIT = Number.POSITIVE_INFINITY; // visible characters
const CELL_ORIGINAL_LIMIT = Number.POSITIVE_INFINITY; // stored in DOM attributes (for editing)

// BLOB rendering: keep thumbnails small to avoid UI jank.
const BLOB_THUMB_MAX_BYTES = 64 * 1024; // 64KB

// Simple row virtualization (keeps DOM small for large pages).
const VIRTUALIZATION_CONFIG = {
  // Auto-enable when the current page is large enough to cause noticeable jank.
  // Keep this conservative; 100-row pages should be fine without virtualization.
  minRows: 300,
  minCells: 12000, // rows * columns
  overscan: 8, // rows above/below viewport
};

const DEFAULT_COLUMN_WIDTH = 220;
const CELL_LINE_HEIGHT = 18;
const CELL_VERTICAL_PADDING = 24;
const DEFAULT_VISIBLE_LINES = 3;
const MULTILINE_VISIBLE_LINES = 6;
const DEFAULT_ROW_HEIGHT =
  CELL_VERTICAL_PADDING + CELL_LINE_HEIGHT * DEFAULT_VISIBLE_LINES;
const MULTILINE_ROW_HEIGHT =
  CELL_VERTICAL_PADDING + CELL_LINE_HEIGHT * MULTILINE_VISIBLE_LINES;

function escapeHtmlFast(value) {
  return String(value).replace(/[&<>"'\r]/g, (ch) => {
    switch (ch) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case '"':
        return "&quot;";
      case "'":
        return "&#39;";
      case "\r":
        return "&#13;"; // HTML reads a plain carriage return as a line feed.
      default:
        return ch;
    }
  });
}

function getVirtualizationStash() {
  /** @type {any} */ const win = typeof window !== "undefined" ? window : {};
  if (!win.__virtualTableStash) {
    win.__virtualTableStash = new Map();
  }
  return /** @type {Map<string, any>} */ (win.__virtualTableStash);
}

function getTableDataStash() {
  /** @type {any} */ const win = typeof window !== "undefined" ? window : {};
  if (!win.__tableDataStash) {
    win.__tableDataStash = new Map();
  }
  return /** @type {Map<string, any>} */ (win.__tableDataStash);
}

function stashTableData(tableId, payload) {
  try {
    const stash = getTableDataStash();
    stash.set(tableId, payload);
    // Prevent unbounded growth since table IDs are time-based. An open cell can't be saved without the data of its table.
    const maxEntries = 25;
    const needed = [...document.querySelectorAll(".enhanced-table-wrapper"), ...tablesLeftWithOpenCell.values()]
      .map(table => table.dataset.tableId);
    for (const id of stash.keys()) {
      if (stash.size <= maxEntries) break;
      if (id !== tableId && !needed.includes(id)) stash.delete(id);
    }
  } catch (_) {
    // best-effort only
  }
}

function normalizeBlobValue(value) {
  if (!value) {
    return null;
  }
  if (value instanceof Uint8Array) {
    return value;
  }
  if (value instanceof ArrayBuffer) {
    return new Uint8Array(value);
  }
  if (
    Array.isArray(value) &&
    value.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)
  ) {
    return Uint8Array.from(value);
  }
  // Node Buffer serialized form (rare, but can happen depending on transport)
  if (
    typeof value === "object" &&
    value &&
    value.type === "Buffer" &&
    Array.isArray(value.data)
  ) {
    return Uint8Array.from(value.data);
  }
  return null;
}

function detectImageMime(bytes) {
  if (!bytes || bytes.length < 4) {
    return "";
  }
  // PNG
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "image/png";
  }
  // JPEG
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  // GIF
  if (
    bytes.length >= 6 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return "image/gif";
  }
  // WebP: RIFF....WEBP
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp";
  }
  // BMP
  if (bytes[0] === 0x42 && bytes[1] === 0x4d) {
    return "image/bmp";
  }
  // SVG (best-effort; treat as UTF-8 text)
  try {
    const head = new TextDecoder("utf-8", { fatal: false }).decode(
      bytes.subarray(0, Math.min(bytes.length, 256))
    );
    if (head.trim().startsWith("<svg")) {
      return "image/svg+xml";
    }
  } catch (_) {
    // ignore
  }
  return "";
}

function formatBytes(bytes) {
  const b = typeof bytes === "number" && bytes >= 0 ? bytes : 0;
  if (b < 1024) {
    return `${b} B`;
  }
  const kb = b / 1024;
  if (kb < 1024) {
    return `${Math.round(kb * 10) / 10} KB`;
  }
  const mb = kb / 1024;
  if (mb < 1024) {
    return `${Math.round(mb * 10) / 10} MB`;
  }
  const gb = mb / 1024;
  return `${Math.round(gb * 10) / 10} GB`;
}

function uint8ToBase64(bytes) {
  let binary = "";
  const chunkSize = 8192;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode.apply(null, /** @type {any} */ (chunk));
  }
  return btoa(binary);
}

function normalizeEnhancedTableWrapper(el) {
  if (!el || !(el instanceof Element)) {
    return null;
  }
  if (el.classList.contains("enhanced-table-wrapper")) {
    return el;
  }
  const inner = el.querySelector(".enhanced-table-wrapper");
  if (inner) {
    return inner;
  }
  const parent = el.closest(".enhanced-table-wrapper");
  return parent || null;
}

function updateTableWidthFromCols(table) {
  if (!table) {
    return;
  }
  const headers = table.querySelectorAll("thead th[data-column]");
  if (!headers.length) {
    return;
  }
  let total = table.querySelector("col.checkbox-col") ? 32 : 0;
  headers.forEach((th) => {
    const colIndex = th.getAttribute("data-column");
    let width = 0;
    if (colIndex) {
      const col = table.querySelector(
        `colgroup col[data-column="${colIndex}"]`
      );
      if (col && col instanceof HTMLElement) {
        const styleWidth = parseFloat(col.style.width || "");
        if (Number.isFinite(styleWidth) && styleWidth > 0) {
          width = styleWidth;
        }
      }
    }
    if (!width) {
      const rect = th.getBoundingClientRect();
      width = rect && rect.width ? rect.width : 0;
    }
    total += width;
  });

  if (total > 0) {
    table.style.width = `${Math.ceil(total)}px`;
  }
}

function updateRowMultilineForRow(row, height) {
  if (!row || !(row instanceof HTMLElement)) {
    return;
  }
  const nextHeight =
    typeof height === "number" && Number.isFinite(height)
      ? height
      : row.offsetHeight;
  const contentHeight = Math.max(0, nextHeight - CELL_VERTICAL_PADDING);
  const lines = Math.max(1, Math.round(contentHeight / CELL_LINE_HEIGHT));
  row.classList.toggle("row-multiline", lines > DEFAULT_VISIBLE_LINES);
  row.style.setProperty("--cell-visible-lines", String(lines));
  row.style.setProperty("--cell-line-height", `${CELL_LINE_HEIGHT}px`);
}

function updateRowMultilineForTable(table) {
  if (!table) {
    return;
  }
  table.querySelectorAll("tr.resizable-row").forEach((row) => {
    updateRowMultilineForRow(row);
  });
}

function shouldVirtualizeTable(pageRowCount, columnCount, options) {
  if (
    !Array.isArray(options?.virtualizeAllowList) &&
    options?.virtualizeAllowList
  ) {
    // ignore invalid allow list
  }
  if (options && (options.isSchemaTable || options.virtualize === false)) {
    return false;
  }
  if (options && options.virtualize === true) {
    return true;
  }
  const cells = Math.max(0, (pageRowCount || 0) * (columnCount || 0));
  return (
    (pageRowCount || 0) >= VIRTUALIZATION_CONFIG.minRows ||
    cells >= VIRTUALIZATION_CONFIG.minCells
  );
}

/**
 * Create enhanced data table HTML with pagination
 * @param {Array} data - Table data rows
 * @param {Array} columns - Column names
 * @param {string} tableName - Table name
 * @param {Object} options - Pagination options
 * @returns {string} HTML string for the table
 */
function createDataTable(data, columns, tableName = "", options = {}) {
  const {
    page = 1,
    pageSize: requestedPageSize = PAGINATION_CONFIG.defaultPageSize,
    totalRows = undefined,
    foreignKeys = [], // Add foreign keys to options
    isQueryResult = false, // Whether this is a query result
    isSchemaTable = false, // The Schema view's own table. It has no name, because a user's table can have any.
    query = null, // Original SQL query for result tabs
    allowEditing = null, // Override editing permission
    allowDeletion = undefined, // Separate from cell editing for virtual tables
    rowIdentities = [], // Stable database identities aligned with source rows
    editError = "", // Explanation shown when safe editing is unavailable
    deleteError = "", // Explanation shown when cell editing is available but deletion is not
  } = options;

  // Create foreign key lookup map
  const foreignKeyMap = new Map();
  if (Array.isArray(foreignKeys) && foreignKeys.length > 0) {
    foreignKeys.forEach((fk) => {
      if (fk && fk.column && fk.referencedTable && fk.referencedColumn) {
        foreignKeyMap.set(fk.column, fk);
      }
    });
  } else if (Array.isArray(options.columns)) {
    // Fallback: detect FKs from columns metadata
    options.columns.forEach((col) => {
      if (col && col.isForeignKey && col.refTable && col.refColumn) {
        foreignKeyMap.set(col.name, {
          column: col.name,
          referencedTable: col.refTable,
          referencedColumn: col.refColumn,
        });
      }
    });
  }

  const tableId = generateTableId
    ? generateTableId(tableName)
    : `table-${tableName || "query"}-${Date.now()}`;

  const resultMetadata = isQueryResult && window._resultCache instanceof Map
    ? window._resultCache.get(tableName) : null;
  const savedResultView = resultMetadata && typeof window.getTabViewState === "function"
    ? window.getTabViewState(tableName) : null;
  // Schema metadata has no paging controls and must always remain complete.
  const maximum = isSchemaTable ? 0 : normalizeTablePageLimit(options.maxTablePageSize ?? PAGINATION_CONFIG.maxTablePageSize);
  const pageSize = isSchemaTable ? Math.max(1, data.length) : effectiveTablePageSize(savedResultView?.pageSize ?? requestedPageSize, maximum);
  const requestedPage = positivePageInteger(savedResultView?.page ?? options.currentPage ?? page) || 1;
  let currentPage = isSchemaTable ? 1 : Math.min(requestedPage, Number.MAX_SAFE_INTEGER, Math.floor(Number.MAX_SAFE_INTEGER / pageSize) + 1);
  const backendPaginated = !isSchemaTable && !isQueryResult && (
    options.backendPaginated === true ||
    options.totalRowsKnown === false ||
    (options.backendPaginated !== false && options.totalRows !== undefined));
  if (!backendPaginated) currentPage = Math.min(currentPage, Math.max(1, Math.ceil(data.length / pageSize)));
  const truncated = isQueryResult && (options.truncated ?? resultMetadata?.truncated) === true;
  const queryMaxRows = positivePageInteger(options.maxRows ?? resultMetadata?.maxRows);

  // Schema tables are small + local; we don't need async counting UI for them.
  const totalRowsKnown =
    isSchemaTable || (typeof totalRows === "number" && totalRows >= 0);
  const effectiveTotalRows = totalRowsKnown
    ? isSchemaTable
      ? Array.isArray(data)
        ? data.length
        : 0
      : /** @type {number} */ (totalRows)
    : 0;
  const totalPages = totalRowsKnown
    ? Math.ceil(effectiveTotalRows / pageSize)
    : 1;
  const showSchemaStats = !isSchemaTable;

  // Determine if editing should be allowed
  const isEditable =
    allowEditing !== null ? allowEditing : !isSchemaTable && !isQueryResult; // Query results default to read-only for data integrity
  const isDeletable = isEditable && (allowDeletion === undefined || allowDeletion === true);

  // When data is backend-paginated, `data` already contains the current page.
  // When not, we paginate locally.
  let pageData = data;
  let startIndex = 0;
  let endIndex = data.length;

  if (backendPaginated) {
    // Backend pagination - data is already for the current page
    startIndex = (currentPage - 1) * pageSize;
    endIndex = startIndex + data.length;
    pageData = data;
  } else {
    // Local pagination - need to slice the data
    startIndex = (currentPage - 1) * pageSize;
    const localTotalRows = Array.isArray(data) ? data.length : 0;
    endIndex = Math.min(startIndex + pageSize, localTotalRows);
    pageData = data.slice(startIndex, endIndex);
  }

  const recordsLabel = totalRowsKnown
    ? effectiveTotalRows.toLocaleString()
    : "…";
  const visibleRowsLabel = pageData.length === 0
    ? totalRowsKnown ? `Showing 0 of ${effectiveTotalRows.toLocaleString()} rows` : "No rows on this page (counting…)"
    : totalRowsKnown
    ? `Showing ${
        startIndex + 1
      }-${endIndex} of ${effectiveTotalRows.toLocaleString()} rows`
    : `Showing ${startIndex + 1}-${endIndex} (counting…)`;

  const virtualize = shouldVirtualizeTable(
    Array.isArray(pageData) ? pageData.length : 0,
    Array.isArray(columns) ? columns.length : 0,
    options
  );

  const pageRowIdentities = backendPaginated
    ? rowIdentities
    : rowIdentities.slice(startIndex, endIndex);
  // SQLite INTEGER values outside the safe JS range are displayed as strings.
  // Keep their storage type separate from identical-looking TEXT values.
  const sourceLargeIntegerColumns = options.largeIntegerColumns ?? resultMetadata?.largeIntegerColumns ?? {};
  const pageLargeIntegerColumns = backendPaginated ? sourceLargeIntegerColumns : {};
  if (!backendPaginated) {
    for (const [rowIndex, columnIndices] of Object.entries(sourceLargeIntegerColumns)) {
      const localIndex = Number(rowIndex) - startIndex;
      if (localIndex >= 0 && localIndex < pageData.length) {
        pageLargeIntegerColumns[localIndex] = columnIndices;
      }
    }
  }
  const tableOptions = { ...options, maxTablePageSize: maximum, largeIntegerColumns: sourceLargeIntegerColumns };

  // Keep the current page rows in-memory for context menu actions (e.g., BLOB viewing/copy).
  stashTableData(tableId, {
    pageData,
    columns,
    startIndex,
    tableName,
    rowIdentities: pageRowIdentities,
    largeIntegerColumns: pageLargeIntegerColumns,
    // Local result pagination must retain the full query snapshot.
    localData: backendPaginated ? null : data,
    options: tableOptions,
  });

  if (virtualize) {
    // Stash the current page rows in-memory so the virtualizer can hydrate after insertion.
    // This avoids serializing row data into the DOM or VS Code persisted state.
    try {
      const stash = getVirtualizationStash();
      stash.set(tableId, {
        pageData,
        columns,
        startIndex,
        isSchemaTable,
        isEditable,
        foreignKeyMap,
        options: tableOptions,
        tableName,
        rowIdentities: pageRowIdentities,
      });
    } catch (_) {
      // ignore stashing errors (best-effort)
    }
  }

  return `
    <div class="enhanced-table-wrapper" data-table="${escapeHtmlFast(tableName)}" data-table-id="${escapeHtmlFast(tableId)}" data-total-rows="${effectiveTotalRows}" data-page-size="${pageSize}" data-max-table-page-size="${maximum}" data-current-page="${currentPage}" data-start-index="${startIndex}" data-page-rows="${
    Array.isArray(pageData) ? pageData.length : 0
  }" data-backend-paginated="${
    backendPaginated ? "true" : "false"
  }" data-virtualized="${
    virtualize ? "true" : "false"
  }" data-total-rows-known="${totalRowsKnown ? "true" : "false"}" data-editable="${isEditable}" data-deletable="${isDeletable}">
      <div class="table-controls">
        <div class="table-search">
          <input type="text" class="search-input" placeholder="Search table page..." />
          <button class="search-clear" title="Clear search">×</button>
        </div>
        ${
          showSchemaStats
            ? `<div class="table-shared-slot">
          <div class="table-pagination-info">
            <span class="records-info">
              <span class="stat-item">
                <span class="stat-value">${recordsLabel}</span>
                <span class="stat-label">Records</span>
              </span>
              <span class="stat-separator">•</span>
              <span class="stat-item">
                <span class="stat-value">${columns.length}</span>
                <span class="stat-label">Columns</span>
              </span>
            </span>
          </div>
          <div class="table-selection-actions">
            <button class="table-action-btn table-action-btn-selection" title="Export selected rows" data-action="export-selected">📤 Export Selected</button>
            ${isDeletable ? '<button class="table-action-btn table-action-btn-selection table-action-btn-danger" title="Delete selected rows" data-action="delete-selected">🗑️ Delete Selected</button>' : ""}
          </div>
        </div>`
            : ""
        }
        <div class="table-actions">
          ${
            isQueryResult
              ? `<span class="table-readonly-indicator" title="Query results are read-only">🧮 Query Result</span>`
              : !isEditable
              ? `<span class="table-readonly-indicator" title="${escapeHtmlFast(
                  editError || "Table is read-only"
                )}">🔒 Read-only</span>`
              : !isDeletable
              ? `<span class="table-readonly-indicator" title="${escapeHtmlFast(
                  deleteError || "Row deletion is unavailable for this table."
                )}">✏️ Cell edits only</span>`
              : ``
          }
          ${
            showSchemaStats
              ? `<div class="page-size-selector">
            <label for="page-size-${escapeHtmlFast(tableId)}">Show:</label>
            <select id="page-size-${escapeHtmlFast(tableId)}" class="page-size-select">
              ${createPageSizeOptions(pageSize, maximum)}
            </select>
            <span class="page-size-status" role="status" aria-live="polite"></span>
          </div>
          <button class="table-action-btn" title="Export visible data" data-action="export">💾 Export</button>`
              : ""
          }
        </div>
      </div>
      ${truncated ? `<div class="query-limit-notice" role="status">Showing the first ${queryMaxRows ? queryMaxRows.toLocaleString() : data.length.toLocaleString()} query rows. More rows were available. Adjust Query Max Rows in settings or refine the query to see other rows.</div>` : ""}
      <div class="table-scroll-container">
        <table class="data-table resizable-table" id="${escapeHtmlFast(tableId)}" role="table" aria-label="Database table data" style="width: ${Math.max(
    0,
    32 + DEFAULT_COLUMN_WIDTH * columns.length
  )}px;">
          <colgroup>
            <col class="checkbox-col" />
            ${columns
              .map(
                (col, index) =>
                  `<col data-column="${index}" data-column-name="${escapeHtmlFast(
                    col
                  )}" style="width: ${DEFAULT_COLUMN_WIDTH}px; max-width: ${DEFAULT_COLUMN_WIDTH}px;" />`
              )
              .join("")}
          </colgroup>
          <thead>
            <tr role="row">
              <th class="checkbox-th" role="columnheader">
                <input type="checkbox" class="select-all-checkbox" title="Select all filtered rows on this page" aria-label="Select all filtered rows on this page" />
              </th>
              ${columns
                .map((col, index) => {
                  let fkInfo = foreignKeyMap.get(col);
                  let isForeignKey = !!fkInfo;
                  let fkClass = isForeignKey ? " fk-column" : "";
                  // Fallback: try to extract FK info from column metadata if not present
                  if (!isForeignKey && options.columns) {
                    const colMeta = options.columns.find((c) => c.name === col);
                    if (
                      colMeta &&
                      colMeta.isForeignKey &&
                      colMeta.refTable &&
                      colMeta.refColumn
                    ) {
                      isForeignKey = true;
                      fkClass = " fk-column";
                    }
                  }
                  return `
                <th class="sortable-header resizable-header${fkClass}" 
                    data-column="${index}" 
                    data-sort="none" 
                    role="columnheader" 
                    tabindex="0"
                    aria-sort="none"
                    aria-label="Column ${escapeHtmlFast(col)}, sortable${
                    isForeignKey ? ", foreign key" : ""
                  }"
                  data-column-name="${escapeHtmlFast(col)}">
                  <div class="column-header">
                    <span class="column-name">${escapeHtmlFast(col)}</span>
                    ${
                      isForeignKey ? `<span class="fk-indicator">🔗</span>` : ""
                    }
                    <button class="pin-btn" 
                            title="Pin column ${escapeHtmlFast(col)}"
                            data-action="pin" 
                            data-column="${index}"
                            aria-label="Pin column ${escapeHtmlFast(col)}"
                            aria-pressed="false">📌</button>
                  </div>
                  <span class="sort-indicator" aria-hidden="true">⇅</span>
                  <div class="resize-handle column-resize-handle" 
                       data-column="${index}" 
                       role="separator" 
                       aria-label="Resize column ${escapeHtmlFast(col)}"
                       aria-orientation="vertical"></div>
                </th>
              `;
                })
                .join("")}
            </tr>
          </thead>
          <tbody role="rowgroup" class="table-body">
            ${
              virtualize
                ? `<tr class="virtual-loading" role="row"><td class="virtual-loading-cell" role="cell" colspan="${columns.length + 1}">Rendering…</td></tr>`
                : pageData.length === 0
                ? `<tr class="table-empty" role="row"><td colspan="${columns.length + 1}"><div class="table-empty-message">No rows on this page</div></td></tr>`
                : renderTableRows(
                    pageData,
                    startIndex,
                    columns,
                    isSchemaTable,
                    isEditable,
                    foreignKeyMap,
                    options
                  )
            }
          </tbody>
        </table>
      </div>
      ${
        showSchemaStats
          ? `<div class="table-footer">
        <div class="table-info">
          <span class="visible-rows">${visibleRowsLabel}</span>
          <span class="selected-info"></span>
        </div>
        <div class="table-pagination">
          ${
            totalRowsKnown
              ? createPaginationControls(currentPage, totalPages, tableId)
              : pageData.length === 0 ? createPaginationControls(currentPage, null, tableId) : ""
          }
        </div>
      </div>`
          : ""
      }
    </div>
  `;
}

/**
 * Render table rows with proper indexing
 * @param {Array} data - Row data to render
 * @param {number} startIndex - Starting row index for global numbering
 * @param {Array} columns - Column names for data attributes
 * @param {boolean} isSchemaTable - Whether this is a schema table
 * @param {boolean} isEditable - Whether cells should be editable
 * @returns {string} HTML string for table rows
 */
function renderTableRows(
  data,
  startIndex = 0,
  columns = [],
  isSchemaTable = false,
  isEditable = true,
  foreignKeyMap = new Map(),
  options = {}
) {
  if (!Array.isArray(data) || data.length === 0) {
    return "";
  }

  return data
    .map((row, localIndex) => {
      const globalIndex = startIndex + localIndex;
      return renderTableRowHtml(
        row,
        globalIndex,
        localIndex,
        columns,
        isSchemaTable,
        isEditable,
        foreignKeyMap,
        options
      );
    })
    .join("");
}

function renderTableRowHtml(
  row,
  globalIndex,
  localIndex,
  columns,
  isSchemaTable,
  isEditable,
  foreignKeyMap,
  options
) {
  return `
        <tr data-row-index="${globalIndex}" data-local-index="${localIndex}" class="resizable-row" role="row">
          <td class="checkbox-cell" data-column="-1" role="cell">
            <input type="checkbox" class="row-select-checkbox" data-global-index="${globalIndex}" aria-label="Select row ${globalIndex + 1}" />
          </td>
          ${
            Array.isArray(row)
              ? row
                  .map((cell, cellIndex) =>
                    renderTableCellHtml(
                      cell,
                      cellIndex,
                      globalIndex,
                      columns,
                      isSchemaTable,
                      isEditable,
                      foreignKeyMap,
                      options
                    )
                  )
                  .join("")
              : ""
          }
        </tr>
      `;
}

function renderTableCellHtml(
  cell,
  cellIndex,
  globalIndex,
  columns,
  isSchemaTable,
  isEditable,
  foreignKeyMap,
  options
) {
  const columnName = columns[cellIndex];
  let isForeignKey = foreignKeyMap.has(columnName);
  let fkClass = isForeignKey ? " fk-cell" : "";
  let fkInfo = foreignKeyMap.get(columnName);
  let fkTable = null;
  let fkColumn = null;
  const blobBytes = normalizeBlobValue(cell);
  const isBlob = !!blobBytes;

  // Fallback: try to extract FK info from column metadata if not present
  if (!isForeignKey && Array.isArray(columns) && options && options.columns) {
    const colMeta = options.columns.find((c) => c.name === columnName);
    if (
      colMeta &&
      colMeta.isForeignKey &&
      colMeta.refTable &&
      colMeta.refColumn
    ) {
      isForeignKey = true;
      fkClass = " fk-cell";
      fkTable = colMeta.refTable;
      fkColumn = colMeta.refColumn;
    }
  }
  if (
    isForeignKey &&
    !fkTable &&
    fkInfo &&
    fkInfo.referencedTable &&
    fkInfo.referencedColumn
  ) {
    fkTable = fkInfo.referencedTable;
    fkColumn = fkInfo.referencedColumn;
  }

  const cellEditable = isEditable && !isBlob;
  const ariaValue =
    isBlob && blobBytes
      ? `BLOB (${formatBytes(blobBytes.length)})`
      : cell !== null
      ? String(cell).substring(0, 50)
      : "null";

  return `
            <td data-column="${cellIndex}" 
                class="data-cell${fkClass}" 
                role="gridcell"
                tabindex="0"
                ${cellEditable ? `data-editable="true"` : ""}
                ${cellEditable ? `data-row-index="${globalIndex}"` : ""}
                data-column-name="${
                  escapeHtmlFast(columns ? columns[cellIndex] : `col_${cellIndex}`)
                }"
                ${
                  isForeignKey && fkTable && fkColumn
                    ? `data-fk-table="${escapeHtmlFast(fkTable)}" data-fk-column="${escapeHtmlFast(fkColumn)}"`
                    : ""
                }
                aria-label="Row ${globalIndex + 1}, Column ${
    cellIndex + 1
  }: ${escapeHtmlFast(ariaValue)}${isForeignKey ? " (Foreign Key)" : ""}">
              ${renderCellContentHtml(cell)}
              ${
                // Safari gives a pressed button the focus only if it has a tabindex. Otherwise the
                // focus goes from the text to the cell around the button, and the text is saved.
                cellEditable
                  ? `<div class="cell-editing-controls" style="display: none;">
                <input type="text" class="cell-input" aria-label="Cell value (escaped text)" title="Use \\n, \\r, \\t or \\u0000 for control characters; \\\\ for a literal backslash" />
                <button class="cell-save-btn" tabindex="0" title="Save changes">✓</button>
                <button class="cell-cancel-btn" tabindex="0" title="Cancel changes">✗</button>
              </div>`
                  : ""
              }
            </td>
          `;
}

/** What a cell shows: its text with escaped control characters, NULL, or the size and perhaps a picture of a BLOB. */
function renderCellContentHtml(value) {
  if (value === null || value === undefined) {
    return '<div class="cell-content" data-original-value="" data-original-is-null="true"><em>NULL</em></div>';
  }
  const blobBytes = normalizeBlobValue(value);
  if (blobBytes) {
    const sizeText = formatBytes(blobBytes.length);
    const mime = detectImageMime(blobBytes);
    const isImage = !!mime;
    const canThumb = isImage && blobBytes.length <= BLOB_THUMB_MAX_BYTES;
    const thumbHtml = canThumb
      ? `<img class="blob-thumb" alt="Image blob preview" src="data:${mime};base64,${uint8ToBase64(
          blobBytes
        )}" />`
      : `<span class="blob-icon" aria-hidden="true">${
          isImage ? "🖼️" : "🧩"
        }</span>`;
    const label = `${isImage ? "Image" : "BLOB"} ${sizeText}`;
    return `<div class="cell-content cell-content-blob" data-original-value="" data-blob="true" data-blob-size="${
      blobBytes.length
    }"${
      mime ? ` data-blob-mime="${escapeHtmlFast(mime)}"` : ""
    }>${thumbHtml}<span class="blob-label">${escapeHtmlFast(
      label
    )}</span></div>`;
  }
  const raw = encodeCellText(value);
  const original =
    raw.length > CELL_ORIGINAL_LIMIT ? raw.slice(0, CELL_ORIGINAL_LIMIT) : raw;
  const display =
    raw.length > CELL_RENDER_LIMIT ? raw.slice(0, CELL_RENDER_LIMIT) + "…" : raw;
  const truncatedAttr =
    raw.length > CELL_ORIGINAL_LIMIT ? ' data-original-truncated="true"' : "";
  return `<div class="cell-content" data-original-value="${escapeHtmlFast(
    original
  )}" data-original-encoding="escaped" data-original-is-null="false"${truncatedAttr}>${escapeHtmlFast(display)}</div>`;
}

/**
 * Create pagination controls HTML
 * @param {number} currentPage - Current page number
 * @param {number|null} totalPages - Total pages, or null while an empty page awaits its count
 * @param {string} tableId - Table identifier
 * @returns {string} HTML string for pagination controls
 */
function createPaginationControls(currentPage, totalPages, tableId) {
  if (totalPages === null) {
    return currentPage > 1 ? `<div class="pagination-controls" data-table-id="${escapeHtmlFast(tableId)}">
      <button class="pagination-btn" data-action="first" title="First page">⏮️</button>
      <button class="pagination-btn" data-action="prev" title="Previous page">⏪</button>
      <span>Page ${currentPage}</span>
    </div>` : "";
  }
  if (totalPages <= 1) {
    return "";
  }

  const maxVisible = PAGINATION_CONFIG.maxVisiblePages;
  let startPage = Math.max(1, currentPage - Math.floor(maxVisible / 2));
  let endPage = Math.min(totalPages, startPage + maxVisible - 1);

  // Adjust start if we're near the end
  if (endPage - startPage + 1 < maxVisible) {
    startPage = Math.max(1, endPage - maxVisible + 1);
  }

  let paginationHTML = `
    <div class="pagination-controls" data-table-id="${escapeHtmlFast(tableId)}">
      <button class="pagination-btn" data-action="first" ${
        currentPage === 1 ? "disabled" : ""
      } title="First page">
        ⏮️
      </button>
      <button class="pagination-btn" data-action="prev" ${
        currentPage === 1 ? "disabled" : ""
      } title="Previous page">
        ⏪
      </button>
      <div class="pagination-pages">
  `;

  // Add ellipsis if needed at start
  if (startPage > 1) {
    paginationHTML += `<button class="pagination-btn page-btn" data-page="1">1</button>`;
    if (startPage > 2) {
      paginationHTML += `<span class="pagination-ellipsis">...</span>`;
    }
  }

  // Add visible page numbers
  for (let i = startPage; i <= endPage; i++) {
    paginationHTML += `
      <button class="pagination-btn page-btn ${
        i === currentPage ? "active" : ""
      }" 
              data-page="${i}">${i}</button>
    `;
  }

  // Add ellipsis if needed at end
  if (endPage < totalPages) {
    if (endPage < totalPages - 1) {
      paginationHTML += `<span class="pagination-ellipsis">...</span>`;
    }
    paginationHTML += `<button class="pagination-btn page-btn" data-page="${totalPages}">${totalPages}</button>`;
  }

  paginationHTML += `
      </div>
      <button class="pagination-btn" data-action="next" ${
        currentPage === totalPages ? "disabled" : ""
      } title="Next page">
        ⏩
      </button>
      <button class="pagination-btn" data-action="last" ${
        currentPage === totalPages ? "disabled" : ""
      } title="Last page">
        ⏭️
      </button>
    </div>
    <div class="page-input-container">
      <label for="page-input-${escapeHtmlFast(tableId)}">Go to page:</label>
      <input type="number" id="page-input-${escapeHtmlFast(tableId)}" class="page-input"
             min="1" max="${totalPages}" value="${currentPage}" />
      <button class="pagination-btn" data-action="go">Go</button>
    </div>
  `;

  return paginationHTML;
}

/**
 * Hydrate a virtualized table body (renders only visible rows + spacers).
 * @param {Element} tableWrapperOrContainer
 */
function initializeVirtualTable(tableWrapperOrContainer) {
  const wrapper = normalizeEnhancedTableWrapper(tableWrapperOrContainer);
  if (!wrapper) {
    return;
  }
  if (wrapper.getAttribute("data-virtualized") !== "true") {
    return;
  }
  if (wrapper.getAttribute("data-virtual-initialized") === "true") {
    return;
  }

  const tableId =
    wrapper.getAttribute("data-table-id") || wrapper.dataset.tableId || "";
  if (!tableId) {
    return;
  }

  const stash = getVirtualizationStash();
  const payload = stash.get(tableId);
  if (!payload) {
    return;
  }
  stash.delete(tableId);

  const scrollContainer = wrapper.querySelector(".table-scroll-container");
  const table = wrapper.querySelector(".data-table");
  const tbody =
    (table && table.querySelector("tbody.table-body")) ||
    (table && table.querySelector("tbody"));
  if (!scrollContainer || !table || !tbody) {
    return;
  }

  const tabKey =
    wrapper.getAttribute("data-table") || wrapper.dataset.table || "";
  const viewState =
    tabKey && typeof window.getTabViewState === "function"
      ? window.getTabViewState(tabKey)
      : null;

  const vs = {
    enabled: true,
    wrapper,
    table,
    tbody,
    scrollContainer,
    tableId,
    tabKey,
    pageData: payload.pageData || [],
    columns: payload.columns || [],
    startIndex: typeof payload.startIndex === "number" ? payload.startIndex : 0,
    isSchemaTable: !!payload.isSchemaTable,
    isEditable: !!payload.isEditable,
    foreignKeyMap: payload.foreignKeyMap || new Map(),
    options: payload.options || {},
    overscan: VIRTUALIZATION_CONFIG.overscan,
    searchTerm:
      (viewState && typeof viewState.searchTerm === "string"
        ? viewState.searchTerm
        : "") || "",
    columnFilter: /** @type {null | { columnIndex: number, value: string }} */ (
      null
    ),
    sort: /** @type {{ columnName?: string|null, columnIndex: number|null, dir: 'none'|'asc'|'desc' }} */ ({
      columnName: null,
      columnIndex: null,
      dir: "none",
    }),
    baseRowHeight: DEFAULT_ROW_HEIGHT,
    rowHeights:
      viewState &&
      viewState.rowHeights &&
      typeof viewState.rowHeights === "object"
        ? viewState.rowHeights
        : {},
    order: /** @type {number[]} */ ([]),
    heights: /** @type {number[]} */ ([]),
    prefix: /** @type {number[]} */ ([0]),
    totalHeight: 0,
    lastStart: -1,
    lastEnd: -1,
    raf: 0,
    originalVisibleLabelText: "",
  };

  // Snapshot the initial "Showing …" text so we can restore it when filters clear.
  const visibleLabelEl = wrapper.querySelector(".visible-rows");
  if (visibleLabelEl) {
    vs.originalVisibleLabelText = visibleLabelEl.textContent || "";
  }

  // Store state on the wrapper (in-memory only).
  /** @type {any} */ (wrapper).__virtualTableState = vs;
  wrapper.setAttribute("data-virtual-initialized", "true");

  // Restore persisted sort for virtualized tables (by column name).
  if (viewState && viewState.sort && typeof viewState.sort === "object") {
    const dir =
      viewState.sort.dir === "asc" || viewState.sort.dir === "desc"
        ? viewState.sort.dir
        : "none";
    const colName =
      typeof viewState.sort.columnName === "string"
        ? viewState.sort.columnName
        : null;
    if (colName && dir !== "none") {
      const idx = Array.isArray(vs.columns) ? vs.columns.indexOf(colName) : -1;
      if (idx >= 0) {
        vs.sort = { columnName: colName, columnIndex: idx, dir };
      }
    }
  }

  // Attach a throttled scroll listener for re-rendering.
  if (scrollContainer.getAttribute("data-virtual-scroll") !== "true") {
    scrollContainer.setAttribute("data-virtual-scroll", "true");
    scrollContainer.addEventListener("scroll", () => {
      scheduleVirtualRender(vs);
    });
  }

  // Initial render.
  recomputeVirtualMetrics(vs);
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      virtualRender(vs, { force: true });
    });
  });

  // Measure row height once we have real rows and re-render if needed.
  // A row that the user made higher or lower says nothing about the others.
  requestAnimationFrame(() => {
    const row = Array.from(tbody.querySelectorAll("tr.resizable-row")).find(
      (candidate) => !candidate.style.height
    );
    const measured = row ? row.offsetHeight : 0;
    if (measured && Math.abs(measured - vs.baseRowHeight) > 2) {
      vs.baseRowHeight = measured;
      recomputeVirtualMetrics(vs);
      virtualRender(vs, { force: true });
    }
  });
}

function refreshVirtualTable(tableWrapperOrContainer) {
  const wrapper = normalizeEnhancedTableWrapper(tableWrapperOrContainer);
  if (!wrapper) {
    return;
  }
  /** @type {any} */ const vs = wrapper.__virtualTableState;
  if (!vs || vs.enabled !== true) {
    return;
  }

  // Pull the latest rowHeights map once (row resize persistence updates it).
  if (vs.tabKey && typeof window.getTabViewState === "function") {
    const next = window.getTabViewState(vs.tabKey);
    if (next && next.rowHeights && typeof next.rowHeights === "object") {
      vs.rowHeights = next.rowHeights;
    }
  }

  recomputeVirtualMetrics(vs);
  virtualRender(vs, { force: true });
}

function scheduleVirtualRender(vs) {
  if (!vs || !vs.enabled) {
    return;
  }
  if (vs.raf) {
    return;
  }
  vs.raf = requestAnimationFrame(() => {
    vs.raf = 0;
    virtualRender(vs, { force: false });
  });
}

function recomputeVirtualMetrics(vs) {
  const total = Array.isArray(vs.pageData) ? vs.pageData.length : 0;
  const term = (vs.searchTerm || "").toLowerCase();
  const hasSearch = term.length > 0;
  const hasColFilter = !!(vs.columnFilter && vs.columnFilter.value);

  // Build the visible order (filter + sort) as an array of source row indices.
  /** @type {number[]} */
  let order = Array.from({ length: total }, (_, i) => i);

  if (hasSearch) {
    order = order.filter((idx) => rowMatchesSearchTerm(vs.pageData[idx], term));
  }
  if (hasColFilter) {
    const colIdx = vs.columnFilter.columnIndex;
    const value = (vs.columnFilter.value || "").toLowerCase();
    order = order.filter((idx) => {
      const row = vs.pageData[idx];
      const cell = Array.isArray(row) ? row[colIdx] : null;
      return String(cell ?? "")
        .toLowerCase()
        .includes(value);
    });
  }

  if (vs.sort && vs.sort.dir !== "none") {
    // Best-effort: derive index from columnName if needed
    if (typeof vs.sort.columnIndex !== "number") {
      if (vs.sort.columnName && Array.isArray(vs.columns)) {
        const nextIdx = vs.columns.indexOf(vs.sort.columnName);
        if (nextIdx >= 0) {
          vs.sort.columnIndex = nextIdx;
        }
      }
    }
    if (typeof vs.sort.columnIndex === "number") {
      const colIdx = vs.sort.columnIndex;
      const dir = vs.sort.dir;
      const cmp =
        typeof window.compareValues === "function"
          ? window.compareValues
          : (a, b, direction) =>
              direction === "asc"
                ? String(a).localeCompare(String(b))
                : String(b).localeCompare(String(a));

      order.sort((aIdx, bIdx) => {
        const aRow = vs.pageData[aIdx];
        const bRow = vs.pageData[bIdx];
        const aVal = Array.isArray(aRow) ? aRow[colIdx] : "";
        const bVal = Array.isArray(bRow) ? bRow[colIdx] : "";
        return cmp(String(aVal ?? ""), String(bVal ?? ""), dir) || aIdx - bIdx;
      });
    }
  }

  vs.order = order;

  // Row heights + prefix sums (supports per-row resizing without breaking scroll restore).
  const n = order.length;
  const base =
    typeof vs.baseRowHeight === "number" && vs.baseRowHeight > 10
      ? vs.baseRowHeight
      : 42;
  const heights = new Array(n);
  const prefix = new Array(n + 1);
  prefix[0] = 0;
  for (let i = 0; i < n; i++) {
    const sourceIndex = order[i];
    const globalIndex = vs.startIndex + sourceIndex;
    const key = String(globalIndex);
    const h =
      vs.rowHeights && typeof vs.rowHeights[key] === "number"
        ? Math.max(25, Math.floor(vs.rowHeights[key]))
        : base;
    heights[i] = h;
    prefix[i + 1] = prefix[i] + h;
  }
  vs.heights = heights;
  vs.prefix = prefix;
  vs.totalHeight = prefix[n] || 0;

  // Update "Showing …" when filtered, otherwise restore the original label.
  const visibleLabelEl = vs.wrapper.querySelector(".visible-rows");
  if (visibleLabelEl) {
    if (hasSearch || hasColFilter) {
      visibleLabelEl.textContent = `Showing ${n} of ${total} ${
        pluralize ? pluralize(total, "row") : "rows"
      } (filtered)`;
    } else if (vs.originalVisibleLabelText) {
      visibleLabelEl.textContent = vs.originalVisibleLabelText;
    }
  }
  // Logical membership changed; viewport-only scrolling never recalculates this.
  updateSelectionSummary(vs.wrapper);
}

function rowMatchesSearchTerm(row, termLower) {
  if (!termLower) {
    return true;
  }
  if (!Array.isArray(row)) {
    return false;
  }
  for (let i = 0; i < row.length; i++) {
    const cell = row[i];
    if (cell === null || cell === undefined) {
      continue;
    }
    if (String(cell).toLowerCase().includes(termLower)) {
      return true;
    }
  }
  return false;
}

/** Compare the stored value, not its escaped display or adjacent editing controls. */
function getCellSnapshotText(cell, snapshot) {
  if (!cell) return "";
  const row = cell.closest("tr[data-row-index]");
  const localIndex = Number(row?.getAttribute("data-row-index")) - (snapshot?.startIndex || 0);
  const columnIndex = Number(cell.getAttribute("data-column"));
  const source = snapshot?.pageData?.[localIndex];
  if (Array.isArray(source) && Number.isInteger(columnIndex) && columnIndex >= 0 && columnIndex < source.length) {
    return String(source[columnIndex] ?? "");
  }
  const content = cell.querySelector(".cell-content");
  if (content?.getAttribute("data-original-is-null") === "true") return "";
  return content ? getCellOriginalText(content) : "";
}

/** Rows with a cell that is open for editing or being saved. */
function getOpenVirtualRows(tbody) {
  return Array.from(tbody.children).filter((row) =>
    row.querySelector(".data-cell.editing")
  );
}

/**
 * Draw the rows again, but leave those with an open cell in the page. A new row in
 * the place of one would close the cell and drop the text typed in it.
 */
function replaceVirtualRows(tbody, html) {
  const openRows = new Map(
    getOpenVirtualRows(tbody).map((row) => [row.dataset.rowIndex, row])
  );
  if (openRows.size === 0) {
    tbody.innerHTML = html;
    return;
  }
  const holder = document.createElement("tbody");
  holder.innerHTML = html;
  const newRows = Array.from(holder.children);
  const drawn = new Set(newRows.map((row) => row.dataset.rowIndex));

  Array.from(tbody.children).forEach((row) => {
    if (!openRows.has(row.dataset.rowIndex)) row.remove();
  });
  // Moving an open row would take the focus from its cell, so the others go around it. If open
  // rows have changed places, those that stand before the one with the focus move behind it.
  let place = tbody.firstElementChild;
  newRows.forEach((newRow) => {
    const openRow = openRows.get(newRow.dataset.rowIndex);
    while (openRow && openRow !== place && openRow.contains(document.activeElement)) {
      const later = place;
      place = later.nextElementSibling;
      tbody.append(later);
    }
    if (openRow && openRow === place) place = place.nextElementSibling;
    else tbody.insertBefore(openRow || newRow, place);
  });
  // A search can leave an open row out. It is hidden then, as in a short table.
  openRows.forEach((row, index) => {
    row.style.display = drawn.has(index) ? "" : "none";
  });
}

function virtualRender(vs, { force }) {
  if (!vs || !vs.enabled) {
    return;
  }

  const tbody = vs.tbody;
  const colCount = Array.isArray(vs.columns) ? vs.columns.length + 1 : 0;
  const totalRows = Array.isArray(vs.order) ? vs.order.length : 0;
  const pageRows = Array.isArray(vs.pageData) ? vs.pageData.length : 0;
  const hasSearch = !!(vs.searchTerm && String(vs.searchTerm).trim().length);
  const hasColFilter = !!(vs.columnFilter && vs.columnFilter.value);

  if (!tbody || colCount <= 0) {
    return;
  }

  if (totalRows === 0) {
    const title =
      hasSearch || hasColFilter
        ? "No results on this page"
        : pageRows === 0
        ? "No rows on this page"
        : "No rows to show";
    const descriptionLine1 =
      hasSearch || hasColFilter
        ? "Try a different search/filter, clear it, or change page."
        : "Try changing page or refreshing the table.";
    const descriptionLine2 =
      hasSearch || hasColFilter
        ? "Or use the Query tab to search the whole database with SQL."
        : "";
    replaceVirtualRows(tbody, `<tr class="virtual-empty" role="row"><td colspan="${colCount}"><div class="table-empty-message"><div class="table-empty-title">${escapeHtmlFast(
      title
    )}</div><div class="table-empty-description">${escapeHtmlFast(
      descriptionLine1
    )}</div>${
      descriptionLine2
        ? `<div class="table-empty-description">${escapeHtmlFast(
            descriptionLine2
          )}</div>`
        : ""
    }</div></td></tr>`);
    vs.lastStart = -1;
    vs.lastEnd = -1;
    return;
  }

  const scrollTop = vs.scrollContainer.scrollTop || 0;
  const viewportHeight = vs.scrollContainer.clientHeight || 0;
  const prefix = vs.prefix;
  const n = totalRows;
  const startAt = Math.max(0, findRowAtOffset(prefix, scrollTop) - vs.overscan);
  const endAt = Math.min(
    n,
    findRowAtOffset(prefix, scrollTop + viewportHeight) + 1 + vs.overscan
  );
  let effectiveEndAt = endAt;
  if (viewportHeight > 0) {
    // Render enough rows to fill the viewport even if our height estimate is off.
    // This prevents “~N rows then blank space” at the top of the table.
    const estimate = Math.max(18, Math.min(vs.baseRowHeight || 28, 28));
    const minRowsToRender =
      Math.ceil(viewportHeight / estimate) + vs.overscan * 2 + 1;
    effectiveEndAt = Math.min(n, Math.max(endAt, startAt + minRowsToRender));
  }

  if (!force && startAt === vs.lastStart && effectiveEndAt === vs.lastEnd) {
    return;
  }
  vs.lastStart = startAt;
  vs.lastEnd = effectiveEndAt;

  const drawn = new Set();
  for (let i = startAt; i < effectiveEndAt; i++) drawn.add(i);
  // A row with an open cell is drawn wherever the table is scrolled to.
  getOpenVirtualRows(tbody).forEach((row) => {
    const i = vs.order.indexOf(Number(row.dataset.localIndex));
    if (i >= 0) drawn.add(i);
  });

  const spacer = (from, to) => {
    const height = Math.floor(prefix[to] - prefix[from]);
    return height > 0
      ? `<tr class="virtual-spacer" aria-hidden="true"><td colspan="${colCount}" style="height:${height}px"></td></tr>`
      : "";
  };
  let html = "";
  let next = 0;
  Array.from(drawn).sort((a, b) => a - b).forEach((i) => {
    const sourceIndex = vs.order[i];
    html += spacer(next, i) + renderTableRowHtml(
      vs.pageData[sourceIndex],
      vs.startIndex + sourceIndex,
      sourceIndex,
      vs.columns,
      vs.isSchemaTable,
      vs.isEditable,
      vs.foreignKeyMap,
      vs.options
    );
    next = i + 1;
  });
  replaceVirtualRows(tbody, html + spacer(next, n));

  // Sync pinned classes + resized widths + resized row heights for newly-rendered rows.
  syncPinnedColumnsForVirtual(vs);
  syncColumnWidthsForVirtual(vs);
  syncRowHeightsForVirtual(vs);

  // Scrolling only touches rendered rows, regardless of the loaded page size.
  syncVisibleRowSelection(vs.wrapper);
}

function findRowAtOffset(prefix, offset) {
  // prefix length is n+1, monotonically increasing.
  const n = Math.max(0, prefix.length - 1);
  if (n === 0) {
    return 0;
  }
  const target = Math.max(0, Math.min(offset, prefix[n]));
  let lo = 0;
  let hi = n;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (prefix[mid + 1] <= target) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return Math.max(0, Math.min(n - 1, lo));
}

function syncPinnedColumnsForVirtual(vs) {
  const pinnedHeaders = vs.table.querySelectorAll("th.pinned");
  const pinnedIndices = Array.from(pinnedHeaders)
    .map((th) => parseInt(th.getAttribute("data-column") || "-1", 10))
    .filter((n) => Number.isFinite(n) && n >= 0);

  // Clear existing pinned classes from rendered cells, then apply for pinned columns.
  vs.tbody
    .querySelectorAll("td.pinned")
    .forEach((td) => td.classList.remove("pinned"));

  pinnedIndices.forEach((colIdx) => {
    vs.tbody.querySelectorAll(`td[data-column="${colIdx}"]`).forEach((td) => {
      td.classList.add("pinned");
      td.classList.remove("unpinned");
    });
  });

  if (
    typeof window.updatePinnedColumnPositions === "function" &&
    pinnedIndices.length > 0
  ) {
    window.updatePinnedColumnPositions(vs.table);
  }
}

function syncColumnWidthsForVirtual(vs) {
  // With a <colgroup>, column widths apply automatically to newly rendered rows.
  // Keep header + <col> widths aligned (no per-cell scanning).
  const headers = vs.table.querySelectorAll("th[data-column]");
  const hasCols = vs.table.querySelector("colgroup");
  if (!hasCols) {
    return;
  }

  headers.forEach((th) => {
    if (!(th instanceof HTMLElement)) {
      return;
    }
    const colIdx = th.getAttribute("data-column");
    if (!colIdx) {
      return;
    }
    const width = th.style && th.style.width ? parseInt(th.style.width, 10) : 0;
    if (!width || !Number.isFinite(width)) {
      return;
    }
    const colEl = vs.table.querySelector(
      `colgroup col[data-column="${colIdx}"]`
    );
    if (colEl && colEl instanceof HTMLElement) {
      colEl.style.width = `${width}px`;
    }
  });

  updateTableWidthFromCols(vs.table);
}

function syncRowHeightsForVirtual(vs) {
  const heights = vs.rowHeights || {};
  if (!heights || typeof heights !== "object") {
    return;
  }
  vs.tbody.querySelectorAll("tr[data-row-index]").forEach((row) => {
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
    updateRowMultilineForRow(row, h);
  });
}

/**
 * Filter table rows based on search term
 * @param {Element} tableWrapper - Table wrapper element
 * @param {string} searchTerm - Search term
 */
function filterTable(tableWrapper, searchTerm) {
  const wrapper = normalizeEnhancedTableWrapper(tableWrapper) || tableWrapper;
  clearSelection(wrapper);
  /** @type {any} */ const vs = wrapper && wrapper.__virtualTableState;
  if (vs && vs.enabled === true) {
    vs.searchTerm = searchTerm || "";
    recomputeVirtualMetrics(vs);
    virtualRender(vs, { force: true });
    return;
  }

  const table = wrapper.querySelector(".data-table");
  const tbody = table ? table.querySelector("tbody") : null;
  if (!table || !tbody) {
    return;
  }

  // Remove any prior empty-state placeholder row.
  tbody.querySelectorAll("tr.filter-empty-row").forEach((row) => row.remove());

  const rows = tbody.querySelectorAll("tr");
  const snapshot = getTableSnapshot(wrapper);
  let visibleCount = 0;

  const term = searchTerm.toLowerCase();

  rows.forEach((row) => {
    if (row.classList.contains("filter-empty-row")) {
      return;
    }
    const cells = row.querySelectorAll('td[data-column]:not([data-column="-1"])');
    let rowMatches = false;

    cells.forEach((cell) => {
      const cellText = getCellSnapshotText(cell, snapshot);
      if (cellText.toLowerCase().includes(term)) {
        rowMatches = true;
      }
    });

    if (rowMatches || searchTerm === "") {
      row.style.display = "";
      visibleCount++;
    } else {
      row.style.display = "none";
    }
  });

  if (visibleCount === 0 && searchTerm) {
    const colCount = table.querySelectorAll("thead th").length || 1;
    const emptyRow = document.createElement("tr");
    emptyRow.className = "filter-empty-row";
    emptyRow.setAttribute("role", "row");
    const td = document.createElement("td");
    td.colSpan = colCount;
    td.innerHTML = `
      <div class="table-empty-message">
        <div class="table-empty-title">No results on this page</div>
        <div class="table-empty-description">Try a different search term, clear the search, or change page.</div>
        <div class="table-empty-description">Or use the Query tab to search the whole database with SQL.</div>
      </div>
    `;
    emptyRow.appendChild(td);
    tbody.prepend(emptyRow);
  }

  // Update row count
  const visibleRowsSpan = wrapper.querySelector(".visible-rows");
  if (visibleRowsSpan) {
    const totalRows = Array.from(rows).filter(
      (r) => !r.classList.contains("filter-empty-row")
    ).length;
    visibleRowsSpan.textContent = `Showing ${visibleCount} of ${totalRows} ${
      pluralize ? pluralize(totalRows, "row") : "rows"
    }`;
  }
  updateSelectedUI(wrapper);
}

/**
 * Sort table by column
 * @param {Element} table - Table element
 * @param {number} columnIndex - Column index to sort by
 */
function sortTableByColumn(table, columnIndex) {
  const wrapper = table ? table.closest(".enhanced-table-wrapper") : null;
  /** @type {any} */ const vs = wrapper && wrapper.__virtualTableState;
  if (vs && vs.enabled === true) {
    const header = table.querySelector(`th[data-column="${columnIndex}"]`);
    if (!header) {
      return;
    }

    // Reset other indicators
    table.querySelectorAll("th").forEach((th) => {
      if (th !== header) {
        th.dataset.sort = "none";
        const indicator = th.querySelector(".sort-indicator");
        if (indicator) {
          indicator.textContent = "⇅";
        }
      }
    });

    const currentSort = header.dataset.sort || "none";
    let newSort = "asc";
    if (currentSort === "none") {
      newSort = "asc";
    } else if (currentSort === "asc") {
      newSort = "desc";
    } else {
      newSort = "asc";
    }

    header.dataset.sort = newSort;
    const indicator = header.querySelector(".sort-indicator");
    if (indicator) {
      indicator.textContent = newSort === "asc" ? "↑" : "↓";
    }

    const columnName = header.getAttribute("data-column-name") || null;
    vs.sort = {
      columnName,
      columnIndex,
      dir: /** @type {'asc'|'desc'} */ (newSort),
    };
    recomputeVirtualMetrics(vs);
    virtualRender(vs, { force: true });

    // Persist sort for this tab (by column name)
    try {
      const tabKey =
        wrapper &&
        (wrapper.getAttribute("data-table") || wrapper.dataset.table);
      if (
        tabKey &&
        typeof window.setTabViewState === "function" &&
        columnName
      ) {
        window.setTabViewState(
          tabKey,
          { sort: { columnName, dir: newSort } },
          { renderTabs: false, renderSidebar: false, persistState: "debounced" }
        );
      }
    } catch (_) {
      // ignore
    }

    if (typeof showSuccess !== "undefined") {
      showSuccess(
        `Table sorted by column ${columnIndex + 1} (${newSort}ending)`
      );
    }
    return;
  }

  const header = table.querySelector(`th[data-column="${columnIndex}"]`);
  const currentSort = header.dataset.sort;
  const tbody = table.querySelector("tbody");
  const rows = Array.from(tbody.querySelectorAll("tr.resizable-row"));

  // Reset all other sort indicators
  table.querySelectorAll("th").forEach((th) => {
    if (th !== header) {
      th.dataset.sort = "none";
      const indicator = th.querySelector(".sort-indicator");
      if (indicator) indicator.textContent = "⇅";
    }
  });

  // Determine new sort direction
  let newSort = "asc";
  if (currentSort === "none") {
    newSort = "asc";
  } else if (currentSort === "asc") {
    newSort = "desc";
  } else {
    newSort = "asc";
  }

  // Sort rows
  const snapshot = getTableSnapshot(wrapper);
  rows.sort((a, b) => {
    const aCell = a.querySelector(`td[data-column="${columnIndex}"]`);
    const bCell = b.querySelector(`td[data-column="${columnIndex}"]`);
    const aValue = getCellSnapshotText(aCell, snapshot);
    const bValue = getCellSnapshotText(bCell, snapshot);

    const comparison = compareValues
      ? compareValues(aValue, bValue, newSort)
      : newSort === "asc"
      ? aValue.localeCompare(bValue)
      : bValue.localeCompare(aValue);
    return comparison || Number(a.dataset.rowIndex) - Number(b.dataset.rowIndex);
  });

  // Update header
  header.dataset.sort = newSort;
  header.querySelector(".sort-indicator").textContent =
    newSort === "asc" ? "↑" : "↓";

  // Re-append sorted rows
  rows.forEach((row) => tbody.appendChild(row));

  // Persist sort for this tab (by column name)
  try {
    const wrapper = table.closest(".enhanced-table-wrapper");
    const tabKey =
      wrapper && (wrapper.getAttribute("data-table") || wrapper.dataset.table);
    const columnName = header.getAttribute("data-column-name") || null;
    if (tabKey && columnName && typeof window.setTabViewState === "function") {
      window.setTabViewState(
        tabKey,
        { sort: { columnName, dir: newSort } },
        { renderTabs: false, renderSidebar: false, persistState: "debounced" }
      );
    }
  } catch (_) {
    // ignore
  }

  if (typeof showSuccess !== "undefined") {
    showSuccess(`Table sorted by column ${columnIndex + 1} (${newSort}ending)`);
  }
}

/**
 * Toggle column pin state
 * @param {Element} table - Table element
 * @param {number} columnIndex - Column index to pin/unpin
 */
function toggleColumnPin(table, columnIndex) {
  if (!table) {
    if (window.debug) {
      window.debug.warn("Table not found for pinning");
    }
    return;
  }

  const header = table.querySelector(`th[data-column="${columnIndex}"]`);

  if (!header) {
    if (window.debug) {
      window.debug.warn(`Header ${columnIndex} not found`);
    }
    return;
  }

  const isPinned = header.classList.contains("pinned");

  if (isPinned) {
    // Unpin column: remove .pinned, add .unpinned
    header.classList.remove("pinned");
    header.classList.add("unpinned");
    table
      .querySelectorAll(`td[data-column="${columnIndex}"]`)
      .forEach((cell) => {
        cell.classList.remove("pinned");
        cell.classList.add("unpinned");
      });

    // Update pin button with accessibility
    const pinBtn = header.querySelector('[data-action="pin"]');
    if (pinBtn) {
      pinBtn.style.opacity = "0.6";
      pinBtn.title = "Pin column";
      pinBtn.setAttribute("aria-pressed", "false");
      pinBtn.setAttribute(
        "aria-label",
        `Pin column ${
          header.querySelector(".column-name")?.textContent || columnIndex
        }`
      );
      pinBtn.textContent = "📌";
    }

    // Recalculate pinned column positions
    if (typeof updatePinnedColumnPositions !== "undefined") {
      updatePinnedColumnPositions(table);
    }

    if (typeof showSuccess !== "undefined") {
      showSuccess(`Column unpinned`);
    }
  } else {
    // Pin column: remove .unpinned, add .pinned
    header.classList.remove("unpinned");
    header.classList.add("pinned");
    table
      .querySelectorAll(`td[data-column="${columnIndex}"]`)
      .forEach((cell) => {
        cell.classList.remove("unpinned");
        cell.classList.add("pinned");
      });

    // Update pin button with accessibility
    const pinBtn = header.querySelector('[data-action="pin"]');
    if (pinBtn) {
      pinBtn.style.opacity = "1";
      pinBtn.title = "Unpin column";
      pinBtn.setAttribute("aria-pressed", "true");
      pinBtn.setAttribute(
        "aria-label",
        `Unpin column ${
          header.querySelector(".column-name")?.textContent || columnIndex
        }`
      );
      pinBtn.textContent = "📍";
    }

    // Recalculate pinned column positions
    if (typeof updatePinnedColumnPositions !== "undefined") {
      updatePinnedColumnPositions(table);
    }

    if (typeof showSuccess !== "undefined") {
      showSuccess(`Column pinned`);
    }
  }

  // Persist pinned columns for this tab (by column name) so we can restore on tab switch/reload.
  try {
    const wrapper = table.closest(".enhanced-table-wrapper");
    const tabKey =
      wrapper && (wrapper.getAttribute("data-table") || wrapper.dataset.table);
    if (tabKey && typeof window.setTabViewState === "function") {
      const pinnedNames = Array.from(table.querySelectorAll("th.pinned"))
        .map((th) => th.getAttribute("data-column-name") || "")
        .filter(Boolean);
      window.setTabViewState(
        tabKey,
        { pinnedColumns: pinnedNames },
        { renderTabs: false, renderSidebar: false }
      );
    }
  } catch (_) {
    // ignore persistence errors
  }
}

/**
 * Show column filter dialog
 * @param {Element} table - Table element
 * @param {number} columnIndex - Column index to filter
 */
function showColumnFilter(table, columnIndex) {
  const header = table.querySelector(`th[data-column="${columnIndex}"]`);
  const columnName = getColumnName
    ? getColumnName(header)
    : header.querySelector(".column-name")
    ? header.querySelector(".column-name").textContent
    : `Column ${columnIndex + 1}`;

  const filterValue = prompt(`Filter column "${columnName}" by value:`, "");

  if (filterValue !== null) {
    filterTableByColumn(table, columnIndex, filterValue);
  }
}

/**
 * Filter table by specific column value
 * @param {Element} table - Table element
 * @param {number} columnIndex - Column index to filter
 * @param {string} filterValue - Filter value
 */
function filterTableByColumn(table, columnIndex, filterValue) {
  const wrapper = table ? table.closest(".enhanced-table-wrapper") : null;
  if (wrapper) clearSelection(wrapper);
  /** @type {any} */ const vs = wrapper && wrapper.__virtualTableState;
  if (vs && vs.enabled === true) {
    const normalized = typeof filterValue === "string" ? filterValue : "";
    vs.columnFilter = normalized ? { columnIndex, value: normalized } : null;
    recomputeVirtualMetrics(vs);
    virtualRender(vs, { force: true });

    const filterMsg = normalized
      ? `Column "${columnIndex + 1}" filtered by "${normalized}"`
      : "Column filter cleared";
    if (typeof showSuccess !== "undefined") {
      showSuccess(filterMsg);
    }
    return;
  }

  const tbody = table.querySelector("tbody");
  if (!tbody) {
    return;
  }

  // Remove any prior empty-state placeholder row.
  tbody.querySelectorAll("tr.filter-empty-row").forEach((row) => row.remove());

  const rows = tbody.querySelectorAll("tr");
  const snapshot = getTableSnapshot(wrapper);
  let visibleCount = 0;

  rows.forEach((row) => {
    if (row.classList.contains("filter-empty-row")) {
      return;
    }
    const cell = row.querySelector(`td[data-column="${columnIndex}"]`);
    const cellValue = getCellSnapshotText(cell, snapshot);
    const shouldShow =
      filterValue === "" ||
      cellValue.toLowerCase().includes(filterValue.toLowerCase());

    if (shouldShow) {
      row.style.display = "";
      visibleCount++;
    } else {
      row.style.display = "none";
    }
  });

  if (visibleCount === 0 && filterValue) {
    const colCount = table.querySelectorAll("thead th").length || 1;
    const emptyRow = document.createElement("tr");
    emptyRow.className = "filter-empty-row";
    emptyRow.setAttribute("role", "row");
    const td = document.createElement("td");
    td.colSpan = colCount;
    td.innerHTML = `
      <div class="table-empty-message">
        <div class="table-empty-title">No results on this page</div>
        <div class="table-empty-description">Try a different filter, clear it, or change page.</div>
        <div class="table-empty-description">Or use the Query tab to search the whole database with SQL.</div>
      </div>
    `;
    emptyRow.appendChild(td);
    tbody.prepend(emptyRow);
  }

  // Update row count
  const tableWrapper = table.closest(".enhanced-table-wrapper");
  const visibleRowsSpan = tableWrapper
    ? tableWrapper.querySelector(".visible-rows")
    : null;
  if (visibleRowsSpan) {
    const totalRows = Array.from(rows).filter(
      (r) => !r.classList.contains("filter-empty-row")
    ).length;
    visibleRowsSpan.textContent = `Showing ${visibleCount} of ${totalRows} ${
      pluralize ? pluralize(totalRows, "row") : "rows"
    }`;
  }

  const filterMsg = filterValue
    ? `Column "${columnIndex + 1}" filtered by "${filterValue}"`
    : "Column filter cleared";
  if (wrapper) updateSelectedUI(wrapper);
  if (typeof showSuccess !== "undefined") {
    showSuccess(filterMsg);
  }
}

/**
 * Export table data as CSV
 * @param {Element} tableWrapper - Table wrapper element
 * @param {object} [options] - Export options
 * @param {boolean} [options.onlySelected] - Export only selected rows
 */
function exportTableData(tableWrapper, options = {}) {
  const wrapper = normalizeEnhancedTableWrapper(tableWrapper) || tableWrapper;
  if (!wrapper) return;
  const selection = getSelectionStore(wrapper);
  if (options.onlySelected && selection.size === 0) return;
  const stash = getTableSnapshot(wrapper);
  if (!stash) return;
  const indices = getVisibleRowGlobalIndices(wrapper).filter(
    index => !options.onlySelected || selection.has(index)
  );
  const rows = indices.map(index => stash.pageData[index - stash.startIndex]);
  const csvContent = createCSVContent(stash.columns, rows);
  if (typeof downloadFile === "function") {
    downloadFile(csvContent, "table_data.csv");
  }
  if (typeof showSuccess === "function") {
    showSuccess(`Exported ${rows.length} row${rows.length === 1 ? "" : "s"}.`);
  }
}

/**
 * Refresh table data
 * @param {Element} tableWrapper - Table wrapper element
 */
function refreshTableData(tableWrapper) {
  // This would trigger a refresh of the current table data
  // For now, just show a message
  if (typeof showSuccess !== "undefined") {
    showSuccess("Table data refreshed!");
  }
}

/**
 * Update the positioning of pinned columns
 * @param {HTMLElement} table - The table element
 */
function updatePinnedColumnPositions(table) {
  const pinnedHeaders = table.querySelectorAll("th.pinned");
  let cumulativeWidth = 0;

  pinnedHeaders.forEach((header, index) => {
    const columnIndex = header.getAttribute("data-column");

    // Set the left position for this pinned column
    header.style.left = `${cumulativeWidth}px`;

    // Apply same positioning to all cells in this column
    table
      .querySelectorAll(`td[data-column="${columnIndex}"]`)
      .forEach((cell) => {
        cell.style.left = `${cumulativeWidth}px`;
      });

    // Add this column's width to cumulative width for next column
    cumulativeWidth += header.offsetWidth;
  });

  // Update CSS custom properties for advanced positioning
  const tableWrapper = table.closest(".enhanced-table-wrapper");
  tableWrapper?.style.setProperty("--pinned-columns-width", `${cumulativeWidth}px`);
  if (tableWrapper && pinnedHeaders.length > 0) {
    tableWrapper.style.setProperty(
      "--first-column-width",
      `${pinnedHeaders[0]?.offsetWidth || 150}px`
    );
    if (pinnedHeaders.length > 1) {
      tableWrapper.style.setProperty(
        "--second-column-width",
        `${pinnedHeaders[1]?.offsetWidth || 150}px`
      );
    }
  }
}

/**
 * Handle pagination actions
 * @param {Element} tableWrapper - Table wrapper element
 * @param {string} action - Pagination action (first, prev, next, last, goto)
 * @param {string|number} value - Page number or action value
 */
function handlePagination(tableWrapper, action, value) {
  if (!tableWrapper) {
    return;
  }

  const wrapper = /** @type {HTMLElement} */ (tableWrapper);
  const currentPage = parseInt(wrapper.dataset.currentPage || "1");
  const totalRows = parseInt(wrapper.dataset.totalRows || "0");
  const pageSize = parseInt(wrapper.dataset.pageSize || "100");
  const totalPages = Math.ceil(totalRows / pageSize);

  let newPage = currentPage;

  switch (action) {
    case "first":
      newPage = 1;
      break;
    case "prev":
      newPage = Math.max(1, currentPage - 1);
      break;
    case "next":
      newPage = Math.min(totalPages, currentPage + 1);
      break;
    case "last":
      newPage = totalPages;
      break;
    case "goto":
      const targetPage = parseInt(String(value));
      newPage = Math.max(1, Math.min(totalPages, targetPage));
      break;
    default:
      if (typeof value === "string") {
        newPage = parseInt(value);
      } else if (typeof value === "number") {
        newPage = value;
      }
      break;
  }

  // Only update if page actually changed
  if (newPage !== currentPage) {
    updateTablePage(tableWrapper, newPage);
  }
}

/**
 * Handle page size change
 * @param {Element} tableWrapper - Table wrapper element
 * @param {number} newPageSize - New page size
 */
function handlePageSizeChange(tableWrapper, requestedSize, options = {}) {
  if (!tableWrapper || positivePageInteger(requestedSize) === null) return false;
  if (tableNavigationBlockedByEdit(tableWrapper, shown => handlePageSizeChange(shown, requestedSize, options))) return false;
  const wrapper = /** @type {HTMLElement} */ (tableWrapper);
  const maximum = normalizeTablePageLimit(Number(wrapper.dataset.maxTablePageSize));
  const newPageSize = effectiveTablePageSize(requestedSize, maximum);
  const currentPage = positivePageInteger(wrapper.dataset.currentPage) || 1;
  const oldSize = positivePageInteger(wrapper.dataset.pageSize) || 100;
  const currentStartRow = Math.min(Number.MAX_SAFE_INTEGER, (currentPage - 1) * oldSize);
  // Apply the cap BEFORE calculating the destination page, preserving row position.
  const newCurrentPage = Math.min(Number.MAX_SAFE_INTEGER, Math.floor(currentStartRow / newPageSize) + 1);
  const notice = newPageSize < Number(requestedSize)
    ? `Page size limited to ${newPageSize.toLocaleString()} rows by Max Table Page Size.` : "";
  const select = wrapper.querySelector(".page-size-select");
  if (select) select.innerHTML = createPageSizeOptions(newPageSize, maximum);
  const status = wrapper.querySelector(".page-size-status");
  if (status) status.textContent = notice;
  if (options.restoreFocus || document.activeElement === select) {
    pendingPageSizeFocus = { tableName: wrapper.dataset.table, source: select, notice };
  }
  if (newPageSize === oldSize) {
    restorePageSizeFocus(wrapper);
    return true;
  }
  wrapper.dataset.pageSize = String(newPageSize);
  updateTablePage(wrapper, newCurrentPage);
  return true;
}

/**
 * Update table to show specified page
 * @param {Element} tableWrapper - Table wrapper element
 * @param {number} pageNumber - Page number to show
 */
function updateTablePage(tableWrapper, pageNumber) {
  if (!tableWrapper || !belongsToOpenTable(tableWrapper)) {
    return;
  }
  if (tableNavigationBlockedByEdit(tableWrapper, shown => updateTablePage(shown, pageNumber))) return;
  clearSelection(tableWrapper);
  const snapshot = getTableSnapshot(tableWrapper);
  if (snapshot) snapshot.identitiesInvalid = true;

  const wrapper = /** @type {HTMLElement} */ (tableWrapper);
  const totalRows = parseInt(wrapper.dataset.totalRows || "0");
  const pageSize = positivePageInteger(wrapper.dataset.pageSize) || 100;
  const totalPages = Math.max(1, Math.ceil(totalRows / pageSize));

  // Validate page number
  const lastSafePage = Math.min(Number.MAX_SAFE_INTEGER, Math.floor(Number.MAX_SAFE_INTEGER / pageSize) + 1);
  const validPage = Math.min(positivePageInteger(pageNumber) || 1, lastSafePage,
    wrapper.dataset.totalRowsKnown === "true" ? totalPages : lastSafePage);

  // Update current page
  wrapper.dataset.currentPage = validPage.toString();

  const tabKey = wrapper.dataset.table || wrapper.getAttribute("data-table");
  if (tabKey && typeof window.setTabViewState === "function") {
    const scrollContainer = wrapper.querySelector(".table-scroll-container");
    const scrollLeft =
      scrollContainer && "scrollLeft" in scrollContainer
        ? scrollContainer.scrollLeft
        : 0;
    window.setTabViewState(
      tabKey,
      { page: validPage, pageSize, scrollTop: 0, scrollLeft },
      { renderTabs: false, renderSidebar: false }
    );
  }

  // Update global pagination state
  /** @type {any} */
  const win = window;
  if (typeof win.updateState === "function") {
    win.updateState({ currentPage: validPage, pageSize }, { renderTabs: false, renderSidebar: false });
  }

  if (Array.isArray(snapshot?.localData)) {
    const holder = document.createElement("template");
    holder.innerHTML = createDataTable(snapshot.localData, snapshot.columns, tabKey, {
      ...snapshot.options, page: validPage, currentPage: validPage, pageSize,
      totalRows: snapshot.localData.length, backendPaginated: false,
    });
    const replacement = holder.content.firstElementChild;
    wrapper.replaceWith(replacement);
    if (typeof initializeTableEvents === "function") initializeTableEvents(replacement);
    if (typeof window.applyTabViewStateToWrapper === "function") window.applyTabViewStateToWrapper(replacement, tabKey);
    restorePageSizeFocus(replacement);
    return;
  }

  // The response replaces this snapshot and is authoritative for effective sizes.
  const currentState =
    typeof win.getCurrentState === "function" ? win.getCurrentState() : {};
  if (tabKey && win.vscode) {
    wrapper.dataset.paginationPending = "true";
    win.vscode.postMessage({
      type: "getTableData", tableName: tabKey, page: validPage, pageSize,
      key: currentState.encryptionKey || "",
    });
  }
}

/**
 * The previous table's rows stay on screen until the open table's rows arrive. The extension
 * answers only the last request, so reading the previous table again would cancel the open one.
 */
function belongsToOpenTable(wrapper) {
  const state = typeof window.getCurrentState === "function" ? window.getCurrentState() : {};
  const openTable = state.activeTable || state.selectedTable;
  return !openTable || openTable === wrapper.dataset.table;
}

/** The page, or page size, that waits until a cell is saved, or for the second click of a double-click. */
let waitingNavigation;

/** Navigation must not invalidate the identity needed by a delayed blur save. */
function tableNavigationBlockedByEdit(wrapper, tryAgain) {
  clearTimeout(waitingNavigation); // the last page that was asked for opens, also if it does not have to wait
  const tableId = wrapper.getAttribute("data-table-id");
  const pendingEdits = window.__pendingCellEdits;
  const hasPendingSave = pendingEdits instanceof Map && Array.from(pendingEdits.values())
    .some(edit => edit.tableId === tableId);
  if (!hasPendingSave && !wrapper.querySelector(".data-cell.editing, .data-cell.saving")) return false;
  // Native select/page inputs have already changed by the time their event fires.
  const select = wrapper.querySelector(".page-size-select");
  if (select) select.value = wrapper.getAttribute("data-page-size") || "100";
  const pageInput = wrapper.querySelector(".page-input");
  const resetPageInput = () => { if (pageInput) pageInput.value = wrapper.getAttribute("data-current-page") || "1"; };
  if (pageInput !== document.activeElement) resetPageInput();
  if (tryAgain && !openCellInputs(wrapper).length) {
    // The click has also left the cell, so it is saved by itself. If that is refused, the next try says so.
    waitingNavigation = setTimeout(() => {
      // The rows have been read again after the save.
      const shown = Array.from(document.querySelectorAll(".enhanced-table-wrapper"))
        .find(candidate => candidate.dataset.table === wrapper.dataset.table);
      if (shown) tryAgain(shown);
    }, 100);
  } else if (hasPendingSave) {
    if (typeof showError === "function") showError("Wait for the cell update to finish before changing pages.");
  } else {
    resetPageInput();
    pageInput?.blur(); // the page was asked for with Enter
    askToFinishEditing(wrapper, "Save or cancel the cell edit before changing pages.");
  }
  return true;
}

/** The cells that stay open until they are saved or cancelled. One that has only just lost the focus is saved by itself. */
function openCellInputs(wrapper) {
  return Array.from(wrapper.querySelectorAll(".data-cell.editing:not(.saving):not([data-save-due]) .cell-input"));
}

/** Say that an open cell has to be saved or cancelled first, and go there. */
function askToFinishEditing(wrapper, message) {
  const open = openCellInputs(wrapper);
  const focused = document.activeElement;
  // A row that a search hides must stay hidden, or it could be selected and deleted with the rows found.
  const input = open.find((candidate) => candidate === focused) ||
    open.find((candidate) => candidate.closest("tr").style.display !== "none");
  if (typeof showError === "function") showError(open.length && !input ? `${message} The search hides the open cell.` : message);
  if (!input) return;
  const cell = /** @type {any} */ (input.closest(".data-cell"));
  if (!cell.hasAttribute("data-outdated") || !cell.__question.shown?.isConnected) {
    // If Escape is the first key pressed after this, it closes the message and not also the cell. But a question on screen says that it does.
    window.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && document.querySelector(".notification")) event.preventDefault();
    }, { capture: true, once: true });
  }
  // Reloading a large database can end while the user is typing in another cell, in the search box or elsewhere in VS Code.
  if (document.hasFocus() && !focused.matches('input:not([type="checkbox"])')) input.focus({ preventScroll: true });
  showOpenCell(input);
}

/**
 * Update pagination controls after data change
 * @param {Element} tableWrapper - Table wrapper element
 * @param {Array} data - New data array
 * @param {number} currentPage - Current page number
 * @param {number} pageSize - Page size
 */
function updatePaginationControls(tableWrapper, data, currentPage, pageSize) {
  if (!tableWrapper) {
    return;
  }

  const wrapper = /** @type {HTMLElement} */ (tableWrapper);
  const totalRows = data.length;
  const totalPages = Math.ceil(totalRows / pageSize);

  // Update data attributes
  wrapper.dataset.totalRows = totalRows.toString();
  wrapper.dataset.currentPage = currentPage.toString();
  wrapper.dataset.pageSize = pageSize.toString();

  // Update visible rows info
  const startIndex = (currentPage - 1) * pageSize;
  const endIndex = Math.min(startIndex + pageSize, totalRows);

  const visibleRowsSpan = tableWrapper.querySelector(".visible-rows");
  if (visibleRowsSpan) {
    visibleRowsSpan.textContent = `Showing ${
      startIndex + 1
    }-${endIndex} of ${totalRows.toLocaleString()} rows`;
  }

  // Update records info
  const recordsValue = tableWrapper.querySelector(".records-info .stat-value");
  if (recordsValue) {
    recordsValue.textContent = totalRows.toLocaleString();
  }

  // Update pagination controls
  const paginationContainer = tableWrapper.querySelector(".table-pagination");
  if (paginationContainer && totalPages > 1) {
    const tableId = wrapper.dataset.tableId || "unknown";
    paginationContainer.innerHTML = createPaginationControls(
      currentPage,
      totalPages,
      tableId
    );

    // Re-initialize pagination events for new controls
    if (typeof initializeTableEvents !== "undefined") {
      const paginationControls = tableWrapper.querySelector(
        ".pagination-controls"
      );
      if (paginationControls) {
        paginationControls.addEventListener("click", (e) => {
          const target = /** @type {HTMLElement} */ (e.target);
          if (target && target.classList.contains("pagination-btn")) {
            const action = target.dataset.action;
            const page = target.dataset.page;

            if (action || page) {
              handlePagination(tableWrapper, action || "goto", page || "1");
            }
          }
        });
      }
    }
  }

  // Update page size selector
  const pageSizeSelect = tableWrapper.querySelector(".page-size-select");
  if (pageSizeSelect) {
    pageSizeSelect.innerHTML = createPageSizeOptions(pageSize, Number(wrapper.dataset.maxTablePageSize));
  }

  // Update page input
  const pageInput = tableWrapper.querySelector(".page-input");
  if (pageInput) {
    /** @type {HTMLInputElement} */ (pageInput).value = currentPage.toString();
    /** @type {HTMLInputElement} */ (pageInput).max = totalPages.toString();
    // Add event listener for Enter key and blur
    pageInput.addEventListener("keydown", function (e) {
      if (e.key === "Enter") {
        const val = parseInt(pageInput.value, 10);
        if (!isNaN(val)) {
          updateTablePage(tableWrapper, val);
        }
      }
    });
    pageInput.addEventListener("blur", function () {
      const val = parseInt(pageInput.value, 10);
      if (!isNaN(val)) {
        updateTablePage(tableWrapper, val);
      }
    });
  }
}

/** Selection belongs to a rendered snapshot; replaced tables release their state. */
const tableSelections = new WeakMap();
const pendingRowDeletions = new Map();
let rowDeletionSequence = 0;

function getTableSnapshot(wrapper) {
  return getTableDataStash().get(wrapper?.getAttribute("data-table-id")) || null;
}

function getSelectionStore(wrapper) {
  if (!tableSelections.has(wrapper)) tableSelections.set(wrapper, new Set());
  return tableSelections.get(wrapper);
}

function toggleRowSelection(wrapper, globalIndex) {
  setRowSelection(wrapper, globalIndex, !getSelectionStore(wrapper).has(globalIndex));
}

function setRowSelection(wrapper, globalIndex, selected) {
  if (wrapper.dataset.deletePending || !Number.isInteger(globalIndex)) return;
  const selection = getSelectionStore(wrapper);
  if (selected) selection.add(globalIndex);
  else selection.delete(globalIndex);
  updateSelectedUI(wrapper);
}

function clearSelection(wrapper) {
  if (!wrapper) return;
  getSelectionStore(wrapper).clear();
  updateSelectedUI(wrapper);
}

/** The table only shows the size of a blob, so the user can't see that its bytes have changed. */
function isSameValue(a, b) {
  if (!ArrayBuffer.isView(a) || !ArrayBuffer.isView(b)) return JSON.stringify(a) === JSON.stringify(b);
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index++) { // much faster than every()
    if (a[index] !== b[index]) return false;
  }
  return true;
}

/** What stands for a BLOB or a long text when rows are compared. The one in src/databaseService.ts has to give the same. */
function shortenValue(value) {
  if (!ArrayBuffer.isView(value) && !(typeof value === "string" && value.length > 100)) return value;
  let [first, second] = [1, 1];
  for (let index = 0; index < value.length; index++) {
    const unit = typeof value === "string" ? value.charCodeAt(index) : value[index];
    first = Math.imul(first ^ unit, 0x01000193);
    second = Math.imul(second ^ unit, 0x5bd1e995);
  }
  return `${typeof value} ${value.length} ${first} ${second}`;
}

/**
 * Select the rows that were selected in the table that this one replaces, unless they have changed, or were edited here
 * and are now left out by the search: nobody expects those to be deleted with the others.
 */
function keepRowSelection(wrapper, replacedWrapper) {
  const selection = getSelectionStore(replacedWrapper);
  const before = getTableSnapshot(replacedWrapper);
  const now = getTableSnapshot(wrapper);
  if (!selection.size || !before?.rowIdentities || !now?.rowIdentities) return;
  // The rows of a view have no identity. They can only be exported, so one that shows the same in the same place will do.
  const keyOf = (snapshot, index) => JSON.stringify(snapshot.rowIdentities[index]?.parts ?? snapshot.startIndex + index);
  const selectedRows = new Map(Array.from(selection, index => index - before.startIndex)
    .map(index => [keyOf(before, index), before.pageData[index]]));
  const visible = new Set(getVisibleRowGlobalIndices(wrapper));
  now.rowIdentities.forEach((_, index) => {
    if (!visible.has(now.startIndex + index)) return;
    const row = selectedRows.get(keyOf(now, index));
    const other = now.pageData[index];
    if (row && row.length === other?.length && row.every((value, column) => isSameValue(value, other[column]))) {
      getSelectionStore(wrapper).add(now.startIndex + index);
    }
  });
  updateSelectedUI(wrapper);
}

/** Logical filtered page, including rows outside the virtual viewport. */
function getVisibleRowGlobalIndices(wrapper) {
  const vs = wrapper.__virtualTableState;
  if (vs?.enabled && Array.isArray(vs.order)) {
    return vs.order.map(index => vs.startIndex + index);
  }
  return Array.from(wrapper.querySelectorAll("tr.resizable-row"))
    .filter(row => row.style.display !== "none")
    .map(row => Number(row.getAttribute("data-row-index")))
    .filter(Number.isInteger);
}

function syncVisibleRowSelection(wrapper) {
  const selection = getSelectionStore(wrapper);
  const pending = !!wrapper.dataset.deletePending;
  wrapper.querySelectorAll("tr.resizable-row").forEach(row => {
    const selected = selection.has(Number(row.getAttribute("data-row-index")));
    row.classList.toggle("selected", selected);
    const checkbox = row.querySelector(".row-select-checkbox");
    if (checkbox) {
      checkbox.checked = selected;
      checkbox.disabled = pending;
    }
  });
}

/** Refresh counts/actions when selection or logical row membership changes. */
function updateSelectionSummary(wrapper) {
  const selection = getSelectionStore(wrapper);
  const pending = !!wrapper.dataset.deletePending;
  const vs = wrapper.__virtualTableState;
  let visibleCount;
  let selectedCount = 0;
  if (vs?.enabled && Array.isArray(vs.order)) {
    visibleCount = vs.order.length;
    if (selection.size) {
      for (const sourceIndex of vs.order) {
        if (selection.has(vs.startIndex + sourceIndex)) selectedCount++;
      }
    }
  } else {
    const visible = getVisibleRowGlobalIndices(wrapper);
    visibleCount = visible.length;
    if (selection.size) {
      for (const index of visible) if (selection.has(index)) selectedCount++;
    }
  }
  const selectAll = wrapper.querySelector(".select-all-checkbox");
  if (selectAll) {
    selectAll.checked = visibleCount > 0 && selectedCount === visibleCount;
    selectAll.indeterminate = selectedCount > 0 && selectedCount < visibleCount;
    selectAll.disabled = pending || visibleCount === 0;
  }
  const info = wrapper.querySelector(".selected-info");
  if (info) {
    info.textContent = selection.size ? `${selection.size} selected` : "";
    info.setAttribute("aria-live", "polite");
  }
  wrapper.querySelector(".table-controls")?.classList.toggle("has-selection", selection.size > 0);
  wrapper.querySelectorAll(".table-action-btn-selection").forEach(button => {
    button.disabled = pending;
  });
}

function updateSelectedUI(wrapper) {
  syncVisibleRowSelection(wrapper);
  updateSelectionSummary(wrapper);
}

/** Return every identity or fail closed; never silently delete a subset. */
function getSelectedRowIdentities(wrapper, indices = Array.from(getSelectionStore(wrapper))) {
  const stash = getTableSnapshot(wrapper);
  // refreshAfterEdit: newer rows are already waiting to be shown.
  if (!stash || stash.identitiesInvalid || stash.outdated || wrapper.dataset.refreshAfterEdit ||
      !Array.isArray(stash.rowIdentities)) return [];
  const identities = indices.map(index => stash.rowIdentities[index - stash.startIndex]);
  if (identities.some(identity => !identity || !Array.isArray(identity.parts) || !identity.parts.length)) return [];
  return identities;
}

/** Ask for the rows of this page again. With preserveEditing, the new rows wait while a cell is open. */
function requestTableSnapshot(wrapper, totalRows, preserveEditing = false) {
  if (!wrapper?.isConnected || !window.vscode?.postMessage) return;
  if (!belongsToOpenTable(wrapper)) return;
  const pageSize = Number(wrapper.dataset.pageSize) || 100;
  let page = Number(wrapper.dataset.currentPage) || 1;
  // A DELETE may fire triggers that remove additional rows. Only a fresh
  // database count can determine which page still exists after the mutation.
  if (Number.isSafeInteger(totalRows) && totalRows >= 0) {
    page = Math.min(page, Math.max(1, Math.ceil(totalRows / pageSize)));
  }
  if (!preserveEditing) wrapper.dataset.paginationPending = "true";
  const state = typeof getCurrentState === "function" ? getCurrentState() : {};
  window.vscode.postMessage({
    type: "getTableData", tableName: wrapper.dataset.table,
    page, pageSize, key: state.encryptionKey || "", preserveEditing,
  });
}

/** Confirm a snapshot of stable identities, then submit it once. */
function confirmRowDeletion(wrapper, indices) {
  if (!tableAllowsRowDeletion(wrapper) || wrapper.dataset.deletePending || !indices.length) return;
  if (wrapper.querySelector(".data-cell.editing, .data-cell.saving")) {
    askToFinishEditing(wrapper, "Finish editing before deleting rows.");
    return;
  }
  const identities = getSelectedRowIdentities(wrapper, indices);
  if (identities.length !== indices.length) {
    if (typeof showError === "function") showError("Row identities changed or are unavailable. Refresh the table before deleting.");
    return;
  }
  const snapshot = getTableSnapshot(wrapper);
  const fingerprint = JSON.stringify(identities);
  const submit = () => {
    if (wrapper.dataset.deletePending || !tableAllowsRowDeletion(wrapper)) return;
    if (!wrapper.isConnected || snapshot !== getTableSnapshot(wrapper) ||
        fingerprint !== JSON.stringify(getSelectedRowIdentities(wrapper, indices)) ||
        wrapper.querySelector(".data-cell.editing, .data-cell.saving")) {
      if (typeof showError === "function") showError("The table changed. Select the rows again before deleting.");
      return;
    }
    if (!window.vscode?.postMessage) {
      if (typeof showError === "function") showError("Cannot communicate with extension");
      return;
    }
    const requestId = `delete-rows-${Date.now()}-${++rowDeletionSequence}`;
    const state = typeof getCurrentState === "function" ? getCurrentState() : {};
    wrapper.dataset.deletePending = requestId;
    pendingRowDeletions.set(requestId, { wrapper, tableName: wrapper.dataset.table });
    updateSelectedUI(wrapper);
    window.vscode.postMessage({
      type: "deleteRows", tableName: wrapper.dataset.table,
      rowIdentities: JSON.parse(fingerprint), requestId, key: state.encryptionKey || "",
      expectedRows: indices.map(index => snapshot.pageData[index - snapshot.startIndex]),
    });
  };
  if (typeof showEnhancedConfirmDialog === "function") {
    showEnhancedConfirmDialog(`Delete ${indices.length} row${indices.length === 1 ? "" : "s"}?`, submit, wrapper.dataset.table, null);
  }
}

function tableAllowsRowDeletion(wrapper) {
  const capability = wrapper?.dataset.deletable;
  return wrapper?.dataset.editable === "true" && (capability === undefined || capability === "true");
}

function deleteSelectedRows(wrapper) {
  confirmRowDeletion(wrapper, Array.from(getSelectionStore(wrapper)));
}

/** Match responses to the originating snapshot, even after a tab switch. */
function handleRowsDeletionResult(message, success) {
  const pending = pendingRowDeletions.get(message.requestId);
  if (!pending || pending.tableName !== message.tableName) return;
  pendingRowDeletions.delete(message.requestId);
  const wrapper = pending.wrapper;
  if (wrapper.dataset.deletePending === message.requestId) delete wrapper.dataset.deletePending;
  if (success) {
    clearSelection(wrapper);
    const stash = getTableSnapshot(wrapper);
    if (stash) stash.identitiesInvalid = true;
    if (typeof showSuccess === "function") showSuccess(`Deleted ${message.changes} row${message.changes === 1 ? "" : "s"}.`);
    // Rows that were on their way before the deletion can have replaced the table meanwhile. In the new one, a cell can be open.
    requestTableSnapshot(wrapper.isConnected ? wrapper : Array.from(document.querySelectorAll(".enhanced-table-wrapper"))
      .find(candidate => candidate.dataset.table === message.tableName), message.totalRows, !wrapper.isConnected);
  } else {
    updateSelectedUI(wrapper);
    if (typeof showError === "function") showError(message.message || "Could not delete rows.");
  }
}

// Make functions available globally for cross-module access
if (typeof window !== "undefined") {
  /** @type {any} */ (window).createDataTable = createDataTable;
  /** @type {any} */ (window).filterTable = filterTable;
  /** @type {any} */ (window).sortTableByColumn = sortTableByColumn;
  /** @type {any} */ (window).toggleColumnPin = toggleColumnPin;
  /** @type {any} */ (window).updatePinnedColumnPositions =
    updatePinnedColumnPositions;
  /** @type {any} */ (window).handlePagination = handlePagination;
  /** @type {any} */ (window).handlePageSizeChange = handlePageSizeChange;
  /** @type {any} */ (window).updateTablePage = updateTablePage;
  /** @type {any} */ (window).updatePaginationControls =
    updatePaginationControls;
  /** @type {any} */ (window).createPaginationControls =
    createPaginationControls;
  /** @type {any} */ (window).renderTableRows = renderTableRows;
  /** @type {any} */ (window).initializeVirtualTable = initializeVirtualTable;
  /** @type {any} */ (window).refreshVirtualTable = refreshVirtualTable;
  /** @type {any} */ (window).updateTableWidthFromCols =
    updateTableWidthFromCols;
  /** @type {any} */ (window).updateRowMultilineForRow =
    updateRowMultilineForRow;
  /** @type {any} */ (window).updateRowMultilineForTable =
    updateRowMultilineForTable;
  /** @type {any} */ (window).getSelectionStore = getSelectionStore;
  /** @type {any} */ (window).toggleRowSelection = toggleRowSelection;
  /** @type {any} */ (window).setRowSelection = setRowSelection;
  /** @type {any} */ (window).clearSelection = clearSelection;
  /** @type {any} */ (window).updateSelectedUI = updateSelectedUI;
  /** @type {any} */ (window).getSelectedRowIdentities = getSelectedRowIdentities;
  /** @type {any} */ (window).deleteSelectedRows = deleteSelectedRows;
  window.getVisibleRowGlobalIndices = getVisibleRowGlobalIndices;
  window.confirmRowDeletion = confirmRowDeletion;
  window.handleRowsDeletionResult = handleRowsDeletionResult;
  /** @type {any} */ (window).TABLE_ROW_HEIGHT_DEFAULT = DEFAULT_ROW_HEIGHT;
  /** @type {any} */ (window).TABLE_ROW_HEIGHT_MULTILINE = MULTILINE_ROW_HEIGHT;
  /** @type {any} */ (window).TABLE_CELL_LINE_HEIGHT = CELL_LINE_HEIGHT;
  /** @type {any} */ (window).TABLE_CELL_VERTICAL_PADDING =
    CELL_VERTICAL_PADDING;
}
