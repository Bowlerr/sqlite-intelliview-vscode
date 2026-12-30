import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import { isDeepStrictEqual } from 'util';
import { hasChangedSince } from './databaseFileState';
import { announceEdit, DatabaseService, forgetHistory, OutdatedCellError, OutdatedRowError, RowIdentity, RowValues } from './databaseService';
import { DatabaseWatcher } from './databaseWatcher';
import { isUnencryptedDatabase } from './isUnencryptedDatabase';
import { plainText } from './plainText';
import type { ExtensionToWebviewMessage, OpenCellEdit, WebviewSettingsPayload } from './webviewMessages';
import { isWebviewToExtensionMessage } from './webviewMessages';
import { readRowLimitSettings, RowLimitReader } from './rowLimits';
import { inPrivateFolder } from './sqlcipher';

interface Opening {
    dbService: DatabaseService;
    connection: Promise<DatabaseService>;
    /** Edits wait for this connection. */
    hasEdits?: boolean;
    /** Its editor is closed. Only the edits that wait for it still get it. */
    isLast?: boolean;
}

interface TableSyncState {
    table: string;
    since: string;
    page: number;
    pageSize: number;
    key?: string;
}

export class DatabaseEditorProvider implements vscode.CustomReadonlyEditorProvider {
    public static readonly viewType = 'sqlite-intelliview-vscode.databaseEditor';
    private static activeProvider: DatabaseEditorProvider | undefined;
    private activeConnections: Map<string, DatabaseService> = new Map();
    /** The keys of open files. The page leaves the key out of some requests, which can come while there is no connection. */
    private encryptionKeys: Map<string, string> = new Map();
    /** What the user knows about the encryption of a database, or takes for granted because the page sent a key */
    private knownEncryption: Map<string, 'encrypted' | 'key sent' | 'unencrypted'> = new Map();
    /** Connections that are still being opened, with the same keys as activeConnections */
    private openings: Map<string, Opening> = new Map();
    /** Databases that are being read again because of a change by another program */
    private refreshes: Set<string> = new Set();
    /** Databases whose files were touched while they were being opened or read again */
    private touchedWhileReading: Set<string> = new Set();
    /** What a database file contained when opening it failed. Trying again only makes sense once it has changed. */
    private failedFileStates: Map<string, string | undefined> = new Map();
    /** Editors that were closed. A save can finish after that. */
    private closedPanels: WeakSet<vscode.WebviewPanel> = new WeakSet();
    /** Track last sync state per open editor for delta updates */
    private lastSync: WeakMap<vscode.WebviewPanel, TableSyncState> = new WeakMap();
    private databaseWatcher: DatabaseWatcher = new DatabaseWatcher();
    /** The open editors of each database. A diff opens a second one for the same file. */
    private webviewPanels: Map<string, Set<vscode.WebviewPanel>> = new Map();
    /** Documents that are not the file itself, such as the older side of a diff, by their getDatabasePath */
    private otherVersions: Map<string, vscode.Uri> = new Map();
    /**
     * What is typed in the open cells of an editor and not saved yet. Once the editor closes, its page can't send it any more.
     * Text that was just refused has the id of its request, until the page knows that.
     */
    private openCells: Map<vscode.WebviewPanel, { databasePath: string; edits: Array<OpenCellEdit & { requestId?: string }> }> = new Map();
    /** cache full pages keyed by `${db}:${table}:${page}:${pageSize}` → QueryResult.values */
    private lastPageCache = new Map<string, any[][]>();
    /** cache row counts keyed by `${db}:${table}` → COUNT(*) */
    private rowCountCache = new Map<string, number>();
    /** cache table info keyed by `${db}:${table}` → ColumnInfo[] */
    private tableInfoCache = new Map<string, any[]>();
    /** cache foreign keys keyed by `${db}:${table}` → ForeignKeyInfo[] */
    private foreignKeysCache = new Map<string, any[]>();

    /** Development mode logging helper */
    private isDevelopment = process.env.NODE_ENV === 'development' || vscode.env.appName.includes('Dev');

    private getTableCacheKey(databasePath: string, tableName: string): string {
        return `${databasePath}:${tableName}`;
    }

    private invalidateCachesForTable(databasePath: string, tableName: string): void {
        if (!databasePath || !tableName) {
            return;
        }
        const key = this.getTableCacheKey(databasePath, tableName);
        this.rowCountCache.delete(key);
        this.tableInfoCache.delete(key);
        this.foreignKeysCache.delete(key);
    }

    private invalidateCachesForTables(databasePath: string, tableNames: Iterable<string>): void {
        for (const t of tableNames) {
            if (t) {
                this.invalidateCachesForTable(databasePath, t);
            }
        }
    }

    private invalidateCachesForDatabase(databasePath: string): void {
        if (!databasePath) {
            return;
        }
        const prefix = `${databasePath}:`;
        for (const k of Array.from(this.rowCountCache.keys())) {
            if (k.startsWith(prefix)) {
                this.rowCountCache.delete(k);
            }
        }
        for (const k of Array.from(this.tableInfoCache.keys())) {
            if (k.startsWith(prefix)) {
                this.tableInfoCache.delete(k);
            }
        }
        for (const k of Array.from(this.foreignKeysCache.keys())) {
            if (k.startsWith(prefix)) {
                this.foreignKeysCache.delete(k);
            }
        }
    }
    
    private debugLog(component: string, message: string, ...args: any[]): void {
        if (this.isDevelopment) {
            console.info(component, message, ...args);
        }
    }

    private debugError(component: string, message: string, ...args: any[]): void {
        if (this.isDevelopment) {
            console.error(component, message, ...args);
        }
    }

    private debugWarn(component: string, message: string, ...args: any[]): void {
        if (this.isDevelopment) {
            console.warn(component, message, ...args);
        }
    }

    private postWebviewMessage(webview: vscode.Webview, message: ExtensionToWebviewMessage): Thenable<boolean> {
        return webview.postMessage(message);
    }

    public static register(context: vscode.ExtensionContext): vscode.Disposable {
        const provider = new DatabaseEditorProvider(context);
        DatabaseEditorProvider.activeProvider = provider;
        const providerRegistration = vscode.window.registerCustomEditorProvider(
            DatabaseEditorProvider.viewType, 
            provider,
            {
                // This tells VS Code we can handle binary files
                supportsMultipleEditorsPerDocument: false,
                webviewOptions: {
                    retainContextWhenHidden: true,
                }
            }
        );
        return providerRegistration;
    }

    public static getActiveProvider(): DatabaseEditorProvider | undefined {
        return DatabaseEditorProvider.activeProvider;
    }

    constructor(
        private readonly context: vscode.ExtensionContext,
        private readonly readRowLimit: RowLimitReader = (setting, defaultValue) =>
            vscode.workspace.getConfiguration('sqliteIntelliView').get(setting, defaultValue)
    ) { }

    private getSettings(): WebviewSettingsPayload {
        const config = vscode.workspace.getConfiguration('sqliteIntelliView');
        const configuredExternalRefreshDebounceMs = config.get<number>('externalRefreshDebounceMs', 500);
        const { defaultPageSize, maxTablePageSize } = readRowLimitSettings(this.readRowLimit);
        const externalRefreshDebounceMs = Math.min(10000, Math.max(50, Number.isFinite(configuredExternalRefreshDebounceMs) ? configuredExternalRefreshDebounceMs : 500));
        return {
            defaultPageSize,
            maxTablePageSize,
            externalRefreshDebounceMs,
            walMonitoring: config.get<boolean>('walMonitoring', true),
            walAutoCheckpoint: config.get<boolean>('walAutoCheckpoint', true),
            walCheckpointMode: config.get<'full' | 'passive' | 'off'>('walCheckpointMode', 'full'),
        };
    }

    public async openCustomDocument(
        uri: vscode.Uri,
        openContext: vscode.CustomDocumentOpenContext,
        _token: vscode.CancellationToken
    ): Promise<vscode.CustomDocument> {
        const databasePath = this.getDatabasePath(uri);
        const isFile = databasePath === uri.fsPath;
        // Add file watcher for this database file using DatabaseWatcher if enabled
        const settings = this.getSettings();
        // Note: watcher config is snapshotted at open time. If walMonitoring or
        // externalRefreshDebounceMs changes, the watcher must be re-registered to apply it.
        if (!isFile) {
            this.otherVersions.set(databasePath, uri);
        } else if (settings.walMonitoring) {
            this.databaseWatcher.addWatcher(databasePath, () => this.handleDatabaseFileEvent(databasePath), settings.externalRefreshDebounceMs);
        }
        return {
            uri,
            dispose: () => {
                this.closeConnection(databasePath);
                void forgetHistory(databasePath);
                if (isFile) {
                    this.databaseWatcher.removeWatcher(databasePath);
                }
                this.otherVersions.delete(databasePath);
                this.webviewPanels.delete(databasePath);
                this.encryptionKeys.delete(databasePath);
                this.touchedWhileReading.delete(databasePath);
                this.failedFileStates.delete(databasePath);
            }
        };
    }

