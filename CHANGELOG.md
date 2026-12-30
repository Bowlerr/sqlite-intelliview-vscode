# Change Log

## [Unreleased]

### Changed

- While rows are selected, Export Selected and Delete Selected take the place of the record and column counts in the toolbar above the table.

### Fixed

- Suggestions in the SQL editor now show their icons. They were empty squares, because the page did not allow the editor's own icon font.
- The SQL editor now marks characters outside quoted text that are invisible or easy to confuse, such as a non-breaking space copied from a web page. This needs a web worker, which could never start inside VS Code. The page also logged an error 30 seconds after a database was opened.
- The suggestions in the SQL editor and the box with details beside them are now shown in full. The edge of the panel cut them off, in a narrow editor so far that the names could not be read. The text in the box also sat too low.
- The SQL editor now shows partly transparent colors of the theme. They were bright red, such as the border of the suggestions in most themes and selected text in Monokai. The text of the suggestions has the colors of the theme now, too.
- The SQL editor can now be read in the light high contrast theme. It had the colors for a black background, so numbers were white on white.
- The SQL editor now also suggests tables when the first letters of the name are already there, for example after you close the suggestions and press Ctrl+Space. Before, tables only appeared right after a word like FROM and a space. Tables are no longer suggested after words like DESC, where Enter could write the name of a table instead of LIMIT.
- Clicking Execute Query no longer freezes the page when the SQL editor holds a long script, moves the cursor to the start, or empties the undo history.
- Running a query with Cmd+Enter on a Mac, or Ctrl+Enter on Windows and Linux, no longer adds an empty line to the SQL.
- The Schema, Query, Data, and ER Diagram tabs now stay in reach in a narrow editor. They move closer together and then take two rows. Before, the ER Diagram tab could end up outside the page, where it could not be clicked. A wide list of tables now gives way so that the tabs keep some room.
- High contrast themes now show which tab is active, and give the Generate ER Diagram, Retry, and Try Again buttons a visible edge.
- The ER diagram now shows its Zoom In, Zoom Out, Reset, Fit, and Export PNG buttons, in a bar above the drawing. They were always hidden and could not have worked. Export PNG saves the whole diagram in the colors of your theme.
- A new Refresh button above the ER diagram draws it again with the tables as they are now. Before, a table that was added later appeared only after you closed the file and opened it again.
- The ER diagram of an encrypted database no longer fails with "Database appears to be encrypted" after another program has changed the file.
- The ER diagram now stays fitted when the editor gets narrower or lower, until you zoom or move it. Before, tables ended up outside the page. A diagram that is drawn while another tab is open is now fitted when you come back.
- Tables and lines in the ER diagram now keep their colors after the pointer has moved over a table.
- For a database without tables, the ER Diagram tab now says so. Before, it stayed empty.
- The button under an ER diagram error now tries again. Before, depending on the error, it did nothing or only repeated the message.
- Text typed in a cell is now saved to the table it was typed in, even if you open another table or close the table's tab without pressing Enter. Before, it could be saved to the row with the same key in the other table, or be lost. The message about an invalid escape now also says that the cell was not saved.
- Text typed in a cell is now saved in full if you double-click another cell of the same table without pressing Enter. Before, it could be lost, the second cell might not open, or only the first letters typed there were saved, because the table was drawn again after the first save. A change to the file by another program no longer interrupts an open cell either.
- Saving a cell no longer replaces a newer value that another program or a trigger wrote there after the cell was read. The cell stays open and a message shows the newer value until you decide: press Enter again to replace it, or Escape to keep it.
- Saving a cell or deleting rows no longer removes what another program has written to the file since it was read. Those changes are now read first, and yours is added to them. If another program has changed a row that you are deleting, nothing is deleted and a message says so. If something else in the row that you are editing has changed, and it may be another row by now, you are asked before it is changed. In a database in WAL mode, your own change could get lost as well. All of this also applies to encrypted databases.
- If you end WAL mode in the SQL editor (`PRAGMA journal_mode=DELETE`) while another program has the database open, an edit is now refused until that program closes it. Before, the edit was saved, and what other programs wrote after that could damage the file. In an encrypted database, the SQL editor can't change this setting.
- After you close a Source Control diff of a database, its normal tab shows new changes to the file again. If a database is open in more than one tab, each now keeps its own table up to date, also when you edit or reload it in another tab.
- The older side of a Source Control diff now shows the older content and is read-only. Before, both sides showed the current file, and an edit on the older side changed that file.
- Changes by other programs now also appear if you open a database through a symbolic link, if the name of its file contains brackets or braces, or if you entered the key of an encrypted database with the command "Connect with SQLCipher Key". Through a symbolic link, the newest content of a database in WAL mode was missing from the start.
- A cell whose text could not be saved now stays open when you double-click another cell, so you can still correct the text. Before, the cell closed and the text was lost.
- If a cell with text that could not be saved is out of view, changing the page, deleting rows, or refreshing the table now takes you to it, or says that the search hides it. Before, you had to find the cell yourself, and refreshing seemed to do nothing.
- Text typed in a cell of a long table is no longer lost when you scroll, sort, search, or resize a row. On a page with 300 rows or more, scrolling by a single row could be enough to close the cell. It now stays open until it is saved or cancelled, however far you scroll, and typing, pasting, or cutting brings it back into view.
- After you change the key of a row, you can save another cell in that row right away. Before, this failed while the new key was still being saved, for example in a large database.
- After you save a cell, the table or view on screen now shows the saved data. Before, one that you opened right after typing could keep its old values, because the cell was saved a moment later. Deleted rows no longer stay on screen if another program changed the file at the same moment. The total number of rows in other tables is also right again when a trigger adds or removes rows, and text that could not be saved no longer stays on screen as if it were stored.
- A query result that arrives while you type in a cell now waits in its own tab. Before, it closed the cell, and only the letters typed so far were saved.
- When the rows are read again after a save or a change by another program, the search box, the page number and the custom page size keep the focus and what you typed, and the list of page sizes stays open. A table that you are scrolling no longer jumps, and a scrolled table no longer shows its first rows for a moment. Refreshing the table or reloading the database no longer takes you back to the first row either, also if you do it on another tab of the page.
- Text typed in a cell is now also saved when you close the editor or VS Code, or move the editor to a new window, without pressing Enter. Before, it was lost without a message. If the text can't be saved, a message now says why.
- Text that could not be saved now also stays in its cell when you open another table or run a query and come back, go to another tab of the page and back, click the table or its tab again, close another table's tab, or reload the database. Before, it was lost. When you come back from the Schema tab, the table is now also on the same page of rows as before.
- Next and the other page buttons, and the page size, now work with one click while you are typing in a cell. The cell is saved first. Before, the first click only brought up a message.
- Escape no longer closes a cell that is already being saved, because the save can't be stopped any more. Before, your next change to that cell was refused as if another program had changed it.
- Enter and Escape no longer end an edit while you are composing Japanese or Chinese text. Before, Enter saved the cell too early and Escape threw the text away.
- If you close or reload a database while an edit or a deletion is still being saved, it is now completed.
- Double-clicking a cell now opens that cell even if you pause between the two clicks while a cell in a row with several lines is open. Before, the first click changed the height of that row and moved the rows below it, so the second click landed on a different row. If you type a page number and then double-click a cell, that cell opens too, not one on the other page.
- Selected rows now stay selected when the rows are read again after a save or a change by another program, also while a search is active, unless a row itself has changed or your edit has taken it out of the search. Double-clicking a word, or dragging the mouse out of an open cell, no longer leaves its row selected.
- A long table no longer turns blank further down after you made its first row higher, and no longer keeps redrawing itself at its end if its rows have different heights.
- Typing in a cell that you have scrolled away now brings it back beside the pinned columns, not under them. The editor of a cell no longer covers the whole row after its column was pinned and unpinned.
- A click on a row's checkbox right after you click into the page number box now selects the row. Before, it was lost, because leaving the box loaded the page again even if the number was still the same.
- A table called `schema` now works like any other table. Before, only its first page of rows could be reached, and an open cell in it could close while you were typing. Tables with "schema" or "query" somewhere in their names, such as `schema_migrations`, now have the full right-click menu too.
- Double-clicking a cell now opens that cell for editing at every editor width. The first click could change the height of the toolbar above the table, which moved the rows, so the second click landed on a different row. The toolbar now keeps its height when a row is selected, the search box loses focus, or the custom page-size box closes.
- Names, file paths and error messages now appear as plain text, in the page and in VS Code's own messages and lists. Before, some were shown wrongly or cut off, and a table with a quote or a backslash in its name could have a tab that was not highlighted, or that could not be switched to or closed. Long names in messages and in the ER diagram's pop-up and error box now wrap instead of running out of the box. Messages fit into a narrow editor, and a very long one scrolls instead of filling the window.
- The cancel button of a cell no longer saves the text. It did when it was pressed for longer than a moment, pressed near its right edge, or reached with the Tab key. Enter now works on the cancel and save buttons, and Escape cancels from them too. A double-click on one of them no longer opens the cell again. A cell also stays open when another window or another part of VS Code takes the focus only for an instant, and you can go on typing.
- The message for a cell that could not be saved now says "Failed to update cell" once instead of three times, and always gives the whole reason.
- Saving an edit could leave an encrypted (SQLCipher) database empty. Now the new content is checked first, and only a complete one replaces the old. If a save fails, the file stays as it was and a message says so, even if its tab is already closed. If a drive is unplugged in the middle of a save, the message says where a copy of the old content is.
- Encrypted databases no longer leave decrypted copies in the temporary folder. A copy now exists only while `sqlcipher` reads or writes the database, and only your user account can open it. Earlier versions could leave files named `decrypted_*.db` there. You can delete them after restarting VS Code.
- An edit to an encrypted database now keeps its `user_version`, `application_id` and WAL mode, and the permissions of the file. Before, it reset them.
- An encrypted database in WAL mode is no longer reloaded again and again while nobody changes it. If another program changes a large encrypted database every few seconds, the changes now appear while it goes on.
- A query no longer fails with "Database appears to be encrypted" while the database is being reloaded.
- A database that is not encrypted now opens even if a key was entered for it, for example because another program has decrypted the file since. A message then says that edits are saved unencrypted. Before, it failed with "Invalid encryption key provided".
- **Connect with SQLCipher Key** now reads a database again if another program has changed it, even if `sqliteIntelliView.walMonitoring` is off. Before, the editor could keep the old content, and the next edit wrote that back to the file.
- Starting a cell edit no longer logs a `tables is not defined` error.
- Opening a table that can't be loaded, such as an FTS5 full-text table, now says so in the Data tab and gives the reason. The previous table's rows used to stay on screen under the new tab, where Delete Selected still deleted from the previous table.
- If another program deletes the open table or makes it unreadable, the Data tab now says so too. The old rows used to stay, with editing and Delete Selected still on.
- If only one page of a table can't be loaded, the page on screen now stays in use. Its rows couldn't be edited any more, and Next skipped the failed page.
- When the file changes, the open table is now updated even if its rows can't be counted.
- Switching tables, or going to another tab of the page, right after scrolling no longer loses the scroll position.
- Renaming a query result no longer puts its tab above the rows of the open table. The open tab now stays open, and Escape closes the name box.
- A table that takes long to open now shows that it is loading. The previous table's rows used to stay under its tab, and turning a page in them kept the new table from opening.
- If a table's columns can't be read, the Schema tab now says so and gives the reason. It used to keep showing the previous table's columns.

