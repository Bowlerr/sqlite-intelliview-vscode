import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ChildProcess, spawn } from 'child_process';
import { randomInt } from 'crypto';

export const TIMEOUT_MS = 30000;
const FOLDER_PREFIX = 'sqlite-intelliview-';

/** What a database file has besides its tables. sqlcipher_export does not copy it. */
export interface DatabaseSettings {
    userVersion: number;
    applicationId: number;
    walMode: boolean;
    /** Belongs to the key. Programs that have the database open can't read it any more once this has changed. */
    salt?: string;
}

export interface DecryptedDatabase {
    data: Buffer;
    settings: DatabaseSettings;
}

/** Queries that tell a complete copy of a database from an incomplete one, and what they have to return. */
export interface CompletenessCheck {
    queries: string[];
    results: string[];
}

// Work that is still going on. It has to end before VS Code does, or an edit is lost and files stay in the temp folder.
const runningWork = new Set<Promise<unknown>>();
const runningPrograms = new Set<ChildProcess>();
const privateFolders = new Set<string>();
let isShuttingDown = false;

/** Reads an encrypted database. The decrypted copy that sqlcipher has to write is deleted before this returns. */
export async function decryptDatabase(databasePath: string, encryptionKey: string): Promise<DecryptedDatabase> {
    return inPrivateFolder(async folder => {
        const plainPath = path.join(folder, 'decrypted.db');
        fs.writeFileSync(plainPath, '', { mode: 0o600 });
        const output = await runSqlCipher(databasePath, [
            `PRAGMA key = ${quoteText(encryptionKey)};`,
            // Another program may be writing at this moment.
            `PRAGMA busy_timeout = 5000;`,
            `ATTACH DATABASE ${quoteText(plainPath)} AS plaintext KEY '';`,
            `SELECT sqlcipher_export('plaintext');`,
            `DETACH DATABASE plaintext;`,
            `SELECT 'settings:';`,
            `PRAGMA user_version;`,
            `PRAGMA application_id;`,
            `PRAGMA journal_mode;`,
            `PRAGMA cipher_salt;`
        ]);
        return { data: fs.readFileSync(plainPath), settings: parseSettings(output) };
    });
}

/**
 * Encrypts the content of a database, and passes on the path of the encrypted file once it is known to be complete.
 * That file and the plain one are deleted before this returns.
 */
export async function encryptDatabase(
    data: Uint8Array,
    encryptionKey: string,
    settings: DatabaseSettings,
    check: CompletenessCheck,
    useFile: (encryptedPath: string) => void | Promise<void>
): Promise<void> {
    await inPrivateFolder(async folder => {
        const plainPath = path.join(folder, 'decrypted.db');
        const encryptedPath = path.join(folder, 'encrypted.db');
        // A large file can take seconds. Waiting for it would hold up finishSqlCipherWork.
        await fs.promises.writeFile(plainPath, data, { mode: 0o600 });
        await runSqlCipher(plainPath, [
            `ATTACH DATABASE ${quoteText(encryptedPath)} AS encrypted KEY ${quoteText(encryptionKey)};`,
            ...(settings.salt ? [`PRAGMA encrypted.cipher_salt = "x'${settings.salt}'";`] : []),
            `SELECT sqlcipher_export('encrypted');`,
            // Tables can be on other pages now. A program that has the database open looks for them again only
            // if this number has changed. Otherwise it would write to the old pages and damage the file.
            `PRAGMA encrypted.schema_version = ${randomInt(1, 2 ** 31)};`,
            `PRAGMA encrypted.user_version = ${settings.userVersion};`,
            `PRAGMA encrypted.application_id = ${settings.applicationId};`,
            ...(settings.walMode ? [`PRAGMA encrypted.journal_mode = WAL;`] : []),
            `DETACH DATABASE encrypted;`
        ], [
            // Without this, new versions ignore the statement that sets schema_version. Old versions don't know
            // this command, but go on if it comes as an argument.
            '-cmd', '.dbconfig defensive off'
        ]);
        fs.rmSync(plainPath);

        try {
            await checkCompleteness(encryptedPath, encryptionKey, check);
        } catch (error) {
            throw new Error(`The database file was left as it was, because the new one failed a check. ${error instanceof Error ? error.message : error}`);
        }
        await useFile(encryptedPath);
    });
}

/**
 * Opens the new file with the key and looks what is in it. sqlcipher reports success even if it has
 * copied nothing, for example because its source had disappeared.
 */