    /**
     * What this provider calls a database: the path of a file, or the address of something else. Both sides of
     * a Source Control diff have the path of the file, but the older side has its own content.
     */
    private getDatabasePath(uri: vscode.Uri): string {
        return uri.scheme === 'file' ? uri.fsPath : uri.toString();
    }

    private getPanels(databasePath: string): vscode.WebviewPanel[] {
        return Array.from(this.webviewPanels.get(databasePath) ?? []);
    }

    public async resolveCustomEditor(
        document: vscode.CustomDocument,
        webviewPanel: vscode.WebviewPanel,
        _token: vscode.CancellationToken
    ): Promise<void> {
        // Setup initial content for the webview
        webviewPanel.webview.options = {
            enableScripts: true,
        };
        webviewPanel.webview.html = this.getHtmlForWebview(webviewPanel.webview, document.uri);
        const databasePath = this.getDatabasePath(document.uri);

        // Handle database file loading
        const getSettings = () => this.getSettings();
        const updateWebview = () => {
            const message: ExtensionToWebviewMessage = {
                type: 'update',
                databasePath: document.uri.fsPath,
                settings: getSettings()
            };
            void this.postWebviewMessage(webviewPanel.webview, message);
        };

        // Set the initial content
        try {
            updateWebview();
        } catch (error) {
            // Post error to webview so it can react (e.g., maximize sidebar)
            const message: ExtensionToWebviewMessage = {
                type: 'databaseLoadError',
                error: (error && typeof error === 'object' && 'message' in error) ? (error as any).message : String(error)
            };
            void this.postWebviewMessage(webviewPanel.webview, message);
        }

        // Handle messages from the webview
        webviewPanel.webview.onDidReceiveMessage((e: unknown) => {
            if (!isWebviewToExtensionMessage(e)) {
                this.debugWarn('onDidReceiveMessage', 'Ignoring invalid webview message payload', e);
                return;
            }

            this.debugLog('onDidReceiveMessage', `Received message type: ${e.type}`);
            if ('key' in e && e.key && !this.knownEncryption.has(databasePath)) {
                this.knownEncryption.set(databasePath, 'key sent');
            }

            switch (e.type) {
                case 'requestDatabaseInfo':
                    this.handleDatabaseInfoRequest(webviewPanel, databasePath, e.key, e.pageLoaded);
                    return;
                case 'reloadDatabase':
                    // Hard reload: close cached connections and re-open from disk.
                    this.closeConnection(databasePath);
                    void this.handleDatabaseInfoRequest(webviewPanel, databasePath, e.key)
                        .catch(() => {
                            // errors are already surfaced via handleDatabaseInfoRequest
                        })
                        .finally(() => {
                            if (!this.closedPanels.has(webviewPanel)) {
                                void this.postWebviewMessage(webviewPanel.webview, {
                                    type: 'databaseReloaded',
                                    databasePath: document.uri.fsPath
                                });
                            }
                            // The page of this editor asks for its rows itself.
                            void this.refreshEditors(databasePath, webviewPanel);
                        });
                    return;
                case 'executeQuery':
                    this.handleQueryExecution(webviewPanel, databasePath, e.query, e.key);
                    return;
                case 'getTableSchema':
                    this.handleTableSchemaRequest(webviewPanel, databasePath, e.tableName, e.key);
                    return;
                case 'getTableData':
                    this.handleTableDataRequest(webviewPanel, databasePath, e.tableName, e.key, e.page, e.pageSize, true, undefined, e.preserveEditing);
                    return;
                case 'openCellsChanged': {
                    // The page can have sent this before it got a refusal. Then it still waits for that request.
                    const refused = this.openCells.get(webviewPanel)?.edits.filter(({ requestId }) => requestId && e.pendingRequests.includes(requestId)) ?? [];
                    this.openCells.set(webviewPanel, { databasePath, edits: [...e.edits, ...refused] });
                    return;
                }
                case 'updateCellData':
                    this.forgetOpenCell(webviewPanel, e);
                    this.handleCellUpdateRequest(webviewPanel, databasePath, e.tableName, e.requestId, e.rowIdentity, e.columnName, e.newValue, e.key, e.expectedValue, e.expectedRow);
                    return;
                case 'deleteRow':
                    this.debugLog('onDidReceiveMessage', 'Processing deleteRow message');
                    this.handleDeleteRowRequest(webviewPanel, databasePath, e.tableName, e.rowId, e.key);
                    return;
                case 'deleteRows':
                    void this.handleDeleteRowsRequest(webviewPanel, databasePath, e.tableName, e.requestId, e.rowIdentities, e.key, e.expectedRows);
                    return;
                case 'generateERDiagram':
                    this.handleERDiagramRequest(webviewPanel, databasePath, e.key);
                    return;
                case 'downloadBlob':
                    void this.handleDownloadBlobRequest(webviewPanel, document.uri.fsPath, e.requestId, e.filename, e.mime, e.dataBase64);
                    return;
            }
        });

        // Track the webview panel for this document
        const panels = this.webviewPanels.get(databasePath) ?? new Set();
        this.webviewPanels.set(databasePath, panels.add(webviewPanel));

        // Handle webview disposal
        webviewPanel.onDidDispose(() => {
            this.closedPanels.add(webviewPanel);
            this.lastSync.delete(webviewPanel);
            panels.delete(webviewPanel);
            void this.saveOpenCells(webviewPanel);
            if (this.getPanels(databasePath).length === 0) {
                this.closeConnection(databasePath);
            }
        });
    }

    /**
     * The code of Monaco's web worker, as JSON for a data block in the page.
     * A worker can't load this file by itself, because VS Code doesn't answer requests
     * from a worker in a webview. The page starts the worker from this copy.
     */
    private getMonacoWorkerCode(): string {
        const file = vscode.Uri.joinPath(this.context.extensionUri, 'media', 'monaco-editor', 'vs', 'base', 'worker', 'workerMain.js');
        try {
            // Without a "<", nothing in the code can end the script element around it.
            return JSON.stringify(fs.readFileSync(file.fsPath, 'utf8')).replace(/</g, '\\u003c');
        } catch (error) {
            this.debugWarn('getMonacoWorkerCode', 'Failed to read the code of the web worker:', error);
            return 'null';
        }
    }

