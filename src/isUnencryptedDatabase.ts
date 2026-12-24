import * as fs from 'fs';

const START = 'SQLite format 3\0';

/**
 * Whether a file is an ordinary SQLite database, which needs no key.
 * An empty file counts as one, because nothing in it is encrypted.
 *
 * An encrypted one consists of random bytes, but SQLCipher can leave the first of them readable
 * (cipher_plaintext_header_size). At least one of these parts then still tells it apart:
 * - Bytes 72 to 91 are always zero in an ordinary database.
 * - Byte 20 is the space that is left free on every page. SQLCipher needs 16 bytes or more of it.
 *   Ordinary databases have none, or 12 if the SQLite of macOS has created them.
 */
export function isUnencryptedDatabase(filePath: string): boolean {
    let file: number | undefined;
    try {
        file = fs.openSync(filePath, 'r');
        const header = Buffer.alloc(100);
        if (fs.readSync(file, header, 0, header.length, 0) === 0) {
            return true;
        }
        return header.toString('latin1', 0, START.length) === START
            && header.subarray(72, 92).every(byte => byte === 0)
            && header[20] < 16;
    } catch {
        return false;
    } finally {
        if (file !== undefined) {
            fs.closeSync(file);
        }
    }
}
