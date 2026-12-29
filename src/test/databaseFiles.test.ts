import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { getSystemErrorName } from 'util';
import { hasOpenTransaction, hasPendingChanges, readDatabaseFileState } from '../databaseFileState';
import { DamagedFileError, replaceFile } from '../replaceFile';

suite('Database files', () => {
    let folder: string;
    let databasePath: string;

    setup(() => {
        folder = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlite-intelliview-files-'));
        databasePath = path.join(folder, 'test.sqlite');
    });

    teardown(() => fs.rmSync(folder, { recursive: true, force: true }));

    for (const [description, newContent] of [['longer', 'n'.repeat(5000)], ['shorter', 'new']]) {
        test(`a file stays the same file when it gets ${description} content`, () => {
            fs.writeFileSync(databasePath, 'the old content');
            fs.chmodSync(databasePath, 0o640);
            const { ino, mode } = fs.statSync(databasePath);
            replaceFile(Buffer.from(newContent), databasePath);
            assert.strictEqual(fs.readFileSync(databasePath, 'utf8'), newContent);
            assert.deepStrictEqual([fs.statSync(databasePath).ino, fs.statSync(databasePath).mode], [ino, mode]);
        });
    }

    test('a file gets its old content back when the disk is full', () => {
        fs.writeFileSync(databasePath, 'the old content');
        let writes = 0;
        // The first half fits, and then there is no space left.
        const restore = replaceFunction('writeSync', original => (file, content, offset, length, position) => {
            writes++;
            if (writes === 2) {
                throw fileError('ENOSPC');
            }
            return original(file, content, offset, writes === 1 ? length / 2 : length, position);
        });
        try {
            assert.throws(() => replaceFile(Buffer.from('n'.repeat(5000)), databasePath), /^Error: ENOSPC$/);
        } finally {
            restore();
        }
        assert.ok(writes > 2);
        assert.strictEqual(fs.readFileSync(databasePath, 'utf8'), 'the old content');
    });

    test('a copy of the old content is kept if a file cannot get it back', () => {
        fs.writeFileSync(databasePath, 'the old content');
        let databaseFile: number | undefined;
        // The drive is unplugged in the middle of writing.
        const restore = replaceFunction('writeSync', original => (file, content, offset, length, position) => {
            if (file === databaseFile) {
                throw fileError('EIO');
            }
            databaseFile ??= file;
            return original(file, content, offset, file === databaseFile ? length / 2 : length, position);
        });
        let message = '';
        try {
            replaceFile(Buffer.from('n'.repeat(5000)), databasePath);
        } catch (error) {
            message = String(error);
        } finally {
            restore();
        }
        const copy = /Its previous content is in (.*)$/.exec(message)?.[1] ?? assert.fail(message);
        try {
            assert.strictEqual(fs.readFileSync(copy, 'utf8'), 'the old content');
            assert.strictEqual(path.basename(copy), path.basename(databasePath));
            if (process.platform !== 'win32') {
                assert.strictEqual(fs.statSync(copy).mode & 0o777, 0o600);
            }
        } finally {
            fs.rmSync(path.dirname(copy), { recursive: true });
        }
    });

    test('a file keeps its end until the shorter new content is on the disk', () => {
        fs.writeFileSync(databasePath, 'the old content');
        const contents: string[] = [];
        // A full disk can be noticed only now, and then there may be no space to add the end again.
        const restore = whenFlushing(() => {
            contents.push(fs.readFileSync(databasePath, 'utf8'));
            throw systemError('ENOSPC');
        });
        try {
            assert.throws(() => replaceFile(Buffer.from('new'), databasePath), /^Error: ENOSPC$/);
        } finally {
            restore();
        }
        assert.deepStrictEqual(contents, ['new old content', 'the old content']);
        assert.strictEqual(fs.readFileSync(databasePath, 'utf8'), 'the old content');
    });

    // A network drive can take in everything first, and tell only now that its server has not got a part of it.
    for (const name of process.platform === 'win32' ? ['ETIMEDOUT', 'ECONNRESET', 'UNKNOWN'] : ['ETIMEDOUT', 'ECONNRESET', 'EACCES', 'EDQUOT', 'ESTALE', 'EINVAL']) {
        test(`a file gets its old content back if flushing it shows that a part was not written (${name})`, () => {
            fs.writeFileSync(databasePath, 'the old content');
            const restore = whenFlushing(count => {
                // It tells this only once, except that a quota stays used up.
                if (count === 1 || name === 'EDQUOT') {
                    fs.truncateSync(databasePath, 'the old content'.length);
                    throw systemError(name);
                }
            });
            try {
                assert.throws(() => replaceFile(Buffer.from('the new content, which is longer'), databasePath), systemError(name));
            } finally {
                restore();
            }
            assert.strictEqual(fs.readFileSync(databasePath, 'utf8'), 'the old content');
        });
    }

    test('a file gets its old content back if a part behind its old end was not written and is empty now', () => {
        const content = 'the new content, which is longer';
        fs.writeFileSync(databasePath, 'the old content');
        const restore = whenFlushing(count => {
            if (count === 1) {
                // The length is already the new one.
                fs.writeFileSync(databasePath, content.replace(', which', '\0'.repeat(7)));
                throw systemError('ENOSPC');
            }
        });
        try {
            assert.throws(() => replaceFile(Buffer.from(content), databasePath), /^Error: ENOSPC$/);
        } finally {
            restore();
        }
        assert.strictEqual(fs.readFileSync(databasePath, 'utf8'), 'the old content');
    });

    test('a file gets its old content back if only closing it shows that a part was not written', () => {
        fs.writeFileSync(databasePath, 'the old content');
        const restore = failWhenClosing(databasePath, ['EIO']);
        try {
            assert.throws(() => replaceFile(Buffer.from('new'), databasePath), systemError('EIO'));
        } finally {
            restore();
        }
        assert.strictEqual(fs.readFileSync(databasePath, 'utf8'), 'the old content');
    });

    // The network drive can't be reached any more. Writing still seems to work.
    for (const [when, flushes, closings] of [
        ['flushing it shows', ['ETIMEDOUT', 'ETIMEDOUT'], []],
        ['closing it shows', [], ['ETIMEDOUT', 'ETIMEDOUT']],
        ['both show', ['ETIMEDOUT', 'ETIMEDOUT'], ['ETIMEDOUT']],
        ['a disk that is full only then shows', ['EIO', 'ENOSPC'], []]
    ] as Array<[string, string[], string[]]>) {
        test(`a copy of the old content is kept if ${when} that putting it back has failed as well`, () => {
            fs.writeFileSync(databasePath, 'the old content');
            const restoreClosing = failWhenClosing(databasePath, closings);
            const restoreFlushing = whenFlushing(count => {
                if (flushes[count - 1]) {
                    throw systemError(flushes[count - 1]);
                }
            });
            let message = '';
            try {
                replaceFile(Buffer.from('new'), databasePath);
            } catch (error) {
                assert.ok(error instanceof DamagedFileError);
                message = error.message;
            } finally {
                restoreFlushing();
                restoreClosing();
            }
            assert.strictEqual(readKeptCopy(message), 'the old content');
        });
    }

    test('a file that takes the place of the old one on a network drive is left alone', function () {
        if (process.platform === 'win32') {
            this.skip(); // This error does not exist there.
        }
        fs.writeFileSync(databasePath, 'the old content');
        const restore = whenFlushing(() => {
            fs.writeFileSync(`${databasePath}-new`, 'the content of another program');
            fs.renameSync(`${databasePath}-new`, databasePath);
            throw systemError('ESTALE');
        });
        try {
            // Whoever has called this looks for a new file anyway. There is no old content to put back, and nothing is damaged.
            replaceFile(Buffer.from('new'), databasePath);
        } finally {
            restore();
        }
        assert.strictEqual(fs.readFileSync(databasePath, 'utf8'), 'the content of another program');
    });

    for (const [what, write, result] of [
        ['has replaced the file', () => {
            fs.writeFileSync(`${databasePath}-new`, 'the content of another program');
            fs.renameSync(`${databasePath}-new`, databasePath);
        }, 'the content of another program'],
        ['has changed the file', () => fs.writeFileSync(databasePath, 'NEW old content'), 'NEW old content'],
        // SQLite counts its changes at the beginning of a database in the same way as the extension does.
        ['has changed only a part behind the beginning', () => fs.writeFileSync(databasePath, 'new old CONTENT'), 'new old CONTENT'],
        ['has cleared such a part', () => fs.writeFileSync(databasePath, 'new old \0\0\0\0\0\0\0'), 'new old \0\0\0\0\0\0\0'],
        ['is in a transaction', () => fs.writeFileSync(`${databasePath}-journal`, 'what was there before'), 'new']
    ] as const) {
        test(`the old content is not put back if another program ${what}, but a copy is kept`, () => {
            fs.writeFileSync(databasePath, 'the old content');
            const restore = failWhenClosing(databasePath, ['ETIMEDOUT'], write);
            let message = '';
            try {
                replaceFile(Buffer.from('new'), databasePath);
            } catch (error) {
                message = String(error);
            } finally {
                restore();
            }
            assert.strictEqual(readKeptCopy(message), 'the old content');
            assert.strictEqual(fs.readFileSync(databasePath, 'utf8'), result);
        });
    }

    for (const [what, write, result] of [
        ['has changed it', () => fs.writeFileSync(databasePath, 'NEW old content'), 'NEW old content'],
        ['has made it longer', () => fs.appendFileSync(databasePath, ' and more'), 'new old content and more'],
        ['is in a transaction', () => fs.writeFileSync(`${databasePath}-journal`, 'what was there before'), 'new old content']
    ] as const) {
        test(`the end of a file is not cut off if another program ${what} while it was flushed`, () => {
            fs.writeFileSync(databasePath, 'the old content');
            const restore = whenFlushing(write);
            try {
                replaceFile(Buffer.from('new'), databasePath);
            } finally {
                restore();
            }
            assert.strictEqual(fs.readFileSync(databasePath, 'utf8'), result);
        });
    }

    for (const [platform, name] of [[process.platform, 'EINVAL'], [process.platform, 'EOPNOTSUPP'], ['win32', 'EPERM'], ['win32', 'UNKNOWN']]) {
        test(`a file can be saved on a drive that has no way to flush it (${name})`, () => {
            fs.writeFileSync(databasePath, 'the old content');
            const { platform: original } = process;
            // Such a drive says so each time, also before anything is written.
            const restore = replaceFunction('fsyncSync', () => () => {
                throw systemError(name);
            });
            Object.defineProperty(process, 'platform', { value: platform });
            try {
                replaceFile(Buffer.from('new'), databasePath);
            } finally {
                Object.defineProperty(process, 'platform', { value: original });
                restore();
            }
            assert.strictEqual(fs.readFileSync(databasePath, 'utf8'), 'new');
        });
    }

    test('nothing is written if a drive has a problem already before that', () => {
        fs.writeFileSync(databasePath, 'the old content');
        const restoreFlushing = replaceFunction('fsyncSync', () => () => {
            throw systemError('ETIMEDOUT');
        });
        const restoreWriting = replaceFunction('writeSync', () => () => assert.fail('This should not have been written'));
        try {
            assert.throws(() => replaceFile(Buffer.from('new'), databasePath), systemError('ETIMEDOUT'));
        } finally {
            restoreWriting();
            restoreFlushing();
        }
    });

    test('a file that is gone is not created again', () => {
        assert.throws(() => replaceFile(Buffer.from('new'), databasePath), /ENOENT/);
        assert.ok(!fs.existsSync(databasePath));
    });

    test('the state of a database changes with its file and with what waits in its -wal file', () => {
        assert.strictEqual(readDatabaseFileState(databasePath), undefined);
        const states: Array<string | undefined> = [undefined];
        const readNext = () => {
            const state = readDatabaseFileState(databasePath);
            assert.ok(!states.includes(state), 'This should be a new state');
            states.push(state);
        };
        fs.writeFileSync(databasePath, 'content');
        readNext();
        fs.writeFileSync(`${databasePath}-wal`, 'changes');
        readNext();
        fs.writeFileSync(`${databasePath}-wal`, 'more changes');
        readNext();
        fs.writeFileSync(databasePath, 'more content');
        readNext();
    });

    test('the state of a database stays the same while it is only read', () => {
        fs.writeFileSync(databasePath, 'content');
        const state = readDatabaseFileState(databasePath);
        fs.writeFileSync(`${databasePath}-wal`, '');
        fs.writeFileSync(`${databasePath}-shm`, 'an index of the -wal file');
        assert.strictEqual(readDatabaseFileState(databasePath), state);
    });

    test('the state of a database changes even if its size and time stay the same', () => {
        const time = new Date('2026-01-01');
        fs.writeFileSync(databasePath, 'content 1');
        fs.utimesSync(databasePath, time, time);
        const state = readDatabaseFileState(databasePath);
        fs.writeFileSync(databasePath, 'content 2');
        fs.utimesSync(databasePath, time, time);
        assert.notStrictEqual(readDatabaseFileState(databasePath), state);
    });

    test('a change right after another one is noticed on screen, even if it leaves the times as they are', () => {
        fs.writeFileSync(databasePath, 'encrypted content');
        const { mtimeNs, ctimeNs } = fs.statSync(databasePath, { bigint: true });
        const restore = replaceFunction('fstatSync', fstatSync => (...parameters: any[]) => Object.assign((fstatSync as any)(...parameters), { mtimeNs, ctimeNs }));
        try {
            const state = readDatabaseFileState(databasePath, true);
            fs.writeFileSync(databasePath, 'another content!!');
            assert.notStrictEqual(readDatabaseFileState(databasePath, true), state);
        } finally {
            restore();
        }
    });

    for (const isOnlyForDisplay of [false, true]) {
        test(`a change is noticed even if it comes while a large file is being compared${isOnlyForDisplay ? ', also on screen' : ''}`, () => {
            fs.writeFileSync(databasePath, 'encrypted content '.repeat(200_000));
            // Some systems count time in steps of several milliseconds.
            fs.utimesSync(databasePath, 1, 1);
            const state = readDatabaseFileState(databasePath, isOnlyForDisplay);
            // Another program writes to a part that has been read already.
            let reads = 0;
            const restore = replaceFunction('readSync', original => (...parameters) => {
                if (++reads === 3) {
                    const file = fs.openSync(databasePath, 'r+');
                    fs.writeSync(file, 'ENCRYPTED', 0);
                    fs.closeSync(file);
                }
                return original(...parameters);
            });
            let during: string | undefined;
            try {
                during = readDatabaseFileState(databasePath, false);
            } finally {
                restore();
            }
            assert.ok(reads > 3);
            assert.notStrictEqual(during, state);
            assert.notStrictEqual(during, readDatabaseFileState(databasePath, isOnlyForDisplay));
        });
    }

    for (const [kind, header, isNoticed] of [
        ['a database in WAL mode', 'SQLite format 3\0\x10\0\x02\x02', true],
        ['an encrypted database', 'random characters', true],
        // SQLite counts its changes in the header, so nobody has to read the rest.
        ['an ordinary database', 'SQLite format 3\0\x10\0\x01\x01', false]
    ] as const) {
        test(`a change behind the beginning of ${kind} is ${isNoticed ? '' : 'not '}looked for`, () => {
            const time = new Date('2026-01-01');
            const states = ['a', 'b'].map(end => {
                fs.writeFileSync(databasePath, header.padEnd(3_000_000, '-') + end, 'latin1');
                fs.utimesSync(databasePath, time, time);
                return readDatabaseFileState(databasePath);
            });
            assert.strictEqual(states[0] !== states[1], isNoticed);
        });
    }

    test('what waits beside a database is found through a symbolic link too', function () {
        if (process.platform === 'win32') {
            this.skip(); // Creating a link needs special rights there.
        }
        const link = path.join(folder, 'link.sqlite');
        fs.writeFileSync(databasePath, 'content');
        fs.symlinkSync(databasePath, link);
        assert.deepStrictEqual([hasPendingChanges(link), hasOpenTransaction(link)], [false, false]);
        fs.writeFileSync(`${databasePath}-wal`, 'changes');
        assert.deepStrictEqual([hasPendingChanges(link), hasOpenTransaction(link)], [true, false]);
        fs.rmSync(`${databasePath}-wal`);
        fs.writeFileSync(`${databasePath}-journal`, 'changes');
        assert.deepStrictEqual([hasPendingChanges(link), hasOpenTransaction(link)], [true, true]);
    });
});