async function checkCompleteness(encryptedPath: string, encryptionKey: string, check: CompletenessCheck): Promise<void> {
    const output = await runSqlCipher(encryptedPath, [
        `PRAGMA key = ${quoteText(encryptionKey)};`,
        ...check.queries.map((query, index) => `SELECT 'check ${index}:' || (${query});`)
    ]);
    const results = [...output.matchAll(/check \d+:(.*)/g)].map(match => match[1].trim());
    if (results.length !== check.results.length || results.some((result, index) => result !== check.results[index])) {
        throw new Error('Tables or rows are missing in it.');
    }
}

/** Call this when the extension starts. It deletes the files of an earlier VS Code that was killed or has crashed. */
export function startSqlCipherWork(): void {
    isShuttingDown = false;
    try {
        for (const name of fs.readdirSync(os.tmpdir())) {
            const processId = name.startsWith(FOLDER_PREFIX) ? parseInt(name.slice(FOLDER_PREFIX.length), 10) : NaN;
            if (processId > 0 && !isRunning(processId)) {
                removeFolder(path.join(os.tmpdir(), name));
            }
        }
    } catch (error) {
        console.warn('Failed to look for old temporary files:', error);
    }
}

/**
 * Lets running work end, and refuses any more. Call this when VS Code is closing: it lets an extension
 * finish for about five seconds. What takes longer is stopped.
 */
export async function finishSqlCipherWork(maxMs: number = 4000): Promise<void> {
    const end = Date.now() + maxMs;
    while (runningWork.size > 0 && Date.now() < end) {
        let timer: NodeJS.Timeout | undefined;
        const isFinished = await Promise.race([
            Promise.allSettled(runningWork).then(() => true),
            new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), end - Date.now()); })
        ]);
        clearTimeout(timer);
        // The timer can come a moment early, so the clock alone does not tell that the time is up.
        if (!isFinished || Date.now() >= end) {
            break;
        }
        // An edit that was waiting for this work starts its own now.
        await new Promise(resolve => setImmediate(resolve));
    }
    isShuttingDown = true;
    runningPrograms.forEach(program => program.kill());
    // There may be no time left to wait until the programs have ended.
    privateFolders.forEach(removeFolder);
}

/** Lets VS Code wait for this work when it is closing. */
export async function finishBeforeClosing<T>(work: Promise<T>): Promise<T> {
    runningWork.add(work);
    try {
        return await work;
    } finally {
        runningWork.delete(work);
    }
}

/** Provides a folder that only the user can open, and deletes it with everything in it afterwards. */
export async function inPrivateFolder<T>(work: (folder: string) => Promise<T>): Promise<T> {
    throwIfShuttingDown();
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), `${FOLDER_PREFIX}${process.pid}-`));
    privateFolders.add(folder);
    return finishBeforeClosing(work(folder).finally(() => {
        removeFolder(folder);
        privateFolders.delete(folder);
    }));
}

function removeFolder(folder: string): void {
    try {
        fs.rmSync(folder, { recursive: true, force: true, maxRetries: 3 });
    } catch (error) {
        console.warn('Failed to clean up temporary files:', error);
    }
}

function isRunning(processId: number): boolean {
    try {
        // This only asks for the process and does nothing to it.
        process.kill(processId, 0);
        return true;
    } catch (error) {
        return (error as NodeJS.ErrnoException).code !== 'ESRCH';
    }
}

function throwIfShuttingDown(): void {
    if (isShuttingDown) {
        throw new Error('VS Code is closing.');
    }
}

function runSqlCipher(databasePath: string, statements: string[], options?: string[]): Promise<string> {
    return runSql('sqlcipher', databasePath, statements, options);
}

/** A program has ended without an error message, so nobody knows how much of its work it has done. */
export class ProgramEndedError extends Error {}

/** Runs SQL in the sqlcipher or sqlite3 program and returns what it prints. The program has ended when this returns or throws. */
export async function runSql(program: string, databasePath: string, statements: string[], options?: string[]): Promise<string> {
    const sql = startSql(program, databasePath, options);
    const output = await sql.run(statements);
    await sql.end();
    return output;
}

/** A running sqlcipher or sqlite3 program that has a database open. */
export interface SqlProgram {
    /**
     * Returns what the statements print. If one of them fails, the program has ended when this throws, so nothing uses its files any more.
     * @param maxMs How long the program may take for them before it is stopped
     */
    run(statements: string[], maxMs?: number): Promise<string>;
    /** Returns when the program has ended. */
    end(): Promise<void>;
}

