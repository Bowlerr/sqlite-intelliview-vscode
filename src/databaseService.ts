import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { randomUUID } from 'crypto';
import { hasChangedSince, hasOpenTransaction, hasPendingChanges, isPartlyChanged, isUnchangedSince, readDatabaseFileState, readFileStateOf } from './databaseFileState';
import { asFileChangedError, canDoWithoutLock, canMeanNoLocks, canOverwriteInstead, copyPages, DatabaseLock, FileChangedError, findLockSupport, hasWalIndex, lockDatabase, LockSupport, replacePages, throwIfReplaced, throwIfWriteProtected } from './databaseLock';
import { plainText } from './plainText';
import { DamagedFileError, replaceFile } from './replaceFile';
import { CompletenessCheck, DatabaseSettings, DecryptedDatabase, decryptDatabase, encryptDatabase, finishBeforeClosing, ProgramEndedError } from './sqlcipher';
import { hasWalFiles, checkpointWalWithRetry, getWalFilePaths, getWalStatus, getSqlite3CliInfo, WalCheckpointMode } from './walUtils';
import { normalizePageSize, normalizeTablePage, readRowLimitSettings, RowLimitReader } from './rowLimits';
import { isSerializedIntegerIdentityValue, SerializedIntegerIdentityValue } from './integerIdentity';
import { isUnencryptedDatabase } from './isUnencryptedDatabase';

// For now, we'll use sql.js which works in both Node.js and browser environments
// Later we can add native sqlite3 support for better performance
const initSqlJs = require('sql.js');

export interface TableInfo {
    name: string;
    type: string;
    sql: string;
}

export interface ColumnInfo {
    name: string;
    type: string;
    notnull: boolean;
    dflt_value: any;
    pk: boolean;
    // Add foreign key information
    fk?: {
        referencedTable: string;
        referencedColumn: string;
    };
}

export interface ForeignKeyInfo {
    column: string;
    referencedTable: string;
    referencedColumn: string;
}

export interface QueryResult {
    columns: string[];
    values: any[][];
    /** Sparse row-local column indices for INTEGERs displayed as exact decimal strings. */
    largeIntegerColumns?: Record<number, number[]>;
}

export interface UserQueryResult extends QueryResult {
    truncated: boolean;
    maxRows: number;
}

export type SQLiteValue = number | string | Uint8Array | null;

export interface SerializedBlobIdentityValue {
    type: 'blob';
    base64: string;
}

export type RowIdentityValue = SQLiteValue | SerializedBlobIdentityValue | SerializedIntegerIdentityValue;

export interface RowIdentityPart {
    column: string;
    value: RowIdentityValue;
}

export interface RowIdentity {
    kind: 'primaryKey' | 'rowid';
    parts: RowIdentityPart[];
    /** When the row had this key. An edit can have changed it since. Or another row can have got it, if it is a number from SQLite. */
    revision?: number;
}

/** The values of a row as the page gets them, by column. Long ones are shortened. */
export type RowValues = [column: string, value: unknown][];

export interface EditableTableData extends QueryResult {
    rowIdentities: Array<RowIdentity | null>;
    editable: boolean;
    editError?: string;
    deletable: boolean;
    deleteError?: string;
}

export interface PaginatedTableData extends EditableTableData {
    page: number;
    pageSize: number;
    offset: number;
    maxTablePageSize: number;
}

function describeValue(value: SQLiteValue, isLargeInteger = false): string {
    return value === null ? 'NULL'
        : value instanceof Uint8Array ? 'a BLOB'
        : typeof value === 'string' && !isLargeInteger ? `"${value.replace(/^(.{60}).+$/su, '$1…')}"`
        : String(value);
}

/** What stands for a BLOB or a long text when rows are compared. The one in media/table.js has to give the same. */
export function shortenValue(value: unknown): unknown {
    if (!(value instanceof Uint8Array) && !(typeof value === 'string' && value.length > 100)) {
        return value;
    }
    let [first, second] = [1, 1];
    for (let index = 0; index < value.length; index++) {
        const unit = typeof value === 'string' ? value.charCodeAt(index) : value[index];
        first = Math.imul(first ^ unit, 0x01000193);
        second = Math.imul(second ^ unit, 0x5bd1e995);
    }
    return `${typeof value} ${value.length} ${first} ${second}`;
}

/** The page got its values as JSON, which knows no infinity and no negative zero. */
const isSame = (a: unknown, b: unknown): boolean => JSON.stringify(shortenValue(a)) === JSON.stringify(shortenValue(b));

/** The page gets an INTEGER that is too large for JavaScript as a text. This reads such a text as the number that it can stand for. */
const asLargeInteger = (value: SQLiteValue): SQLiteValue | bigint =>
    typeof value === 'string' && !Number.isSafeInteger(Number(value)) && isSerializedIntegerIdentityValue({ type: 'integer', decimal: value }) ? BigInt(value) : value;

/** The cell no longer holds the value that the page shows, or its row may be another one. */
export class OutdatedCellError extends Error {
    /**
     * @param identity With this and the row, the user can save all the same, but only in the row that the message is about.
     * @param changedColumns What is different from what the user knows
     */
    constructor(reason: string, readonly value: SQLiteValue, readonly isLargeInteger: boolean, readonly identity: RowIdentity,
        readonly row: RowValues, readonly changedColumns: string[], readonly mayBeOtherRow: boolean) {
        super(`${reason} Nothing was saved.`);
    }
}

/** A row no longer holds the values that the page shows. */
export class OutdatedRowError extends Error {}
const NO_SUCH_ROW = 'No row was updated, because this row was changed or deleted meanwhile.';

export interface CellUpdateResult {
    changes: number;
    identity: RowIdentity;
    value: SQLiteValue;
    isLargeInteger: boolean;
}

interface ShownRow {
    values: Map<string, SQLiteValue>;
    /** Columns whose INTEGERs the page gets as texts */
    largeIntegers: Set<string>;
}

/** What was done to a row here. The page can still know it as it was before. */
interface OwnChange {
    revision: number;
    /** Table and key of the row before and after that. A deleted row has no new ones. */
    row: string;
    newRow?: string;
    /** The edited cell */
    column?: string;
    /** Where it was edited */
    page?: WeakRef<object>;
    /** What that cell holds before and after that, and the others that a trigger has changed. */
    values: Map<string, [before: unknown, after: unknown]>;
}
const nameRow = (tableName: string, { parts }: RowIdentity): string => JSON.stringify([tableName, parts]);

/** Where a row is after everything that was done to it here */
interface FollowedRow {
    identity: RowIdentity;
    /** Columns in which something was replaced that the page had not shown. A key among them does not tell any more that it is the same row. */
    unseen: Set<string>;
}

/** What an edit has left in the row that it has changed */
interface EditedRow {
    result: CellUpdateResult;
    values: Map<string, SQLiteValue>;
    change: OwnChange;
}

/** A text with two letters in a row tells the user more about a row than a number, a date or a version does. */
const isWord = (value: unknown): boolean => typeof value === 'string' && /\p{L}{2}/u.test(value);

interface TableIdentityDefinition {
    kind: 'primaryKey' | 'rowid';
    columns: string[];
    /** The rows are found by numbers from SQLite, which can give the number of a deleted row to a new one. */
    isNumbered: boolean;
    /** The primary key of a table that needs the rowid, because the key can be NULL in several rows. */
    nullableKey?: string[];
}

interface TableEditability {
    definition: TableIdentityDefinition | null;
    reason?: string;
    deleteError?: string;
}

/** 
 * A single change in a table since our last sync.
 */
export interface Change {
  rowid: any;
  changeType: 'INSERT' | 'UPDATE' | 'DELETE';
  /** these two will be filled in by the editor‐provider */
  rowIndex?: number;
  rowData?: any[];
}

/** Edits that have not finished yet, by path. Closing their connection does not stop them. */
const unfinishedEdits = new Map<string, Promise<void>>();

/** Makes the next opening of a database wait for an edit. */
export function announceEdit(databasePath: string, edit: Promise<unknown>): void {
    const end = Promise.allSettled([unfinishedEdits.get(databasePath), edit]).then(() => {
        if (unfinishedEdits.get(databasePath) === end) {
            unfinishedEdits.delete(databasePath);
        }
    });
    unfinishedEdits.set(databasePath, end);
}

/** Counts the readings of files and the edits, to tell which came first. */
let revisions = 0;

/** What was done to each file here, by path. A page can still show rows from before that, even if the database was closed and opened again. */
const histories = new Map<string, OwnChange[]>();

/** Nobody needs to know what has happened to a file once no page shows it any more. The edits of the last page come first. */
export async function forgetHistory(databasePath: string): Promise<void> {
    await unfinishedEdits.get(databasePath);
    histories.delete(databasePath);
}

const OPEN_ELSEWHERE = 'Another program may have this database open, perhaps on another computer, or was stopped and has left its -shm file. Close that program, or delete that file, and try again.';

/** What a connection knows about the file that it is going to change. */
interface KnownFile {
    /** Whether it holds what the connection has read or written last. */
    isUnchanged(): boolean;
    /** What that is, once it has been read again for a save */
    content?: Buffer;
    /** How many bytes it is going to have, or a few more if it is encrypted */
    newSize: number;
}

export class DatabaseService {
    private db: any = null;
    private SQL: any = null;
    private currentDatabasePath: string | null = null;
    private currentEncryptionKey: string | null = null;
    /** What an encrypted file had besides its tables when it was opened. */
    private encryptedFileSettings: DatabaseSettings | undefined;
    private lastFileState: string | undefined;
    /** Keeps other programs out during an edit, unless the database is encrypted or there is no sqlite3 program. */
    private lock: DatabaseLock | undefined;
    private lockSupport: LockSupport = 'full';
    /** Whether SQLite has locked the file before, so that its drive must be able to do that. */
    private hasLocked = false;
    /** What the file held before a save that has failed */
    private contentBeforeSave: Buffer | undefined;
    /** When the file was last read. What the page got before that can have been changed by another program. */
    revision = 0;
    /** Counts how often the database was closed, so that an opening notices when it has been overtaken. */
    private closings = 0;
    private editQueue: Promise<void> = Promise.resolve();
    /** An edit that is in memory, but may not be in the file yet. Its save can still fail, or be repeated with another result. */
    private unsavedEdit: Promise<unknown> | undefined;
    /** The only table that it has changed, or nothing if a trigger or a foreign key may have changed others too. */
    private unsavedTable: string | undefined;
    private history!: OwnChange[];
    private isDevelopment = process.env.NODE_ENV === 'development' || (typeof process !== 'undefined' && process.env.VSCODE_PID !== undefined);

