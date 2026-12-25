import type { RowIdentity, RowValues } from './databaseService';
import { isSerializedIntegerIdentityValue } from './integerIdentity';

export type WalCheckpointModeSetting = 'full' | 'passive' | 'off';

export interface WebviewSettingsPayload {
    defaultPageSize: number;
    maxTablePageSize: number;
    externalRefreshDebounceMs: number;
    walMonitoring: boolean;
    walAutoCheckpoint: boolean;
    walCheckpointMode: WalCheckpointModeSetting;
}

// Webview -> Extension messages
export interface RequestDatabaseInfoMessage {
    type: 'requestDatabaseInfo';
    key?: string;
    /** The first message of a page. VS Code loads it anew when its editor moves to another window. */
    pageLoaded?: boolean;
}

export interface ReloadDatabaseMessage {
    type: 'reloadDatabase';
    key?: string;
}

export interface ExecuteQueryMessage {
    type: 'executeQuery';
    query: string;
    key?: string;
}

export interface GetTableSchemaMessage {
    type: 'getTableSchema';
    tableName: string;
    key?: string;
}

export interface GetTableDataMessage {
    type: 'getTableData';
    tableName: string;
    key?: string;
    page?: number;
    pageSize?: number;
    /** The rows are to wait while a cell is open. */
    preserveEditing?: boolean;
}

export interface UpdateCellDataMessage {
    type: 'updateCellData';
    tableName: string;
    requestId: string;
    rowIdentity: RowIdentity;
    columnName: string;
    newValue: unknown;
    /** What the page shows in the cell. Nothing is saved if the database holds something else by now. */
    expectedValue?: unknown;
    /** What the user knows about the whole row. It is compared if the row is only found by a number from SQLite. */
    expectedRow?: RowValues;
    key?: string;
}

/** What is typed in an open cell. */
export interface OpenCellEdit extends Omit<UpdateCellDataMessage, 'type' | 'requestId'> {
    /** Why the text can't be saved */
    error?: string;
}

/** Everything that is typed in the open cells of a page, except what it has just sent to be saved. */
export interface OpenCellsMessage {
    type: 'openCellsChanged';
    edits: OpenCellEdit[];
    /** The ids of the requests to save that the page has no answer to yet. One of them can already be refused. */
    pendingRequests: string[];
}

export interface DeleteRowMessage {
    type: 'deleteRow';
    tableName: string;
    rowId: unknown;
    key?: string;
}

export interface DeleteRowsMessage {
    type: 'deleteRows';
    tableName: string;
    requestId: string;
    rowIdentities: RowIdentity[];
    /** What the page shows in these rows. */
    expectedRows?: unknown[][];
    key?: string;
}

export interface GenerateERDiagramMessage {
    type: 'generateERDiagram';
    key?: string;
}

export interface DownloadBlobMessage {
    type: 'downloadBlob';
    requestId: string;
    filename: string;
    mime: string;
    dataBase64: string;
}

export type WebviewToExtensionMessage =
    | RequestDatabaseInfoMessage
    | ReloadDatabaseMessage
    | ExecuteQueryMessage
    | GetTableSchemaMessage
    | GetTableDataMessage
    | UpdateCellDataMessage
    | OpenCellsMessage
    | DeleteRowMessage
    | DeleteRowsMessage
    | GenerateERDiagramMessage
    | DownloadBlobMessage;

// Extension -> Webview messages
export interface UpdateMessage {
    type: 'update';
    databasePath: string;
    settings: WebviewSettingsPayload;
}

export interface DatabaseLoadErrorMessage {
    type: 'databaseLoadError';
    error: string;
}

export interface DatabaseReloadedMessage {
    type: 'databaseReloaded';
    databasePath: string;
}

export interface ExternalDatabaseChangedMessage {
    type: 'externalDatabaseChanged';
    databasePath: string;
}

export interface ErrorMessage {
    type: 'error';
    message: string;
    /** The table or view whose rows could not be read, when that is what failed. */
    failedTable?: string;
    /** The same for its columns. */
    failedSchema?: string;
    /** Why they could not be read, without the introduction `message` has. */
    reason?: string;
    [key: string]: unknown;
}

export interface DownloadBlobResultMessage {
    type: 'downloadBlobResult';
    requestId?: string;
    success?: boolean;
    canceled?: boolean;
    bytes?: number;
    message?: string;
    [key: string]: unknown;
}