## [0.5.3] - 2026-12-23

### Added

- A Sponsor link on the extension's Marketplace page and on its page in VS Code.

## [0.5.2] - 2026-10-26

### Fixed

- Restore the README in VS Code's installed-extension Details tab by excluding a conflicting `readme` directory from the package. The setup guides remain available through their GitHub links.

## [0.5.1] - 2026-10-24

### Fixed

- Resize the extension icon to 1024 × 1024 pixels to meet Visual Studio Marketplace requirements while preserving the chosen artwork.

## [0.5.0] - 2026-10-24

### Added

- Row checkboxes, selection counts, filtered-page select-all, and selected-row CSV export.
- Centered, theme-aware checkboxes with a full-cell click target and keyboard support; deletion dialogs contain and restore keyboard focus.
- Atomic deletion of selected rows using stable identities, with one transaction and file save for the entire selection. Selected rows removed by triggers or cascades count toward the batch; stale, replaced, or renamed selected identities reject the entire operation.
- Configurable query-result and table-page limits, custom page sizes, and an explicit notice when query results are truncated. Internal schema reads remain complete regardless of the query limit.
- Automated webview regression tests in CI and a Node-only database test command for local development.
- A database-and-eye extension logo, a matching README banner, and clearer installation, feature, and demo sections.

### Fixed

- Control characters and literal backslashes display as reversible escapes and survive cell editing. Invalid escape sequences are rejected without writing.
- ER diagrams and schema metadata load for FTS5 virtual tables even when the bundled query engine lacks the FTS5 module. Query execution against FTS5 remains unsupported by that engine.
- Selection controls preserve sorting, pinning, copying, pagination, and BLOB/composite row identities. Stale selections are invalidated before destructive operations.
- CSV export preserves raw newlines, carriage returns, whitespace, and literal `NULL` strings.
- Embedded NUL characters and padded numeric-looking text survive reads, edits, and reloads without truncation or unwanted conversion.
- Large SQLite INTEGER values remain exact and distinct from identical-looking TEXT during edits, deletion, queries, and foreign-key navigation.
- Pagination preserves active edits and pending saves; filtering and sorting use stored values consistently across regular and virtual tables.
- Deletion refreshes counts across affected tables and clamps pagination using the actual remaining rows, including additional trigger or cascade deletions. Virtual scrolling spacers cannot target a data row for deletion.
- Switching tables during a queued or saving deletion refreshes the destination after the write, while preserving any active edit. Virtual tables retain selection, export, and supported cell editing while unsupported row deletion is disabled.
- Virtual scrolling updates selection only for rendered rows, avoiding full-page scans on each viewport change.
- Saving or restoring a database preserves its foreign-key, recursive-trigger, read-only, and check-constraint settings.
- Schema metadata remains fully visible with small page caps; separate query executions retain their own tabs and valid pagination.
- Lint no longer changes source files during validation. Extension packages exclude local databases, SQL fixtures, and test/development files.

