import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import { readDatabaseFileState } from './databaseFileState';
import { DatabaseService, OutdatedCellError, RowIdentity } from './databaseService';
import { DatabaseWatcher } from './databaseWatcher';
import { isUnencryptedDatabase } from './isUnencryptedDatabase';
import { plainText } from './plainText';
import type { ExtensionToWebviewMessage, OpenCellEdit, WebviewSettingsPayload } from './webviewMessages';
import { isWebviewToExtensionMessage } from './webviewMessages';
import { readRowLimitSettings, RowLimitReader } from './rowLimits';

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
    lastPageData?: any[][];
}

export class DatabaseEditorProvider implements vscode.CustomReadonlyEditorProvider {
    public static readonly viewType = 'sqlite-intelliview-vscode.databaseEditor';
    private static activeProvider: DatabaseEditorProvider | undefined;
    private activeConnections: Map<string, DatabaseService> = new Map();
    /** For each database, ends when closed connections have saved their last edits. A new one that reads the file before would undo them later. */
    private lastEdits: Map<string, Promise<unknown>> = new Map();
    /** The keys of open files. The page leaves the key out of some requests, which can come while there is no connection. */
    private encryptionKeys: Map<string, string> = new Map();
    /** What the user knows about the encryption of a database, or takes for granted because the page sent a key */
    private knownEncryption: Map<string, 'encrypted' | 'key sent' | 'unencrypted'> = new Map();
    /** Connections that are still being opened, with the same keys as activeConnections */
    private openings: Map<string, Opening> = new Map();
    /** Databases whose files were touched while they were being opened */
    private touchedWhileOpening: Set<string> = new Set();
    /** What a database file contained when opening it failed. Trying again only makes sense once it has changed. */
    private failedFileStates: Map<string, string | undefined> = new Map();
    /** Editors that were closed. A save can finish after that. */
    private closedPanels: WeakSet<vscode.WebviewPanel> = new WeakSet();
    /** Track last sync state per database for delta updates */
    private lastSync: Map<string, TableSyncState> = new Map();
    private databaseWatcher: DatabaseWatcher = new DatabaseWatcher();
    private webviewPanels: Map<string, vscode.WebviewPanel> = new Map();
    /** What is typed in the open cells of an editor and not saved yet. Once the editor closes, its page can't send it any more. */
    private openCells: Map<vscode.WebviewPanel, { databasePath: string; edits: OpenCellEdit[] }> = new Map();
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
        // Add file watcher for this database file using DatabaseWatcher if enabled
        const settings = this.getSettings();
        // Note: watcher config is snapshotted at open time. If walMonitoring or
        // externalRefreshDebounceMs changes, the watcher must be re-registered to apply it.
        if (settings.walMonitoring) {
            this.databaseWatcher.addWatcher(uri.fsPath, () => this.handleDatabaseFileEvent(uri.fsPath), settings.externalRefreshDebounceMs);
        }
        return {
            uri,
            dispose: () => {
                this.closeConnection(uri.fsPath);
                this.databaseWatcher.removeWatcher(uri.fsPath);
                this.webviewPanels.delete(uri.fsPath);
                this.encryptionKeys.delete(uri.fsPath);
                this.touchedWhileOpening.delete(uri.fsPath);
                this.failedFileStates.delete(uri.fsPath);
            }
        };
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
            if ('key' in e && e.key && !this.knownEncryption.has(document.uri.fsPath)) {
                this.knownEncryption.set(document.uri.fsPath, 'key sent');
            }