/** @param program sqlcipher, or the path of sqlite3 */
export function startSql(program: string, databasePath: string, options: string[] = []): SqlProgram {
    throwIfShuttingDown();
    const name = program === 'sqlcipher' ? 'SQLCipher' : 'sqlite3';
    // The user's own ~/.sqliterc is not meant for this. It could turn on WAL mode, for example. But SQLCipher may need
    // it: some databases of old versions only open with a setting from there.
    const settings = program === 'sqlcipher' ? [] : ['-init', os.devNull];
    const running = spawn(program, [...settings, ...options, databasePath], {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true
    });
    let stdout = '';
    let stderr = '';
    let failure: Error | undefined;
    let onOutput: () => void = () => undefined;

    runningPrograms.add(running);
    let timeout: NodeJS.Timeout | undefined;
    /** Only the time in which the program is at work counts. In between, it can have to wait while the extension reads or writes a large file. */
    const limitTime = (maxMs: number | undefined) => {
        clearTimeout(timeout);
        if (maxMs !== undefined && runningPrograms.has(running)) {
            timeout = setTimeout(() => {
                failure = new ProgramEndedError(`${name} command timed out after ${Math.round(maxMs / 1000)} seconds`);
                running.kill();
            }, maxMs);
        }
    };

    const ended = new Promise<void>((resolve, reject) => {
        const end = () => {
            clearTimeout(timeout);
            runningPrograms.delete(running);
        };
        running.on('error', (error: NodeJS.ErrnoException) => {
            failure ??= error.code === 'ENOENT' && program === 'sqlcipher'
                ? new Error('SQLCipher not found. Please install SQLCipher to decrypt encrypted databases.')
                : new Error(`Failed to run ${program}: ${error.message}`);
            if (running.pid === undefined) {
                end();
                reject(failure);
            }
        });
        running.on('close', (code, signal) => {
            end();
            if (!failure && code === 0) {
                resolve();
            } else {
                const reason = `${name} exited with code ${code ?? signal}: ${stderr || stdout}`;
                reject(failure ?? (signal || !stderr ? new ProgramEndedError(reason) : new Error(reason)));
            }
        });
    });
    // Whoever is waiting for the program gets the error.
    ended.catch(() => undefined);

    running.stdout.setEncoding('utf8').on('data', data => {
        stdout += data;
        onOutput();
    });
    running.stderr.setEncoding('utf8').on('data', data => {
        stderr += data;
    });
    // If the program ends before it has read everything, 'close' has the reason.
    running.stdin.on('error', () => undefined);
    // The statements go through stdin, because arguments are visible in the list of processes, and one of them has the
    // key. A string for all of them could get too long: they can contain every page of a large database.
    const send = (statements: string[]) => statements.forEach(statement => running.stdin.write(`${statement}\n`));
    // These settings undo what the user's own ~/.sqliterc may have changed about the output.
    send(['.bail on', '.echo off', '.headers off', '.mode list', '.output stdout']);

    return {
        run: (statements, maxMs = TIMEOUT_MS) => new Promise((resolve, reject) => {
            limitTime(maxMs);
            stdout = '';
            onOutput = () => {
                const end = stdout.search(/^end of output$/m);
                if (end >= 0) {
                    onOutput = () => undefined;
                    limitTime(undefined);
                    resolve(stdout.slice(0, end));
                }
            };
            ended.then(() => reject(new ProgramEndedError(`${name} has ended.`)), reject);
            send([...statements, `SELECT 'end of output';`]);
        }),
        end() {
            limitTime(TIMEOUT_MS);
            running.stdin.end('.quit\n');
            return ended;
        }
    };
}

function parseSettings(output: string): DatabaseSettings {
    const lines = output.slice(output.lastIndexOf('settings:')).split(/\r?\n/);
    const numbers = lines.filter(line => /^-?\d+$/.test(line)).map(Number);
    return {
        userVersion: numbers[0] ?? 0,
        applicationId: numbers[1] ?? 0,
        walMode: lines.includes('wal'),
        salt: lines.find(line => /^[0-9a-f]{32}$/i.test(line))
    };
}

export function quoteText(text: string): string {
    return `'${text.replace(/'/g, "''")}'`;
}
