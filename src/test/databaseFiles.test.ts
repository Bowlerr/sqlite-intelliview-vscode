import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { hasOpenTransaction, hasPendingChanges, readDatabaseFileState } from '../databaseFileState';
import { replaceFile } from '../replaceFile';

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
        const restore = replaceFunction('fsyncSync', () => () => {
            contents.push(fs.readFileSync(databasePath, 'utf8'));
            throw fileError('ENOSPC');
        });
        try {
            assert.throws(() => replaceFile(Buffer.from('new'), databasePath), /^Error: ENOSPC$/);
        } finally {
            restore();
        }
        assert.deepStrictEqual(contents, ['new old content', 'the old content']);
        assert.strictEqual(fs.readFileSync(databasePath, 'utf8'), 'the old content');
    });

    test('a file gets its old content back if the quota turns out to be used up while it is flushed', () => {
        fs.writeFileSync(databasePath, 'the old content');
        // On some network drives writing seems to work, and only this tells that the new end of the file was lost. Node has no name for this error.
        const errno = -os.constants.errno.EDQUOT, code = `Unknown system error ${errno}`;
        const restore = replaceFunction('fsyncSync', () => () => {
            fs.truncateSync(databasePath, 'the old content'.length);
            throw Object.assign(new Error(code), { code, errno });
        });
        try {
            assert.throws(() => replaceFile(Buffer.from('the new content, which is longer'), databasePath), /Unknown system error/);
        } finally {
            restore();
        }
        assert.strictEqual(fs.readFileSync(databasePath, 'utf8'), 'the old content');
    });

    for (const [what, write, result] of [
        ['has changed it', () => fs.writeFileSync(databasePath, 'NEW old content'), 'NEW old content'],
        ['has made it longer', () => fs.appendFileSync(databasePath, ' and more'), 'new old content and more'],
        ['is in a transaction', () => fs.writeFileSync(`${databasePath}-journal`, 'what was there before'), 'new old content']
    ] as const) {
        test(`the end of a file is not cut off if another program ${what} while it was flushed`, () => {
            fs.writeFileSync(databasePath, 'the old content');
            const restore = replaceFunction('fsyncSync', () => write);
            try {
                replaceFile(Buffer.from('new'), databasePath);
            } finally {
                restore();
            }
            assert.strictEqual(fs.readFileSync(databasePath, 'utf8'), result);
        });
    }

    test('a file can be saved on a drive that has no way to flush it', () => {
        fs.writeFileSync(databasePath, 'the old content');
        const restore = replaceFunction('fsyncSync', () => () => {
            throw fileError('EINVAL');
        });
        try {
            replaceFile(Buffer.from('new'), databasePath);
        } finally {
            restore();
        }
        assert.strictEqual(fs.readFileSync(databasePath, 'utf8'), 'new');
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

/** Puts another function in the place of one in Node's `fs`, and returns a way to undo that. */
function replaceFunction(name: 'writeSync' | 'fsyncSync' | 'fstatSync', create: (original: any) => (...parameters: any[]) => unknown): () => void {
    const originalFs = require('fs') as any;
    const original = originalFs[name];
    originalFs[name] = create(original);
    return () => {
        originalFs[name] = original;
    };
}
