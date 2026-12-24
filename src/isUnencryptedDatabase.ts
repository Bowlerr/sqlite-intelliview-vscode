import * as fs from 'fs';

const START = 'SQLite format 3\0';

/** Whether a file is an ordinary SQLite database, which needs no key. An encrypted one starts with random bytes. */
export function isUnencryptedDatabase(filePath: string): boolean {
    let file: number | undefined;
    try {
        file = fs.openSync(filePath, 'r');
        const start = Buffer.alloc(START.length);
        fs.readSync(file, start, 0, start.length, 0);
        return start.toString('latin1') === START;
    } catch {
        return false;
    } finally {
        if (file !== undefined) {
            fs.closeSync(file);
        }
    }
}