## [0.4.10] - 2026-07-12

### Added

- Built-in recognition for `.db3`, `.s3db`, and `.sl3` databases, with case-insensitive matching for all supported SQLite extensions.
- `sqliteIntelliView.additionalFileExtensions` for recognizing custom SQLite filename extensions in commands and file pickers.

### Fixed

- Fixed a critical data-integrity bug where cell edits could update a different database row when grid position and SQLite scan order diverged after sorting, filtering, pagination, or virtual scrolling.
- Cell updates now use stable declared primary-key identities (including text and composite keys) or SQLite `rowid`, bind all values, and require exactly one changed row before reporting success.
- **Breaking:** Tables for which SQLite IntelliView cannot derive a stable row identity are now read-only instead of allowing potentially unsafe edits. Normal `rowid` tables remain editable. For tables whose SQLite `rowid` aliases are shadowed, define a non-null primary key to restore editing. Views remain read-only. Primary-key edits retain the original identity for the update and refresh it after saving.

## [0.4.9] - 2026-04-27

### Changed

- Refactored webview component styling to use shared SQLite/VS Code theme variables across sidebar, tables, tabs, buttons, notifications, dropdowns, dialogs, and diagrams.
- Updated the embedded Monaco SQL editor to dynamically follow VS Code theme changes.

### Fixed

- Improved text contrast in the sidebar table list and selected/hovered items across light, dark, and high-contrast themes.
- Replaced the query editor current-line red outline/background behavior with a subtle neutral highlight.

## [0.4.8] - 2026-02-22

### Fixed

- Removed debug launch configuration overrides from `.vscode/launch.json` (`preLaunchTask` and forced `PATH`) for the extension host launch config

## [0.4.7] - 2026-02-22

### Added

- Bundled cross-platform `sqlite3` CLI fallback binaries (Windows/macOS/Linux, x64/arm64) for WAL checkpoint support when no system `sqlite3` is on `PATH`
- New WAL/refresh settings: `sqliteIntelliView.walCheckpointMode` (`full`/`passive`/`off`) and `sqliteIntelliView.externalRefreshDebounceMs`
- Shared `src/webviewMessages.ts` message contracts and runtime guards for extension <-> webview messaging
- Webview settings payload (`defaultPageSize`, WAL settings, external refresh debounce) sent from the extension to support runtime UI behavior

### Changed

- WAL checkpointing now honors `walCheckpointMode` (and `walAutoCheckpoint` as a compatibility override) for `FULL`, `PASSIVE`, or disabled auto-checkpoint behavior
- WAL checkpoint CLI detection now prefers bundled `sqlite3` binaries and falls back to system `sqlite3`, with clearer warnings when no CLI is available
- External DB/WAL/SHM file watcher events now share a coalesced debounce window (configurable via `externalRefreshDebounceMs`) to reduce refresh storms
- Default table page size setting increased to `1000` (max increased to `100000`)
- Extension -> webview message sends in `databaseEditorProvider` now consistently use a typed helper for stronger payload shape checks during development
- README now documents WAL checkpoint mode, monitoring, and external refresh debounce settings

### Fixed

- Webview message validation now rejects malformed `updateCellData` messages missing `newValue` and `deleteRow` messages missing `rowId`
- `events.js` debug logging no longer throws if a received message cannot be `JSON.stringify`-ed (e.g., circular structures)
- Reduced noisy no-op “external change” notifications after WAL checkpoint/file-watcher bursts by deduping visible no-change delta notices

## [0.4.6] - 2026-01-29

### Added

- Warn when WAL files are detected but `sqlite3` is missing, to explain stale/empty data risk

### Changed

- SQLCipher decrypt/re-encrypt now uses cross-platform stdin execution instead of shell pipes

## [0.4.5] - 2026-01-28

### Fixed

- Only show per-cell scrollbars when content overflows (removes always-on black boxes)

## [0.4.4] - 2026-01-17

### Fixed

- Quote table names in schema/ER diagram PRAGMA calls so names with dots load correctly

## [0.4.3] - 2026-01-17

### Added

- 🔍 **Cell viewer dialog**: "Expand Cell" in the context menu opens a full-value viewer with copy for long text
- ↕ **Row expand/collapse**: Context menu action toggles multiline rows and persists row height per tab

### Changed

- 📐 **Table layout defaults**: Tables now derive width from default column sizes with multiline cell previews and scroll
- 🖱️ **Resizing UX**: Column/row resizing uses pointer events, auto-scroll near edges, and updates table width
- 🧰 **View state restores**: Column widths and row heights now refresh table width, multiline styling, and overflow indicators on load


## [0.4.2] - 2025-12-16

### Changed

- 🖼️ **Logo updated**: Replaced the extension icon/logo with a refreshed design (images/icon.png).

## [0.4.1] - 2025-12-15

### Added

- 📚 **README overhaul + GIF demos**: Updated documentation with a quick start guide, offline/security notes, optional CLI requirements (`sqlite3`/`sqlcipher`), and feature demos
- ↕️ **Per-tab sort persistence**: Remembers client-side column sort (by column name) per table tab and restores it when switching tabs
- 🧾 **Clear empty states**: New “no results on this page” messaging for table page search/filters (virtualized and non-virtual tables)

### Changed

- 🧭 **Pagination event handling**: Pagination controls now use delegated listeners so regenerated pagination HTML continues to work without re-binding
- 🔎 **Search UX wording**: Table search placeholder clarifies it searches the current page
- 📄 **Bigger page size options**: Added very large page-size choices for browsing huge tables

### Fixed

- 📤 **Export correctness**: CSV export now ignores non-data rows (empty-state, virtual spacer/loading rows)

## [0.4.0] - 2025-12-13

### ⚡ Performance, UX, and Reliability Improvements

### Added

- ⚡ **Large table rendering performance**: Virtualized table rendering for large pages to keep the DOM small and scrolling/snapping responsive
- 💾 **Per-tab view state persistence**: Remembers page/page size, search term, scroll position, pinned columns, column widths, and row heights per tab
- ⌨️ **New keyboard shortcuts**:
  - <kbd>Ctrl</kbd>/<kbd>Cmd</kbd>+<kbd>Shift</kbd>+<kbd>R</kbd>: Refresh database view (re-fetch tables/data)
  - <kbd>Ctrl</kbd>/<kbd>Cmd</kbd>+<kbd>Alt</kbd>/<kbd>Option</kbd>+<kbd>R</kbd>: Hard reload database connection (re-open from disk)
  - <kbd>/</kbd>: Focus table search (helpful when <kbd>Ctrl</kbd>/<kbd>Cmd</kbd>+<kbd>F</kbd> is intercepted by VS Code)
- 🧠 **Smarter backend caching**: Row counts, table info, and foreign keys are cached, with async updates sent to the webview when available
- 🧾 **Readable JSON cell viewer**: Right-click JSON cells to `View JSON` in a formatted viewer and `Copy Formatted JSON`
- 🖼️ **BLOB viewer + image thumbnails**: Image blobs show a small thumbnail; right-click blobs to `View Image/View Blob` and copy as Base64/Hex (or download)

