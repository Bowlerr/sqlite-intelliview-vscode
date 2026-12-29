import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { hasOpenTransaction } from './databaseFileState';

/** The file may be damaged. The message says where a copy of its previous content is. */
export class DamagedFileError extends Error { }

/**
 * Gives a file new content. The file is overwritten and not exchanged for the new
 * one: programs that have it open would go on using the old file, and it would lose its permissions,
 * attributes and links.
 * If writing fails, for example because the disk is full, the file gets its previous content back. If that
 * fails too, for example because the drive was unplugged, a copy of that content is kept in the temp folder
 * (see DamagedFileError).
 * Only a crash at that very moment can leave the file incomplete without one.
 * @param check Called with the previous content right before the file is overwritten. Nothing happens to the file if it throws.
 */
export function replaceFile(content: Buffer, target: string, check?: (previousContent: Buffer) => void): void {
    if (content.length === 0) {
        // Every database that can be edited has content. Another program must have emptied the new file.
        throw new Error('The new content is empty');
    }
    let file: number | undefined = fs.openSync(target, 'r+');
    const close = () => {
        const closing = file as number;
        file = undefined;
        fs.closeSync(closing);
    };
    try {
        const { ino } = fs.fstatSync(file);
        const previousContent = fs.readFileSync(file);
        const missingFlush = findMissingFlush(file);
        check?.(previousContent);
        try {
            overwrite(file, content);
            flush(file, missingFlush);
            // Not earlier: a disk can turn out to be full while flushing. It may then have no space either
            // to put back an end that was cut off. If another program has written to the file meanwhile, the
            // end can hold new pages. SQLite ignores what is left of the old ones.
            if (content.length < previousContent.length && isAsWritten(file, target, content, previousContent.length)) {
                fs.ftruncateSync(file, content.length);
            }
            // Some network drives only tell now that a part of the content did not arrive.
            close();
        } catch (error) {
            if (hasNumber(error, 'ESTALE') && isReplaced(target, ino)) {
                // On a network drive, another program has put a new file in the place of this one. The caller looks for that anyway.
                return;
            }
            try {
                file ??= fs.openSync(target, 'r+');
                if (!isMixture(file, target, content, previousContent)) {
                    throw new Error('Another program has changed the file meanwhile');
                }
                restore(file, previousContent, missingFlush, isFull(error));
                close();
            } catch (restoreError) {
                throw keepCopy(previousContent, target, `${error}. Failed to restore the previous content of ${target}: ${restoreError}`);
            }
            throw error;
        }
    } finally {
        if (file !== undefined) {
            try {
                close();
            } catch {
                // Nothing was written, or an error already tells what has happened.
            }
        }
    }
}

function isReplaced(target: string, ino: number): boolean {
    try {
        return fs.statSync(target).ino !== ino;
    } catch (error) {
        return (error as NodeJS.ErrnoException).code === 'ENOENT';
    }
}

function restore(file: number, previousContent: Buffer, missingFlush: string | undefined, isDiskFull: boolean): void {
    overwrite(file, previousContent);
    fs.ftruncateSync(file, previousContent.length);
    try {
        flush(file, missingFlush);
    } catch (error) {
        // A full disk fails here again, but only with the parts that were not overwritten on it before.
        if (!isDiskFull || !isFull(error)) {
            throw error;
        }
    }
}

/** The file can be a mixture of both contents now, and nothing else holds the previous one any more. */
function keepCopy(content: Buffer, target: string, reason: string): DamagedFileError {
    try {
        const copy = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sqlite-intelliview-kept-')), path.basename(target));
        fs.writeFileSync(copy, content, { mode: 0o600 });
        return new DamagedFileError(`${reason}. The file may be damaged. Its previous content is in ${copy}`);
    } catch (error) {
        return new DamagedFileError(`${reason}. The file may be damaged, and no copy could be kept: ${error}`);
    }
}

function overwrite(file: number, content: Buffer): void {
    for (let written = 0; written < content.length;) {
        written += fs.writeSync(file, content, written, content.length - written, written);
    }
}

/**
 * Whether no other program has written to a database since it was overwritten. That can happen if the file can't be locked.
 * SQLite notes the size and every change in the first 100 bytes, but a large transaction begins with other pages.
 */
function isAsWritten(file: number, target: string, content: Buffer, size: number): boolean {
    // This comes first: a transaction that ends after it has already changed the first bytes when they are read.
    if (hasOpenTransaction(target)) {
        return false;
    }
    const start = Buffer.alloc(Math.min(content.length, 100));
    fs.readSync(file, start, 0, start.length, 0);
    return start.equals(content.subarray(0, start.length)) && fs.fstatSync(file).size === size;
}

/**
 * Whether a file only has what was in it and what was to be written, in whatever mixture. Its beginning does not tell that: another program
 * that knew the old content counts its change there in the same way.
 */
function isMixture(file: number, target: string, content: Buffer, previousContent: Buffer): boolean {
    if (hasOpenTransaction(target)) {
        return false;
    }
    const current = Buffer.alloc(fs.fstatSync(file).size);
    for (let position = 0; position < current.length;) {
        const length = fs.readSync(file, current, position, current.length - position, position);
        if (length === 0) {
            return false;
        }
        position += length;
    }
    for (let index = 0; index < current.length; index++) { // much faster than every()
        // Behind the old end, a part that did not arrive can be empty.
        const previous = index < previousContent.length ? previousContent[index] : 0;
        if (current[index] !== content[index] && current[index] !== previous) {
            return false;
        }
    }
    return true;
}

/**
 * Some drives can't flush at all, which is no reason to refuse a save. They say so even before anything is written. An error that
 * only comes after that means that a part of the content is missing, whatever it is called.
 */
function findMissingFlush(file: number): string | undefined {
    try {
        fs.fsyncSync(file);
        return undefined;
    } catch (error) {
        const { code = '' } = error as NodeJS.ErrnoException;
        // Windows has other words for it, and some of them are vague.
        const unsupported = ['EINVAL', 'ENOSYS', 'ENOTSUP', ...(process.platform === 'win32' ? ['EISDIR', 'EPERM', 'UNKNOWN'] : [])];
        if (!unsupported.includes(code) && !hasNumber(error, 'EOPNOTSUPP')) {
            throw error;
        }
        return code;
    }
}

/**
 * The system can keep new content in memory for a while. A power failure would destroy the file then. On a network drive, only this tells
 * that a part of the content was refused or did not arrive.
 */
function flush(file: number, missingFlush: string | undefined): void {
    try {
        fs.fsyncSync(file);
    } catch (error) {
        if (missingFlush === undefined || (error as NodeJS.ErrnoException).code !== missingFlush) {
            throw error;
        }
    }
}

function isFull(error: unknown): boolean {
    return (error as NodeJS.ErrnoException).code === 'ENOSPC' || hasNumber(error, 'EDQUOT');
}

/** Node has no names for these errors, only their numbers. */
function hasNumber(error: unknown, name: 'EDQUOT' | 'EOPNOTSUPP' | 'ESTALE'): boolean {
    return (error as NodeJS.ErrnoException).errno === -os.constants.errno[name];
}