    /** @param readOnlyReason Why nothing can be edited or deleted, if that is so for the whole database. */
    constructor(private readonly readRowLimit: RowLimitReader = (setting, defaultValue) =>
        vscode.workspace.getConfiguration('sqliteIntelliView').get(setting, defaultValue),
        private readonly readOnlyReason?: string) { }

    private debugLog(component: string, message: string, ...args: any[]): void {
        if (this.isDevelopment) {
            console.log(`[${component}] ${message}`, ...args);
        }
    }

    private debugError(component: string, message: string, ...args: any[]): void {
        if (this.isDevelopment) {
            console.error(`[${component}] ${message}`, ...args);
        }
    }

    private debugWarn(component: string, message: string, ...args: any[]): void {
        if (this.isDevelopment) {
            console.warn(`[${component}] ${message}`, ...args);
        }
    }

    private quoteIdentifier(identifier: string): string {
        return `"${identifier.replace(/"/g, '""')}"`;
    }

    private readStatementRow(statement: any, useBigInt = false): Array<SQLiteValue | bigint> {
        const row = statement.get(null, { useBigInt }) as Array<SQLiteValue | bigint>;
        // sql.js get() reads TEXT as a NUL-terminated C string. Its byte reader
        // uses sqlite3_column_bytes, so embedded NULs and their suffix survive.
        return row.map((value, index) => typeof value === 'string'
            ? Buffer.from(statement.getBlob(index)).toString('utf8')
            : value);
    }

    private serializeResultRow(row: Array<SQLiteValue | bigint>, rowIndex: number, largeIntegerColumns: Record<number, number[]>): SQLiteValue[] {
        return row.map((value, columnIndex) => {
            if (typeof value !== 'bigint') {
                return value;
            }
            const number = Number(value);
            if (Number.isSafeInteger(number)) {
                return number;
            }
            (largeIntegerColumns[rowIndex] ||= []).push(columnIndex);
            return value.toString();
        });
    }