### Changed

- 🧩 **Schema loading is now lazy**: Table schema is requested only when the Schema tab is opened (reduces unnecessary work on Data tab)
- 🧱 **Table layout + resizing improvements**:
  - Tables can expand horizontally for column resizing (uses `<colgroup>` to apply widths efficiently)
  - Resizing and cell-editing handlers are delegated to reduce per-row/per-cell listeners
  - Cell rendering is truncated for very large values while preserving originals for editing
- 🧼 **Webview state is kept small**: Large/non-serializable caches are excluded from persisted state and persistence is debounced to avoid slow startups
- 🗃️ **Database open/connect behavior**:
  - `Open Database` now opens with the custom editor (`vscode.openWith`)
  - Encrypted database connect command better targets the active database editor and reconnects the open webview

### Fixed

- 🧷 **Virtualized table compatibility**: Copy column/copy table-as-JSON, export, sorting/filtering, and FK highlight now work when virtualization is enabled
- 🔐 **VS Code API guards**: Safer checks for `window.vscode.postMessage` across webview scripts to prevent runtime errors outside VS Code


## [0.3.0] - 2025-11-22

### 🔄 Major WAL (Write-Ahead Logging) Support

### Added

- 🔄 **WAL (Write-Ahead Logging) Mode Support**: Full support for databases using WAL journaling mode
  - Automatic detection of `.db-wal` and `.db-shm` files
  - Automatic checkpoint of WAL files before opening databases to ensure up-to-date data
  - Real-time monitoring of WAL file changes with automatic refresh
  - Retry logic with exponential backoff for handling locked databases
  - Support for encrypted databases (SQLCipher) with WAL mode
  - Configurable WAL behavior via settings:
    - `sqliteIntelliView.walAutoCheckpoint`: Enable/disable automatic checkpointing (default: true)
    - `sqliteIntelliView.walMonitoring`: Enable/disable WAL file monitoring (default: true)
  - New command: `Checkpoint WAL and Refresh` for manual checkpoint operations
  - Comprehensive error handling for locked databases, permission issues, and corrupted WAL files
  - Cross-platform support (Windows, macOS, Linux)
  - CLI-based checkpoint using `sqlite3` and `sqlcipher` commands for better reliability

- 🔄 **Automatic UI Updates for External Changes**: Complete live refresh system
  - **Smart Notifications**: Context-aware messages for different change scenarios
    - "X rows added (on other pages)" when data added beyond current page
    - "X rows removed (from other pages)" when data deleted from other pages
    - Row-level change notifications for visible page updates
    - Total row count shown in all notifications
  - **Automatic Pagination Updates**: Dynamic pagination control regeneration
    - Page count automatically updates when data grows/shrinks
    - New page buttons appear automatically (e.g., page 3, 4, 5, 6)
    - Pagination controls fully functional after dynamic updates
    - Event listeners properly reattached to new pagination elements
  - **Real-time Count Updates**: Total record count updates automatically
    - Header "X RECORDS" display updates immediately
    - Footer "Showing X-Y of Z rows" updates automatically
    - Data attributes synchronized across all UI elements

### Changed

- Database loading now checks for WAL files and checkpoints them before loading
- File watcher now monitors `.db-wal` and `.db-shm` files in addition to main database file
- WAL file changes use 500ms debounce (vs 150ms for main DB) to handle frequent updates
- **Pagination Event Handling**: Enhanced to support dynamic page number buttons
  - Fixed page number buttons (1, 2, 3, 4, etc.) not responding to clicks
  - Added support for `data-page` attribute in pagination button handlers
  - Event listeners now handle both navigation buttons and page number buttons
- **Notification System**: Improved to capture state before updates
  - Notifications now detect total count changes even when no visible rows change
  - Old total count captured before any DOM updates for accurate diff calculation
  - Smart message generation based on visible changes vs total count changes
- **WAL Checkpoint Method**: Switched from native Node.js modules to CLI approach
  - Removed dependency on `better-sqlite3` and `sqlite3` Node.js modules
  - Eliminated ABI version conflicts between VS Code and native modules
  - More reliable cross-platform operation using system SQLite installations
  - Better compatibility with VS Code's Electron environment

### Fixed

- Databases with WAL mode now show up-to-date data instead of stale snapshots
- Extension properly handles databases with active WAL connections from other applications
- Improved handling of read-only databases with WAL mode
- **Pagination Controls**: Fixed pagination buttons becoming unresponsive after updates
  - Page number buttons (1, 2, 3, 4) now properly navigate to selected page
  - Navigation buttons (⏮️ ⏪ ⏩ ⏭️) remain functional after updates
  - Event listeners properly reattached when pagination HTML is regenerated
  - "Go to page" input field maintains functionality after updates
- **Notification Accuracy**: Fixed "no changes detected" when changes occurred on other pages
  - Notifications now correctly detect and report off-page changes
  - Total count changes properly tracked and reported
  - Proper distinction between visible changes and total count changes


## [0.2.15] - 2025-10-08

### 🚀 Major Performance & Stability Improvements

### Added

- 🛠️ **Advanced Debug System**: Complete debugging infrastructure for development and troubleshooting
  - Centralized logging system with 6 configurable levels (OFF, ERROR, WARN, INFO, DEBUG, TRACE)
  - Interactive debug UI panel accessible via <kbd>Ctrl</kbd>/<kbd>Cmd</kbd>+<kbd>Shift</kbd>+<kbd>D</kbd>
  - Real-time debug level adjustment with persistent settings
  - Debug log export functionality for troubleshooting support
  - Environment detection (automatically reduces logging in production)
  - Log history management with configurable retention (1000 entries)
  - Professional debug output formatting with timestamps and component identification

- 🔒 **Complete Offline Support**: Self-contained extension with no external dependencies
  - Local Monaco Editor bundling (~13MB) for complete offline functionality
  - Local SortableJS vendoring replacing CDN dependencies  
  - Automated library vendoring system with `npm run vendor` command
  - Build process integration ensuring libraries are bundled before packaging
  - Corporate and air-gapped environment compatibility

- 🏗️ **Build System Enhancements**:
  - `vendor-libs.js` script for automated external library management
  - `prepackage` npm script ensuring proper library vendoring
  - Smart file copying with timestamp-based updates
  - Comprehensive library verification and reporting

### Changed

- ⚡ **Smart Rendering System**: Revolutionary performance improvements in UI responsiveness
  - Implemented diff-based rendering with `hasTabsChanged()` and `hasArrayChanged()` functions
  - New `updateState(newState, options)` API with selective rendering control (`renderTabs`, `renderSidebar`)
  - 90% reduction in unnecessary DOM updates during tab operations
  - Intelligent active-tab-only updates vs full structural re-renders
  - Drag operations now use `{ renderTabs: false }` to prevent DOM conflicts

- 🎯 **SortableJS Lifecycle Management**: Eliminated initialization conflicts and race conditions
  - Smart initialization with `initializeSortableJSIfNeeded()` function
  - Debounced initialization (10ms delay) to handle rapid DOM changes
  - Instance validation checking DOM attachment and element matching
  - Proper cleanup with enhanced `destroySortableJS()` error handling
  - Prevention of double-initialization with state flags and timeout management

