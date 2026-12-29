import * as fs from 'fs';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { readDatabaseFileState } from './databaseFileState';
import { quoteText, runSql, startSql } from './sqlcipher';
import { followLink } from './walUtils';

/** Another program has changed the file or is about to, so what is in memory must not be written to it. */
export class FileChangedError extends Error {
    /** @param mayBeSaved Whether the file can have what was to be written all the same */
    constructor(readonly mayBeSaved = false) {
        super('Another program is using this file at the moment. Try again, or close that program first.');
    }
}

/** Another program can put a new file in the place of a database at any time, even of a locked one. What is written to the old file then is lost. */
export function throwIfReplaced(databasePath: string, ino: number, mayBeSaved = false): void {
    if (fs.statSync(databasePath, { throwIfNoEntry: false })?.ino !== ino) {
        throw new FileChangedError(mayBeSaved);
    }
}

/**
 * SQLite also opens a file that it can only read. In WAL mode it then calls the reason an error of the disk, and leaves files beside
 * the database that nobody else may write to. The program that owns the database could not go on.
 */
export function throwIfWriteProtected(databasePath: string): void {
    try {
        fs.accessSync(databasePath, fs.constants.W_OK);
    } catch (error) {
        if (['EACCES', 'EPERM', 'EROFS'].includes((error as NodeJS.ErrnoException).code ?? '')) {
            throw new Error(`${path.basename(databasePath)} can't be changed. It is write-protected, or belongs to another user.`);
        }
    }
}

/** Turns the error of a program that could not use a locked database into one that is worth another try. */
export function asFileChangedError(error: unknown): unknown {
    return /database is locked/.test(String(error)) ? new FileChangedError() : error;
}

/** Whether to overwrite a file after SQLite could not change it: not while another program uses it, and not on a full or broken disk. */
export function canOverwriteInstead(error: unknown): boolean {
    return !(error instanceof FileChangedError) && !/disk is full|disk I\/O error/.test(String(error));
}

/**
 * Whether to go on without a lock. Only a few errors mean that SQLite can't lock this file at all: it can't write
 * in the folder, or is too old for the database. After any other one, a program could be using the file.
 */
export function canDoWithoutLock(error: unknown): boolean {
    return /unable to open database|readonly database|malformed database schema/.test(String(error));
}

/** Whether an error can come from a drive that can't lock files, as some network drives. SQLite says the same if a database is really in use. */
export function canMeanNoLocks(error: unknown): boolean {
    return error instanceof FileChangedError || /disk I\/O error/.test(String(error));
}

/** Whether files on the drive of a database can be locked. */
export async function canLockFilesBeside(program: string, databasePath: string): Promise<boolean> {
    const probe = `${followLink(databasePath)}-lock-${randomUUID()}`;
    try {
        // Without a journal in a file, this only locks and writes nothing. A full or broken disk must not look like missing locks.
        await runSql(program, probe, ['PRAGMA journal_mode = MEMORY;', 'BEGIN IMMEDIATE;']);
        return true;
    } catch (error) {
        return !canMeanNoLocks(asFileChangedError(error));
    } finally {
        fs.rmSync(probe, { force: true });
    }
}

/** A database that no other program can change until it is saved or released. */
export interface DatabaseLock {
    /**
     * Runs the statements that replacePages or copyPages has returned. If this fails, nothing has changed, unless the
     * program ended before it could say that the database is saved, or another program has replaced the file meanwhile.
     * Returns the state of the file, unless another program can have changed it again already.
     */
    save(pages: string[]): Promise<string | undefined>;
    /** Undoes what has not been saved. This can be called more than once. */
    release(): Promise<void>;
}

/**
 * Locks a database as every program that uses SQLite does. sql.js can't, because it only knows a copy in memory.
 * @param program sqlite3, or sqlcipher together with the key of an encrypted database
 * @param forOverwriting Whether the file will be written without SQLite. Then nobody may read it meanwhile, and in WAL
 * mode nobody else may even have it open: other programs would go on with the size that the file had before.
 */
export async function lockDatabase(program: string, databasePath: string, key: string | null, forOverwriting = false): Promise<DatabaseLock> {
    const ino = fs.statSync(databasePath, { throwIfNoEntry: false })?.ino;
    if (ino === undefined) {
        // The program would create it.
        throw new Error(`Database file not found: ${databasePath}`);
    }
    const sql = startSql(program, databasePath);
    const run = (statements: string[]) => sql.run(statements).catch(error => {
        throw asFileChangedError(error);
    });
    // This extension only reads and writes the main file. A program that uses a -wal file prefers what it has
    // read from there until that file is emptied: so before a change, and after it for what was read in between.
    const emptyWal = 'PRAGMA main.wal_checkpoint(TRUNCATE);';
    /** Returns a number that changes when another program changes the database. */
    const lock = async (preparation: string[] = []) => {
        const output = await run([...preparation, emptyWal, forOverwriting ? 'BEGIN EXCLUSIVE;' : 'BEGIN IMMEDIATE;', 'PRAGMA main.data_version;']);
        // With the user's own ~/.sqliterc, there can be other lines too, such as the time that a statement took.
        return output.match(/^\d+$/gm)?.pop();
    };
    const version = await lock([
        ...(key ? [`PRAGMA key = ${quoteText(key)};`] : []),
        '.timeout 200',
        ...(forOverwriting ? ['PRAGMA locking_mode = EXCLUSIVE;'] : [])
    ]);
    let released: Promise<void> | undefined;

    return {
        async save(pages) {
            throwIfReplaced(databasePath, ino);
            await run([...pages, 'COMMIT;']);
            // The locked file is saved, whatever happens now. Without a lock, the state could belong to the next change.
            const state = await lock().then(
                newVersion => newVersion && newVersion === version ? readDatabaseFileState(databasePath) : undefined,
                () => undefined
            );
            throwIfReplaced(databasePath, ino, true);
            return state;
        },
        release() {
            return released ??= run(['ROLLBACK;', emptyWal]).then(() => sql.end()).catch(() => undefined);
        }
    };
}

