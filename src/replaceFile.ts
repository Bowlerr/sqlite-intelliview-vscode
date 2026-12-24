import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/**
 * Gives a file new content. The file is overwritten and not exchanged for the new
 * one: programs that have it open would go on using the old file, and it would lose its permissions,
 * attributes and links.
 * If writing fails, for example because the disk is full, the file gets its previous content back. If that
 * fails too, for example because the drive was unplugged, a copy of that content is kept in the temp folder.
 * Only a crash at that very moment can leave the file incomplete without one.
 */
export function replaceFile(content: Buffer, target: string): void {
    if (content.length === 0) {
        // Every database that can be edited has content. Another program must have emptied the new file.
        throw new Error('The new content is empty');
    }
    const file = fs.openSync(target, 'r+');
    try {
        const previousContent = fs.readFileSync(file);
        try {
            overwrite(file, content);
            flush(file);
            // Not earlier: a disk can turn out to be full while flushing. It may then have no space either
            // to put back an end that was cut off.
            fs.ftruncateSync(file, content.length);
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

/** The system can keep new content in memory for a while. A power failure would destroy the file then. */
function flush(file: number): void {
    try {
        fs.fsyncSync(file);
    } catch (error) {
        // Some network drives can't do this at all. That is no reason to refuse a save.
        if (['ENOSPC', 'EDQUOT', 'EIO'].includes((error as NodeJS.ErrnoException).code ?? '')) {
            throw error;
        }
    }
}