- 🔐 **Hardened Security**: Enhanced Content Security Policy and external resource management
  - Removed all external CDN references from CSP policy
  - Eliminated network dependencies for core functionality
  - Local-first approach for all critical libraries
  - Enhanced extension security posture for enterprise environments

### Fixed

- 🏷️ **Tab Rename System**: Eliminated stuck edit mode and race conditions
  - Fixed race conditions in `finishRename()` and `cancelRename()` functions
  - Proper state clearing order preventing stuck edit modes
  - Enhanced `shouldRerenderTabs()` logic for rename state consistency  
  - Synchronized rename trigger timing with `setTimeout` for proper state management
  - Eliminated need for manual DOM manipulation to exit rename mode

- 🎛️ **Drag-and-Drop Stability**: Smooth, conflict-free drag operations
  - Fixed SortableJS double-initialization during rapid DOM updates
  - Eliminated render conflicts during drag operations
  - Proper state synchronization between drag events and UI updates
  - Enhanced drag state management with `isDragging` and `preventRerender` flags

- 📦 **Production Optimization**: Clean, efficient production builds
  - Eliminated verbose console output in packaged extension
  - Conditional logging based on environment detection
  - Proper debug control availability in development vs production
  - Optimized package size while maintaining full functionality

### Technical Improvements

- 🏗️ **Architecture**: Enhanced modular design with improved separation of concerns
  - New `media/debug.js` - Centralized logging infrastructure
  - New `media/debug-ui.js` - Interactive debug controls and UI
  - Updated `media/monaco-editor/` - Complete local Monaco Editor runtime
  - Enhanced `vendor-libs.js` - Automated dependency management system

- 📊 **Performance Metrics**:
  - Package size: 7.8 MB (optimized with 184 files)
  - Rendering performance: 90% reduction in unnecessary updates
  - Memory usage: Improved cleanup preventing memory leaks
  - Initialization time: Faster startup with smart library loading

- 🔧 **Developer Experience**:
  - Enhanced build automation with pre-packaging checks
  - Comprehensive debug tooling for development and support
  - Better error reporting and troubleshooting capabilities
  - Improved documentation with `PACKAGING.md` and updated README

### Migration Notes

- **Breaking Changes**: None - all changes are backwards compatible
- **New Features**: Debug controls available via <kbd>Ctrl</kbd>/<kbd>Cmd</kbd>+<kbd>Shift</kbd>+<kbd>D</kbd>
- **Performance**: Existing functionality significantly faster and more responsive
- **Security**: Enhanced security with no functional impact to users
- **Dependencies**: All external dependencies now bundled locally (no internet required)

This release represents a major maturity milestone for the extension, with significant improvements in stability, performance, security, and developer experience while maintaining full backwards compatibility.

## [0.2.15] - 2025-07-20

### Added

- Foreign key navigation and accessibility improvements:
  - Table cells with foreign key references now use `data-fk-table` and `data-fk-column` attributes instead of parsing the `title` attribute, improving reliability and accessibility for assistive technologies.
  - Foreign key navigation now shows a clear error if information is missing, instead of silently failing.
- Table row highlighting and focus improvements:
  - Foreign key target rows now have improved outline and box-shadow for accessibility and high-contrast themes.
  - Foreign key cells now support keyboard focus with visible outline and background for accessibility.
- Table pagination and data refresh:
  - Table data is now refreshed in-place after query execution, ensuring the latest data is always shown without a full reload.
- Table rendering:
  - Foreign key detection and rendering is more robust, supporting both explicit foreign key metadata and fallback detection from column definitions.

### Changed

- Table and cell rendering now use `data-fk-table` and `data-fk-column` for foreign key info, not the `title` attribute.
- Improved accessibility and keyboard navigation for foreign key cells and target rows.
- Table data refresh logic is now triggered after query execution for more accurate results.

### Fixed

- Fixed duplicate box-shadow on foreign key target row cells.
- Fixed foreign key navigation error handling for missing info.
- Fixed high-contrast mode styles for foreign key cells and target rows.

## [0.2.14] - 2025-07-14

### Added

- Sidebar now automatically maximizes to show the encryption key input when an encrypted database fails to open and a key is required. This improves the user experience for SQLCipher-protected databases and makes key entry more discoverable.
- **Live Refresh:** The viewer now automatically refreshes table data and schema when the underlying database file changes externally. This includes:
  - Real-time detection of changes to the database file (using a file watcher in the extension backend).
  - Automatic refresh of the current table, schema, and tables list in the webview when a change is detected.
  - User notification when a refresh occurs due to an external change.
  - Pagination state is preserved across refreshes, and the UI updates without requiring a manual reload.
  - Improved global state management for pagination and table selection.
- Table view now supports live delta updates when the database file changes externally. The UI will show inserted, updated, and deleted rows in-place without a full reload.
- Table pinning/unpinning now visually resets all sticky styles for unpinned columns, improving accessibility and layout consistency.
- Table rowid is now always shown as '_rowid' in the data grid for clarity.
- Foreign key columns are more clearly indicated in the table header and cell rendering.

### Changed

- Table pagination and state are now managed globally, ensuring consistent navigation and data display after refreshes or table switches.
- Utility functions (such as `formatCellValue` and `showNotification`) are now available globally in the browser context for improved modularity and debugging.
- Improved event handling in the webview: event listeners are now guarded to prevent duplicate registration, and table event listeners are attached only once per table instance.
- Table pagination and search controls are more robust and accessible.
- Table data diffing is now performed in the extension backend, sending only the changed rows to the webview for efficient updates.
- Internal database writes (cell edits, deletes) are now ignored by the file watcher to prevent unnecessary reloads.

### Fixed

- Fixed issues with pagination controls not updating state correctly when changing page size or navigating pages.
- Fixed webview not always updating after an external database change.
- Fixed a bug where pinning/unpinning columns could leave stale sticky styles on headers or cells.
- Fixed a bug where the table would reload completely on every file change, instead of applying only the changed rows.
- Fixed duplicate 'id' column when both 'rowid' and 'id' are present and identical.
- Fixed table event listeners being attached multiple times to the same DOM elements.

## [0.2.13] - 2025-07-09

### ✨ UI/UX Improvements

- Sidebar minimized mode now displays a lock icon (🔒) for encrypted/locked state, styled for visual consistency.
- The connection section and controls have been visually unified with the rest of the sidebar, including button and input alignment.
- Improved sidebar minimized content layout and removed unused sidebar label.
- Updated placeholder and loading messages for disconnected state.

### 🛠️ Refactor: Modular CSS Architecture

- Migrated from a single monolithic CSS file (`media/vscode.css`) to a modular CSS architecture under `media/css/`.
  - Added new CSS files: `reset.css`, `00-variables.css`, `10-base.css`, `20-layout.css`, and all component-specific styles under `media/css/30-components/` (e.g., `buttons.css`, `modals.css`, `sidebar.css`, etc.).
  - Each UI component or area now has its own dedicated CSS file for improved maintainability and scalability.
  - **Removed:** The old `media/vscode.css` file has been deleted.