// Where the first page of a database says these things
const JOURNAL_MODE = 18;
const FREE_PAGES = 36;
const SCHEMA_VERSION = 40;
const WAL = 2;

/**
 * The statements that turn one content of a database into another. The query editor can have changed anything in it, and SQLite does not
 * notice that: until the pages are saved, it goes on with what it has read from the old ones.
 */
export function replacePages(current: Buffer, next: Buffer): string[] {
    if (current[JOURNAL_MODE] === WAL && next[JOURNAL_MODE] !== WAL) {
        // Programs that have the database open would go on writing to the -wal file, and whoever opens it later would not look there.
        // So SQLite only does this while nobody else has it open. Overwriting the file needs the same.
        throw new Error('Another program could still use the -wal file');
    }
    const pageSize = next.readUInt16BE(16) === 1 ? 65536 : next.readUInt16BE(16);
    // A file can be longer than the database in it. UPDATE does not find the pages behind that, and says nothing about it.
    const currentPages = Math.min(current.readUInt32BE(28), current.length / pageSize);
    const statements = ['.dbconfig defensive off'];
    if (next.readUInt32BE(FREE_PAGES) > 0) {
        // With full auto_vacuum, SQLite would remove them when it saves. It would count from the old end of the file, and cut off too much.
        statements.push('PRAGMA main.auto_vacuum = INCREMENTAL;');
    }
    for (let start = 0; start < next.length; start += pageSize) {
        const number = start / pageSize + 1;
        let page = next.subarray(start, start + pageSize);
        if (number === 1) {
            page = Buffer.from(page);
            page.writeInt32BE(current.readInt32BE(SCHEMA_VERSION), SCHEMA_VERSION);
        }
        if (number > currentPages) {
            // Before version 3.47, SQLite can't do this.
            statements.push(`INSERT INTO sqlite_dbpage(pgno, data) VALUES (${number}, x'${page.toString('hex')}');`);
        } else if (!page.equals(current.subarray(start, start + pageSize))) {
            statements.push(`UPDATE sqlite_dbpage SET data = x'${page.toString('hex')}' WHERE pgno = ${number};`);
        }
    }
    if (next.length < current.length) {
        // This removes the page and all that follow. It needs version 3.47 too.
        statements.push(`INSERT INTO sqlite_dbpage(pgno, data) VALUES (${next.length / pageSize + 1}, NULL);`);
    }
    if (next.readInt32BE(SCHEMA_VERSION) !== current.readInt32BE(SCHEMA_VERSION)) {
        // Not earlier: SQLite then reads the list of tables again before the next statement, which can fail while some pages are still old.
        statements.push(`PRAGMA main.schema_version = ${next.readInt32BE(SCHEMA_VERSION)};`);
    }
    return statements;
}

/** The statements that give an encrypted database the content of another one with the same key and salt. */
export function copyPages(newPath: string): string[] {
    const room = `main.new_pages_${randomUUID().replace(/-/g, '')}`;
    const count = (name: string) => `(SELECT page_count FROM pragma_page_count('${name}'))`;
    const newPage = (value: string) => `(SELECT ${value} FROM sqlite_dbpage('new') AS new_page WHERE new_page.pgno = sqlite_dbpage.pgno)`;
    // SQLCipher 4 keeps 80 (0x50) bytes at the end of each page for itself, and fills them with other values each time.
    const content = `substr(data, 1, length(data) - (SELECT iif(hex(substr(data, 21, 1)) = '50', 80, 0) FROM sqlite_dbpage('new') WHERE pgno = 1))`;
    return [
        '.dbconfig defensive off',
        // Without a key, SQLCipher takes the one of the main database, and does not have to calculate it from the password again.
        `ATTACH DATABASE ${quoteText(newPath)} AS new;`,
        // SQLite takes a missing file for an empty database, and would replace all tables by nothing.
        'CREATE TEMP TABLE new_database(pages NOT NULL CHECK (pages > 0));',
        `INSERT INTO temp.new_database VALUES (${count('new')});`,
        // The SQLite in SQLCipher can only change pages, not add any. So a table makes room for
        // them, which is gone as soon as they are there. A page or more can be left over at the end of the file.
        `CREATE TABLE ${room} AS SELECT zeroblob((SELECT page_size FROM pragma_page_size) * max(0, ${count('new')} - ${count('main')} + (SELECT freelist_count FROM pragma_freelist_count)));`,
        `UPDATE sqlite_dbpage SET data = ${newPage('data')} WHERE schema = 'main' AND pgno <= ${count('new')} AND ${content} <> ${newPage(content)};`
    ];
}
