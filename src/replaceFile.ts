import * as fs from 'fs';

/**
 * Gives a file the content of another, finished one. The file is overwritten and not exchanged for the new
 * one: programs that have it open would go on using the old file, and it would lose its permissions,
 * attributes and links.
 * If writing fails, for example because the disk is full, the file gets its previous content back. Only a
 * crash at that very moment can leave it incomplete.
 */
export function replaceFile(source: string, target: string): void {
    const content = fs.readFileSync(source);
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
                throw new Error(`${error}. Failed to restore the previous content of ${target}: ${restoreError}`);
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
