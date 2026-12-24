import * as fs from 'fs';
import { getWalFilePaths } from './walUtils';

/**
 * Describes what a database holds on disk: its main file, and the changes that wait in its -wal file.
 * Two results are the same as long as nobody has written to the database in between.
 */
export function readDatabaseFileState(databasePath: string): string | undefined {
    const main = describeFile(databasePath, 100);
    if (main === undefined) {
        return undefined;
    }
    // Merely reading a database in WAL mode creates an empty -wal file and deletes it again.
    // The -shm file is only an index of the -wal file.
    const wal = describeFile(getWalFilePaths(databasePath).walPath, 32);
    return wal === undefined || wal.startsWith('0:') ? main : `${main} ${wal}`;
}

function describeFile(filePath: string, headerLength: number): string | undefined {
    let file: number | undefined;
    try {
        file = fs.openSync(filePath, 'r');
        const { size, mtimeNs } = fs.fstatSync(file, { bigint: true });
        // Some disks keep times in steps of up to two seconds. The header tells changes
        // apart that fall into the same step.
        const header = Buffer.alloc(headerLength);
        fs.readSync(file, header, 0, headerLength, 0);
        return `${size}:${mtimeNs}:${header.toString('base64')}`;
    } catch {
        return undefined;
    } finally {
        if (file !== undefined) {
            fs.closeSync(file);
        }
    }
}