    private getHtmlForWebview(webview: vscode.Webview, uri: vscode.Uri): string {
        // Local path to main script run in the webview
        const scriptPathOnDisk = vscode.Uri.joinPath(this.context.extensionUri, 'media', 'main.js');
        const scriptUri = webview.asWebviewUri(scriptPathOnDisk);
        const cssFiles = [
        'css/reset.css',
        'css/00-variables.css',
        'css/10-base.css',
        'css/20-layout.css',
        // core components
        'css/30-components/buttons.css',
        'css/30-components/confirm-dialog.css',
        'css/30-components/connection.css',
        'css/30-components/content-area.css',
        'css/30-components/context-menu.css',
        'css/30-components/diagram.css',
        'css/30-components/empty-state.css',
        'css/30-components/form-inputs.css',
        'css/30-components/header.css',
        'css/30-components/loading.css',
        'css/30-components/modals.css',
        'css/30-components/notifications.css',
        'css/30-components/query-editor.css',
        'css/30-components/section.css',
        'css/30-components/sidebar.css',
        'css/30-components/tables-list.css',
        'css/30-components/tables.css',
        'css/30-components/tabs.css',
        'css/30-components/table-picker-dropdown.css',
        ];

        const cssLinks = cssFiles.map(relPath => {
        const uri = webview.asWebviewUri(
            vscode.Uri.joinPath(this.context.extensionUri, 'media', relPath)
        );
        return `<link href="${uri}" rel="stylesheet">`;
        }).join('');
            
        // Use a nonce to only allow specific scripts to be run
        const nonce = getNonce();

        // Patch: Add table-tabs.js before main.js and add table-tabs-bar above data-content in data-panel
        const tableTabsScriptUri = webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'media', 'table-tabs.js'));
        return `<!DOCTYPE html>
            <html lang="en">
            <head>
                <meta charset="UTF-8">
                <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}' ${webview.cspSource} 'unsafe-eval'; img-src ${webview.cspSource} data: blob:; font-src ${webview.cspSource}; worker-src blob: ${webview.cspSource}; child-src blob:;">
                <meta name="viewport" content="width=device-width, initial-scale=1.0">
                ${cssLinks}
                <title>SQLite IntelliView</title>
            </head>
            <body>
                <div class="container">
                    <div class="header">
                        <div class="header-left">
                            <div class="title-row">
                                <h1>SQLite IntelliView</h1>
                                <div class="header-controls">
                                    <div class="connection-status-container">
                                        <div id="connection-status" class="connection-status disconnected">Disconnected</div>
                                    </div>
                                    <button id="connection-help-btn" class="help-button" title="Connection Help">🔑</button>
                                    <button id="main-help-btn" class="help-button" title="Keyboard Shortcuts">?</button>
                                </div>
                            </div>
                            <div class="database-path">${escapeHtml(uri.fsPath)}</div>
                        </div>
                    </div>
                    
                    <div class="main-content">
                        <div class="sidebar" id="sidebar">
                            <div class="sidebar-header">
                                <h3 class="sidebar-title">Database</h3>
                                <div class="sidebar-controls">
                                    <button class="sidebar-toggle" id="sidebar-toggle" title="Toggle Sidebar">⟨</button>
                                </div>
                            </div>
                            
                            <!-- Minimized sidebar content -->
                            <div class="minimized-content">
                                <div class="selected-table-indicator empty" id="selected-table-indicator">
                                    No Table Selected
                                </div>
                            </div>
                            
                            <div class="sidebar-resize-handle" id="sidebar-resize-handle"></div>
                            
                            <div class="section connection-section visible" id="connection-section">
                             <div class="minimized-content">🔒</div>
                                <div class="connection-controls">
                                    <input type="password" id="encryption-key" placeholder="SQLCipher Key" />
                                    <button id="connect-btn" class="primary-button">Connect with Key</button>
                                </div>
                            </div>
                            
                            <div class="section">
                                <h3>Tables</h3>
                                <div id="tables-list" class="tables-list">
                                    <div class="loading">Disconnected from database...</div>
                                </div>
                            </div>
                        </div>
                        
                        <div class="main-panel">
                            <div class="tabs">
                                <button class="tab active" data-tab="schema">Schema</button>
                                <button class="tab" data-tab="query">Query</button>
                                <button class="tab" data-tab="data">Data</button>
                                <button class="tab" data-tab="diagram">ER Diagram</button>
                            </div>
                            
                            <div class="tab-content">
                                <div id="schema-panel" class="tab-panel active">
                                    <div id="schema-content">
                                        <div class="empty-state">
                                            <div class="empty-state-icon">📋</div>
                                            <div class="empty-state-title">Select a table to view its schema</div>
                                            <div class="empty-state-description">Choose a table from the sidebar to explore its structure, columns, and data types.</div>
                                        </div>
                                    </div>
                                </div>
                                
                                <div id="query-panel" class="tab-panel">
                                    <div class="query-editor">
                                        <div class="query-controls">
                                            <div class="editor-wrapper">
                                                <div id="query-editor-container" class="query-editor-container"></div>
                                                <div class="floating-query-buttons">
                                                    <button id="execute-query" class="primary-button">
                                                        <span class="button-icon">▶</span>
                                                        Execute Query
                                                        <span class="keyboard-shortcut">Ctrl+Enter</span>
                                                    </button>
                                                    <button id="clear-query" class="secondary-button">
                                                        <span class="button-icon">🗑</span>
                                                        Clear
                                                    </button>
                                                </div>
                                            </div>
                                        </div>
                                    </div>
                                    <div id="query-results"></div>
                                </div>
                                
                                <div id="data-panel" class="tab-panel">
                                    <!-- Table Tabs Bar for Data Tab -->
                                    <div id="table-tabs-bar"></div>
                                    <div id="data-content">
                                        <div class="empty-state">
                                            <div class="empty-state-icon">📊</div>
                                            <div class="empty-state-title">Select a table to view its data</div>
                                            <div class="empty-state-description">Choose a table from the sidebar to browse its records and content.</div>
                                        </div>
                                    </div>
                                </div>
                                
                                <div id="diagram-panel" class="tab-panel">
                                    <div id="diagram-content">
                                        <div id="diagram-container">
                                            <div class="empty-state">
                                                <div class="empty-state-icon">📈</div>
                                                <div class="empty-state-title">Generate ER Diagram</div>
                                                <div class="empty-state-description">Click "Generate ER Diagram" to visualize the database relationships and structure with D3.js interactive diagrams.</div>
                                                <button id="generate-diagram" class="primary-button">Generate ER Diagram</button>
                                            </div>
                                        </div>
                                    </div>
                                </div>
                            </div>
                        </div>
                    </div>
                </div>
                
                <!-- Load D3.js for enhanced diagrams -->
                <script nonce="${nonce}" src="${webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'media', 'd3.min.js'))}"></script>
                
                <!-- Load SortableJS for drag-and-drop functionality -->
                <script nonce="${nonce}" src="${webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'media', 'Sortable.min.js'))}"></script>
                
                <!-- Load Monaco Editor -->
                <script nonce="${nonce}" src="${webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'media', 'monaco-editor', 'vs', 'loader.js'))}"></script>
                <script type="application/json" id="monaco-worker-code">${this.getMonacoWorkerCode()}</script>
                
                <!-- Load modular JavaScript files in dependency order -->
                <script nonce="${nonce}" src="${webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'media', 'debug.js'))}"></script>
                <script nonce="${nonce}" src="${webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'media', 'debug-ui.js'))}"></script>
                <script nonce="${nonce}" src="${webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'media', 'state.js'))}"></script>
                <script nonce="${nonce}" src="${webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'media', 'dom.js'))}"></script>
                <script nonce="${nonce}" src="${webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'media', 'notifications.js'))}"></script>
                <script nonce="${nonce}" src="${webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'media', 'utils.js'))}"></script>
                <script nonce="${nonce}" src="${webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'media', 'resizable-sidebar.js'))}"></script>
                <script nonce="${nonce}" src="${webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'media', 'resizing.js'))}"></script>
                <script nonce="${nonce}" src="${webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'media', 'table.js'))}"></script>
                <script nonce="${nonce}" src="${webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'media', 'context-menu.js'))}"></script>
                <script nonce="${nonce}" src="${webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'media', 'diagram.js'))}"></script>
                <script nonce="${nonce}" src="${webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'media', 'enhanced-diagram.js'))}"></script>
                <script nonce="${nonce}" src="${webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'media', 'query-editor-enhanced.js'))}"></script>
                <script nonce="${nonce}" src="${webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'media', 'events.js'))}"></script>
                <!-- Table Tabs UI must be loaded before main.js -->
                <script nonce="${nonce}" src="${tableTabsScriptUri}"></script>
                <!-- Main application script - loads last and uses functions from modules above -->
                <script nonce="${nonce}" src="${scriptUri}"></script>
            </body>
            </html>`;
    }

    private async handleDownloadBlobRequest(
        webviewPanel: vscode.WebviewPanel,
        databasePath: string,
        requestId: string,
        filename: string,
        mime: string,
        dataBase64: string
    ): Promise<void> {
        const reqId = requestId.trim().length > 0 ? requestId.trim() : undefined;
        try {
            const safeName = filename.trim().length > 0
                ? path.basename(filename.trim())
                : 'blob.bin';
            const safeMime = mime.trim().length > 0
                ? mime.trim()
                : 'application/octet-stream';
            const payload = dataBase64;

            if (!payload) {
                this.postWebviewMessage(webviewPanel.webview, {
                    type: 'downloadBlobResult',
                    requestId: reqId,
                    success: false,
                    message: 'No blob data provided.'
                });
                return;
            }

            const buffer = Buffer.from(payload, 'base64');
            if (!buffer || buffer.length === 0) {
                this.postWebviewMessage(webviewPanel.webview, {
                    type: 'downloadBlobResult',
                    requestId: reqId,
                    success: false,
                    message: 'Blob data was empty.'
                });
                return;
            }

            const defaultDir = path.dirname(databasePath);
            const defaultUri = vscode.Uri.file(path.join(defaultDir, safeName));

            const ext = path.extname(safeName).replace('.', '').toLowerCase();
            const filters: Record<string, string[]> = {};
            if (ext) {
                filters[ext.toUpperCase()] = [ext];
            }
            filters['All Files'] = ['*'];

            const target = await vscode.window.showSaveDialog({
                defaultUri,
                saveLabel: 'Save Blob',
                filters
            });

            if (!target) {
                this.postWebviewMessage(webviewPanel.webview, {
                    type: 'downloadBlobResult',
                    requestId: reqId,
                    success: false,
                    canceled: true
                });
                return;
            }

            await fs.promises.writeFile(target.fsPath, buffer);

            this.postWebviewMessage(webviewPanel.webview, {
                type: 'downloadBlobResult',
                requestId: reqId,
                success: true,
                bytes: buffer.length,
                path: target.fsPath,
                mime: safeMime
            });
        } catch (error) {
            this.debugError('downloadBlob', 'Failed to save blob:', error);
            this.postWebviewMessage(webviewPanel.webview, {
                type: 'downloadBlobResult',
                requestId: reqId,
                success: false,
                message: (error && typeof error === 'object' && 'message' in error) ? (error as any).message : String(error)
            });
        }
    }

    private async handleDatabaseInfoRequest(webviewPanel: vscode.WebviewPanel, databasePath: string, key?: string, pageLoaded?: boolean) {
        if (pageLoaded) {
            // What was typed in the page before this one is saved first, so that this one shows it. It asks for its rows itself.
            this.lastSync.delete(webviewPanel);
            await this.saveOpenCells(webviewPanel);
            if (this.closedPanels.has(webviewPanel)) {
                return; // nobody would close the connection
            }
        }
        try {
            const dbService = await this.getOrCreateConnection(databasePath, key);
            const tables = await dbService.getTables();

            // Fetch columns for all tables
            const tableColumns: Record<string, string[]> = {};
            for (const table of tables) {
                try {
                    const schema = await dbService.getTableSchema(table.name);
                    // schema.values is an array of rows, each row is an array of column values
                    // schema.columns is ["cid", "name", "type", ...]
                    // We want the 'name' property from each row
                    const nameIndex = schema.columns.indexOf("name");
                    if (nameIndex !== -1) {
                        tableColumns[table.name] = schema.values.map(row => row[nameIndex]);
                    } else {
                        tableColumns[table.name] = [];
                    }
                } catch (err) {
                    tableColumns[table.name] = [];
                }
            }

            this.postWebviewMessage(webviewPanel.webview, {
                type: 'databaseInfo',
                success: true,
                tables: tables,
                tableColumns: tableColumns
            });
        } catch (error) {
            if (this.closedPanels.has(webviewPanel)) {
                // Other editors can still be using the connection.
                return;
            }
            // Close the connection if it failed
            this.closeConnection(databasePath, key);
            this.postWebviewMessage(webviewPanel.webview, {
                type: 'error',
                message: `Failed to load database: ${error}`
            });
        }
    }

    public async connectOpenEditor(uri: vscode.Uri, key?: string): Promise<boolean> {
        const databasePath = this.getDatabasePath(uri);
        const panels = this.getPanels(databasePath);
        await Promise.all(panels.map(panel => this.handleDatabaseInfoRequest(panel, databasePath, key)));
        return panels.length > 0;
    }

    private async handleQueryExecution(webviewPanel: vscode.WebviewPanel, databasePath: string, query: string, key?: string) {
        try {
            const dbService = await this.getOrCreateConnection(databasePath, key);
            const result = await dbService.executeUserQuery(query);

            this.postWebviewMessage(webviewPanel.webview, {
                type: 'queryResult',
                success: true,
                data: result.values,
                columns: result.columns,
                largeIntegerColumns: result.largeIntegerColumns,
                query: query,
                truncated: result.truncated,
                maxRows: result.maxRows
            });
        } catch (error) {
            this.postWebviewMessage(webviewPanel.webview, {
                type: 'error',
                message: `Query execution failed: ${error}`
            });
        }
    }

    private async handleTableDataRequest(webviewPanel: vscode.WebviewPanel, databasePath: string, tableName: string, key?: string, page?: number, pageSize?: number, setSync: boolean = true, syncToken?: TableSyncState, preserveEditing: boolean = false) {
        if (syncToken && this.lastSync.get(webviewPanel) !== syncToken) {
            return;
        }
        const requestToken: TableSyncState = {
            table: tableName,
            since: syncToken?.since ?? '',
            page: page ?? 1,
            pageSize: pageSize ?? 1000,
            key
        };
        this.lastSync.set(webviewPanel, requestToken);
        const syncIsCurrent = () => this.lastSync.get(webviewPanel) === requestToken;
        try {
            if (!syncIsCurrent()) {
                return;
            }
            const dbService = await this.getOrCreateConnection(databasePath, key);
            if (!syncIsCurrent()) {
                return;
            }
            
            const result = await dbService.getTableDataPaginated(
                tableName, page ?? 1, pageSize ?? this.getSettings().defaultPageSize
            );
            if (!syncIsCurrent()) {
                return;
            }
            // Store only the values actually used by the service, including on
            // reloads following a cell edit.
            page = result.page;
            pageSize = result.pageSize;
            requestToken.page = result.page;
            requestToken.pageSize = result.pageSize;
            let totalRowCount: number | null = null;
            let totalRowsKnown = false;
            let pendingRowCount: Promise<number | null> | undefined;
            const cacheKey = `${databasePath}:${tableName}`;
            const cachedCount = this.rowCountCache.get(cacheKey);
            if (typeof cachedCount === 'number') {
                totalRowCount = cachedCount;
                totalRowsKnown = true;
            } else {
                pendingRowCount = dbService.getRowCount(tableName).catch(err => {
                    this.debugWarn('getRowCount', `Failed to compute row count for ${tableName}:`, err);
                    return null;
                });
            }

            // Get foreign key information for the table
            const metaKey = `${databasePath}:${tableName}`;
            let foreignKeys: any[] = this.foreignKeysCache.get(metaKey) || [];
            if (foreignKeys.length === 0) {
                try {
                    foreignKeys = await dbService.getForeignKeys(tableName);
                    if (!syncIsCurrent()) {
                        return;
                    }
                    this.foreignKeysCache.set(metaKey, foreignKeys);
                } catch (err) {
                    this.debugWarn('getForeignKeys', `Failed to fetch foreign keys for ${tableName}:`, err);
                    foreignKeys = [];
                }
            }

            // Get full column info (with fk metadata); cache + allow async fill for faster first paint.
            const cachedColumnInfo = this.tableInfoCache.get(metaKey);
            let columnInfo: any[] | null = Array.isArray(cachedColumnInfo) ? cachedColumnInfo : null;
            if (!columnInfo) {
                // Fill in background; UI doesn't need this to render the page.
                dbService.getTableInfo(tableName).then(info => {
                    if (!syncIsCurrent()) {
                        return;
                    }
                    this.tableInfoCache.set(metaKey, info as any[]);
                    this.postWebviewMessage(webviewPanel.webview, {
                        type: 'tableColumnInfo',
                        tableName,
                        columnInfo: info
                    });
                }).catch(err => {
                    this.debugWarn('getTableInfo', `Failed to fetch column info for ${tableName}:`, err);
                });
            }

            if (!syncIsCurrent()) {
                return;
            }
            this.postWebviewMessage(webviewPanel.webview, {
                type: 'tableData',
                success: true,
                tableName,
                data: result.values,
                columns: result.columns,
                rowIdentities: result.rowIdentities,
                largeIntegerColumns: result.largeIntegerColumns,
                editable: result.editable,
                editError: result.editError,
                deletable: result.deletable,
                deleteError: result.deleteError,
                foreignKeys: foreignKeys,
                columnInfo: columnInfo,
                page: page,
                pageSize: pageSize,
                maxTablePageSize: result.maxTablePageSize,
                totalRows: totalRowCount,
                totalRowsKnown,
                preserveEditing
            });
            // Publish the count after the matching data, even if counting
            // finished first, so it cannot update the previous table wrapper.
            void pendingRowCount?.then(count => {
                if (count === null || !syncIsCurrent()) {
                    return;
                }
                this.rowCountCache.set(cacheKey, count);
                this.postWebviewMessage(webviewPanel.webview, {
                    type: 'tableRowCount', tableName, totalRows: count,
                    page: result.page, pageSize: result.pageSize,
                    maxTablePageSize: result.maxTablePageSize
                });
            });
            if (setSync) {
                this.lastSync.set(webviewPanel, requestToken);
                this.debugLog('getTableDataPaginated', 'lastSync set for', databasePath, {
                    table: tableName,
                    page,
                    pageSize,
                    rowCount: result.values.length
                });
            }
        } catch (error) {
            if (!syncIsCurrent()) {
                return;
            }
            this.postWebviewMessage(webviewPanel.webview, {
                type: 'error',
                message: `Failed to load table data: ${error}`,
                failedTable: tableName,
                reason: reasonFor(error)
            });
        }
    }

    /** When VS Code closes, it does not close the editors one by one before. */
    public async saveAllOpenCells(): Promise<void> {
        await Promise.all(Array.from(this.openCells.keys(), panel => this.saveOpenCells(panel)));
    }

    /** Save what was typed in the cells that were still open when their page went away, as the page does when a cell is left. */
    private async saveOpenCells(webviewPanel: vscode.WebviewPanel): Promise<void> {
        const openCells = this.openCells.get(webviewPanel);
        this.openCells.delete(webviewPanel);
        if (openCells) {
            await this.saveEditsOfClosedPage(webviewPanel, openCells.databasePath, openCells.edits);
        }
    }

    /** A cell that is being saved is not open any more. The page says so in its next message, but its editor can be closed before that. */
    private forgetOpenCell(webviewPanel: vscode.WebviewPanel, { tableName, rowIdentity, columnName }: Pick<OpenCellEdit, 'tableName' | 'rowIdentity' | 'columnName'>): void {
        const openCells = this.openCells.get(webviewPanel);
        if (openCells) {
            openCells.edits = openCells.edits.filter(edit =>
                !isDeepStrictEqual([edit.tableName, edit.rowIdentity, edit.columnName], [tableName, rowIdentity, columnName]));
        }
    }

    private async saveEditsOfClosedPage(webviewPanel: vscode.WebviewPanel, databasePath: string, edits: OpenCellEdit[]): Promise<void> {
        edits.filter(edit => edit.error).forEach(edit => this.reportUnsavedChange(databasePath, new Error(edit.error)));
        const validEdits = edits.filter(edit => !edit.error);
        if (!validEdits.length) {
            return;
        }
        const save = (dbService: DatabaseService) => Promise.all(validEdits.map(edit =>
            dbService.updateCellData(edit.tableName, edit.rowIdentity, edit.columnName, edit.newValue, edit.expectedValue, edit.expectedRow, webviewPanel)
                .catch(error => this.reportUnsavedChange(databasePath, error))
        ));
        try {
            // An open connection has to know about the edits before it is closed, right after this.
            const connection = this.findConnection(databasePath);
            if (connection) {
                await save(connection);
            } else {
                // If the key was entered as a command, the page doesn't know it, or still has a wrong one.
                const opening = this.getConnectionForEdits(databasePath, this.encryptionKeys.get(databasePath) || validEdits[0].key);
                if (this.getPanels(databasePath).length === 0) {
                    this.closeConnection(databasePath);
                }
                await save(await opening);
            }
        } catch (error) {
            this.reportUnsavedChange(databasePath, error);
        }
        await this.refreshEditors(databasePath);
    }

    private async handleCellUpdateRequest(webviewPanel: vscode.WebviewPanel, databasePath: string, tableName: string, requestId: string, rowIdentity: RowIdentity, columnName: string, newValue: unknown, key?: string, expectedValue?: unknown, expectedRow?: RowValues) {
        const knownKey = this.encryptionKeys.get(databasePath) || key;
        // What the editors show. If the database has to be opened for this edit, the file is read again.
        const revision = this.findConnection(databasePath)?.revision;
        let dbService: DatabaseService | undefined;
        try {
            dbService = await this.getConnectionForEdits(databasePath, key);
            const updateResult = await dbService.updateCellData(tableName, rowIdentity, columnName, newValue, expectedValue, expectedRow, webviewPanel);

            // Send success response
            if (!this.closedPanels.has(webviewPanel)) {
                this.postWebviewMessage(webviewPanel.webview, {
                    type: 'cellUpdateSuccess',
                    success: true,
                    tableName: tableName,
                    requestId,
                    columnName: columnName,
                    newValue: updateResult.value,
                    newValueIsLargeInteger: updateResult.isLargeInteger,
                    rowIdentity: updateResult.identity,
                    changes: updateResult.changes
                });
            }
        } catch (error) {
            // The message of an OutdatedCellError says what the cell holds, which does not belong in a log.
            this.debugError('handleCellUpdateRequest', 'Cell update failed:', error instanceof OutdatedCellError ? 'The cell was changed meanwhile.' : error);
            if (this.closedPanels.has(webviewPanel)) {
                if (!dbService) {
                    // After a reload, closing the editor can end the opening that this edit was waiting for.
                    await this.saveEditsOfClosedPage(webviewPanel, databasePath, [{ tableName, rowIdentity, columnName, newValue, expectedValue, expectedRow, key: knownKey }]);
                    return;
                }
                this.reportUnsavedChange(databasePath, error);
            } else {
                const message = error instanceof Error ? error.message : String(error);
                // The page reports this text as open again, but the editor can be closed before that.
                const edits = this.openCells.get(webviewPanel)?.edits ?? [];
                this.openCells.set(webviewPanel, { databasePath, edits: [...edits, { requestId, tableName, rowIdentity, columnName, newValue, error: message }] });
                this.postWebviewMessage(webviewPanel.webview, {
                    type: 'cellUpdateError',
                    success: false,
                    message,
                    outdated: error instanceof OutdatedCellError || error instanceof OutdatedRowError,
                    ...(error instanceof OutdatedCellError ? {
                        currentValue: error.value,
                        currentValueIsLargeInteger: error.isLargeInteger,
                        rowIdentity: error.identity,
                        row: error.row,
                        changedColumns: error.changedColumns,
                        mayBeOtherRow: error.mayBeOtherRow
                    } : {}),
                    tableName: tableName,
                    requestId,
                    columnName: columnName
                });
            }
            // Nothing was saved, so the rows on screen are only out of date if the file was read again.
            if (!dbService || dbService.revision === revision) {
                return;
            }
        }
        await this.refreshEditors(databasePath);
    }

    /** Read what is on screen again, whichever table that is: a trigger or a view can show a change elsewhere. */
    private async refreshEditors(databasePath: string, except?: vscode.WebviewPanel): Promise<void> {
        for (const { panel, sync } of this.retireLoads(databasePath, except)) {
            await this.handleTableDataRequest(
                panel,
                databasePath,
                sync.table,
                sync.key,
                sync.page,
                sync.pageSize,
                true,
                sync,
                true
            );
        }
    }

    /** Forget what was read from a database, and what is still being read. Returns what each open editor shows. */
    private retireLoads(databasePath: string, except?: vscode.WebviewPanel): Array<{ panel: vscode.WebviewPanel; sync: TableSyncState }> {
        this.invalidateCachesForDatabase(databasePath);
        return this.getPanels(databasePath).flatMap(panel => {
            const current = this.lastSync.get(panel);
            if (!current || panel === except) {
                return [];
            }
            const sync = { ...current };
            this.lastSync.set(panel, sync);
            return [{ panel, sync }];
        });
    }

    private async handleTableSchemaRequest(webviewPanel: vscode.WebviewPanel, databasePath: string, tableName: string, key?: string) {
        try {
            this.debugLog('handleSchemaRequest', `Handling schema request for table: ${tableName}, key provided: ${key ? '[PROVIDED]' : '[EMPTY]'}`);
            const dbService = await this.getOrCreateConnection(databasePath, key);
            const result = await dbService.getTableSchema(tableName);
            
            // Also get foreign key information for the table
            const foreignKeys = await dbService.getForeignKeys(tableName);

            this.debugLog('handleSchemaRequest', `Schema result for ${tableName}: ${result.columns.length} columns, ${result.values.length} rows`);
            this.debugLog('handleSchemaRequest', `Foreign keys for ${tableName}:`, foreignKeys);
            
            this.postWebviewMessage(webviewPanel.webview, {
                type: 'tableSchema',
                success: true,
                tableName: tableName,
                data: result.values,
                columns: result.columns,
                foreignKeys: foreignKeys
            });
        } catch (error) {
            this.debugError('handleSchemaRequest', `Schema request failed for ${tableName}:`, error);
            this.postWebviewMessage(webviewPanel.webview, {
                type: 'error',
                message: `Failed to load table schema: ${error}`,
                failedSchema: tableName,
                reason: reasonFor(error)
            });
        }
    }

    private async handleERDiagramRequest(webviewPanel: vscode.WebviewPanel, databasePath: string, key?: string) {
        try {
            this.debugLog('handleERDiagramRequest', '=== ER DIAGRAM REQUEST START ===');
            this.debugLog('handleERDiagramRequest', `Database path: ${databasePath}`);
            this.debugLog('handleERDiagramRequest', `Key provided: ${key ? 'YES' : 'NO'}`);
            
            // Send progress update - step 1
            this.postWebviewMessage(webviewPanel.webview, {
                type: 'erDiagramProgress',
                step: 1,
                message: 'Connecting to database...'
            });
            
            this.debugLog('ERDiagram', 'Attempting to get database connection...');
            const dbService = await this.getOrCreateConnection(databasePath, key);
            this.debugLog('ERDiagram', 'Database connection successful');
            
            // Send progress update - step 2
            this.postWebviewMessage(webviewPanel.webview, {
                type: 'erDiagramProgress',
                step: 2,
                message: 'Analyzing database tables...'
            });
            
            this.debugLog('ERDiagram', 'Getting tables list...');
            // Get all tables
            const tables = await dbService.getTables();
            this.debugLog('ERDiagram', `Found ${tables.length} tables:`, tables.map(t => t.name));
            
            // Send progress update with table count
            this.postWebviewMessage(webviewPanel.webview, {
                type: 'erDiagramProgress',
                step: 2,
                message: `Found ${tables.length} tables, analyzing schemas...`
            });
            
            this.debugLog('ERDiagram', `Starting schema analysis for ${tables.length} tables...`);
            
            // Get schema for each table
            const tablesWithSchemas = await Promise.all(
                tables.map(async (table, index) => {
                    this.debugLog('ERDiagram', `Processing table ${index + 1}/${tables.length}: ${table.name}`);
                    
                    // Send progress update for each table
                    this.postWebviewMessage(webviewPanel.webview, {
                        type: 'erDiagramProgress',
                        step: 2,
                        message: `Analyzing table ${index + 1}/${tables.length}: ${table.name}`
                    });
                    
                    try {
                        const schema = await dbService.getTableSchema(table.name);
                        this.debugLog('ERDiagram', `Schema for ${table.name}:`, schema);
                        
                        const columns = schema.values.map((row: any) => ({
                            name: row[1], // column name
                            type: row[2], // data type
                            notNull: row[3] === 1, // not null constraint
                            defaultValue: row[4], // default value
                            primaryKey: row[5] === 1 // primary key
                        }));
                        
                        this.debugLog('ERDiagram', `Table ${table.name} processed: ${columns.length} columns`);
                        
                        return {
                            name: table.name,
                            columns: columns
                        };
                    } catch (error) {
                        this.debugError('ERDiagram', `Error processing table ${table.name}:`, error);
                        throw error;
                    }
                })
            );

            this.debugLog('ERDiagram', 'Schema analysis complete. Starting foreign key detection...');
            
            // Send progress update - step 3
            this.postWebviewMessage(webviewPanel.webview, {
                type: 'erDiagramProgress',
                step: 3,
                message: 'Detecting foreign key relationships...'
            });

            // Get foreign key relationships
            const relationships = await Promise.all(
                tables.map(async (table, index) => {
                    try {
                        this.debugLog('ERDiagram', `Checking foreign keys for table ${index + 1}/${tables.length}: ${table.name}`);
                        
                        const foreignKeys = await dbService.getForeignKeys(table.name);
                        this.debugLog('ERDiagram', `Foreign keys for ${table.name}:`, foreignKeys);
                        
                        const fkList = foreignKeys.map((fk) => ({
                            column: fk.column,
                            referencedTable: fk.referencedTable,
                            referencedColumn: fk.referencedColumn
                        }));
                        
                        if (fkList.length > 0) {
                            this.debugLog('ERDiagram', `Found ${fkList.length} foreign keys in ${table.name}:`, fkList);
                        }
                        
                        return {
                            table: table.name,
                            foreignKeys: fkList
                        };
                    } catch (error) {
                        this.debugError('ERDiagram', `Failed to get foreign keys for ${table.name}:`, error);
                        return {
                            table: table.name,
                            foreignKeys: []
                        };
                    }
                })
            );

            const filteredRelationships = relationships.filter(rel => rel.foreignKeys.length > 0);
            this.debugLog('ERDiagram', `Found ${filteredRelationships.length} tables with foreign key relationships`);
            this.debugLog('ERDiagram', 'Relationships:', filteredRelationships);

            this.debugLog('ERDiagram', 'Sending final ER diagram data...');
            
            // Send final success message
            this.postWebviewMessage(webviewPanel.webview, {
                type: 'erDiagram',
                success: true,
                tables: tablesWithSchemas,
                relationships: filteredRelationships
            });
            
            this.debugLog('ERDiagram', '=== ER DIAGRAM REQUEST COMPLETE ===');
            
        } catch (error) {
            this.debugError('ERDiagram', '=== ER DIAGRAM REQUEST FAILED ===');
            this.debugError('ERDiagram', 'Error details:', error);
            this.debugError('ERDiagram', 'Stack trace:', error instanceof Error ? error.stack : 'No stack trace');
            
            this.postWebviewMessage(webviewPanel.webview, {
                type: 'erDiagram',
                success: false,
                error: error instanceof Error ? error.message : String(error)
            });
        }
    }

    private async handleDeleteRowsRequest(webviewPanel: vscode.WebviewPanel, databasePath: string, tableName: string, requestId: string, rowIdentities: RowIdentity[], key?: string, expectedRows?: unknown[][]) {
        const originatingSync = this.lastSync.get(webviewPanel);
        const revision = this.findConnection(databasePath)?.revision;
        let dbService: DatabaseService | undefined;
        try {
            dbService = await this.getConnectionForEdits(databasePath, key);
            const changes = await dbService.deleteRows(tableName, rowIdentities, expectedRows);
            // The page of this editor asks for its rows itself.
            void this.refreshEditors(databasePath, webviewPanel);
            if (this.closedPanels.has(webviewPanel)) {
                return;
            }
            const previousSync = this.lastSync.get(webviewPanel);
            let refreshSync: TableSyncState | undefined;
            if (previousSync) {
                refreshSync = { ...previousSync };
                this.lastSync.set(webviewPanel, refreshSync);
            }
            const totalRows = await dbService.getRowCount(tableName).catch(error => {
                // Deletion has already committed. A failed refresh must not
                // turn its acknowledgement into an apparent deletion failure.
                this.debugWarn('DeleteRows', `Failed to count remaining rows in ${tableName}:`, error);
                return undefined;
            });
            this.postWebviewMessage(webviewPanel.webview, {
                type: 'deleteRowsSuccess', tableName, requestId, changes, totalRows
            });
            if (refreshSync && previousSync !== originatingSync) {
                // The originating wrapper may have been detached while the
                // write waited or saved. Refresh the destination view as well;
                // its editor can defer this automatic snapshot until settled.
                await this.handleTableDataRequest(webviewPanel, databasePath,
                    refreshSync.table, refreshSync.key, refreshSync.page,
                    refreshSync.pageSize, true, refreshSync, true);
            }
        } catch (error) {
            if (this.closedPanels.has(webviewPanel)) {
                this.reportUnsavedChange(databasePath, error);
            } else {
                this.postWebviewMessage(webviewPanel.webview, {
                    type: 'deleteRowsError', tableName, requestId,
                    message: error instanceof OutdatedRowError ? error.message : `Failed to delete selected rows: ${error}`
                });
            }
            if (dbService && (dbService.revision !== revision || error instanceof OutdatedRowError)) {
                await this.refreshEditors(databasePath);
            }
        }
    }

    private async handleDeleteRowRequest(webviewPanel: vscode.WebviewPanel, databasePath: string, tableName: string, rowId: any, key?: string) {
        this.debugLog('DeleteRow', 'Starting delete row request:', {
            databasePath,
            tableName,
            rowId,
            hasKey: !!key
        });

        try {
            const dbService = await this.getConnectionForEdits(databasePath, key);
            
            const identifiers = Array.isArray(rowId) ? rowId : [rowId];

            // Delete the row(s)
            for (const identifier of identifiers) {
                this.debugLog('DeleteRow', 'Deleting row with identifier:', identifier);
                await dbService.deleteRow(tableName, identifier);
            }

            // Invalidate caches for this table so subsequent reads are fresh.
            this.invalidateCachesForTable(databasePath, tableName);
            if (this.closedPanels.has(webviewPanel)) {
                return;
            }
            
            // Send success response
            this.postWebviewMessage(webviewPanel.webview, {
                type: 'deleteRowSuccess',
                success: true,
                tableName: tableName,
                rowId: rowId
            });
            
            this.debugLog('DeleteRow', 'Row deletion completed successfully');
        } catch (error) {
            this.debugError('DeleteRow', 'Row deletion failed:', error);
            if (this.closedPanels.has(webviewPanel)) {
                this.reportUnsavedChange(databasePath, error);
                return;
            }
            this.postWebviewMessage(webviewPanel.webview, {
                type: 'deleteRowError',
                success: false,
                message: `Failed to delete row: ${error}`,
                tableName: tableName,
                rowId: rowId
            });
        }
    }

    /** The page that asked for the change is gone, so the message goes to the VS Code window. */
    private reportUnsavedChange(databasePath: string, error: unknown): void {
        const reason = error instanceof Error ? error.message : String(error);
        void vscode.window.showErrorMessage(plainText(`A change to ${path.basename(databasePath)} was not saved. ${reason}`));
    }

    /** Whether the open editors of a database read and save it encrypted, or undefined if they have no connection */
    public isEncrypted(uri: vscode.Uri): boolean | undefined {
        return this.findConnection(this.getDatabasePath(uri))?.isEncrypted;
    }

    // Connection management methods
    private async getOrCreateConnection(databasePath: string, key?: string): Promise<DatabaseService> {
        const connection = await this.findOrOpenConnection(databasePath, key).catch(error => {
            if (this.knownEncryption.get(databasePath) === 'unencrypted' && fs.existsSync(databasePath) && !isUnencryptedDatabase(databasePath)) {
                // Another file has taken its place. If that one is decrypted as well, the user has to know it.
                this.knownEncryption.delete(databasePath);
            }
            throw error;
        });
        const known = this.knownEncryption.get(databasePath);
        if (connection.isEncrypted) {
            this.knownEncryption.set(databasePath, 'encrypted');
        } else if (connection.isEncrypted === false && known && known !== 'unencrypted' && !this.otherVersions.has(databasePath)) {
            this.knownEncryption.set(databasePath, 'unencrypted');
            // The editor goes on without the key, so nothing else would tell. Another version of a file can't be edited.
            void vscode.window.showWarningMessage(plainText(
                `${path.basename(databasePath)} is ${known === 'encrypted' ? 'no longer' : 'not'} encrypted. Edits are saved unencrypted.`
            ));
        }
        return connection;
    }

    /** An edit is also saved if its editor is closed while the database is still being opened. */
    private getConnectionForEdits(databasePath: string, key?: string): Promise<DatabaseService> {
        const connection = this.getOrCreateConnection(databasePath, key);
        this.findOpenings(databasePath).forEach(([, opening]) => { opening.hasEdits = true; });
        return connection;
    }

    private async findOrOpenConnection(databasePath: string, key?: string): Promise<DatabaseService> {
        // Normalize the key to handle undefined, null, and empty string consistently
        const normalizedKey = key || this.encryptionKeys.get(databasePath) || '';
        const connectionKey = `${databasePath}:${normalizedKey}`;
        
        this.debugLog('Connection', `Getting connection for: ${databasePath}, key: ${normalizedKey ? '[PROVIDED]' : '[EMPTY]'}`);
        this.debugLogConnections();
        
        if (this.activeConnections.has(connectionKey)) {
            this.debugLog('Connection', 'Reusing existing connection');
            return this.activeConnections.get(connectionKey)!;
        }
        
        // If no exact match, try to find an existing connection for this database path
        // This handles cases where the key might be passed inconsistently
        const existingConnection = this.findConnection(databasePath);
        if (existingConnection) {
            this.debugLog("Connection", `Found existing connection for database path: ${databasePath}`);
            return existingConnection;
        }
        
        // Requests that arrive while the database is being opened share that connection.
        const keyMatters = normalizedKey && !isUnencryptedDatabase(databasePath);
        const running = this.openings.get(connectionKey) ?? (keyMatters ? undefined : this.findOpening(databasePath));
        if (running) {
            this.debugLog('Connection', 'Waiting for the connection that is being opened');
            return running.connection;
        }

        this.debugLog('Connection', 'Creating new connection');
        const opening = {
            dbService: new DatabaseService(this.readRowLimit, this.otherVersions.has(databasePath)
                ? 'This is another version of the file, so it can only be read. Open the file itself to edit it.' : undefined)
        } as Opening;
        this.openings.set(connectionKey, opening);
        opening.connection = this.openConnection(opening, databasePath, connectionKey, normalizedKey || undefined);
        return opening.connection;
    }

    private findConnection(databasePath: string): DatabaseService | undefined {
        for (const [connectionKey, connection] of this.activeConnections) {
            if (connectionKey.startsWith(`${databasePath}:`)) {
                return connection;
            }
        }
        return undefined;
    }

    /** VS Code provides the content of another version. Only SQLCipher needs it in a file, but this way both kinds are read alike. */
    private async openOtherVersion(dbService: DatabaseService, uri: vscode.Uri, key?: string): Promise<void> {
        const content = await vscode.workspace.fs.readFile(uri);
        await inPrivateFolder(async folder => {
            const copy = path.join(folder, 'version.db');
            fs.writeFileSync(copy, content, { mode: 0o600 });
            await dbService.openDatabase(copy, key);
        });
    }

    private async openConnection(opening: Opening, databasePath: string, connectionKey: string, key?: string): Promise<DatabaseService> {
        const { dbService } = opening;
        const isCurrent = () => this.openings.get(connectionKey) === opening;
        const throwIfEnded = () => {
            if (!isCurrent() && !opening.isLast) {
                throw new Error('The database was closed.');
            }
        };
        try {
            const otherVersion = this.otherVersions.get(databasePath);
            await (otherVersion ? this.openOtherVersion(dbService, otherVersion, key) : dbService.openDatabase(databasePath, key));
            throwIfEnded();
            if (isCurrent()) {
                this.activeConnections.set(connectionKey, dbService);
                this.encryptionKeys.set(databasePath, key ?? '');
                this.failedFileStates.delete(databasePath);
            }
            return dbService;
        } catch (error) {
            if (isCurrent()) {
                this.failedFileStates.set(databasePath, dbService.fileState);
                throw error;
            }
            // closeConnection has ended this opening. After a reload there is a newer connection to use instead.
            const newerConnection = this.activeConnections.get(connectionKey) ?? this.openings.get(connectionKey)?.connection;
            // One that belongs to a closed editor must not wait for the next editor, which waits for its edits.
            if (!newerConnection || opening.isLast) {
                throw error;
            }
            return newerConnection;
        } finally {
            if (isCurrent()) {
                this.openings.delete(connectionKey);
            }
            this.catchUpWithFile(databasePath);
        }
    }

    /** Look at the files of a database again if something has touched them while they were being read. */
    private catchUpWithFile(databasePath: string): void {
        if (!this.isReading(databasePath) && this.touchedWhileReading.delete(databasePath)) {
            // The requests that waited for this connection are answered before the next turn begins.
            setImmediate(() => this.handleDatabaseFileEvent(databasePath));
        }
    }

    private isReading(databasePath: string): boolean {
        return this.refreshes.has(databasePath) || !!this.findOpening(databasePath);
    }

    private findOpenings(databasePath: string) {
        return Array.from(this.openings).filter(([connectionKey]) => connectionKey.startsWith(`${databasePath}:`));
    }

    private findOpening(databasePath: string): Opening | undefined {
        return this.findOpenings(databasePath)[0]?.[1];
    }

    private closeConnection(databasePath: string, key?: string): void {
        if (key !== undefined) {
            const normalizedKey = key || '';
            const connectionKey = `${databasePath}:${normalizedKey}`;
            const connection = this.activeConnections.get(connectionKey);
            if (connection) {
                this.debugLog('Connection', `Closing connection for: ${databasePath}, key: ${normalizedKey ? '[PROVIDED]' : '[EMPTY]'}`);
                this.closeAfterEdits(databasePath, connection);
                this.activeConnections.delete(connectionKey);
            }
        } else {
            const keysToDelete = [];
            for (const [connectionKey, connection] of this.activeConnections) {
                if (connectionKey.startsWith(`${databasePath}:`)) {
                    this.debugLog('Connection', `Closing connection for database path: ${databasePath}`);
                    this.closeAfterEdits(databasePath, connection);
                    keysToDelete.push(connectionKey);
                }
            }
            keysToDelete.forEach(key => this.activeConnections.delete(key));
            for (const [connectionKey, opening] of this.findOpenings(databasePath)) {
                this.openings.delete(connectionKey);
                if (opening.hasEdits && this.getPanels(databasePath).length === 0) {
                    // There will be no newer connection for the edits that wait for this one.
                    opening.isLast = true;
                    this.closeAfterEdits(databasePath, opening.connection);
                } else {
                    // Its result would be out of date, or nobody would ever close it.
                    opening.dbService.closeDatabase();
                }
            }
        }
    }
    
    /** Several messages of a page can arrive in one go. The edits among them ask for their connection before the next turn begins. */
    private closeAfterEdits(databasePath: string, connection: DatabaseService | Promise<DatabaseService>): void {
        announceEdit(databasePath, (async () => {
            const dbService = await connection;
            await new Promise(resolve => setImmediate(resolve));
            await dbService.closeAfterEdits();
        })());
    }

    private closeAllConnections(): void {
        for (const connection of this.activeConnections.values()) {
            void connection.closeAfterEdits();
        }
        this.activeConnections.clear();
        for (const { dbService } of this.openings.values()) {
            dbService.closeDatabase();
        }
        this.openings.clear();
    }

    private debugLogConnections(): void {
        this.debugLog('Connection', `Active connections (${this.activeConnections.size})`);
    }

    // Add a global cleanup method for extension deactivation
    public dispose(): void {
        this.databaseWatcher.disposeAll();
        this.webviewPanels.clear();
        this.closeAllConnections();
    }

    /** Something has touched the files of a database. That can also have been this extension, which creates and deletes a -wal file by reading. */
    private handleDatabaseFileEvent(databasePath: string): void {
        if (this.isReading(databasePath)) {
            // Show what is being read before looking at the file again. If every change started a new
            // opening instead, a large database that changes often would never be shown at all.
            this.touchedWhileReading.add(databasePath);
            return;
        }
        if (!this.hasChangedOnDisk(databasePath)) {
            this.debugLog('DatabaseChange', `Nothing new in ${databasePath}`);
            return;
        }
        void this.handleExternalDatabaseChange(databasePath);
        // Notify the webviews for this file if open
        for (const panel of this.getPanels(databasePath)) {
            void this.postWebviewMessage(panel.webview, {
                type: 'externalDatabaseChanged',
                databasePath
            });
        }
    }

    /** Whether a database contains something else than this extension has last read from it or written to it. */
    private hasChangedOnDisk(databasePath: string): boolean {
        return hasChangedSince(this.findConnection(databasePath)?.fileState ?? this.failedFileStates.get(databasePath), databasePath);
    }

    /** Read a file again with this key if it has changed. No file event tells about that while monitoring is off. */
    public async checkForChanges(uri: vscode.Uri, key: string): Promise<void> {
        const databasePath = this.getDatabasePath(uri);
        const opening = this.findOpening(databasePath);
        if (opening) {
            // Its content may be from before the change. The requests that wait for it are answered before the next turn begins.
            await opening.connection.catch(() => undefined);
            await new Promise(resolve => setImmediate(resolve));
        }
        // Another version of a file never changes.
        if (this.otherVersions.has(databasePath) || !this.hasChangedOnDisk(databasePath)) {
            return;
        }
        for (const panel of this.getPanels(databasePath)) {
            const sync = this.lastSync.get(panel);
            if (sync) {
                // The page may have asked for its table with an older key, or without one.
                sync.key = key;
            }
        }
        if (this.isReading(databasePath)) {
            // The refresh that is under way looks at the file again when it has finished.
            this.touchedWhileReading.add(databasePath);
            return;
        }
        await this.handleExternalDatabaseChange(databasePath);
    }

    public async handleExternalDatabaseChange(databasePath: string) {
        this.debugLog('DatabaseChange', `[handleExternalDatabaseChange] Triggered for ${databasePath}`);
        this.refreshes.add(databasePath);
        try {
            // Edits that were asked for before this are saved first.
            await this.findConnection(databasePath)?.readOutsideChanges().catch(error => {
                this.debugError('DatabaseChange', `Failed to read ${databasePath} again:`, error);
                // What is in memory is out of date. The refresh tries to open the file, and shows why that fails.
                this.closeConnection(databasePath);
            });
            // External changes can modify data and schema. A refresh supersedes pending counts/metadata
            // from the old load, just as a new user-initiated page request does.
            for (const { panel, sync } of this.retireLoads(databasePath)) {
                await this.refreshEditor(panel, databasePath, sync);
            }
        } finally {
            this.refreshes.delete(databasePath);
            this.catchUpWithFile(databasePath);
        }
    }

    private async refreshEditor(panel: vscode.WebviewPanel, databasePath: string, sync: TableSyncState): Promise<void> {
        if (this.lastSync.get(panel) !== sync) {
            // While other editors were refreshed, this one was closed or has asked for something else.
            return;
        }
        try {
            const { table, page, pageSize, key } = sync;
            this.debugLog('DatabaseChange', '[handleExternalDatabaseChange] Using sync state', { table, page, pageSize });
            const db = await this.getOrCreateConnection(databasePath, key);
            const newResult = await db.getTableDataPaginated(table, page, pageSize);
            const details = await Promise.all([
                db.getRowCount(table),
                db.getForeignKeys(table),
                db.getTableInfo(table)
            ]).catch(error => {
                this.debugWarn('DatabaseChange', `Failed to count or describe the rows of ${table}:`, error);
                return null;
            });
            if (!details) {
                // The rows can be read all the same, and a normal load shows them without the rest.
                await this.handleTableDataRequest(panel, databasePath, table, key, page, pageSize, true, sync, true);
                return;
            }
            const [newTotalCount, foreignKeys, columnInfo] = details;
            if (this.lastSync.get(panel) !== sync) {
                this.debugLog('DatabaseChange', `Discarding stale refresh result for ${databasePath}`);
                return;
            }
            this.rowCountCache.set(this.getTableCacheKey(databasePath, table), newTotalCount);
            this.debugLog('DatabaseChange', 'New page data fetched', { rowCount: newResult.values.length, newTotalCount });
            await this.postWebviewMessage(panel.webview, {
                type: 'tableData',
                success: true,
                tableName: table,
                data: newResult.values,
                columns: newResult.columns,
                rowIdentities: newResult.rowIdentities,
                largeIntegerColumns: newResult.largeIntegerColumns,
                editable: newResult.editable,
                editError: newResult.editError,
                deletable: newResult.deletable,
                deleteError: newResult.deleteError,
                foreignKeys,
                columnInfo,
                page: newResult.page,
                pageSize: newResult.pageSize,
                maxTablePageSize: newResult.maxTablePageSize,
                totalRows: newTotalCount,
                totalRowsKnown: true,
                preserveEditing: true
            });
            if (this.lastSync.get(panel) !== sync) {
                this.debugLog('DatabaseChange', `Discarding stale refresh state for ${databasePath}`);
                return;
            }
            sync.page = newResult.page;
            sync.pageSize = newResult.pageSize;
        } catch (error) {
            this.debugError('DatabaseChange', `Failed to refresh ${databasePath}:`, error);
            if (this.lastSync.get(panel) === sync) {
                try {
                    // The refresh may have replaced the first load of this table,
                    // so the page can still be showing the previous one.
                    await this.postWebviewMessage(panel.webview, {
                        type: 'error',
                        message: `Failed to refresh database: ${error}`,
                        failedTable: sync.table,
                        reason: reasonFor(error)
                    });
                } catch (notificationError) {
                    this.debugWarn('DatabaseChange', 'Failed to notify webview about refresh failure:', notificationError);
                }
            }
        }
    }
}

/** Make text safe to put into the page's HTML. */
function escapeHtml(text: string): string {
    return text.replace(/[&<>"']/g, character => `&#${character.charCodeAt(0)};`);
}

function getNonce() {
    let text = '';
    const possible = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
    for (let i = 0; i < 32; i++) {
        text += possible.charAt(Math.floor(Math.random() * possible.length));
    }
    return text;
}

/** Why something failed, without the introduction that a wrapping error adds. */
function reasonFor(error: unknown): string {
    const source = error instanceof Error && error.cause !== undefined ? error.cause : error;
    return source instanceof Error ? source.message : String(source);
}