function fileError(code: string): Error {
    return Object.assign(new Error(code), { code });
}

/** An error as Node reports it: it has a name for many of them, and only the number of others. */
function systemError(name: string): Error {
    // Node has this one only for Windows.
    const errno = name === 'UNKNOWN' ? -4094 : -os.constants.errno[name as keyof typeof os.constants.errno];
    return Object.assign(new Error(name), { code: name === 'UNKNOWN' ? name : getSystemErrorName(errno), errno });
}

/** Lets a file be closed, but reports these errors, one each time. Returns a way to undo that. */
function failWhenClosing(filePath: string, names: string[], beforeError?: () => void): () => void {
    const { ino } = fs.statSync(filePath);
    return replaceFunction('closeSync', original => file => {
        const isAffected = fs.fstatSync(file).ino === ino;
        original(file);
        const name = isAffected && names.shift();
        if (name) {
            beforeError?.();
            throw systemError(name);
        }
    });
}

/**
 * Does something in the place of flushing a file, and returns a way to undo that. The very first time, nothing has been written yet.
 * That only shows whether the drive can flush, so it is left as it is.
 */
function whenFlushing(work: (count: number) => void): () => void {
    let count = 0;
    return replaceFunction('fsyncSync', original => file => count++ === 0 ? original(file) : work(count - 1));
}

/** Reads the copy that a message names, and deletes it. */
function readKeptCopy(message: string): string {
    const copy = /Its previous content is in (.*)$/.exec(message)?.[1] ?? assert.fail(message);
    try {
        return fs.readFileSync(copy, 'utf8');
    } finally {
        fs.rmSync(path.dirname(copy), { recursive: true });
    }
}

/** Puts another function in the place of one in Node's `fs`, and returns a way to undo that. */
function replaceFunction(name: 'closeSync' | 'readSync' | 'writeSync' | 'fsyncSync' | 'fstatSync', create: (original: any) => (...parameters: any[]) => unknown): () => void {
    const originalFs = require('fs') as any;
    const original = originalFs[name];
    originalFs[name] = create(original);
    return () => {
        originalFs[name] = original;
    };
}