export interface GenericExtensionToWebviewMessage {
    type:
        | 'databaseInfo'
        | 'tableData'
        | 'tableRowCount'
        | 'tableColumnInfo'
        | 'tableDataDelta'
        | 'queryResult'
        | 'tableSchema'
        | 'erDiagram'
        | 'erDiagramProgress'
        | 'cellUpdateSuccess'
        | 'cellUpdateError'
        | 'deleteRowSuccess'
        | 'deleteRowError'
        | 'deleteRowsSuccess'
        | 'deleteRowsError'
        | 'maximizeSidebar';
    [key: string]: unknown;
}

export type ExtensionToWebviewMessage =
    | UpdateMessage
    | DatabaseLoadErrorMessage
    | DatabaseReloadedMessage
    | ExternalDatabaseChangedMessage
    | ErrorMessage
    | DownloadBlobResultMessage
    | GenericExtensionToWebviewMessage;

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null;
}

function isString(value: unknown): value is string {
    return typeof value === 'string';
}

function isOptionalString(value: unknown): value is string | undefined {
    return value === undefined || typeof value === 'string';
}

function isOptionalNumber(value: unknown): value is number | undefined {
    return value === undefined || typeof value === 'number';
}

function hasDefinedProperty(value: Record<string, unknown>, key: string): boolean {
    return Object.prototype.hasOwnProperty.call(value, key) && value[key] !== undefined;
}

function isSQLiteValue(value: unknown): boolean {
    return (
        value === null ||
        typeof value === 'string' ||
        (typeof value === 'number' && Number.isFinite(value)) ||
        value instanceof Uint8Array ||
        isSerializedIntegerIdentityValue(value) ||
        (
            isRecord(value) &&
            value.type === 'blob' &&
            typeof value.base64 === 'string' &&
            Buffer.from(value.base64, 'base64').toString('base64') === value.base64
        )
    );
}

function isRow(value: unknown): value is unknown[] {
    return Array.isArray(value) && value.every(isSQLiteValue);
}

function isRowValues(value: unknown): value is RowValues {
    return Array.isArray(value) && value.every(entry =>
        Array.isArray(entry) && entry.length === 2 && isString(entry[0]) && isSQLiteValue(entry[1]));
}

function isRowIdentity(value: unknown): value is RowIdentity {
    if (!isRecord(value) || (value.kind !== 'primaryKey' && value.kind !== 'rowid') || !Array.isArray(value.parts)) {
        return false;
    }
    if (value.parts.length === 0) {
        return false;
    }
    return value.parts.every(part => (
        isRecord(part) &&
        isString(part.column) &&
        hasDefinedProperty(part, 'value') &&
        isSQLiteValue(part.value)
    ));
}

function isExtensionMessageType(type: unknown): type is ExtensionToWebviewMessage['type'] {
    return typeof type === 'string' && EXTENSION_TO_WEBVIEW_TYPES.has(type as ExtensionToWebviewMessage['type']);
}

function isWebviewMessageType(type: unknown): type is WebviewToExtensionMessage['type'] {
    return typeof type === 'string' && WEBVIEW_TO_EXTENSION_TYPES.has(type as WebviewToExtensionMessage['type']);
}

const EXTENSION_TO_WEBVIEW_TYPES = new Set<ExtensionToWebviewMessage['type']>([
    'update',
    'databaseLoadError',
    'databaseReloaded',
    'externalDatabaseChanged',
    'databaseInfo',
    'tableData',
    'tableRowCount',
    'tableColumnInfo',
    'tableDataDelta',
    'queryResult',
    'tableSchema',
    'erDiagram',
    'erDiagramProgress',
    'error',
    'cellUpdateSuccess',
    'cellUpdateError',
    'deleteRowSuccess',
    'deleteRowError',
    'deleteRowsSuccess',
    'deleteRowsError',
    'downloadBlobResult',
    'maximizeSidebar'
]);

const WEBVIEW_TO_EXTENSION_TYPES = new Set<WebviewToExtensionMessage['type']>([
    'requestDatabaseInfo',
    'reloadDatabase',
    'executeQuery',
    'getTableSchema',
    'getTableData',
    'updateCellData',
    'openCellsChanged',
    'deleteRow',
    'deleteRows',
    'generateERDiagram',
    'downloadBlob'
]);