- Updated the webview HTML generation in `src/databaseEditorProvider.ts` to dynamically include all modular CSS files instead of referencing the old monolithic CSS file.
- This refactor improves code organization, makes it easier to update or extend styles, and reduces the risk of CSS conflicts.

## [0.2.12] - 2025-07-07

### 🐛 Bug Fixes

- Fixed issue where the data tab would open with 1000 results instead of the intended 100.
- Removed duplicate inline table statistics from the Data tab (cleaned up both JavaScript logic and CSS styling).
- Fixed issue where the active tab would automatically switch to the schema tab when selecting a table in the sidebar. Now, the tab remains unchanged and only the data/schema refreshes.

## [0.2.11] - 2025-07-07

### ⚠️ Beta Warning

- Added a prominent beta warning to the top of the README for the VS Code Marketplace.

## [0.2.10] - 2025-07-07

### 🐛 Bug Fixes

- Fixed D3.js loading in webview: D3 is now loaded from the extension's media directory instead of node_modules for reliable packaging and offline support.
- Updated webview HTML and packaging to ensure D3-based diagrams work in all environments.

## [0.2.9] - 2025-07-07

### 🛠️ Packaging Fix

- Added the following to `.vscodeignore` to ensure required sql.js WASM and JS files are included in the extension package:
  - `# Un-ignore sql.js WASM and JS files for packaging`
  - `!node_modules/sql.js/dist/sql-wasm.wasm`
  - `!node_modules/sql.js/dist/sql-wasm.js`
  - `!node_modules/sql.js/dist/sql-asm.js`
  - `!node_modules/sql.js/dist/sql-asm-debug.js`
  - `!node_modules/sql.js/dist/sql-wasm-debug.wasm`
  - `!node_modules/sql.js/dist/sql-wasm-debug.js`

## [0.2.8] - 2025-06-07

### ✨ New Features

- 📝 **Monaco-powered Query Editor**: The SQL query editor now uses Monaco Editor for a modern, full-featured experience
  - Syntax highlighting, autocompletion, and SQL snippets
  - Dynamic table/column name completions (auto-populated from your database)
  - Floating action buttons and keyboard shortcuts (Ctrl+Enter to execute, Ctrl+K to clear, Ctrl+Shift+R to refresh, Ctrl+Alt+R / Cmd+Option+R to hard reload the database connection)
  - Results now appear in a modern modal dialog with advanced styling and animations
  - Improved accessibility and keyboard navigation
- 🖼️ **Query Results Modal**: Query results are now displayed in a modal dialog, not inline, for a cleaner and more focused workflow
- 🧑‍💻 **UI/UX Improvements**:
  - Query panel and editor layout updated for better usability
  - CSS updated for modal, query editor, and floating buttons
  - Query panel only visible when active; improved flex layout
- 🛠️ **Backend/Extension Updates**:
  - Extension loads Monaco Editor from CDN and injects the new enhanced query editor
  - Secure CSP updated for Monaco and blob workers
  - Backend now sends all table columns for completions
- 📦 **Dependency Updates**:
  - Added `monaco-editor` to dependencies
- 🧹 **Documentation Cleanup**:
  - Removed legacy guides: `CELL_EDITING_GUIDE.md`, `CONTEXT_MENU_GUIDE.md`, `FOREIGN_KEY_GUIDE.md`

## [0.2.8] - 2025-06-07

### ✨ New Features

- 🔗 **Foreign Key Visualization**: Enhanced visual indicators for foreign key relationships
  - Distinctive blue styling for foreign key columns and cells
  - Link icons (🔗) next to foreign key column names
  - Enhanced tooltips showing referenced table.column information
  - Automatic detection using SQLite PRAGMA foreign_key_list
  - Support for multiple foreign keys per table
  - Visual consistency across Data and Schema tabs
  - Accessibility features with high contrast support
  - Integration with existing table features (sorting, pinning, filtering)

### 🎨 Visual Enhancements

- **Foreign Key Styling**: Blue gradient backgrounds and borders for FK columns
- **Cell Highlighting**: Subtle background tinting for foreign key cells
- **Hover Effects**: Enhanced visual feedback when interacting with FK elements
- **Pinned Column Support**: Foreign key styling maintained when columns are pinned

### 🔧 Technical Improvements

- Enhanced DatabaseService with getForeignKeys() method
- Updated table schema requests to include foreign key information
- Improved table rendering to support foreign key metadata
- Added comprehensive CSS styling for foreign key visual indicators

## [0.2.7] - 2025-06-07

### Added

- 🗑️ **Delete Row Functionality**: Enhanced context menu with row deletion capability
  - **Delete Row**: Right-click any cell to delete the entire row with confirmation dialog
  - **Enhanced Confirmation Dialog**: Clean, structured dialog with table name, warning message, and JSON row data
  - **Syntax Highlighted JSON**: Row data displayed with color-coded JSON syntax highlighting
  - **Custom Dialog Implementation**: VS Code-compatible confirmation dialog replaces native confirm()
  - **Smart Row Identification**: Automatically identifies rows using primary key or all column values
  - **Real-time Database Updates**: Changes are immediately committed to the SQLite database
  - **Visual Feedback**: Success notifications and error handling for deletion operations
  - **Table UI Updates**: Deleted rows are immediately removed from table display
  - **Table Statistics Update**: Row counts and pagination automatically updated after deletion

### Fixed

- 🔧 **Confirmation Dialog Issue**: Fixed delete row confirmation not appearing

  - **Custom Dialog Implementation**: Replaced native confirm() with custom VS Code-themed dialog
  - **Webview Compatibility**: Native confirm() may not work in VS Code webviews
  - **Enhanced UX**: Modal overlay with proper focus management and keyboard support
  - **Themed Styling**: Danger button styling with VS Code color variables
  - **Multiple Close Methods**: Dialog can be closed via Cancel, ESC key, or clicking outside

- 🔧 **Delete Row Backend Communication**: Fixed delete row not executing
  - **Missing Encryption Key**: Added missing encryption key parameter to delete row messages
  - **State Management**: Made getCurrentState function globally available for context menu
  - **Proper Message Format**: Delete row messages now include all required parameters
  - **Backend Compatibility**: Ensures compatibility with encrypted database connections
  - **SQL.js API Usage**: Fixed proper usage of SQL.js prepare/run API for delete operations
  - **Database Persistence**: Ensures deleted rows are properly saved to database file

### Technical Implementation

- 🔧 **Backend Database Operations**: Enhanced database service with deletion capability

  - Added `deleteRow()` method to DatabaseService for row deletion
  - Smart row identification using primary key columns (id, rowid, \_id, pk)
  - Fallback to complete row matching when no primary key is found
  - Proper SQL sanitization and parameterized queries for security
  - Transaction handling and file persistence for reliable operations

- 🎨 **Enhanced Context Menu**: Extended context menu with delete functionality

  - Added "Delete Row" option with danger styling (red color)
  - Custom confirmation dialog with VS Code theme integration
  - Modal overlay with proper focus management and accessibility
  - Multiple dialog close methods (Cancel, ESC, click outside)
  - Confirmation dialog with row details for user verification
  - Proper error handling and user feedback system
  - Integration with existing notification system
  - Smart table name extraction from DOM elements

