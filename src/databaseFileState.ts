import { createHash } from 'crypto';
import * as fs from 'fs';
import { followLink, getWalFilePaths } from './walUtils';

/**
 * Describes what a database holds on disk: its main file, and the changes that wait in its -wal file.
 * Two results are the same as long as nobody has written to the database in between.
 * @param isOnlyForDisplay Whether the times of a file may tell that nobody has touched it. Before something is written, its content has to.
 */
export function readDatabaseFileState(databasePath: string, isOnlyForDisplay = false): string | undefined {
    const main = describeFile(databasePath, isOnlyForDisplay);
    const wal = describeWal(databasePath);
    return main === undefined || wal === undefined ? main : `${main} ${wal}`;
}

/** Whether a database holds something else than when its state was read, so that what is on screen is out of date. */
export function hasChangedSince(fileState: string | undefined, databasePath: string): boolean {
    const current = readDatabaseFileState(databasePath, true);
    return current !== fileState && (current === undefined || current !== describeMainFile(fileState));
}

/** Whether the main file of a database is as it was when its state was read, and tells on its own what the database holds. */
export function isUnchangedSince(fileState: string | undefined, databasePath: string): boolean {
    const current = readDatabaseFileState(databasePath);
    return current !== undefined && current === describeMainFile(fileState) && !isPartlyChanged(databasePath);
}

/**
 * The part of a state that belongs to the main file. Once the -wal file is empty, only this part is left: if it is
 * the same as before, the main file had everything already that was in the -wal file then.
 */
function describeMainFile(fileState: string | undefined): string | undefined {
    return fileState?.split(' ')[0];
}

/** Whether the main file does not tell on its own what a database holds. */
export function hasPendingChanges(databasePath: string): boolean {
    return isPartlyChanged(databasePath) || describeWal(databasePath) !== undefined;
}

/** The state of a database file that should have this content, or undefined if another program has changed it, is about to, or has something in the -wal file. */
export function readFileStateOf(databasePath: string, expected: Buffer): string | undefined {
    const fileState = readDatabaseFileState(databasePath);
    try {
        const content = fs.readFileSync(databasePath);
        // SQLite counts every change there, and notes its own version.
        expected.copy(content, 24, 24, 28);
        expected.copy(content, 92, 92, 100);
        return content.equals(expected) && fileState === describeMainFile(fileState) && !isPartlyChanged(databasePath) ? fileState : undefined;
    } catch {
        return undefined;
    }
}

/** Whether the main file can hold a part of a transaction. SQLite undoes that if the program was stopped in the middle of it. */
export function isPartlyChanged(databasePath: string): boolean {
    // SQLite sets the first byte before it touches the main file. Until then it ignores a -journal file that was left behind.
    return readJournalHeader(databasePath)[0] !== 0;
}

/** Whether a program is in a transaction, or was stopped in one, even if it has not touched the main file yet. */
export function hasOpenTransaction(databasePath: string): boolean {
    return readJournalHeader(databasePath).some(byte => byte !== 0);
}

/** As the last step of a transaction, SQLite deletes the -journal file, empties it, or clears its beginning. */
function readJournalHeader(databasePath: string): Buffer {
    const header = Buffer.alloc(28);
    let file: number | undefined;
    try {
        file = fs.openSync(`${followLink(databasePath)}-journal`, 'r');
        fs.readSync(file, header, 0, header.length, 0);
    } catch {
        // There is no such file.
    } finally {
        if (file !== undefined) {
            fs.closeSync(file);
        }
    }
    return header;
}

/** Merely reading a database in WAL mode creates an empty -wal file and deletes it again. The -shm file is only an index of it. */
function describeWal(databasePath: string): string | undefined {
    const wal = describeFile(getWalFilePaths(databasePath).walPath);
    return wal?.startsWith('0:') ? undefined : wal;
}

/**
 * What was in files that nobody had touched for a while when they were read, by path. A database can be very large, its files change
 * often, and VS Code stands still while one is read.
 */
const knownContents = new Map<string, { version: string; hash: string }>();

function describeFile(filePath: string, trustsTimes = false): string | undefined {
    let file: number | undefined;
    try {
        const now = BigInt(Date.now()) * 1_000_000n;
        file = fs.openSync(filePath, 'r');
        const before = fs.fstatSync(file, { bigint: true });
        // Some disks keep times in steps of up to two seconds. SQLite counts the changes of an ordinary
        // database in its header, but not in WAL mode, and the header of an encrypted database can't be read.
        const header = Buffer.alloc(100);
        fs.readSync(file, header, 0, header.length, 0);
        const countsChanges = header.toString('latin1', 0, 15) === 'SQLite format 3' && header[18] === 1;
        if (countsChanges) {
            return `${before.size}:${before.mtimeNs}:${header.toString('base64')}`;
        }
        const version = getVersion(before);
        const known = trustsTimes ? knownContents.get(filePath) : undefined;
        const hash = known?.version === version ? known.hash : hashContent(file);
        knownContents.delete(filePath);
        // That can take a while. If another program has changed a part meanwhile that was read already, only the times tell.
        const after = fs.fstatSync(file, { bigint: true });
        const { size, mtimeNs, ctimeNs } = after;
        // Another change within the same step of the clock would leave the times as they are.
        const step = [mtimeNs, ctimeNs].some(time => time % 1_000_000_000n !== 0n) ? 100_000_000n : 3_000_000_000n;
        if (getVersion(after) === version && now - mtimeNs > step && now - ctimeNs > step) {
            knownContents.set(filePath, { version, hash });
        }
        return `${size}:${mtimeNs}:${hash}`;
    } catch {
        return undefined;
    } finally {
        if (file !== undefined) {
            fs.closeSync(file);
        }
    }
}

function getVersion({ ino, size, mtimeNs, ctimeNs }: fs.BigIntStats): string {
    return `${ino}:${size}:${mtimeNs}:${ctimeNs}`;
}

function hashContent(file: number): string {
    const hash = createHash('sha256');
    const part = Buffer.alloc(1024 * 1024);
    let position = 0;
    let length: number;
    do {
        length = fs.readSync(file, part, 0, part.length, position);
        hash.update(part.subarray(0, length));
        position += length;
    } while (length > 0);
    return hash.digest('base64');
}