    /** Read FTS5 metadata without loading its module or changing the database. */
    private getFts5SchemaFallback(tableName: string, error: unknown): QueryResult | null {
        if (!/\bno such module:\s*fts5\s*$/i.test(String(error))) {
            return null;
        }

        const statement = this.db.prepare(
            "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ? COLLATE NOCASE"
        );
        let sql: unknown;
        try {
            statement.bind([tableName]);
            sql = statement.step() ? statement.getAsObject().sql : null;
        } finally {
            statement.free();
        }
        if (typeof sql !== 'string') {
            return null;
        }

        // Keep quoted strings intact: names and tokenizer options may contain
        // commas, parentheses, equals signs, escaped quotes, and SQL comments.
        const tokenPattern = /\s+|--[^\r\n]*|\/\*[\s\S]*?\*\/|'(?:[^']|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]]*\]|[(),;=.]|[A-Za-z_0-9$\u0080-\uFFFF]+/gy;
        const tokens: string[] = [];
        let offset = 0;
        while (offset < sql.length) {
            const match = tokenPattern.exec(sql);
            if (!match) {
                return null;
            }
            const token = match[0];
            if (!/^\s|^--|^\/\*/.test(token)) {
                tokens.push(token);
            }
            offset = tokenPattern.lastIndex;
        }

        const unquote = (token: string): string => {
            const quote = token[0];
            if (quote === '[') {
                return token.slice(1, -1);
            }
            if (quote === '"' || quote === "'" || quote === '`') {
                return token.slice(1, -1).split(quote + quote).join(quote);
            }
            return token;
        };
        if (tokens.slice(0, 3).join(' ').toUpperCase() !== 'CREATE VIRTUAL TABLE') {
            return null;
        }
        let cursor = 3;
        if (tokens.slice(cursor, cursor + 3).join(' ').toUpperCase() === 'IF NOT EXISTS') {
            cursor += 3;
        }
        cursor++; // table name
        if (tokens[cursor] === '.') {
            cursor += 2; // optional schema qualifier
        }
        if (tokens[cursor]?.toUpperCase() !== 'USING' ||
            unquote(tokens[cursor + 1] || '').toLowerCase() !== 'fts5' || tokens[cursor + 2] !== '(') {
            return null;
        }
        cursor += 3;

        const values: QueryResult['values'] = [];
        while (cursor < tokens.length) {
            const argument: string[] = [];
            while (cursor < tokens.length && tokens[cursor] !== ',' && tokens[cursor] !== ')') {
                argument.push(tokens[cursor++]);
            }
            // FTS5 accepts column names with optional UNINDEXED, or name=value
            // options. It does not declare types, defaults, keys, or constraints.
            if (argument.length === 1 || (argument.length === 2 && unquote(argument[1]).toUpperCase() === 'UNINDEXED')) {
                values.push([values.length, unquote(argument[0]), '', 0, null, 0]);
            } else if (argument.length !== 3 || argument[1] !== '=') {
                return null;
            }
            const separator = tokens[cursor++];
            if (separator === ')') {
                if (tokens[cursor] === ';') {
                    cursor++;
                }
                return cursor === tokens.length && values.length > 0
                    ? { columns: ['cid', 'name', 'type', 'notnull', 'dflt_value', 'pk'], values }
                    : null;
            }
        }
        return null;
    }

    private serializeIdentityValue(value: unknown): RowIdentityValue {
        if (typeof value === 'bigint') {
            const numericValue = Number(value);
            return Number.isSafeInteger(numericValue) ? numericValue : { type: 'integer', decimal: value.toString() };
        }
        if (value instanceof Uint8Array) {
            return { type: 'blob', base64: Buffer.from(value).toString('base64') };
        }
        if (value === null || typeof value === 'string') {
            return value;
        }
        if (typeof value === 'number' && Number.isFinite(value)) {
            return value;
        }
        throw new Error('Row identity contains an unsupported SQLite value.');
    }

    private deserializeIdentityValue(value: RowIdentityValue): SQLiteValue | bigint {
        if (typeof value === 'object' && value !== null && !(value instanceof Uint8Array)) {
            if (value.type === 'integer') {
                if (!isSerializedIntegerIdentityValue(value)) {
                    throw new Error('Row identity contains an invalid serialized INTEGER value.');
                }
                return BigInt(value.decimal);
            }
            if (value.type !== 'blob' || typeof value.base64 !== 'string') {
                throw new Error('Row identity contains an invalid serialized BLOB value.');
            }
            const decoded = Buffer.from(value.base64, 'base64');
            if (decoded.toString('base64') !== value.base64) {
                throw new Error('Row identity contains an invalid base64 BLOB value.');
            }
            return new Uint8Array(decoded);
        }
        return value;
    }

    private identityWhereClause(columns: string[]): string {
        // sql.js binds BigInt as TEXT. CAST only tagged INTEGER keys, keeping
        // same-looking text and BLOB keys in their original storage classes.
        // A fixed query shape supports mixed identities in one prepared batch.
        return columns.map(column => `${this.quoteIdentifier(column)} IS CASE WHEN ? THEN CAST(? AS INTEGER) ELSE ? END`).join(' AND ');
    }

    private identityParameters(values: Array<SQLiteValue | bigint>): SQLiteValue[] {
        return values.flatMap(value => typeof value === 'bigint'
            ? [1, value.toString(), null]
            : [0, null, value]);
    }

    private enqueueEdit<T>(operation: () => Promise<T>): Promise<T> {
        const queued = finishBeforeClosing(this.editQueue.then(operation, operation));
        this.editQueue = queued.then(() => undefined, () => undefined);
        return queued;
    }

    /** Edit what the file holds now, which can be more than this connection has read. */
    private editCurrentFile<T>(edit: () => Promise<T>): Promise<T> {
        const editUnlessInUse = () => this.retryAfterOutsideChange(async attempt => {
            if (this.readOnlyReason) {
                throw new Error(this.readOnlyReason);
            }
            if (!this.db || !this.currentDatabasePath) {
                throw new Error('Database not opened');
            }
            throwIfWriteProtected(this.currentDatabasePath);
            // SQLCipher takes a while to read and write a file. So an encrypted database is only locked to
            // save it, unless another program has changed it again each time.
            this.lock = this.currentEncryptionKey && attempt < 3 ? undefined : await this.lockFile(this.currentDatabasePath, this.currentEncryptionKey);
            try {
                await this.takeInOutsideChanges(this.currentDatabasePath);
                return await (this.unsavedEdit = edit());
            } finally {
                this.unsavedEdit = this.unsavedTable = undefined;
                await this.lock?.release();
                this.lock = undefined;
            }
        });
        const findProgram = async () => this.currentEncryptionKey ? 'sqlcipher' : (await getSqlite3CliInfo())?.command ?? null;
        const queued = this.enqueueEdit(async () => {
            if (this.lockSupport !== 'full') {
                // A network drive can also have been gone for a moment only.
                this.lockSupport = await this.findLockSupport(await findProgram());
            }
            return editUnlessInUse().catch(async error => {
                const program = canMeanNoLocks(error) && this.lockSupport === 'full' && await findProgram();
                if (program === null && error instanceof FileChangedError) {
                    // Only SQLite can tell whether these files belong to a program that is still at work, and put them in order if not.
                    throw new Error('Another program is using this file, or was stopped and has left its -wal or -journal file. Close that program, or install sqlite3, and try again.');
                }
                const lockSupport = await this.findLockSupport(program || null);
                if (lockSupport === 'full') {
                    throw error;
                }
                this.lockSupport = lockSupport;
                return editUnlessInUse();
            });
        });
        if (this.currentDatabasePath) {
            announceEdit(this.currentDatabasePath, queued);
        }
        return queued;
    }

    /** Without a program, nobody can tell. */
    private async findLockSupport(program: string | null): Promise<LockSupport> {
        const found = program && this.currentDatabasePath ? await findLockSupport(program, this.currentDatabasePath) : 'full';
        // The drive could do it before, so it is only gone for the moment. The file must not be overwritten without a lock then.
        return found === 'none' && this.hasLocked ? 'full' : found;
    }

    /** Read the file again if another program has changed it. Edits that were asked for before come first. */
    readOutsideChanges(): Promise<void> {
        return this.enqueueEdit(() => this.retryAfterOutsideChange(async () => {
            if (!this.currentDatabasePath || (hasChangedSince(this.lastFileState, this.currentDatabasePath) && !this.recognizeOldContent(this.currentDatabasePath))) {
                await this.reload();
            }
        }));
    }

    /** Start again if another program changes the file at the same moment. */
    private async retryAfterOutsideChange<T>(work: (attempt: number) => Promise<T>): Promise<T> {
        const patience = Date.now() + 2000;
        for (let attempt = 1; ; attempt++) {
            try {
                return await work(attempt);
            } catch (error) {
                // A single attempt can take longer if the database is encrypted.
                if (!(error instanceof FileChangedError) || !this.db || (attempt >= 3 && Date.now() > patience)) {
                    throw error;
                }
            }
            await new Promise(resolve => setTimeout(resolve, 100));
        }
    }

    /**
     * Returns nothing if the drive can't lock files, or if there is no sqlite3 program that can do this.
     * An encrypted database can't be used without its program anyway.
     */
    private async lockFile(databasePath: string, encryptionKey: string | null, forOverwriting = false): Promise<DatabaseLock | undefined> {
        if (this.lockSupport === 'none') {
            return undefined;
        }
        const lock = async (program: string, isExclusive: boolean) => {
            const result = await lockDatabase(program, databasePath, encryptionKey, isExclusive);
            this.hasLocked = true;
            return result;
        };
        if (encryptionKey) {
            return lock('sqlcipher', forOverwriting);
        }
        const sqlite3 = await getSqlite3CliInfo();
        return sqlite3 ? lock(sqlite3.command, forOverwriting).catch(async error => {
            if (!/disk I\/O error/.test(String(error)) || forOverwriting) {
                throw error;
            }
            // On some drives, programs can't share memory. In WAL mode they need it, unless one has the file for itself. But a program that
            // has it open on the other side of the drive, such as the host of a virtual machine, may not see that, and would lose what it saves next.
            if (await hasWalIndex(sqlite3.command, databasePath).catch(() => true)) {
                throw new Error(`${error.message.trim()}. ${OPEN_ELSEWHERE}`);
            }
            return lock(sqlite3.command, true).catch(() => { throw error; });
        }).catch(error => {
            if (!canDoWithoutLock(error)) {
                throw error;
            }
            this.debugWarn('Lock', 'Editing without a lock:', error);
            return undefined;
        }) : undefined;
    }

    private async takeInOutsideChanges(databasePath: string): Promise<void> {
        if (!this.lock && this.currentEncryptionKey && hasPendingChanges(databasePath)) {
            // SQLite brings the main file up to date when it locks a database.
            await (await this.lockFile(databasePath, this.currentEncryptionKey))?.release();
        }
        if (isUnchangedSince(this.lastFileState, databasePath)) {
            return;
        }
        if (hasPendingChanges(databasePath)) {
            throw new FileChangedError();
        }
        if (!this.recognizeOldContent(databasePath)) {
            await this.reload();
        }
    }

    /**
     * After a save has failed, the file gets its old content back, and only its time is new. It must not be read again then, or what the query
     * editor has changed would be lost. (SQLCipher encrypts the pages anew when it undoes a save. So that can't be recognized.)
     */
    private recognizeOldContent(databasePath: string): boolean {
        if (!this.contentBeforeSave) {
            return false;
        }
        if (isPartlyChanged(databasePath)) {
            // The program was stopped, or the drive was gone. SQLite puts the old content back when the file is locked next.
            return true;
        }
        const fileState = readFileStateOf(databasePath, this.contentBeforeSave);
        this.lastFileState = fileState ?? this.lastFileState;
        return fileState !== undefined;
    }

    /** Replace what is in memory by what the file holds now. If that fails, what is in memory stays. */
    private async reload(): Promise<void> {
        if (!this.db || !this.currentDatabasePath) {
            throw new Error('Database not opened');
        }
        const state = readDatabaseFileState(this.currentDatabasePath, true);
        const current = new DatabaseService(this.readRowLimit);
        try {
            await current.readDatabase(this.currentDatabasePath, this.currentEncryptionKey ?? undefined);
        } catch (error) {
            // If another program was writing just then, only a part of its change has been read.
            throw readDatabaseFileState(this.currentDatabasePath, true) === state ? asFileChangedError(error) : new FileChangedError();
        }
        if (!this.db) {
            current.closeDatabase();
            throw new Error('Database not opened');
        }
        this.applyConnectionPragmas(this.captureConnectionPragmas(), current.db);
        this.db.close();
        this.db = current.db;
        this.currentEncryptionKey = current.currentEncryptionKey;
        this.encryptedFileSettings = current.encryptedFileSettings;
        this.lastFileState = current.lastFileState;
        this.contentBeforeSave = undefined;
        this.revision = current.revision;
    }

    /** Close the database once the edits that were already asked for are saved. */
    closeAfterEdits(): Promise<void> {
        return this.enqueueEdit(async () => this.closeDatabase());
    }

    private getSettings() {
        const config = vscode.workspace.getConfiguration('sqliteIntelliView');
        const configuredWalCheckpointMode = config.get<string>('walCheckpointMode', 'full');
        const walCheckpointMode: WalCheckpointMode =
            configuredWalCheckpointMode === 'passive' || configuredWalCheckpointMode === 'off'
                ? configuredWalCheckpointMode
                : 'full';
        return {
            walAutoCheckpoint: config.get<boolean>('walAutoCheckpoint', true),
            walCheckpointMode,
        };
    }

    async initialize(): Promise<void> {
        if (!this.SQL) {
            this.SQL = await initSqlJs({
                // Specify the location of the SQL.js wasm file
                locateFile: (file: string) => {
                    if (file.endsWith('.wasm')) {
                        return path.join(__dirname, '..', 'node_modules', 'sql.js', 'dist', file);
                    }
                    return file;
                }
            });
        }
    }

    /** What the file contained when this connection last read or wrote it, see readDatabaseFileState. */
    get fileState(): string | undefined {
        return this.lastFileState;
    }

    /** Whether the open database is encrypted in its file, or undefined if none is open */
    get isEncrypted(): boolean | undefined {
        return this.db ? this.currentEncryptionKey !== null : undefined;
    }

    async openDatabase(databasePath: string, encryptionKey?: string): Promise<void> {
        // An edit can be waiting for this. An earlier one may still be on its way to the file, through a connection that is closed by now.
        await finishBeforeClosing(this.readDatabase(databasePath, encryptionKey, unfinishedEdits.get(databasePath)));
    }

    private async readDatabase(databasePath: string, encryptionKey?: string, earlierEdits?: Promise<void>): Promise<void> {
        this.closeDatabase();
        const closings = this.closings;
        const throwIfClosed = () => {
            if (this.closings !== closings) {
                throw new Error('The database was closed before it had finished opening.');
            }
        };
        await this.initialize();
        await earlierEdits;

        try {
            const settings = this.getSettings();

            // Check if file exists
            if (!fs.existsSync(databasePath)) {
                throw new Error(`Database file not found: ${databasePath}`);
            }

            // Another program may have decrypted the file since its key was entered, or may replace it at any time.
            const enteredKey = encryptionKey;
            const neededKey = () => isUnencryptedDatabase(databasePath) ? undefined : enteredKey;
            encryptionKey = neededKey();

            // Check for WAL mode and checkpoint if needed
            const walFilesPresent = await hasWalFiles(databasePath);
            const effectiveWalCheckpointMode: WalCheckpointMode =
                settings.walAutoCheckpoint ? settings.walCheckpointMode : 'off';

            if (walFilesPresent && effectiveWalCheckpointMode !== 'off') {
                this.debugLog('WAL', `WAL files detected, performing ${effectiveWalCheckpointMode} checkpoint...`);
                const walStatus = await getWalStatus(databasePath);
                this.debugLog('WAL', `WAL file size: ${walStatus.walSize} bytes, SHM file size: ${walStatus.shmSize} bytes`);
                
                try {
                    if (!encryptionKey) {
                        const sqlite3Cli = await getSqlite3CliInfo();
                        const sqlite3Available = !!sqlite3Cli;

                        if (!sqlite3Available) {
                            vscode.window.showWarningMessage(
                                'SQLite IntelliView: WAL files detected, but no sqlite3 CLI is available (bundled binary or PATH). WAL features are disabled for this session, but the database will still open using the main database file contents (data may be stale until WAL is checkpointed).'
                            );
                            this.debugWarn('WAL', 'No sqlite3 CLI available (bundled or PATH); skipping WAL checkpoint');
                        } else {
                            this.debugLog('WAL', `Using sqlite3 CLI source: ${sqlite3Cli.source}`);
                            const checkpointSuccess = await checkpointWalWithRetry(databasePath, encryptionKey, effectiveWalCheckpointMode);
                            if (checkpointSuccess) {
                                this.debugLog('WAL', 'WAL checkpoint completed successfully');
                            } else {
                                this.debugWarn('WAL', 'Could not checkpoint WAL after retries. Continuing with potentially stale data.');
                            }
                        }
                    } else {
                        const checkpointSuccess = await checkpointWalWithRetry(databasePath, encryptionKey, effectiveWalCheckpointMode);
                        if (checkpointSuccess) {
                            this.debugLog('WAL', 'WAL checkpoint completed successfully');
                        } else {
                            this.debugWarn('WAL', 'Could not checkpoint WAL after retries. Continuing with potentially stale data.');
                        }
                    }
                } catch (error) {
                    this.debugWarn('WAL', 'Could not checkpoint WAL:', error);
                    // Continue anyway - we'll load what we can from the main database file
                }
            } else if (walFilesPresent && effectiveWalCheckpointMode === 'off') {
                this.debugWarn('WAL', 'WAL files detected, but auto-checkpoint is disabled by settings (walCheckpointMode=off or walAutoCheckpoint=false). Continuing with main database file contents.');
            }

            let dataToLoad: Buffer;
            let encryptedFileSettings: DatabaseSettings | undefined;
            throwIfClosed();
            // Taken before reading, so that a change made while reading counts as new. In the middle
            // of a transaction, the file can hold a part of its changes, so it has to be read again.
            this.lastFileState = isPartlyChanged(databasePath) ? undefined : readDatabaseFileState(databasePath, true);

            if (neededKey() !== encryptionKey) {
                // The file was replaced meanwhile. The new one may have a -wal file of its own, which needs the other program.
                await this.readDatabase(databasePath, enteredKey);
                return;
            }
            // If encryption key is provided, try to decrypt the database
            if (encryptionKey) {
                ({ data: dataToLoad, settings: encryptedFileSettings } = await this.decryptDatabase(databasePath, encryptionKey));
            } else {
                dataToLoad = fs.readFileSync(databasePath);
                
                // Check if it's a valid SQLite file
                if (dataToLoad.length < 16) {
                    throw new Error('File is too small to be a valid SQLite database');
                }
                
                // Check for SQLite header
                const header = dataToLoad.subarray(0, 16).toString('utf8');
                if (!header.includes('SQLite format 3')) {
                    // Check if it might be encrypted (random-looking bytes)
                    const firstBytes = dataToLoad.subarray(0, 16);
                    const isRandomLooking = firstBytes.every(byte => byte > 32 && byte < 127) === false;
                    
                    if (isRandomLooking) {
                        throw new Error('Database appears to be encrypted. Please provide the SQLCipher key.');
                    } else {
                        throw new Error('File does not appear to be a valid SQLite database');
                    }
                }
            }
            
            throwIfClosed();
            this.db = new this.SQL.Database(dataToLoad);
            this.currentDatabasePath = databasePath;
            this.currentEncryptionKey = encryptionKey || null;
            this.encryptedFileSettings = encryptedFileSettings;
            this.hasLocked = false;
            this.contentBeforeSave = undefined;
            this.revision = ++revisions;
            this.history = histories.get(databasePath) ?? [];
            histories.set(databasePath, this.history);
            
            // Test the database by running a simple query
            try {
                this.db.exec("SELECT name FROM sqlite_master LIMIT 1");
                if (encryptedFileSettings) {
                    this.db.run(`PRAGMA user_version = ${encryptedFileSettings.userVersion}`);
                    this.db.run(`PRAGMA application_id = ${encryptedFileSettings.applicationId}`);
                }
            } catch (error) {
                throw new Error('Database file appears to be corrupted or invalid');
            }
            
        } catch (error) {
            // An overtaken opening must not close what has been opened since.
            if (this.closings === closings) {
                this.closeDatabase();
            }
            throw error;
        }
    }

    private async decryptDatabase(databasePath: string, encryptionKey: string): Promise<DecryptedDatabase> {
        try {
            this.debugLog('Decrypt', 'Attempting to decrypt database with SQLCipher...');
            const decrypted = await decryptDatabase(databasePath, encryptionKey);
            if (decrypted.data.length === 0) {
                throw new Error('Decrypted database is empty. Please check your encryption key.');
            }

            // Verify it's a valid SQLite file
            const header = decrypted.data.subarray(0, 16).toString();
            if (!header.includes('SQLite format 3')) {
                throw new Error('Decryption failed - output is not a valid SQLite database. Please check your encryption key.');
            }

            this.debugLog('Decrypt', 'Database successfully decrypted');
            return decrypted;

        } catch (error) {
            this.debugError('Decrypt', 'Decryption error:', error);
            
            if (error instanceof Error) {
                // Provide more helpful error messages
                if (error.message.includes('file is not a database') || 
                    error.message.includes('database disk image is malformed')) {
                    throw new Error('Invalid encryption key provided. The key does not match this database.');
                }
                throw error;
            } else {
                throw new Error('Failed to decrypt database. Please check your encryption key.');
            }
        }
    }

    async getTables(): Promise<TableInfo[]> {
        if (!this.db) {
            throw new Error('Database not opened');
        }

        const stmt = this.db.prepare(`
            SELECT name, type, sql 
            FROM sqlite_master 
            WHERE type IN ('table', 'view') 
            AND name NOT LIKE 'sqlite_%'
            ORDER BY name
        `);

        const tables: TableInfo[] = [];
        while (stmt.step()) {
            const row = stmt.getAsObject();
            tables.push({
                name: row.name as string,
                type: row.type as string,
                sql: row.sql as string
            });
        }
        stmt.free();

        return tables;
    }

    async getTableInfo(tableName: string): Promise<ColumnInfo[]> {
        const schema = await this.getTableSchema(tableName);
        const columns: ColumnInfo[] = schema.values.map(row => ({
            name: row[1] as string,
            type: row[2] as string,
            notnull: row[3] === 1,
            dflt_value: row[4],
            pk: row[5] === 1
        }));

        // Get foreign key information and merge with column info
        const foreignKeys = await this.getForeignKeys(tableName);
        
        // Add foreign key information to columns
        columns.forEach(column => {
            const fkInfo = foreignKeys.find(fk => fk.column === column.name);
            if (fkInfo) {
                column.fk = {
                    referencedTable: fkInfo.referencedTable,
                    referencedColumn: fkInfo.referencedColumn
                };
            }
        });

        return columns;
    }

    /** Internal reads must not inherit the query editor's configurable cap. */
    async executeQuery(query: string): Promise<QueryResult> {
        const { columns, values, largeIntegerColumns } = await this.readQuery(query, 0);
        return { columns, values, ...(largeIntegerColumns ? { largeIntegerColumns } : {}) };
    }

    /** Finds what the edits, and the changes by other programs that were noticed before, have left. */
    executeUserQuery(query: string): Promise<UserQueryResult> {
        return this.enqueueEdit(() => this.readQuery(query, readRowLimitSettings(this.readRowLimit).queryMaxRows));
    }

    private async readQuery(query: string, maxRows: number): Promise<UserQueryResult> {
        if (!this.db) {
            throw new Error('Database not opened');
        }

        // Sanitize and validate query
        const trimmedQuery = query.trim();
        if (!trimmedQuery) {
            throw new Error('Empty query provided');
        }

        // Check for potentially dangerous queries in a basic way
        const dangerousPatterns = [
            /^\s*PRAGMA\s+key\s*=/i,
            /^\s*ATTACH\s+DATABASE/i,
            /^\s*DETACH\s+DATABASE/i
        ];

        if (dangerousPatterns.some(pattern => pattern.test(trimmedQuery))) {
            throw new Error('This type of query is not allowed for security reasons');
        }

        let stmt: any;
        try {
            stmt = this.db.prepare(trimmedQuery);
            const result: UserQueryResult = {
                columns: stmt.getColumnNames(),
                values: [],
                truncated: false,
                maxRows
            };
            const largeIntegerColumns: Record<number, number[]> = {};

            while (stmt.step()) {
                // Read one additional row to distinguish truncation from an
                // exact-size result, without materializing that row's values.
                if (maxRows > 0 && result.values.length === maxRows) {
                    result.truncated = true;
                    break;
                }
                result.values.push(this.serializeResultRow(this.readStatementRow(stmt, true), result.values.length, largeIntegerColumns));
            }

            if (Object.keys(largeIntegerColumns).length) {
                result.largeIntegerColumns = largeIntegerColumns;
            }

            return result;
        } catch (error) {
            throw new Error(`Query execution failed: ${error}`, { cause: error });
        } finally {
            stmt?.free();
        }
    }

    async getTableData(tableName: string, limit: number = 1000, offset: number = 0): Promise<EditableTableData> {
        const { maxTablePageSize } = readRowLimitSettings(this.readRowLimit);
        const safeLimit = normalizePageSize(limit, maxTablePageSize, 1000);
        const safeOffset = Number.isSafeInteger(offset) && offset >= 0 ? offset : 0;
        return this.getTableDataWithIdentities(tableName, safeLimit, safeOffset);
    }

    public async getTableDataPaginated(tableName: string, page: number = 1, pageSize: number = 100): Promise<PaginatedTableData> {
        const { maxTablePageSize } = readRowLimitSettings(this.readRowLimit);
        const pagination = normalizeTablePage(page, pageSize, maxTablePageSize);
        const result = await this.getTableDataWithIdentities(tableName, pagination.pageSize, pagination.offset);
        return { ...result, ...pagination };
    }

    async getRowCount(tableName: string): Promise<number> {
        const result = await this.executeQuery(`SELECT COUNT(*) as count FROM ${this.quoteIdentifier(tableName)}`);
        return result.values[0][0] as number;
    }

    private getTableEditability(tableName: string): TableEditability {
        if (!this.db) {
            throw new Error('Database not opened');
        }

        const tableStmt = this.db.prepare(`
            SELECT type, sql
            FROM sqlite_master
            WHERE name = ? AND type IN ('table', 'view')
            LIMIT 1
        `);
        tableStmt.bind([tableName]);
        const found = tableStmt.step();
        const table = found ? tableStmt.getAsObject() : null;
        tableStmt.free();

        if (!table) {
            return { definition: null, reason: `Table ${tableName} no longer exists.` };
        }
        if (table.type !== 'table') {
            return { definition: null, reason: 'Views cannot be edited safely because they do not expose stable row identity.' };
        }

        const infoStmt = this.db.prepare(`PRAGMA table_info(${this.quoteIdentifier(tableName)})`);
        const columns: Array<{ name: string; notNull: boolean; pkOrder: number }> = [];
        while (infoStmt.step()) {
            const row = infoStmt.getAsObject();
            columns.push({
                name: row.name as string,
                notNull: Boolean(row.notnull),
                pkOrder: Number(row.pk) || 0
            });
        }
        infoStmt.free();

        const createSql = typeof table.sql === 'string' ? table.sql : '';
        // SQLite stores the normalized CREATE VIRTUAL TABLE prefix, including
        // when comments separated those keywords in the original statement.
        const deleteError = /^\s*CREATE\s+VIRTUAL\s+TABLE\b/i.test(createSql)
            ? 'Row deletion is not supported for virtual tables. You can still edit cells.'
            : undefined;
        const withoutRowid = /\bWITHOUT\s+ROWID\b/i.test(createSql);
        const primaryKeyColumns = columns
            .filter(column => column.pkOrder > 0)
            .sort((a, b) => a.pkOrder - b.pkOrder);
        const indexStmt = this.db.prepare(`PRAGMA index_list(${this.quoteIdentifier(tableName)})`);
        let hasPrimaryKeyIndex = false;
        while (indexStmt.step()) {
            if (indexStmt.getAsObject().origin === 'pk') {
                hasPrimaryKeyIndex = true;
                break;
            }
        }
        indexStmt.free();
        const primaryKeyIsRowidAlias = primaryKeyColumns.length === 1 && !hasPrimaryKeyIndex;
        const primaryKeyIsNonNull = withoutRowid || primaryKeyIsRowidAlias || primaryKeyColumns.every(column => column.notNull);
        if (primaryKeyColumns.length > 0 && primaryKeyIsNonNull) {
            return {
                definition: {
                    kind: 'primaryKey',
                    columns: primaryKeyColumns.map(column => column.name),
                    // Also with AUTOINCREMENT: the numbers begin again if a program makes the table anew, for example to fill it with test data.
                    isNumbered: primaryKeyIsRowidAlias
                },
                deleteError
            };
        }

        if (withoutRowid) {
            return {
                definition: null,
                reason: 'This WITHOUT ROWID table has no declared primary key and cannot be edited safely.'
            };
        }

        const declaredNames = new Set(columns.map(column => column.name.toLowerCase()));
        const rowidAlias = ['rowid', '_rowid_', 'oid'].find(alias => !declaredNames.has(alias));
        if (!rowidAlias) {
            return {
                definition: null,
                reason: 'This table has no declared primary key and all SQLite rowid aliases are shadowed.'
            };
        }

        return {
            definition: {
                kind: 'rowid',
                columns: [rowidAlias],
                isNumbered: true,
                nullableKey: primaryKeyColumns.map(column => column.name)
            },
            deleteError
        };
    }

    private async getTableDataWithIdentities(tableName: string, limit: number, offset: number): Promise<EditableTableData> {
        // Until a row is in the file, another program can give its key to a row of its own, and the page would take that one
        // for it. But saving can take seconds, so a table that is still the same does not wait. A view can show any table.
        const canShowEdit = () => !this.unsavedTable || this.unsavedTable === tableName || !this.getTableEditability(tableName).definition;
        while (this.unsavedEdit && canShowEdit()) {
            await this.unsavedEdit.catch(() => undefined);
        }
        // Nothing may be awaited from here to the reading, because the next edit could begin meanwhile.
        if (!this.db) {
            throw new Error('Database not opened');
        }

        const editability = this.getTableEditability(tableName);
        const definition = editability.definition;
        const revision = this.currentRevision;
        const hiddenIdentity = definition?.kind === 'rowid';
        const identitySelection = hiddenIdentity
            ? `${this.quoteIdentifier(definition.columns[0])} AS ${this.quoteIdentifier('__intelliview_row_identity__')}, `
            : '';
        const identityOrder = definition
            ? ` ORDER BY ${definition.columns.map(column => this.quoteIdentifier(column)).join(', ')}`
            : '';
        const query = `SELECT ${identitySelection}* FROM ${this.quoteIdentifier(tableName)}${identityOrder} LIMIT ? OFFSET ?`;
        const stmt = this.db.prepare(query);
        stmt.bind([limit, offset]);

        let columns = stmt.getColumnNames();
        const rawRows: any[][] = [];
        const largeIntegerColumns: Record<number, number[]> = {};
        const identityRows: Array<Array<SQLiteValue | bigint>> = [];
        while (stmt.step()) {
            const identityRow = this.readStatementRow(stmt, true);
            identityRows.push(identityRow);
            rawRows.push(this.serializeResultRow(hiddenIdentity ? identityRow.slice(1) : identityRow, rawRows.length, largeIntegerColumns));
        }
        stmt.free();

        if (hiddenIdentity) {
            columns = columns.slice(1);
        }

        const values = rawRows;
        const rowIdentities: Array<RowIdentity | null> = identityRows.map(row => {
            if (!definition) {
                return null;
            }
            if (definition.kind === 'rowid') {
                return {
                    kind: 'rowid',
                    parts: [{ column: definition.columns[0], value: this.serializeIdentityValue(row[0]) }],
                    revision
                };
            }

            return {
                revision,
                kind: 'primaryKey',
                parts: definition.columns.map(column => {
                    const columnIndex = columns.indexOf(column);
                    if (columnIndex < 0) {
                        throw new Error(`Primary-key column ${column} is missing from the table result.`);
                    }
                    return { column, value: this.serializeIdentityValue(row[columnIndex]) };
                })
            };
        });

        return {
            columns,
            values,
            ...(Object.keys(largeIntegerColumns).length ? { largeIntegerColumns } : {}),
            rowIdentities,
            editable: definition !== null && !this.readOnlyReason,
            editError: this.readOnlyReason || editability.reason,
            deletable: definition !== null && !editability.deleteError && !this.readOnlyReason,
            deleteError: this.readOnlyReason || editability.deleteError || editability.reason
        };
    }

    private processEditedValue(newValue: unknown): SQLiteValue {
        if (newValue === null) {
            return null;
        }
        if (typeof newValue === 'string') {
            const numValue = Number(newValue);
            if (Number.isFinite(numValue) && newValue !== '' && newValue === String(numValue)) {
                if (Number.isInteger(numValue) && !Number.isSafeInteger(numValue)) {
                    return newValue;
                }
                return numValue;
            }
            return newValue;
        }
        if (typeof newValue === 'number' && Number.isFinite(newValue)) {
            return newValue;
        }
        if (newValue instanceof Uint8Array) {
            return newValue;
        }
        throw new Error('The edited value is not a supported SQLite value.');
    }

    /**
     * @param expectedValue What the user sees in the cell. Nothing is saved if the database holds something else by now.
     * @param expectedRow What the user knew about the whole row when it got its identity. It is compared if the row is only found by a number from SQLite.
     * @param page Where the user has typed this
     */
    async updateCellData(tableName: string, identity: RowIdentity, columnName: string, newValue: unknown, expectedValue?: unknown, expectedRow?: RowValues, page?: object): Promise<CellUpdateResult> {
        const unconfirmed: EditedRow[] = [];
        return this.editCurrentFile(() => this.updateCellDataSerialized(tableName, identity, columnName, newValue, expectedValue, expectedRow, page, unconfirmed));
    }

    /** A whole row as the page gets it, if there is such a row. */
    private readShownRow(tableName: string, identity: RowIdentity): ShownRow | undefined {
        const statement = this.db.prepare(`SELECT * FROM ${this.quoteIdentifier(tableName)} WHERE ${this.identityWhereClause(identity.parts.map(part => part.column))}`);
        try {
            statement.bind(this.identityParameters(identity.parts.map(part => this.deserializeIdentityValue(part.value))));
            if (!statement.step()) {
                return undefined;
            }
            const columns: string[] = statement.getColumnNames();
            const largeIntegers: Record<number, number[]> = {};
            const row = this.serializeResultRow(this.readStatementRow(statement, true), 0, largeIntegers);
            return {
                values: new Map(columns.map((column, index) => [column, row[index]])),
                largeIntegers: new Set(largeIntegers[0]?.map(index => columns[index]))
            };
        } finally {
            statement.free();
        }
    }

    /** What the page gets now is newer than all changes until then. */
    private get currentRevision(): number {
        return Math.max(this.revision, this.history.at(-1)?.revision ?? 0);
    }

    /**
     * Follow a row through all changes here since the page got it.
     * @param shownRow What the user knows about it. This is brought up to date.
     */
    private followRow(tableName: string, identity: RowIdentity, shownRow: Map<string, unknown>, page?: object): FollowedRow {
        const unseen = new Set<string>();
        let row: string | undefined = nameRow(tableName, identity);
        for (const change of this.history.filter(({ revision }) => revision > identity.revision!)) {
            if (change.row === row) {
                row = change.newRow;
                for (const [column, [before, after]] of change.values) {
                    if (!isSame(shownRow.get(column), before)) {
                        unseen.add(column);
                        // The user only knows what was typed in this page itself.
                        if (column !== change.column || change.page?.deref() !== page) {
                            continue;
                        }
                    }
                    shownRow.set(column, after);
                }
            } else if (change.newRow === row) {
                row = undefined; // Another row could only get its key because it was gone.
            }
            if (!row) {
                throw new OutdatedRowError(NO_SUCH_ROW);
            }
        }
        return { identity: { ...identity, parts: JSON.parse(row)[1] }, unseen };
    }

    /**
     * If a table with rowids also has a real key, that finds the row, because the rowid can be another one by now: programs save
     * a row again with INSERT OR REPLACE, or fill the whole table anew. But once a key was typed here, it can be that of another row.
     */
    private findByKey(tableName: string, { columns, nullableKey = [] }: TableIdentityDefinition, { identity, unseen }: FollowedRow, shownRow: Map<string, unknown>, columnName: string): RowIdentity {
        const key = nullableKey.map(column => (shownRow.get(column) ?? null) as SQLiteValue);
        const wasTyped = this.history.some(({ revision, values }) => revision > identity.revision! && nullableKey.some(column => values.has(column)));
        if (!key.length || key.includes(null) || wasTyped || identity.revision! >= this.revision) {
            return identity;
        }
        const statement = this.db.prepare(`SELECT ${this.quoteIdentifier(columns[0])} FROM ${this.quoteIdentifier(tableName)} WHERE ${this.identityWhereClause(nullableKey)}`);
        let found = identity;
        try {
            // A column without a type can hold a large INTEGER and also a TEXT with its digits, and the page shows both alike.
            const [row, otherRow] = [key, key.map(asLargeInteger)].map(values => {
                statement.bind(this.identityParameters(values));
                return statement.step() ? { ...identity, parts: [{ column: columns[0], value: this.serializeIdentityValue(this.readStatementRow(statement, true)[0]) }] } : identity;
            });
            if (nameRow(tableName, row) === nameRow(tableName, otherRow)) {
                found = row;
            }
        } finally {
            statement.free();
        }
        const isAsShown = (row: RowIdentity) => {
            const values = this.readShownRow(tableName, row)?.values;
            return !!values && [...shownRow].every(([column, value]) => column === columnName || nullableKey.includes(column) || isSame(values.get(column), value));
        };
        if (nameRow(tableName, found) === nameRow(tableName, identity) || isAsShown(found)) {
            return found;
        }
        // If something else is different too, the key alone proves nothing. Another program can also have exchanged the keys of two rows.
        nullableKey.forEach(column => unseen.add(column));
        return isAsShown(identity) ? identity : found;
    }

    /**
     * What speaks against an edit, if the database holds something else than the user sees.
     * @param shownRow What the user knows about the whole row. It has only the columns that are to be compared.
     */
    private findObjection({ kind, isNumbered, nullableKey }: TableIdentityDefinition, identity: RowIdentity, { values, largeIntegers }: ShownRow,
        columnName: string, shownValue: unknown, shownRow: Map<string, unknown>, unseen: Set<string>): Error | undefined {
        const isShown = (column: string) => isSame(values.get(column), column === columnName ? shownValue : shownRow.get(column));
        const describe = (column: string) => describeValue(values.get(column)!, largeIntegers.has(column));
        const refuse = (reason: string, changedColumns: string[], mayBeOtherRow: boolean) => new OutdatedCellError(
            reason, values.get(columnName)!, largeIntegers.has(columnName), { ...identity, revision: this.currentRevision },
            Array.from(values, ([column, value]) => [column, shortenValue(value)]), changedColumns, mayBeOtherRow);

        // Once the file was read again, the number can belong to another row, for example a new one with the same title. Only the user
        // may know if anything else in the row is different. A rowid means even less: VACUUM can give all of them to other
        // rows, and so does every reading of an encrypted file. But a table with rowids can also have a real key. It says nothing
        // if the user has typed it over another one.
        if (isNumbered && !(identity.revision! >= this.revision)) {
            const changed = [...new Set([...shownRow.keys(), columnName])].filter(column => !isShown(column));
            const others = changed.filter(column => column !== columnName);
            const hasSameKey = !!nullableKey?.length && nullableKey.every(column => values.get(column) !== null && isShown(column) && !unseen.has(column));
            if (!hasSameKey && (kind === 'rowid' ? changed : others).length > 0) {
                const telling = others.find(column => isWord(values.get(column))) ?? others[0] ?? columnName;
                const news = values.has(telling) ? `is now ${describe(telling)}` : 'no longer exists';
                const cell = isShown(columnName) || telling === columnName ? '' : `, and this cell holds ${describe(columnName)}`;
                return refuse(`This row was changed meanwhile, or another row has taken its place: its "${telling}" ${news}${cell}.`, changed, true);
            }
        }
        return isShown(columnName) ? undefined : refuse(`This cell was changed to ${describe(columnName)} meanwhile.`, [columnName], false);
    }

    /** Whether the file has an edit that nobody has confirmed: the row is exactly as the edit has left it, also under a new key. */
    private isSaved({ result, values }: EditedRow, tableName: string, identity: RowIdentity): boolean {
        const isAsLeft = (row: ShownRow) => [...values].every(([column, value]) => isSame(row.values.get(column), value));
        const row = this.readShownRow(tableName, result.identity);
        // If the key is new, another program can have added a row with it as well. Then the old one is still there. But SQLite
        // also finds the new one by the old key, if the two are the same for it, like "abc" and "ABC" with COLLATE NOCASE.
        const oldRow = this.readShownRow(tableName, identity);
        return !!row && isAsLeft(row) && (!oldRow || isAsLeft(oldRow));
    }

    private async updateCellDataSerialized(tableName: string, identity: RowIdentity, columnName: string, newValue: unknown, expectedValue: unknown, expectedRow: RowValues | undefined, page: object | undefined, unconfirmed: EditedRow[]): Promise<CellUpdateResult> {
        if (!this.db) {
            throw new Error('Database not opened');
        }

        const editability = this.getTableEditability(tableName);
        const definition = editability.definition;
        if (!definition) {
            throw new Error(editability.reason || 'This row cannot be identified safely and uniquely.');
        }

        const tableInfo = await this.getTableInfo(tableName);
        if (!tableInfo.some(column => column.name === columnName)) {
            throw new Error(`Column ${columnName} does not exist in table ${tableName}.`);
        }
        if (!identity || identity.kind !== definition.kind || !Array.isArray(identity.parts)) {
            throw new Error('The selected row identity is missing or no longer matches the table schema. Refresh the table and try again.');
        }
        const suppliedColumns = identity.parts.map(part => part?.column);
        if (
            suppliedColumns.length !== definition.columns.length ||
            suppliedColumns.some((column, index) => column !== definition.columns[index]) ||
            identity.parts.some(part => !part || part.value === undefined)
        ) {
            throw new Error('The selected row identity is incomplete or no longer matches the table schema. Refresh the table and try again.');
        }

        const shownRow = new Map(expectedRow), followed = this.followRow(tableName, identity, shownRow, page);
        identity = this.findByKey(tableName, definition, followed, shownRow, columnName);
        // An attempt that is not in the file now was not saved. Only a file that was read since then tells that: in memory, the query editor
        // can have set the same value. If the next attempt is saved, its own revision counts, because the page can get rows in between.
        const saved = unconfirmed.splice(0).find(edit => edit.change.revision < this.revision && this.isSaved(edit, tableName, identity));
        if (saved) {
            this.history.push(saved.change);
            return saved.result;
        }
        const before = this.readShownRow(tableName, identity);
        if (expectedValue !== undefined) {
            const objection = before ? this.findObjection(definition, identity, before, columnName, expectedValue, shownRow, followed.unseen) : new OutdatedRowError(NO_SUCH_ROW);
            if (objection) {
                throw objection;
            }
        }

        const processedValue = this.processEditedValue(newValue);
        const whereClause = this.identityWhereClause(definition.columns);
        const updateQuery = `UPDATE ${this.quoteIdentifier(tableName)} SET ${this.quoteIdentifier(columnName)} = ? WHERE ${whereClause}`;
        const identityValues = this.identityParameters(identity.parts.map(part => this.deserializeIdentityValue(part.value)));
        const parameters = [processedValue, ...identityValues];
        let stmt: any = null;
        let transactionOpen = false;
        let committed = false;
        let persistenceComplete = false;
        let databaseStateBeforeUpdate: Uint8Array | undefined;
        let edited: EditedRow | undefined;

        try {
            databaseStateBeforeUpdate = this.exportDatabaseState();
            const changesBefore = this.readNumber('SELECT total_changes()');
            this.db.run('BEGIN IMMEDIATE TRANSACTION');
            transactionOpen = true;
            stmt = this.db.prepare(updateQuery);
            stmt.run(parameters);
            stmt.free();
            stmt = null;

            const changes = Number(this.db.getRowsModified());
            if (changes === 0) {
                throw new Error('No row was updated. The record may have changed or been deleted; refresh the table and try again.');
            }
            if (changes !== 1) {
                throw new Error(`Critical update failure: expected one changed row but SQLite reported ${changes}. The update was rolled back.`);
            }
            // This also counts what triggers and foreign keys have changed.
            if (this.readNumber('SELECT total_changes()') === changesBefore + 1) {
                this.unsavedTable = tableName;
            }

            const nextIdentity: RowIdentity = {
                revision: ++revisions,
                kind: identity.kind,
                parts: identity.parts.map(part => ({
                    column: part.column,
                    value: part.column === columnName ? this.serializeIdentityValue(processedValue) : part.value
                }))
            };

            // SQLite affinity can change the input's storage class. Read the
            // stored value and keys before committing so the UI does not retain
            // stale INTEGER metadata after a text edit (or vice versa).
            const readbackColumns = [columnName, ...definition.columns].map(column => this.quoteIdentifier(column)).join(', ');
            stmt = this.db.prepare(`SELECT ${readbackColumns} FROM ${this.quoteIdentifier(tableName)} WHERE ${whereClause}`);
            stmt.bind(this.identityParameters(nextIdentity.parts.map(part => this.deserializeIdentityValue(part.value))));
            if (!stmt.step()) {
                throw new Error('The updated row identity changed unexpectedly. The update was rolled back; refresh the table and try again.');
            }
            const storedRow = this.readStatementRow(stmt, true);
            stmt.free();
            stmt = null;
            nextIdentity.parts = definition.columns.map((column, index) => ({ column, value: this.serializeIdentityValue(storedRow[index + 1]) }));
            const storedValue = this.serializeResultRow([storedRow[0]], 0, {})[0];
            const isLargeInteger = typeof storedRow[0] === 'bigint' && !Number.isSafeInteger(Number(storedRow[0]));
            const { values } = this.readShownRow(tableName, nextIdentity)!;
            const changedValues = [...values].filter(([column, value]) => column === columnName || !isSame(value, before!.values.get(column)));
            const newRow = nameRow(tableName, nextIdentity);
            edited = {
                result: { changes, identity: nextIdentity, value: storedValue, isLargeInteger },
                values,
                change: {
                    revision: revisions,
                    // The page can know a key by another spelling, like "abc" for "ABC" with COLLATE NOCASE.
                    row: definition.columns.includes(columnName) ? nameRow(tableName, identity) : newRow,
                    newRow,
                    column: columnName,
                    page: page && new WeakRef(page),
                    values: new Map(changedValues.map(([column, value]) => [column, [shortenValue(before!.values.get(column)), shortenValue(value)]]))
                }
            };

            this.db.run('COMMIT');
            transactionOpen = false;
            committed = true;

            const databaseStateAfterUpdate = this.exportDatabaseState();
            await this.saveChangesToFile(databaseStateAfterUpdate);
            persistenceComplete = true;
            this.history.push(edited.change);
            return edited.result;
        } catch (error) {
            if (edited && error instanceof FileChangedError && error.mayBeSaved) {
                unconfirmed.push(edited);
            }
            if (stmt) {
                stmt.free();
            }
            let restoreSnapshot = committed && !persistenceComplete;
            if (transactionOpen) {
                try {
                    this.db.run('ROLLBACK');
                } catch {
                    restoreSnapshot = true;
                } finally {
                    transactionOpen = false;
                }
            }
            if (restoreSnapshot && databaseStateBeforeUpdate) {
                try {
                    this.restoreDatabaseState(databaseStateBeforeUpdate);
                } catch (restoreError) {
                    throw new Error(`${error}. Failed to restore the previous database state: ${restoreError}`);
                }
            }
            throw error;
        }
    }

    private captureConnectionPragmas(): Array<[string, number]> {
        return ['foreign_keys', 'recursive_triggers', 'ignore_check_constraints', 'query_only'].map(name =>
            [name, Number(this.db.exec(`PRAGMA ${name}`)[0].values[0][0])]
        );
    }

    private applyConnectionPragmas(settings: Array<[string, number]>, database = this.db): void {
        for (const [name, value] of settings) {
            database.run(`PRAGMA ${name} = ${value}`);
        }
    }

    private exportDatabaseState(): Uint8Array {
        // sql.js export closes and reopens the connection. Preserve the active
        // write/constraint settings rather than silently reverting to defaults.
        const settings = this.captureConnectionPragmas();
        try {
            return this.db.export();
        } finally {
            this.applyConnectionPragmas(settings);
        }
    }

    private restoreDatabaseState(databaseState: Uint8Array): void {
        if (!this.db) {
            // The connection was closed during the save.
            return;
        }
        const settings = this.captureConnectionPragmas();
        const restoredDatabase = new this.SQL.Database(databaseState);
        try {
            this.applyConnectionPragmas(settings, restoredDatabase);
        } catch (error) {
            restoredDatabase.close();
            throw error;
        }
        const modifiedDatabase = this.db;
        this.db = restoredDatabase;
        modifiedDatabase?.close();
        // The file needs nothing: a save that fails leaves it as it was.
    }

    private guardDeletionIdentities(tableName: string, columns: string[], parameters: unknown[][]): () => void {
        const name = `__intelliview_delete_${randomUUID().replace(/-/g, '')}`;
        const guard = this.quoteIdentifier(name);
        const insertTrigger = this.quoteIdentifier(`${name}_insert`);
        const updateTrigger = this.quoteIdentifier(`${name}_update`);
        const keys = columns.map((_, index) => this.quoteIdentifier(`key_${index}`));
        this.db.run(`CREATE TEMP TABLE ${guard} (${keys.join(', ')})`);
        // Copy keys inside SQLite so INTEGER/TEXT/BLOB storage classes are
        // retained exactly, including integers outside JavaScript's safe range.
        const copy = this.db.prepare(`INSERT INTO temp.${guard} SELECT ${columns.map(column => this.quoteIdentifier(column)).join(', ')}
            FROM main.${this.quoteIdentifier(tableName)} WHERE ${this.identityWhereClause(columns)}`);
        try {
            for (const values of parameters) { copy.run(values); }
        } finally { copy.free(); }

        const matches = (source: string) => columns.map((column, index) =>
            `${source}.${this.quoteIdentifier(column)} IS protected.${keys[index]}`
        ).join(' AND ');
        const changed = columns.map(column => {
            const key = this.quoteIdentifier(column);
            return `(NEW.${key} COLLATE BINARY IS NOT OLD.${key} COLLATE BINARY OR typeof(NEW.${key}) <> typeof(OLD.${key}))`;
        }).join(' OR ');
        const abort = "SELECT RAISE(ABORT, 'A selected row identity was changed or replaced by a trigger. The entire selection was rolled back.');";
        // AFTER INSERT sees automatically assigned rowids, unlike BEFORE INSERT.
        // Keep original column affinity/collation on the left of each comparison.
        this.db.run(`CREATE TEMP TRIGGER ${insertTrigger} AFTER INSERT ON main.${this.quoteIdentifier(tableName)}
            WHEN EXISTS (SELECT 1 FROM temp.${guard} AS protected WHERE ${matches('NEW')}) BEGIN ${abort} END`);
        this.db.run(`CREATE TEMP TRIGGER ${updateTrigger} BEFORE UPDATE ON main.${this.quoteIdentifier(tableName)}
            WHEN (${changed}) AND EXISTS (SELECT 1 FROM temp.${guard} AS protected WHERE (${matches('OLD')}) OR (${matches('NEW')}))
            BEGIN ${abort} END`);
        return () => {
            this.db.run(`DROP TRIGGER temp.${insertTrigger}`);
            this.db.run(`DROP TRIGGER temp.${updateTrigger}`);
            this.db.run(`DROP TABLE temp.${guard}`);
        };
    }

    /**
     * Delete a complete selection in one transaction/write; return selected identities removed, excluding extra trigger deletions.
     * @param expectedRows What the user sees in the selected rows. Nothing is deleted if one of them holds something else by now.
     */
    async deleteRows(tableName: string, identities: RowIdentity[], expectedRows?: unknown[][]): Promise<number> {
        return this.editCurrentFile(async () => {
            if (!this.db) {
                throw new Error('Database not opened');
            }
            if (!Array.isArray(identities) || identities.length === 0) {
                throw new Error('Select at least one row to delete.');
            }
            const editability = this.getTableEditability(tableName);
            const definition = editability.definition;
            if (!definition) {
                throw new Error(editability.reason || 'This table has no safe row identity.');
            }
            if (editability.deleteError) {
                throw new Error(editability.deleteError);
            }
            const seen = new Set<string>();
            const parameters = identities.map(identity => {
                if (!identity || identity.kind !== definition.kind || !Array.isArray(identity.parts) ||
                    identity.parts.length !== definition.columns.length ||
                    identity.parts.some((part, index) => !part || part.column !== definition.columns[index] || part.value === undefined)) {
                    throw new Error('A selected row identity no longer matches the table schema. Refresh the table and try again.');
                }
                const values = identity.parts.map(part => this.deserializeIdentityValue(part.value));
                const key = JSON.stringify(values.map(value => this.serializeIdentityValue(value)));
                if (seen.has(key)) {
                    throw new Error('The selection contains a duplicate row identity. Refresh the table and try again.');
                }
                seen.add(key);
                return this.identityParameters(values);
            });
            const where = this.identityWhereClause(definition.columns);
            const query = `DELETE FROM ${this.quoteIdentifier(tableName)} WHERE ${where}`;
            const identityColumns = definition.columns.map(column => this.quoteIdentifier(column)).join(', ');
            const lookup = `SELECT ${identityColumns} FROM ${this.quoteIdentifier(tableName)} WHERE ${where}`;
            const snapshot = this.exportDatabaseState();
            let transactionOpen = false;
            let committed = false;
            let statement: any;
            let lookupStatement: any;
            try {
                this.db.run('BEGIN IMMEDIATE TRANSACTION');
                transactionOpen = true;
                lookupStatement = this.db.prepare(lookup);
                // The first try can have deleted them, although the program ended before it could say so.
                if (!parameters.some(values => { lookupStatement.bind(values); return lookupStatement.step(); })) {
                    throw new OutdatedRowError(`The selected row${identities.length === 1 ? ' no longer exists' : 's no longer exist'}. The table shows the current rows.`);
                }
                const storedIdentities = new Set<string>();
                // Validate the whole selection before triggers can remove or
                // create later targets. Canonical stored keys also detect
                // aliases caused by column affinity or case-insensitive keys.
                for (const [index, values] of parameters.entries()) {
                    lookupStatement.bind(values);
                    const shownRow = expectedRows?.[index];
                    const currentRow = shownRow && [...this.readShownRow(tableName, identities[index])?.values.values() ?? []];
                    if (!lookupStatement.step() || (shownRow && !(currentRow?.length === shownRow.length &&
                        currentRow.every((value, column) => isSame(value, shownRow[column]))))) {
                        throw new OutdatedRowError('A selected row was changed or deleted meanwhile. Nothing was deleted, and the table shows the current rows.');
                    }
                    const storedIdentity = JSON.stringify(this.readStatementRow(lookupStatement, true).map(value => this.serializeIdentityValue(value)));
                    if (lookupStatement.step()) {
                        throw new Error('A selected identity matches more than one row. The entire selection was rolled back.');
                    }
                    if (storedIdentities.has(storedIdentity)) {
                        throw new Error('The selection contains a duplicate row identity. The entire selection was rolled back.');
                    }
                    storedIdentities.add(storedIdentity);
                }
                const removeGuards = this.guardDeletionIdentities(tableName, definition.columns, parameters);
                statement = this.db.prepare(query);
                for (const values of parameters) {
                    statement.run(values);
                    const changes = Number(this.db.getRowsModified());
                    if (changes !== 0 && changes !== 1) {
                        throw new Error('A selected delete changed more than one row. The entire selection was rolled back.');
                    }
                }
                statement.free();
                statement = undefined;
                // A preceding trigger/cascade may already have removed a
                // selected target. Verify final absence instead of requiring a
                // direct delete, rejecting IGNORE and trigger reinsertion.
                for (const values of parameters) {
                    lookupStatement.bind(values);
                    if (lookupStatement.step()) {
                        throw new Error('A selected row was not deleted. The entire selection was rolled back; refresh the table and try again.');
                    }
                }
                lookupStatement.free();
                lookupStatement = undefined;
                removeGuards();
                this.db.run('COMMIT');
                transactionOpen = false;
                committed = true;
                await this.saveChangesToFile(this.exportDatabaseState());
            } catch (error) {
                statement?.free();
                lookupStatement?.free();
                let restoreSnapshot = committed;
                if (transactionOpen) {
                    try {
                        this.db.run('ROLLBACK');
                    } catch {
                        restoreSnapshot = true;
                    }
                }
                if (restoreSnapshot) {
                    try {
                        this.restoreDatabaseState(snapshot);
                    } catch (restoreError) {
                        throw new Error(`${error}. Failed to restore the previous database state: ${restoreError}`);
                    }
                }
                throw error;
            }
            identities.forEach(identity => this.history.push({ revision: ++revisions, row: nameRow(tableName, identity), values: new Map() }));
            return parameters.length;
        });
    }

    async deleteRow(tableName: string, rowIdentifier: any): Promise<void> {
        return this.editCurrentFile(() => this.deleteRowSerialized(tableName, rowIdentifier));
    }

    private async deleteRowSerialized(tableName: string, rowIdentifier: any): Promise<void> {
        if (!this.db) {
            throw new Error('Database not opened');
        }

        this.debugLog('DeleteRow', 'Starting row deletion:', {
            tableName,
            rowIdentifier
        });

        // Sanitize table name
        const sanitizedTableName = tableName.replace(/"/g, '""');
        let stmt: any = null;
        let countStmt: any = null;
        let transactionOpen = false;
        let committed = false;
        let persistenceComplete = false;
        let databaseStateBeforeDelete: Uint8Array | undefined;
        
        try {
            let deleteQuery: string;
            let parameters: any[];

            // Handle different types of row identifiers
            if (typeof rowIdentifier === 'object' && rowIdentifier !== null) {
                if (rowIdentifier.column && rowIdentifier.value !== undefined) {
                    // Simple column-value identifier (e.g., {column: "id", value: 1})
                    const sanitizedColumnName = rowIdentifier.column.replace(/"/g, '""');
                    deleteQuery = `DELETE FROM "${sanitizedTableName}" WHERE "${sanitizedColumnName}" = ?`;
                    parameters = [rowIdentifier.value];
                } else {
                    // Multiple column identifier (e.g., {name: "John", email: "john@example.com"})
                    const whereConditions: string[] = [];
                    parameters = [];
                    
                    for (const [columnName, value] of Object.entries(rowIdentifier)) {
                        const sanitizedColumnName = columnName.replace(/"/g, '""');
                        if (value === null) {
                            whereConditions.push(`"${sanitizedColumnName}" IS NULL`);
                        } else {
                            whereConditions.push(`"${sanitizedColumnName}" = ?`);
                            parameters.push(value);
                        }
                    }
                    
                    if (whereConditions.length === 0) {
                        throw new Error('No valid identifier columns provided');
                    }
                    
                    deleteQuery = `DELETE FROM "${sanitizedTableName}" WHERE ${whereConditions.join(' AND ')}`;
                }
            } else {
                throw new Error('Invalid row identifier format');
            }
            
            this.debugLog('DeleteRow', 'Executing query:', deleteQuery);
            this.debugLog('DeleteRow', 'Parameters:', parameters);

            databaseStateBeforeDelete = this.exportDatabaseState();
            this.db.run('BEGIN IMMEDIATE TRANSACTION');
            transactionOpen = true;
            stmt = this.db.prepare(deleteQuery);
            stmt.run(parameters);
            stmt.free();
            stmt = null;

            const changes = Number(this.db.getRowsModified());
            if (changes === 0) {
                throw new Error('No row was deleted. The record may have changed or already been deleted; refresh the table and try again.');
            }
            if (changes !== 1) {
                throw new Error(`Critical delete failure: expected one changed row but SQLite reported ${changes}. The deletion was rolled back.`);
            }
            
            this.debugLog('DeleteRow', 'Delete query executed successfully');
            
            // Verify the deletion by checking row count
            const countQuery = `SELECT COUNT(*) as count FROM "${sanitizedTableName}"`;
            countStmt = this.db.prepare(countQuery);
            const countResult = countStmt.step();
            const rowCount = countResult ? countStmt.get()[0] : 0;
            countStmt.free();
            countStmt = null;
            
            this.debugLog('DeleteRow', `Rows remaining in table: ${rowCount}`);
            
            this.db.run('COMMIT');
            transactionOpen = false;
            committed = true;

            const databaseStateAfterDelete = this.exportDatabaseState();
            await this.saveChangesToFile(databaseStateAfterDelete);
            persistenceComplete = true;
            
            this.debugLog('DeleteRow', 'Row deletion completed successfully');
            
        } catch (error) {
            stmt?.free();
            countStmt?.free();
            let restoreSnapshot = committed && !persistenceComplete;
            if (transactionOpen) {
                try {
                    this.db.run('ROLLBACK');
                } catch {
                    restoreSnapshot = true;
                } finally {
                    transactionOpen = false;
                }
            }
            if (restoreSnapshot && databaseStateBeforeDelete) {
                try {
                    this.restoreDatabaseState(databaseStateBeforeDelete);
                } catch (restoreError) {
                    throw new Error(`${error}. Failed to restore the previous database state: ${restoreError}`);
                }
            }
            this.debugError('DeleteRow', 'Failed to delete row:', error);
            throw error;
        }
    }

    /**
     * Save changes from the in-memory database back to the file
     */
    private async saveChangesToFile(databaseState?: Uint8Array): Promise<void> {
        if (!this.db) {
            throw new Error('Database not opened');
        }

        this.debugLog('SaveFile', 'Starting save operation');
        this.debugLog('SaveFile', `Current database path: ${this.currentDatabasePath}`);

        try {
            // Reuse the caller's committed export when available.
            const data = databaseState ?? this.exportDatabaseState();
            const buffer = Buffer.from(data);
            
            this.debugLog('SaveFile', `Exported ${buffer.length} bytes`);
            
            const targetPath = this.currentDatabasePath;
            if (!targetPath) {
                throw new Error('No database path available for saving');
            }

            // The connection can be closed at any time while this is running. The save then finishes
            // without it, so everything it needs from the open database is read before the first await.
            const connection = this.db;
            const knownState = this.lastFileState;
            const file: KnownFile = {
                // If SQLite has begun to write and has undone that, only the time of the file is new.
                isUnchanged: () => isUnchangedSince(knownState, targetPath) || (!!file.content && !!readFileStateOf(targetPath, file.content)),
                newSize: buffer.length
            };
            const save = this.currentEncryptionKey
                ? this.reEncryptDatabase(buffer, this.currentEncryptionKey, targetPath, file, this.lock)
                : this.writeDatabase(targetPath, null, file, this.lock, content => replacePages(content!, buffer), () => buffer);
            const savedState = await save.catch(error => {
                if (this.db === connection) {
                    this.contentBeforeSave = file.content;
                    this.recognizeOldContent(targetPath);
                }
                throw error;
            });
            if (this.db === connection) {
                this.lastFileState = savedState;
                this.contentBeforeSave = undefined;
            }

            this.debugLog('SaveFile', 'Changes saved to database file successfully');
            
        } catch (error) {
            this.debugError('SaveFile', 'Failed to save changes to file:', error);
            throw error instanceof FileChangedError ? error : new Error(`Failed to save changes: ${error}`);
        }
    }

    /**
     * Saves through SQLite, or overwrites the file if that does not work.
     * Returns the state of the file, unless another program has changed it again already.
     * @param pages The statements that change the locked database. They get its previous content, unless it is encrypted.
     * @param content The whole file for the other way
     */
    private async writeDatabase(databasePath: string, encryptionKey: string | null, file: KnownFile, lock: DatabaseLock | undefined, pages: (previousContent?: Buffer) => string[], content: () => Buffer): Promise<string | undefined> {
        // SQLite could not save there. But this lock still keeps out other programs that want to write.
        const isEnough = !!lock && this.lockSupport === 'against writers' && !lock.isInWalMode;
        if (lock && !isEnough) {
            try {
                const previousContent = encryptionKey ? undefined : fs.readFileSync(databasePath);
                // Not earlier: a lock can be lost, for example with the connection to a network drive. What another program writes until the
                // file has been read must not be taken for known.
                if (!file.isUnchanged()) {
                    throw new FileChangedError();
                }
                file.content = previousContent;
                const savedState = await lock.save(pages(previousContent), file.newSize);
                // After a switch to WAL mode, SQLite can't tell whether the file has changed since. Without this, it would be read again before the
                // next edit, and what the query editor has changed until then would be lost. An encrypted file never has the bytes of the new one.
                return savedState ?? (encryptionKey ? undefined : readFileStateOf(databasePath, content()));
            } catch (error) {
                if (!canOverwriteInstead(error)) {
                    throw error;
                }
                if (error instanceof ProgramEndedError && !file.isUnchanged()) {
                    throw new FileChangedError(true);
                }
                // Some folders are write-protected, and an old SQLite can't replace pages.
                this.debugWarn('SaveFile', 'Overwriting the file:', error);
            } finally {
                await lock.release();
            }
        }

        // In WAL mode there is a -shm file as long as a program has the database open.
        const isOpenInWalMode = () => fs.existsSync(getWalFilePaths(databasePath).shmPath);
        if (!lock && isOpenInWalMode()) {
            // SQLite could not lock the file as usual. On some network drives, it can only take a database in WAL mode for itself alone,
            // and a program that has it open on the other side does not see that. It would lose what it saves next.
            throw new FileChangedError(false, OPEN_ELSEWHERE);
        }
        const lockForOverwriting = isEnough ? lock : await this.lockFile(databasePath, encryptionKey, true);
        try {
            const newContent = content();
            const { ino } = fs.statSync(databasePath);
            await lockForOverwriting?.confirm();
            replaceFile(newContent, databasePath, previousContent => {
                // The comparison comes first. It can take a while, because it may have to read the whole file.
                if (!file.isUnchanged() || (!lockForOverwriting && (hasOpenTransaction(databasePath) || isOpenInWalMode()))) {
                    throw new FileChangedError();
                }
                file.content = previousContent;
            });
            const savedState = readFileStateOf(databasePath, newContent);
            throwIfReplaced(databasePath, ino, true);
            return savedState;
        } catch (error) {
            if (error instanceof DamagedFileError) {
                // The page shows errors only for some seconds. This stays until the user closes it.
                void vscode.window.showErrorMessage(plainText(`${path.basename(databasePath)} was not saved. ${error.message}`));
            }
            throw error;
        } finally {
            await lockForOverwriting?.release();
        }
    }

    /** Re-encrypt the database file after making changes. Returns the state of the file that it has written. */
    private async reEncryptDatabase(data: Buffer, encryptionKey: string, originalPath: string, file: KnownFile, lock?: DatabaseLock): Promise<string | undefined> {
        const settings: DatabaseSettings = {
            walMode: false,
            ...this.encryptedFileSettings,
            userVersion: this.readNumber('PRAGMA user_version'),
            applicationId: this.readNumber('PRAGMA application_id')
        };
        this.debugLog('ReEncrypt', 'Re-encrypting database with SQLCipher...');
        let savedState: string | undefined;
        try {
            await encryptDatabase(data, encryptionKey, settings, this.createCompletenessCheck(), async encryptedPath => {
                savedState = await this.writeDatabase(originalPath, encryptionKey, file, lock ?? await this.lockFile(originalPath, encryptionKey),
                    () => copyPages(encryptedPath), () => fs.readFileSync(encryptedPath));
            });
            this.debugLog('ReEncrypt', 'Database re-encrypted successfully');
            return savedState;
        } catch (error) {
            this.debugError('ReEncrypt', 'Re-encryption error:', error);
            throw error instanceof FileChangedError ? error : new Error(`Failed to re-encrypt database: ${error}`);
        }
    }

    /** A complete copy of the open database has as many objects, and as many rows in every table. */
    private createCompletenessCheck(): CompletenessCheck {
        // SQLite creates its own objects itself, and virtual tables have no rows of their own.
        const isUserObject = `name NOT LIKE 'sqlite\\_%' ESCAPE '\\'`;
        const tables = this.db.exec(`SELECT name FROM sqlite_master WHERE type = 'table' AND rootpage > 0 AND ${isUserObject}`);
        const queries = [
            `SELECT count(*) FROM sqlite_master WHERE ${isUserObject}`,
            ...(tables[0]?.values ?? []).map(([name]: [string]) => `SELECT count(*) FROM ${this.quoteIdentifier(name)} NOT INDEXED`)
        ];
        return { queries, results: queries.map(query => String(this.readNumber(query))) };
    }

    private readNumber(query: string): number {
        return Number(this.db.exec(query)[0].values[0][0]);
    }

    async getTableSchema(tableName: string): Promise<QueryResult> {
        if (!this.db) {
            throw new Error('Database not opened');
        }

        // Use executeQuery instead of direct prepared statements to ensure
        // compatibility with SQLCipher encrypted databases
        const query = `PRAGMA table_info(${this.quoteIdentifier(tableName)})`;
        try {
            return await this.executeQuery(query);
        } catch (error) {
            const fallback = this.getFts5SchemaFallback(tableName, error);
            if (fallback) {
                return fallback;
            }
            throw error;
        }
    }

    async getForeignKeys(tableName: string): Promise<ForeignKeyInfo[]> {
        if (!this.db) {
            throw new Error('Database not opened');
        }

        let stmt;
        try {
            stmt = this.db.prepare(`PRAGMA foreign_key_list(${this.quoteIdentifier(tableName)})`);
            const foreignKeys: ForeignKeyInfo[] = [];
            while (stmt.step()) {
                const row = stmt.getAsObject();
                foreignKeys.push({
                    column: row.from as string,
                    referencedTable: row.table as string,
                    referencedColumn: row.to as string
                });
            }
            return foreignKeys;
        } catch (error) {
            if (this.getFts5SchemaFallback(tableName, error)) {
                return [];
            }
            throw error;
        } finally {
            stmt?.free();
        }
    }

    /**
     * Return all rowids that have been inserted/updated/deleted since `sinceIso`.
     * (we only emit INSERT for now; UPDATE/DELETE detection requires WAL or
     * triggers or a real diffing engine)
     */
    public async getTableChangesSince(tableName: string, sinceIso: string): Promise<Change[]> {
        // simple implementation: just re-emit every current row as "INSERT"
        const all = await this.executeQuery(`SELECT rowid FROM "${tableName}"`);
        return all.values.map(r => ({ rowid: r[0], changeType: 'INSERT' as const }));
    }

    /**
     * Given a rowid, find its zero-based position in the current table scan
     */
    public async getRowIndex(tableName: string, rowid: any): Promise<number> {
        const r = await this.executeQuery(
            `SELECT COUNT(*) FROM "${tableName}" WHERE rowid <= ${rowid}`
        );
        // subtract one because COUNT<= gives a 1-based rank
        return (r.values[0][0] as number) - 1;
    }

    /**
     * Fetch the full row data for a set of rowids, keeping the same order.
     */
    public async getRowsByRowid(tableName: string, rowids: any[]): Promise<any[][]> {
        if (!rowids.length) { return []; }
        const cases = rowids.map((id, i) => `WHEN rowid=${id} THEN ${i}`).join(' ');
        const sql = `
            SELECT * 
              FROM "${tableName}"
             WHERE rowid IN (${rowids.join(',')})
          ORDER BY CASE ${cases} END
        `;
        const r = await this.executeQuery(sql);
        return r.values;
    }

    closeDatabase(): void {
        this.closings++;
        if (this.db) {
            this.db.close();
            this.db = null;
        }
        
        // Clear stored paths and keys
        this.currentDatabasePath = null;
        this.currentEncryptionKey = null;
    }
}