- 📡 **Message System Extension**: Added delete row communication protocol

  - New `deleteRow` message type for webview-to-extension communication
  - `deleteRowSuccess` and `deleteRowError` response message types
  - Proper error propagation and user feedback
  - Integration with existing message handling architecture
  - Fixed encryption key parameter passing for database connections

- 🔧 **State Management Enhancement**: Improved global function availability
  - Made `getCurrentState` function globally accessible for context menu
  - Added proper window object assignments in state.js
  - Enhanced cross-module communication for encrypted databases
  - Ensures consistent state access across all webview modules

### Enhanced User Experience

- 🎯 **Safe Row Deletion**: Intuitive and secure row deletion workflow
  - Clear confirmation dialog showing table name and first cell value
  - Visual distinction for delete action (red coloring)
  - Immediate visual feedback with row removal from table
  - Error handling for failed deletions with retry capability
  - Automatic table statistics updates for accurate row counts

## [0.2.6] - 2025-06-07

### Added

- 📋 **JSON Copy Operations**: Enhanced context menu with JSON data export
  - **Copy Row JSON**: Right-click any cell to copy the entire row as a formatted JSON object
  - **Copy Table JSON**: Copy the entire table as a JSON array of objects
  - **Structured Data Format**: Column names become JSON keys, maintaining data relationships
  - **Proper Null Handling**: Empty cells are represented as null values in JSON
  - **Formatted Output**: JSON is formatted with proper indentation for readability
  - **Data Type Preservation**: Numbers, strings, and null values are properly typed in JSON

### Technical Implementation

- 🔧 **Enhanced Context Menu**: Extended `media/context-menu.js` with JSON functionality

  - Added `copyRowDataAsJSON()` function for single row JSON export
  - Added `copyTableDataAsJSON()` function for complete table JSON export
  - Proper column header mapping to JSON object keys
  - Null value handling for empty cells
  - JSON formatting with 2-space indentation

- 🎨 **Updated Menu Interface**: Added new menu items with appropriate icons
  - Copy Row JSON option with clipboard icon
  - Copy Table JSON option with chart icon
  - Proper menu item ordering and grouping
  - Updated action handling for new copy operations

### Enhanced User Experience

- 🎯 **Developer-Friendly Data Export**: Perfect for API development and data analysis
  - JSON format ideal for importing into other applications
  - Properly structured data with column names as keys
  - Single row export for focused data analysis
  - Complete table export for comprehensive data dumps
  - Formatted JSON for easy reading and debugging

## [0.2.5] - 2025-06-07

### Added

- 📋 **Context Menu for Table Cells**: Right-click functionality for copy operations
  - **Copy Cell**: Right-click any cell to copy its value to the clipboard
  - **Copy Row**: Copy entire row as tab-separated values (TSV format)
  - **Copy Column**: Copy entire column including header as line-separated values
  - **Smart Positioning**: Context menu automatically adjusts to stay within viewport
  - **Theme Integration**: Fully integrated with VS Code's light, dark, and high contrast themes
  - **Keyboard Support**: Press Escape to close the context menu
  - **Visual Feedback**: Selected cell is highlighted while context menu is open
  - **Smooth Animation**: Context menu appears with fade-in animation

### Technical Implementation

- 🔧 **New Context Menu Module**: `media/context-menu.js`

  - Complete context menu system with event handling
  - Clipboard integration using modern Clipboard API with fallback
  - Cell highlighting and visual feedback system
  - Smart positioning algorithm to prevent menu overflow
  - Keyboard navigation and accessibility support

- 🎨 **Enhanced CSS Styling**: Added context menu styles to `media/vscode.css`

  - Context menu container with proper z-index and positioning
  - Menu items with hover, active, and disabled states
  - Theme-aware styling using VS Code CSS custom properties
  - Smooth animations and transitions
  - High contrast theme compatibility

- 📡 **Integration with Existing System**: Seamless integration with table functionality
  - Context menu only appears on editable data tables
  - Disabled on read-only schema and query result tables
  - Proper cleanup and event management
  - Integration with existing notification system

### Enhanced User Experience

- 🎯 **Intuitive Copy Operations**: Familiar right-click context menu experience

  - Native-feeling context menu with proper OS conventions
  - Clear visual feedback for copy operations
  - Success notifications for completed copy operations
  - Proper error handling for clipboard failures

- 🔄 **Multi-format Support**: Flexible data copying options
  - Cell values copied as plain text
  - Row data copied as TSV for spreadsheet compatibility
  - Column data copied with headers for data analysis
  - Automatic handling of NULL values and special characters

## [0.2.4] - 2025-05-07

### Added

- ✏️ **Cell Editing Functionality**: Complete inline editing system for table data
  - **Interactive Cell Editing**: Double-click any cell to edit its value directly in the table
  - **Multiple Input Methods**: Double-click, Enter key, or F2 key to start editing
  - **Save/Cancel Controls**: Visual save (✓) and cancel (✗) buttons with keyboard shortcuts
  - **Real-time Database Updates**: Changes are immediately committed to the SQLite database
  - **Data Type Handling**: Automatic conversion for strings, numbers, and NULL values
  - **Error Handling**: Visual feedback for failed updates with retry capability
  - **Keyboard Shortcuts**: Enter to save, Escape to cancel editing

### Technical Implementation

- 🔧 **Backend Database Operations**: New database service methods for cell updates

  - Added `updateCellData()` method to DatabaseService for individual cell updates
  - Added `getCellRowId()` method to retrieve row identifiers for updates
  - Implemented message handling for `updateCellData` requests in DatabaseEditorProvider
  - Added success/error response handling for cell update operations

- 🎨 **Frontend User Interface**: Enhanced table rendering with editing controls

  - Modified table cell rendering to include editing controls and data attributes
  - Added CSS styles for editing states, input controls, and visual feedback
  - Implemented cell editing event handlers with proper state management
  - Added visual indicators for editing, saving, and error states

- 📡 **Message System**: Bi-directional communication for cell updates
  - Extended webview message handling to support cell update requests
  - Added `cellUpdateSuccess` and `cellUpdateError` message types
  - Implemented proper error handling and user feedback for failed updates
  - Added state management for tracking editing operations

### Enhanced User Experience

- 🎯 **Intuitive Editing**: Familiar spreadsheet-like editing experience

  - Click-to-edit functionality with immediate visual feedback
  - Automatic focus and text selection when editing starts
  - Blur-to-save behavior with proper conflict resolution
  - Visual highlighting of edited cells with success/error states

- 🔄 **Real-time Updates**: Seamless database synchronization
  - Immediate database commits without page refreshes
  - Optimistic UI updates with rollback on errors
  - Proper handling of concurrent edits and data conflicts
  - Maintains table state and pagination during edits

## [0.2.3] - 2025-05-07

### Added