            switch (e.type) {
                case 'requestDatabaseInfo':
                    this.handleDatabaseInfoRequest(webviewPanel, document.uri.fsPath, e.key, e.pageLoaded);
                    return;
                case 'reloadDatabase':
                    // Hard reload: close cached connections and re-open from disk.
                    this.closeConnection(document.uri.fsPath);
                    void this.handleDatabaseInfoRequest(webviewPanel, document.uri.fsPath, e.key)
                        .catch(() => {
                            // errors are already surfaced via handleDatabaseInfoRequest
                        })
                        .finally(() => {
                            void this.postWebviewMessage(webviewPanel.webview, {
                                type: 'databaseReloaded',
                                databasePath: document.uri.fsPath
                            });
                        });
                    return;
                case 'executeQuery':
                    this.handleQueryExecution(webviewPanel, document.uri.fsPath, e.query, e.key);
                    return;
                case 'getTableSchema':
                    this.handleTableSchemaRequest(webviewPanel, document.uri.fsPath, e.tableName, e.key);
                    return;
                case 'getTableData':
                    this.handleTableDataRequest(webviewPanel, document.uri.fsPath, e.tableName, e.key, e.page, e.pageSize, true, undefined, e.preserveEditing);
                    return;
                case 'openCellsChanged':
                    this.openCells.set(webviewPanel, { databasePath: document.uri.fsPath, edits: e.edits });
                    return;
                case 'updateCellData':
                    this.handleCellUpdateRequest(webviewPanel, document.uri.fsPath, e.tableName, e.requestId, e.rowIdentity, e.columnName, e.newValue, e.key, e.expectedValue);
                    return;
                case 'deleteRow':
                    this.debugLog('onDidReceiveMessage', 'Processing deleteRow message');
                    this.handleDeleteRowRequest(webviewPanel, document.uri.fsPath, e.tableName, e.rowId, e.key);
                    return;
                case 'deleteRows':
                    void this.handleDeleteRowsRequest(webviewPanel, document.uri.fsPath, e.tableName, e.requestId, e.rowIdentities, e.key);
                    return;
                case 'generateERDiagram':
                    this.handleERDiagramRequest(webviewPanel, document.uri.fsPath, e.key);
                    return;
                case 'downloadBlob':
                    void this.handleDownloadBlobRequest(webviewPanel, document.uri.fsPath, e.requestId, e.filename, e.mime, e.dataBase64);
                    return;
            }
        });

        // Track the webview panel for this document
        this.webviewPanels.set(document.uri.fsPath, webviewPanel);

        // Handle webview disposal
        webviewPanel.onDidDispose(() => {
            this.closedPanels.add(webviewPanel);
            this.webviewPanels.delete(document.uri.fsPath);
            void this.saveOpenCells(webviewPanel);
            this.closeConnection(document.uri.fsPath);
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
            // What was typed in the page before this one is saved first, so that this one shows it.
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
                // The file can be open in a new editor by now, which has a connection of its own.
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

    public async connectOpenEditor(databasePath: string, key?: string): Promise<boolean> {
        const panel = this.webviewPanels.get(databasePath);
        if (!panel) {
            return false;
        }
        await this.handleDatabaseInfoRequest(panel, databasePath, key);
        return true;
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
        if (syncToken && this.lastSync.get(databasePath) !== syncToken) {
            return;
        }
        const requestToken: TableSyncState = {
            table: tableName,
            since: syncToken?.since ?? '',
            page: page ?? 1,
            pageSize: pageSize ?? 1000,
            key
        };
        this.lastSync.set(databasePath, requestToken);
        const syncIsCurrent = () => this.lastSync.get(databasePath) === requestToken;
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
            // cache this page for future diffs ONLY if this is a user-initiated load
            if (setSync) {
                requestToken.lastPageData = result.values;
                this.lastSync.set(databasePath, requestToken);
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
            await this.saveEditsOfClosedPage(openCells.databasePath, openCells.edits);
        }
    }

    private async saveEditsOfClosedPage(databasePath: string, edits: OpenCellEdit[]): Promise<void> {
        edits.filter(edit => edit.error).forEach(edit => this.reportUnsavedChange(databasePath, new Error(edit.error)));
        const validEdits = edits.filter(edit => !edit.error);
        if (!validEdits.length) {
            return;
        }
        const save = (dbService: DatabaseService) => Promise.all(validEdits.map(edit =>
            dbService.updateCellData(edit.tableName, edit.rowIdentity, edit.columnName, edit.newValue, edit.expectedValue)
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
                if (!this.webviewPanels.has(databasePath)) {
                    this.closeConnection(databasePath);
                }
                await save(await opening);
            }
        } catch (error) {
            this.reportUnsavedChange(databasePath, error);
        }
        this.invalidateCachesForDatabase(databasePath);
    }

    private async handleCellUpdateRequest(webviewPanel: vscode.WebviewPanel, databasePath: string, tableName: string, requestId: string, rowIdentity: RowIdentity, columnName: string, newValue: unknown, key?: string, expectedValue?: unknown) {
        const rowsOnScreen = this.lastSync.get(databasePath)?.lastPageData;
        const knownKey = this.encryptionKeys.get(databasePath) || key;
        let dbService: DatabaseService | undefined;
        try {
            dbService = await this.getConnectionForEdits(databasePath, key);
            const updateResult = await dbService.updateCellData(tableName, rowIdentity, columnName, newValue, expectedValue);
            if (this.closedPanels.has(webviewPanel)) {
                this.invalidateCachesForDatabase(databasePath);
                return;
            }

            // Send success response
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
        } catch (error) {
            this.debugError('handleCellUpdateRequest', 'Cell update failed:', error);
            if (this.closedPanels.has(webviewPanel)) {
                if (dbService) {
                    this.reportUnsavedChange(databasePath, error);
                } else {
                    // After a reload, closing the editor can end the opening that this edit was waiting for.
                    await this.saveEditsOfClosedPage(databasePath, [{ tableName, rowIdentity, columnName, newValue, expectedValue, key: knownKey }]);
                }
                return;
            }
            this.postWebviewMessage(webviewPanel.webview, {
                type: 'cellUpdateError',
                success: false,
                message: error instanceof Error ? error.message : String(error),
                outdated: error instanceof OutdatedCellError,
                tableName: tableName,
                requestId,
                columnName: columnName
            });
            // Nothing was saved. Only rows that were read meanwhile can show the change.
            if (rowsOnScreen && this.lastSync.get(databasePath)?.lastPageData === rowsOnScreen) {
                return;
            }
        }

        // Read what is on screen again, whichever table that is: a trigger or a view can
        // show the change elsewhere.
        this.invalidateCachesForDatabase(databasePath);
        const sync = this.lastSync.get(databasePath);
        if (sync) {
            await this.handleTableDataRequest(
                webviewPanel,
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

    private async handleDeleteRowsRequest(webviewPanel: vscode.WebviewPanel, databasePath: string, tableName: string, requestId: string, rowIdentities: RowIdentity[], key?: string) {
        const originatingSync = this.lastSync.get(databasePath);
        try {
            const dbService = await this.getConnectionForEdits(databasePath, key);
            const changes = await dbService.deleteRows(tableName, rowIdentities);
            // Triggers and foreign-key cascades can change any table. Retire
            // pending reads too, so their old totals cannot refill the cache.
            this.invalidateCachesForDatabase(databasePath);
            if (this.closedPanels.has(webviewPanel)) {
                return;
            }
            const previousSync = this.lastSync.get(databasePath);
            let refreshSync: TableSyncState | undefined;
            if (previousSync) {
                refreshSync = { ...previousSync, lastPageData: undefined };
                this.lastSync.set(databasePath, refreshSync);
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
                return;
            }
            this.postWebviewMessage(webviewPanel.webview, {
                type: 'deleteRowsError', tableName, requestId,
                message: `Failed to delete selected rows: ${error}`
            });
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

    /** Whether the open editor of a database reads and saves it encrypted, or undefined if it has no connection */
    public isEncrypted(databasePath: string): boolean | undefined {
        const entry = Array.from(this.activeConnections).find(([connectionKey]) => connectionKey.startsWith(`${databasePath}:`));
        return entry?.[1].isEncrypted;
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
        } else if (connection.isEncrypted === false && known && known !== 'unencrypted') {
            this.knownEncryption.set(databasePath, 'unencrypted');
            // The editor goes on without the key, so nothing else would tell.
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
        const opening = { dbService: new DatabaseService(this.readRowLimit) } as Opening;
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

    private async openConnection(opening: Opening, databasePath: string, connectionKey: string, key?: string): Promise<DatabaseService> {
        const { dbService } = opening;
        const isCurrent = () => this.openings.get(connectionKey) === opening;
        const throwIfEnded = () => {
            if (!isCurrent() && !opening.isLast) {
                throw new Error('The database was closed.');
            }
        };
        try {
            await this.lastEdits.get(databasePath);
            // From here on, openDatabase notices by itself if it is ended. Before, it would read the file for nobody and stay open.
            throwIfEnded();
            await dbService.openDatabase(databasePath, key);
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
            if (!this.findOpening(databasePath) && this.touchedWhileOpening.delete(databasePath)) {
                // The requests that waited for this connection are answered before the next turn begins.
                setImmediate(() => this.handleDatabaseFileEvent(databasePath));
            }
        }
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
                this.lastEdits.set(databasePath, Promise.allSettled([this.lastEdits.get(databasePath), connection.closeAfterEdits()]));
                this.activeConnections.delete(connectionKey);
            }
        } else {
            const keysToDelete = [];
            for (const [connectionKey, connection] of this.activeConnections) {
                if (connectionKey.startsWith(`${databasePath}:`)) {
                    this.debugLog('Connection', `Closing connection for database path: ${databasePath}`);
                    this.lastEdits.set(databasePath, Promise.allSettled([this.lastEdits.get(databasePath), connection.closeAfterEdits()]));
                    keysToDelete.push(connectionKey);
                }
            }
            keysToDelete.forEach(key => this.activeConnections.delete(key));
            for (const [connectionKey, opening] of this.findOpenings(databasePath)) {
                this.openings.delete(connectionKey);
                if (opening.hasEdits && !this.webviewPanels.has(databasePath)) {
                    // There will be no newer connection for the edits that wait for this one.
                    opening.isLast = true;
                    const closed = opening.connection.then(async dbService => {
                        await new Promise(resolve => setImmediate(resolve)); // the edits are asked for before the next turn begins
                        await dbService.closeAfterEdits();
                    });
                    this.lastEdits.set(databasePath, Promise.allSettled([this.lastEdits.get(databasePath), closed]));
                } else {
                    // Its result would be out of date, or nobody would ever close it.
                    opening.dbService.closeDatabase();
                }
            }
            if (!this.webviewPanels.has(databasePath)) {
                this.lastSync.delete(databasePath);
            } else {
                this.debugLog('Connection', `Panel still open for ${databasePath}, retaining lastSync`);
            }
        }
    }
    
    private closeAllConnections(): void {
        for (const [key, connection] of this.activeConnections) {
            connection.closeDatabase();
        }
        this.activeConnections.clear();
        for (const { dbService } of this.openings.values()) {
            dbService.closeDatabase();
        }
        this.openings.clear();
        this.lastSync.clear();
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
        if (this.findOpening(databasePath)) {
            // Show what is being read before looking at the file again. If every change started a new
            // opening instead, a large database that changes often would never be shown at all.
            this.touchedWhileOpening.add(databasePath);
            return;
        }
        if (!this.hasChangedOnDisk(databasePath)) {
            this.debugLog('DatabaseChange', `Nothing new in ${databasePath}`);
            return;
        }
        // On external change, close all in-memory connections for this file
        void this.handleExternalDatabaseChange(databasePath);
        // Notify the webview for this file if open
        const panel = this.webviewPanels.get(databasePath);
        if (panel) {
            void this.postWebviewMessage(panel.webview, {
                type: 'externalDatabaseChanged',
                databasePath
            });
        }
    }

    /** Whether a database contains something else than this extension has last read from it or written to it. */
    private hasChangedOnDisk(databasePath: string): boolean {
        let knownState = this.failedFileStates.get(databasePath);
        for (const [connectionKey, connection] of this.activeConnections) {
            if (connectionKey.startsWith(`${databasePath}:`)) {
                knownState = connection.fileState;
            }
        }
        return readDatabaseFileState(databasePath) !== knownState;
    }

    /** Read a file again with this key if it has changed. No file event tells about that while monitoring is off. */
    public async checkForChanges(databasePath: string, key: string): Promise<void> {
        const opening = this.findOpening(databasePath);
        if (opening) {
            // Its content may be from before the change. The requests that wait for it are answered before the next turn begins.
            await opening.connection.catch(() => undefined);
            await new Promise(resolve => setImmediate(resolve));
        }
        if (this.hasChangedOnDisk(databasePath)) {
            const sync = this.lastSync.get(databasePath);
            if (sync) {
                // The page may have asked for its table with an older key, or without one.
                sync.key = key;
            }
            await this.handleExternalDatabaseChange(databasePath);
        }
    }

    public async handleExternalDatabaseChange(databasePath: string) {
        let panel: vscode.WebviewPanel | undefined;
        let sync: TableSyncState | undefined;

        try {
            panel = this.webviewPanels.get(databasePath);
            const previousSync = this.lastSync.get(databasePath);
            sync = previousSync ? { ...previousSync } : undefined;
            if (sync) {
                // A refresh supersedes pending counts/metadata from the old
                // load, just as a new user-initiated page request does.
                this.lastSync.set(databasePath, sync);
            }
            // External changes can modify data and schema; clear all cached metadata/counts for this DB.
            this.invalidateCachesForDatabase(databasePath);
            this.closeConnection(databasePath);
            this.debugLog('DatabaseChange', `[handleExternalDatabaseChange] Triggered for ${databasePath}`, { hasPanel: !!panel, hasSync: !!sync });
            if (!panel || !sync) {
                this.debugWarn('DatabaseChange', `[handleExternalDatabaseChange] No panel or sync found for ${databasePath}`, { hasPanel: !!panel, hasSync: !!sync });
                return;
            }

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
            if (this.lastSync.get(databasePath) !== sync) {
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
            if (this.lastSync.get(databasePath) !== sync) {
                this.debugLog('DatabaseChange', `Discarding stale refresh state for ${databasePath}`);
                return;
            }
            sync.lastPageData = newResult.values;
            sync.page = newResult.page;
            sync.pageSize = newResult.pageSize;
            this.lastSync.set(databasePath, sync);
            this.debugLog('DatabaseChange', 'lastPageData updated in lastSync', {
                databasePath,
                rowCount: sync.lastPageData.length
            });
        } catch (error) {
            const syncIsCurrent = sync && this.lastSync.get(databasePath) === sync;
            if (sync && syncIsCurrent) {
                sync.lastPageData = undefined;
                this.lastSync.set(databasePath, sync);
            }
            this.debugError('DatabaseChange', `Failed to refresh ${databasePath}:`, error);
            if (panel && sync && syncIsCurrent) {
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