export function isExtensionToWebviewMessage(value: unknown): value is ExtensionToWebviewMessage {
    if (!isRecord(value) || !isExtensionMessageType(value.type)) {
        return false;
    }

    switch (value.type) {
        case 'update':
            return (
                isString(value.databasePath) &&
                isRecord(value.settings) &&
                typeof value.settings.defaultPageSize === 'number' &&
                typeof value.settings.maxTablePageSize === 'number' &&
                Number.isSafeInteger(value.settings.maxTablePageSize) && value.settings.maxTablePageSize >= 0 &&
                typeof value.settings.externalRefreshDebounceMs === 'number' &&
                typeof value.settings.walMonitoring === 'boolean' &&
                typeof value.settings.walAutoCheckpoint === 'boolean' &&
                (value.settings.walCheckpointMode === 'full' ||
                    value.settings.walCheckpointMode === 'passive' ||
                    value.settings.walCheckpointMode === 'off')
            );
        case 'databaseLoadError':
            return isString(value.error);
        case 'databaseReloaded':
        case 'externalDatabaseChanged':
            return isString(value.databasePath);
        case 'error':
            return isString(value.message) && isOptionalString(value.failedTable) &&
                isOptionalString(value.failedSchema) && isOptionalString(value.reason);
        case 'downloadBlobResult':
            return (
                isOptionalString(value.requestId) &&
                (value.success === undefined || typeof value.success === 'boolean') &&
                (value.canceled === undefined || typeof value.canceled === 'boolean') &&
                isOptionalNumber(value.bytes) &&
                isOptionalString(value.message)
            );
        default:
            // TODO: Add field-level validation for GenericExtensionToWebviewMessage branches.
            // Prioritize high-traffic payloads first: 'tableData', 'databaseInfo', and 'queryResult'.
            return true;
    }
}

export function isWebviewToExtensionMessage(value: unknown): value is WebviewToExtensionMessage {
    if (!isRecord(value) || !isWebviewMessageType(value.type)) {
        return false;
    }

    switch (value.type) {
        case 'requestDatabaseInfo':
        case 'reloadDatabase':
        case 'generateERDiagram':
            return isOptionalString(value.key);
        case 'executeQuery':
            return isString(value.query) && isOptionalString(value.key);
        case 'getTableSchema':
            return isString(value.tableName) && isOptionalString(value.key);
        case 'getTableData':
            return (
                isString(value.tableName) &&
                isOptionalString(value.key) &&
                isOptionalNumber(value.page) &&
                isOptionalNumber(value.pageSize) &&
                (value.preserveEditing === undefined || typeof value.preserveEditing === 'boolean')
            );
        case 'updateCellData':
            return (
                isString(value.tableName) &&
                isString(value.requestId) &&
                isRowIdentity(value.rowIdentity) &&
                isString(value.columnName) &&
                hasDefinedProperty(value, 'newValue') &&
                (value.expectedValue === undefined || isSQLiteValue(value.expectedValue)) &&
                (value.expectedRow === undefined || isRowValues(value.expectedRow)) &&
                isOptionalString(value.key)
            );
        case 'openCellsChanged':
            return Array.isArray(value.edits) && value.edits.every(edit =>
                isRecord(edit) &&
                isOptionalString(edit.error) &&
                isWebviewToExtensionMessage({ ...edit, type: 'updateCellData', requestId: '' })
            ) && Array.isArray(value.pendingRequests) && value.pendingRequests.every(isString);
        case 'deleteRow':
            return isString(value.tableName) && hasDefinedProperty(value, 'rowId') && isOptionalString(value.key);
        case 'deleteRows':
            return (
                isString(value.tableName) && value.tableName.length > 0 &&
                isString(value.requestId) && value.requestId.length > 0 &&
                Array.isArray(value.rowIdentities) && value.rowIdentities.length > 0 &&
                value.rowIdentities.every(isRowIdentity) && isOptionalString(value.key) &&
                (value.expectedRows === undefined || (Array.isArray(value.expectedRows) &&
                    value.expectedRows.length === value.rowIdentities.length && value.expectedRows.every(isRow)))
            );
        case 'downloadBlob':
            return (
                isString(value.requestId) &&
                isString(value.filename) &&
                isString(value.mime) &&
                isString(value.dataBase64)
            );
        default:
            return false;
    }
}