- 🎯 **Minimized Sidebar Enhancements**: Enhanced sidebar functionality with selected table indicator
  - Added `selected-table-indicator` element to show currently selected table when sidebar is minimized
  - Implemented `updateSelectedTable()` method in ResizableSidebar class to update indicator
  - Added `updateSelectedTableSafe()` global function for safe cross-module communication
  - Visual indicator shows table name vertically in minimized sidebar with hover effects
  - Empty state styling for when no table is selected

### Changed

- 🔧 **Improved Cross-Module Communication**: Better integration between sidebar and table selection
  - Updated `selectTable()` function in main.js to communicate with sidebar
  - Added fallback handling for when sidebar isn't ready yet
  - Enhanced event handling in events.js for table selection updates
  - Better state management for selected table across all modules

### Technical Improvements

- 🏗️ **Sidebar Architecture**: Enhanced minimized sidebar content structure
  - Added `minimized-content` div to HTML template in databaseEditorProvider.ts
  - Improved CSS styling for minimized sidebar with proper visibility controls
  - Better tooltip positioning and styling for selected table indicator
  - Consistent visual feedback and hover states

## [0.2.2] - 2025-05-07

### Refactored

- 🧹 **Diagram System Cleanup**: Removed legacy diagram implementations
  - Removed all Mermaid.js references and unused code
  - Removed Vis.js network diagram implementation
  - Removed Panzoom library dependencies
  - Consolidated to D3.js-only implementation for better performance
  - Simplified diagram manager initialization and function exports
  - Reduced codebase size by ~60 lines of unused code
  - Cleaner API with single diagram system focus

### Technical Improvements

- 📦 **Code Organization**: Streamlined diagram modules
  - Unified `initializeDiagram()` function (removed legacy wrapper)
  - Removed unused functions: `prepareVisData()`, `createTableLabel()`, `createTableTooltip()`, `sanitizeTableName()`, `addMermaidInteractivity()`, `addVisControls()`
  - Updated comments to reflect D3-only implementation
  - Improved maintainability with single diagram system

## [0.2.1] - 2025-05-07

### Added

- 🎨 **Enhanced Loading Animation**: New modern animated dots spinner
  - Replaced old spinning wheel with smooth wave-like pulse animation
  - Three dots with staggered timing for professional appearance
  - Smaller footprint (80px x 16px) for better visual balance
  - Improved spacing between animation and loading text (2.5rem gap)

### Changed

- 🚨 **Smart Error Handling**: Improved error state management

  - Loading animation no longer shows for connection errors or encrypted databases
  - Connection state checking before showing loading spinner
  - Specific error messages for different failure scenarios
  - Professional error state styling with animations and proper positioning

- 🎯 **UI Layout Improvements**: Enhanced empty and error states

  - Higher positioning using `justify-content: flex-start` with top padding
  - Larger icons (4em) and text (1.4em titles, 1em descriptions) for better visibility
  - Increased content width and improved spacing throughout
  - Consistent positioning across all states (empty, loading, error)
  - Responsive design for different screen sizes

- 🔧 **Code Cleanup**: Removed legacy features and improved maintainability
  - Removed old multi-engine diagram switching functionality
  - Simplified error states to show only "Try Again" button
  - Cleaned up duplicate CSS definitions and orphaned rules
  - Removed auto-generation of diagrams when switching to ER Diagram tab
  - Fixed "Try Again" button functionality with proper event handlers

### Fixed

- ✅ **Button Functionality**: Resolved "Try Again" button not working

  - Proper event listener attachment after HTML insertion
  - Added defensive programming with function existence checks
  - Better debugging and error reporting

- 🎨 **CSS Consistency**: Cleaned up styling conflicts
  - Removed duplicate loading spinner definitions
  - Unified error and empty state styling
  - Fixed CSS syntax errors and improved organization

### Technical Improvements

- Enhanced state management for connection errors
- Improved message handling between frontend and backend
- Better separation of concerns in diagram generation
- Responsive design improvements for mobile devices

## [0.2.0] - 2025-05-07

### Added

- 📄 **Table Pagination**: Complete pagination system for large datasets
  - Page size selection (50, 100, 200, 500, 1000 records)
  - Navigation controls (First, Previous, Next, Last)
  - Direct page number input with go button
  - Total row count display for accurate pagination
  - Professional VS Code-themed pagination styling
  - Responsive design for smaller screens
  - Backend SQL pagination with LIMIT/OFFSET queries

### Changed

- 🏗️ **Modular Architecture**: Refactored JavaScript codebase for better maintainability
  - Split main.js into focused modules:
    - `state.js`: Application state management
    - `dom.js`: DOM element access and manipulation
    - `notifications.js`: Notification system
    - `utils.js`: Utility functions
    - `resizing.js`: Table and UI resizing logic
    - `events.js`: Event handling and listeners
    - `table.js`: Table creation and management
  - Improved code organization and separation of concerns
  - Enhanced testability and debugging capabilities

### Dependencies

- Added `better-sqlite3` for testing and development
- Updated build configuration for new modular structure

### Technical Improvements

- Enhanced database service with pagination support
- Improved message handling between frontend and backend
- Better error handling and state management
- Optimized table rendering for large datasets

## [0.0.1] - 2025-05-07

### Added

- 🎉 Initial release of the SQLite IntelliView extension
- 📁 Custom editor for .db, .sqlite, and .sqlite3 files
- 🔍 Database Explorer tree view with tables
- ⚡ SQL Query editor with execution capabilities
- 📊 Data viewer for browsing table contents and schema
- 🎨 Full VS Code theme integration
- ⌨️ Keyboard shortcuts for common actions
- 🏗️ Modern TypeScript architecture with esbuild bundling
- 📦 sql.js integration for SQLite database support
- 🔧 Command palette integration
- 📝 Context menu integration for database files

### Features

- View database schema and table structure
- Execute custom SQL queries with results display
- Browse table data with clean grid interface
- Responsive UI that matches VS Code design language
- Support for multiple SQLite file extensions (.db, .sqlite, .sqlite3)
- Simple, focused interface for database exploration
- Connection status indicators and error handling
- Query history with automatic saving

### Design Philosophy

- **Simple and Clean**: Focused on core database viewing functionality
- **VS Code Native**: Seamlessly integrates with VS Code's design language
- **Performance First**: Fast loading and responsive interactions
- **Keyboard Friendly**: Full keyboard navigation support

### Technical

- Built with TypeScript for type safety
- Uses esbuild for fast compilation and bundling
- Webview-based UI with modern CSS styling
- VS Code API integration for native look and feel
- SQLite support via sql.js WebAssembly module

### Coming Soon

- 🔐 SQLCipher encryption support
- 📤 Data export functionality
- 🔍 Advanced query features
- 📊 Data visualization charts
- ⚡ Performance optimizations

---

## Release Notes

### Version 0.0.1

This is the initial release of the SQLite IntelliView extension. The extension provides a complete solution for viewing and querying SQLite databases directly within VS Code.

**Key Features:**

- Seamless integration with VS Code's file explorer
- UI that matches VS Code's design language
- Full SQLite database support with modern web technologies
- Extensible architecture for future enhancements

**Getting Started:**

1. Install the extension
2. Right-click on any .db file in VS Code
3. Select "Open SQLite Database"
4. Explore your database with the built-in tools

For more information, see the [README](README.md).
