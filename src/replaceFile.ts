import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { hasOpenTransaction } from './databaseFileState';

/**
 * Gives a file new content. The file is overwritten and not exchanged for the new
 * one: programs that have it open would go on using the old file, and it would lose its permissions,
 * attributes and links.
 * If writing fails, for example because the disk is full, the file gets its previous content back. If that
 * fails too, for example because the drive was unplugged, a copy of that content is kept in the temp folder.
 * Only a crash at that very moment can leave the file incomplete without one.
 * @param check Called right before the file is overwritten. Nothing happens to the file if it throws.
 */
export function replaceFile(content: Buffer, target: string, check?: () => void): void {
    if (content.length === 0) {
        // Every database that can be edited has content. Another program must have emptied the new file.
        throw new Error('The new content is empty');
    }
    const file = fs.openSync(target, 'r+');
    try {
        const previousContent = fs.readFileSync(file);
        check?.();
        try {
            overwrite(file, content);
            flush(file);
            // Not earlier: a disk can turn out to be full while flushing. It may then have no space either
            // to put back an end that was cut off. If another program has written to the file meanwhile, the
            // end can hold new pages. SQLite ignores what is left of the old ones.
            if (content.length < previousContent.length && isAsWritten(file, target, content, previousContent.length)) {
                fs.ftruncateSync(file, content.length);
            }
        } catch (error) {
            try {
                overwrite(file, previousContent);
                fs.ftruncateSync(file, previousContent.length);
            } catch (restoreError) {
                throw new Error(`${error}. Failed to restore the previous content of ${target}: ${restoreError}. ${keepCopy(previousContent, target)}`);
            }
            try {
                flush(file);
            } catch {
                // A full disk fails here again, but only with the parts that were not overwritten on it before.
            }
            throw error;
        }
    } finally {
        fs.closeSync(file);
    }
}

/** The file can be a mixture of both contents now, and nothing else holds the previous one any more. */
function keepCopy(content: Buffer, target: string): string {
    try {
        const copy = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sqlite-intelliview-kept-')), path.basename(target));
        fs.writeFileSync(copy, content, { mode: 0o600 });
        return `The file may be damaged. Its previous content is in ${copy}`;
    } catch (error) {
        return `The file may be damaged, and no copy could be kept: ${error}`;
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

/** The system can keep new content in memory for a while. A power failure would destroy the file then. */
function flush(file: number): void {
    try {
        fs.fsyncSync(file);
    } catch (error) {
        const { code, errno } = error as NodeJS.ErrnoException;
        // Some network drives can't do this at all. That is no reason to refuse a save, but a used-up quota is. Node only knows its number.
        if (code === 'ENOSPC' || code === 'EIO' || errno === -os.constants.errno.EDQUOT) {
            throw error;
        }
    }
}
