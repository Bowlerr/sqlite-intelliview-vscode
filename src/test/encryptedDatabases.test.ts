import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ChildProcessWithoutNullStreams, spawn, spawnSync } from 'child_process';
import * as vscode from 'vscode';
import initSqlJs = require('sql.js');
import { DatabaseEditorProvider } from '../databaseEditorProvider';
import { DatabaseService } from '../databaseService';
import { activate, deactivate } from '../extension';
import { getSqlite3CliInfo } from '../walUtils';
import { isUnencryptedDatabase } from '../isUnencryptedDatabase';
import { DatabaseSettings, decryptDatabase, encryptDatabase, finishSqlCipherWork, startSqlCipherWork } from '../sqlcipher';
import { canReplacePages, SqlCipherProgram, waitUntil } from './sqlcipherProgram';

const KEY = `it's a "key"`;
const QUOTED_KEY = `'it''s a "key"'`;
const SETTINGS: DatabaseSettings = {
    userVersion: 7,
    applicationId: 4242,
    walMode: true,
    salt: '00112233445566778899aabbccddeeff'
};
// Machines without sqlcipher, such as the one that checks pull requests, use a stand-in for it.
const sqlcipher = findProgram('sqlcipher');
// SQLCipher 3, which some Linux systems still install, can't.
const canKeepSalt = !sqlcipher || !/^3\./m.test(spawnSync(sqlcipher, { input: 'PRAGMA cipher_version;\n', encoding: 'utf8' }).stdout);
/** One run encrypts the content, one checks it, and one locks the file. SQLCipher 3 has to lock it again to overwrite it. */
const RUNS_TO_SAVE = sqlcipher && !canReplacePages(sqlcipher) ? 4 : 3;

suite(`Encrypted databases with ${sqlcipher ?? 'a stand-in for sqlcipher'}`, function () {
    this.timeout(100000);

    const originalTempDir = process.env.TMPDIR;
    let folder: string;
    let program: SqlCipherProgram;
    let template: Buffer;
    let tempDir: string;
    let databasePath: string;
    let service: DatabaseService;

    suiteSetup(async function () {
        if (process.platform === 'win32') {
            this.skip();
        }
        folder = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlite-intelliview-encrypted-'));
        fs.mkdirSync(path.join(folder, 'program'));
        program = new SqlCipherProgram(path.join(folder, 'program'), sqlcipher
            ? `'${sqlcipher}'`
            : `env ELECTRON_RUN_AS_NODE=1 '${process.execPath}' '${path.join(__dirname, 'fakeSqlcipher.js')}'`);
        databasePath = path.join(folder, 'people.db');
        tempDir = path.join(folder, 'temp');
        await encryptDatabase(await createPlainDatabase(), KEY, SETTINGS, { queries: [], results: [] },
            encryptedPath => { template = fs.readFileSync(encryptedPath); });
    });

    suiteTeardown(() => {
        program?.dispose();
        if (folder) {
            fs.rmSync(folder, { recursive: true, force: true });
        }
    });

    setup(() => {
        program.reset();
        fs.mkdirSync(tempDir);
        process.env.TMPDIR = tempDir;
        fs.writeFileSync(databasePath, template);
        fs.chmodSync(databasePath, 0o640);
        fs.rmSync(`${databasePath}-wal`, { force: true });
        service = new DatabaseService();
    });

    teardown(async () => {
        service.closeDatabase();
        await finishSqlCipherWork();
        startSqlCipherWork();
        if (originalTempDir === undefined) {
            delete process.env.TMPDIR;
        } else {
            process.env.TMPDIR = originalTempDir;
        }
        fs.rmSync(tempDir, { recursive: true, force: true });
    });

    async function rename(newName: string): Promise<void> {
        const { rowIdentities } = await service.getTableDataPaginated('people', 1, 10);
        await service.updateCellData('people', rowIdentities[0]!, 'name', newName);
    }

    /** The names in the file, which is read by a connection of its own. */
    async function namesInFile(column = 'name'): Promise<unknown[]> {
        const reader = new DatabaseService();
        await reader.openDatabase(databasePath, KEY);
        const { values } = await reader.executeQuery(`SELECT ${column} FROM people ORDER BY id`);
        reader.closeDatabase();
        return values.map(([name]) => name);
    }

    function assertNothingLeft(): void {
        assert.deepStrictEqual(fs.readdirSync(tempDir), []);
    }

    for (const [step, run] of [['encrypted', 2], ['checked', 3]] as const) {
        test(`completes a save when the connection is closed while the new file is being ${step}`, async () => {
            await service.openDatabase(databasePath, KEY);
            const pause = program.pause('before', run);
            const save = rename('Zoe');
            await pause.reached();
            service.closeDatabase();
            pause.end();
            await save;
            assert.deepStrictEqual(await namesInFile(), ['Zoe', 'Ben', 'Cleo']);
            assertNothingLeft();
        });
    }

    test('does not open a database that has been closed meanwhile', async () => {
        const pause = program.pause('after', 1);
        const refused = assert.rejects(service.openDatabase(databasePath, KEY), /closed before it had finished opening/);
        await pause.reached();
        service.closeDatabase();
        pause.end();
        await refused;
        await assert.rejects(service.getTables(), /not opened/);
    });

    test('opens a file only after a save that is still going on', async () => {
        await service.openDatabase(databasePath, KEY);
        const pause = program.pause('before', 2);
        const save = rename('Zoe');
        await pause.reached();
        service.closeDatabase();
        const names = namesInFile();
        pause.end();
        assert.deepStrictEqual(await names, ['Zoe', 'Ben', 'Cleo']);
        await save;
    });

    for (const [fault, message] of [['lose', /left as it was/], ['fail', /disk I\/O error/]] as const) {
        test(`keeps the file and reports the reason when sqlcipher ${fault === 'lose' ? 'silently copies nothing' : 'fails'}`, async () => {
            await service.openDatabase(databasePath, KEY);
            program.setFault(fault);
            await assert.rejects(rename('Zoe'), message);
            assert.ok(fs.readFileSync(databasePath).equals(template));
            assert.deepStrictEqual((await service.executeQuery('SELECT name FROM people WHERE id = 1')).values, [['Ann']]);

            program.setFault(undefined);
            await rename('Zoe');
            assert.deepStrictEqual(await namesInFile(), ['Zoe', 'Ben', 'Cleo']);
            assertNothingLeft();
        });
    }

    for (const [missing, change] of [['a row', 'DELETE FROM people WHERE id = 3'], ['a view', 'DROP VIEW first_names']]) {
        test(`keeps the file when ${missing} is missing in the new one`, async () => {
            await service.openDatabase(databasePath, KEY);
            const pause = program.pause('before', 2);
            const refused = assert.rejects(rename('Zoe'), /left as it was.*Tables or rows are missing/);
            await pause.reached();
            const [privateFolder] = fs.readdirSync(tempDir);
            fs.writeFileSync(path.join(tempDir, privateFolder, 'decrypted.db'), await createPlainDatabase(change));
            pause.end();
            await refused;
            assert.ok(fs.readFileSync(databasePath).equals(template));
            assertNothingLeft();
        });
    }

    for (const [fault, work, message] of [
        ['deletes', (file: string) => fs.rmSync(file), /new content is empty|ENOENT/],
        ['empties', (file: string) => fs.truncateSync(file), /new content is empty/]
    ] as const) {
        test(`keeps the file when something ${fault} the new one after it has been checked`, async () => {
            await service.openDatabase(databasePath, KEY);
            const pause = program.pause('before', 4);
            const refused = assert.rejects(rename('Zoe'), message);
            await pause.reached();
            const [privateFolder] = fs.readdirSync(tempDir);
            work(path.join(tempDir, privateFolder, 'encrypted.db'));
            pause.end();
            await refused;
            assert.ok(fs.readFileSync(databasePath).equals(template));
            assertNothingLeft();
        });
    }

    test('keeps everything else in the file when a cell is edited', async () => {
        await service.openDatabase(databasePath, KEY);
        await rename('Zoe');
        await rename('Zack');
        assert.deepStrictEqual((await decryptDatabase(databasePath, KEY)).settings, { ...SETTINGS, salt: canKeepSalt ? SETTINGS.salt : undefined });
        assert.strictEqual(fs.statSync(databasePath).mode & 0o777, 0o640);
        await service.openDatabase(databasePath, KEY);
        const { values } = await service.executeQuery(`SELECT (SELECT count(*) FROM "odd ""name""") || ' ' ||
            (SELECT count(*) FROM first_names) || ' ' || (SELECT body FROM notes) || ' ' || (SELECT group_concat(name, ' ') FROM
            (SELECT name FROM sqlite_master WHERE type IN ('index', 'trigger') AND sql IS NOT NULL ORDER BY name))`);
        assert.deepStrictEqual(values, [['2 3 a note people_by_name people_deleted']]);
    });

    test('opens and saves an unencrypted database without the key that came with it', async () => {
        fs.writeFileSync(databasePath, await createPlainDatabase());
        // A change that waits in the -wal file is not for sqlcipher either.
        const sqlite3 = await getSqlite3CliInfo();
        assert.ok(sqlite3);
        spawnSync(sqlite3.command, [databasePath], {
            input: `.dbconfig no_ckpt_on_close on\nPRAGMA journal_mode = WAL;\nUPDATE people SET name = 'Eve' WHERE id = 2;\n`
        });
        assert.ok(fs.statSync(`${databasePath}-wal`).size > 0);
        await service.openDatabase(databasePath, KEY);
        await rename('Zoe');
        assert.strictEqual(program.runs, 0);
        assert.strictEqual(fs.readFileSync(databasePath).toString('latin1', 0, 15), 'SQLite format 3');
        assert.deepStrictEqual(await namesInFile(), ['Zoe', 'Eve', 'Cleo']);
    });

    test('uses the key for an encrypted database whose first bytes are readable', async () => {
        const plain = Buffer.from(await createPlainDatabase());
        const isUnencrypted = (content: Buffer) => {
            fs.writeFileSync(databasePath, content);
            return isUnencryptedDatabase(databasePath);
        };
        assert.strictEqual(isUnencrypted(plain), true);
        assert.strictEqual(isUnencrypted(Buffer.alloc(0)), true);
        // Byte 20 is the space that is left free on every page. The SQLite of macOS leaves 12 bytes, SQLCipher more.
        plain[20] = 12;
        assert.strictEqual(isUnencrypted(plain), true);
        plain[20] = 80;
        for (const readable of [16, 32, 112]) {
            const encrypted = Buffer.concat([plain.subarray(0, readable), Buffer.alloc(4096 - readable, 7)]);
            assert.strictEqual(isUnencrypted(encrypted), false, `with ${readable} readable bytes`);
        }
        await assert.rejects(service.openDatabase(databasePath, KEY), /key does not match|file is encrypted or is not a database/);
        assert.strictEqual(program.runs, 1);
    });

    test('starts again if the file is replaced by one of the other kind while its -wal file is written back', async () => {
        const plain = await createPlainDatabase();
        for (const [content, laterContent] of [[plain, template], [template, plain]]) {
            fs.writeFileSync(databasePath, content);
            fs.writeFileSync(`${databasePath}-wal`, 'changes');
            let checkpoints = 0;
            const log = (_: string, message: string) => {
                if (/^(WAL checkpoint completed|Could not checkpoint)/.test(message) && ++checkpoints === 1) {
                    fs.writeFileSync(databasePath, laterContent);
                    fs.writeFileSync(`${databasePath}-wal`, 'changes of the new file');
                }
            };
            Object.assign(service, { debugLog: log, debugWarn: log });
            await service.openDatabase(databasePath, KEY);
            assert.strictEqual(service.isEncrypted, laterContent === template);
            assert.strictEqual(checkpoints, 2);
        }
    });

    test('leaves a database unencrypted that another program has decrypted just before an edit', async () => {
        await service.openDatabase(databasePath, KEY);
        fs.writeFileSync(databasePath, await createPlainDatabase(`INSERT INTO people(name) VALUES ('Dan');`));
        await rename('Zoe');
        assert.strictEqual(fs.readFileSync(databasePath).toString('latin1', 0, 15), 'SQLite format 3');
        assert.deepStrictEqual(await namesInFile(), ['Zoe', 'Ben', 'Cleo', 'Dan']);
    });

    test('leaves no decrypted copy while a database is open, nor after another one has been opened', async () => {
        await service.openDatabase(databasePath, KEY);
        assertNothingLeft();
        await service.openDatabase(databasePath, KEY);
        // SQLCipher 3 has other words for it, and they are passed on as they are.
        await assert.rejects(service.openDatabase(databasePath, 'wrong key'), /key does not match|file is encrypted or is not a database/);
        assertNothingLeft();
    });

    test('lets nobody else read the data while it is decrypted', async () => {
        const reading = program.pause('after', 1);
        const opening = service.openDatabase(databasePath, KEY);
        await reading.reached();
        assertOnlyUserCanRead(tempDir);
        reading.end();
        await opening;

        const writing = program.pause('before', 2);
        const save = rename('Zoe');
        await writing.reached();
        assertOnlyUserCanRead(tempDir);
        writing.end();
        await save;
    });

    suite('that another program has open', () => {
        let otherProgram: ChildProcessWithoutNullStreams;

        setup(async function () {
            if (!sqlcipher) {
                this.skip();
            }
            otherProgram = spawn(sqlcipher, [databasePath]);
            await ask(`PRAGMA key = ${QUOTED_KEY}; PRAGMA journal_mode = DELETE;`);
        });

        teardown(() => {
            otherProgram?.kill();
        });

        /** Returns what the other program answers. */
        async function ask(sql: string): Promise<string> {
            let output = '';
            const listener = (data: Buffer) => { output += data; };
            otherProgram.stdout.on('data', listener);
            otherProgram.stderr.on('data', listener);
            otherProgram.stdin.write(`${sql}\nSELECT 'end of the answer';\n`);
            await waitUntil(() => output.includes('end of the answer'), 'the other program had answered');
            otherProgram.stdout.off('data', listener);
            otherProgram.stderr.off('data', listener);
            return output.replace('end of the answer', '').trim();
        }

        test('waits while it is writing', async () => {
            await ask(`BEGIN EXCLUSIVE; UPDATE people SET name = 'Zoe' WHERE id = 1;`);
            const opening = service.openDatabase(databasePath, KEY);
            await waitUntil(() => program.runs === 1, 'the database was being opened');
            setTimeout(() => void ask('COMMIT;'), 1000);
            await opening;
            assert.deepStrictEqual((await service.executeQuery('SELECT name FROM people WHERE id = 1')).values, [['Zoe']]);
        });

        test('lets it go on after a save, which moves tables to other pages', async function () {
            if (!canKeepSalt) {
                this.skip();
            }
            await ask(`CREATE TABLE numbers(n INTEGER PRIMARY KEY, text);
                WITH RECURSIVE count(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM count WHERE n < 3000)
                INSERT INTO numbers SELECT n, 'number ' || n FROM count;
                CREATE TABLE visits(id INTEGER PRIMARY KEY);`);
            const findVisits = `SELECT rootpage FROM sqlite_master WHERE name = 'visits';`;
            const pages = new Set([await ask(findVisits)]);
            for (const visit of [1, 2, 3]) {
                await service.openDatabase(databasePath, KEY);
                await rename(`Visitor ${visit}`);
                assert.strictEqual(await ask(`INSERT INTO visits VALUES (${visit}); SELECT count(*) FROM visits; PRAGMA integrity_check;`), `${visit}\nok`);
                pages.add(await ask(findVisits));
            }
            assert.ok(pages.size > 1, 'This test needs a table that moves');
        });
    });

    test('gives the file another schema version with each save', async () => {
        const readVersion = () => spawnSync('sqlcipher', [databasePath], {
            input: `PRAGMA key = ${QUOTED_KEY};\nPRAGMA schema_version;\n`, encoding: 'utf8'
        }).stdout.match(/^\d+$/m)?.[0];
        await service.openDatabase(databasePath, KEY);
        const versions = [readVersion()];
        for (const name of ['Zoe', 'Zack']) {
            await rename(name);
            versions.push(readVersion());
        }
        assert.ok(!versions.includes(undefined));
        assert.strictEqual(new Set(versions).size, 3, versions.join());
    });

    test('waits for a save when VS Code is closing', async () => {
        await service.openDatabase(databasePath, KEY);
        const save = rename('Zoe');
        await waitUntil(() => program.runs >= 2, 'the save began');
        await finishSqlCipherWork(50000);
        assertNothingLeft();
        await save;
        startSqlCipherWork();
        assert.deepStrictEqual(await namesInFile(), ['Zoe', 'Ben', 'Cleo']);
    });

    test('stops what takes too long when VS Code is closing, and still cleans up', async () => {
        await service.openDatabase(databasePath, KEY);
        const pause = program.pause('before', 2);
        const refused = assert.rejects(rename('Zoe'), /SIGTERM/);
        await pause.reached();
        await finishSqlCipherWork(50);
        assertNothingLeft();
        await refused;
        assert.ok(fs.readFileSync(databasePath).equals(template));
    });

    test('does not wait until a large file is written when VS Code is closing, and leaves nothing of it', async () => {
        await service.openDatabase(databasePath, KEY);
        const { writeFile } = fs.promises, { setImmediate, setTimeout } = globalThis;
        let goOn!: () => void;
        const isWriting = new Promise<void>(reached => {
            const pause = new Promise<void>(resolve => { goOn = resolve; });
            Object.assign(fs.promises, {
                writeFile: async (...parameters: Parameters<typeof writeFile>) => {
                    reached();
                    await pause;
                    await writeFile(...parameters);
                }
            });
        });
        const refused = assert.rejects(rename('Zoe'), /ENOENT/);
        try {
            await isWriting;
            // When the time is up, there may be none left for whatever else is waiting to run. And a timer can come a moment early.
            Object.assign(globalThis, { setImmediate: () => undefined, setTimeout: (work: () => void, ms: number) => setTimeout(work, ms - 5) });
            await finishSqlCipherWork(50);
        } finally {
            Object.assign(globalThis, { setImmediate, setTimeout });
            Object.assign(fs.promises, { writeFile });
        }
        assertNothingLeft();
        goOn();
        await refused;
        assertNothingLeft();
        assert.ok(fs.readFileSync(databasePath).equals(template));
    });

    test('leaves no decrypted copy when VS Code closes while a database is being opened, and starts nothing after that', async () => {
        const pause = program.pause('after', 1);
        const opening = service.openDatabase(databasePath, KEY).catch(() => undefined);
        await pause.reached();
        const closing = deactivate();
        pause.end();
        await closing;
        await opening;
        assertNothingLeft();
        await assert.rejects(service.openDatabase(databasePath, KEY), /VS Code is closing/);
        assert.strictEqual(program.runs, 1);
        assertNothingLeft();
    });

    test('deletes what a VS Code that was killed has left when the next one starts', () => {
        const endedProcess = spawnSync(process.execPath, ['--version'], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } });
        const others = ['decrypted.db', `sqlite-intelliview-${process.pid}-abc`, 'sqlite-intelliview-files-abc', 'sqlite-intelliview-kept-abc'];
        for (const name of [`sqlite-intelliview-${endedProcess.pid}-abc`, ...others]) {
            fs.mkdirSync(path.join(tempDir, name));
            fs.writeFileSync(path.join(tempDir, name, 'decrypted.db'), 'data');
        }
        startSqlCipherWork();
        assert.deepStrictEqual(fs.readdirSync(tempDir).sort(), others.sort());
    });

    suite('in an editor', () => {
        /** What VS Code shows outside of the page. */
        let shownErrors: string[];
        let shownWarnings: string[];
        let undoReplacements: (() => void)[];

        setup(() => {
            shownErrors = [];
            shownWarnings = [];
            undoReplacements = [];
            replace(vscode.window, {
                showErrorMessage: (message: string) => { shownErrors.push(message); },
                showWarningMessage: (message: string) => { shownWarnings.push(message); }
            });
        });

        teardown(() => {
            undoReplacements.forEach(undo => undo());
        });

        /** Replaces functions of VS Code until the end of the test. */
        function replace(partOfVSCode: any, functions: object): void {
            const originals = Object.fromEntries(Object.keys(functions).map(name => [name, partOfVSCode[name]]));
            undoReplacements.push(() => Object.assign(partOfVSCode, originals));
            Object.assign(partOfVSCode, functions);
        }

        /** Activates the extension without registering it in VS Code. The user picks the database and enters a key. */
        function activateExtension() {
            const user = { key: KEY };
            const shownMessages: string[] = [];
            const commands: Record<string, () => Promise<void>> = {};
            let provider: any;
            replace(vscode.commands, {
                registerCommand: (name: string, command: () => Promise<void>) => { commands[name] = command; },
                executeCommand: async () => undefined
            });
            replace(vscode.window, {
                registerCustomEditorProvider: (_: string, registered: unknown) => { provider = registered; },
                createTreeView: () => undefined,
                showInputBox: async () => user.key,
                showOpenDialog: async () => [{ scheme: 'file', fsPath: databasePath }],
                showInformationMessage: (message: string) => { shownMessages.push(message); }
            });
            activate({ subscriptions: [] as unknown[] } as vscode.ExtensionContext);
            return { provider, shownMessages, user, connect: commands['sqlite-intelliview-vscode.connectWithKey'] };
        }

        /** The address of an older version of the database, which is encrypted. The path in it is that of the file. */
        function olderVersion() {
            const nothing = () => ({ dispose: () => undefined }) as never;
            const versions = vscode.workspace.registerFileSystemProvider('older-encrypted', {
                readFile: async () => template,
                onDidChangeFile: nothing, watch: nothing, stat: nothing, readDirectory: nothing,
                createDirectory: nothing, writeFile: nothing, delete: nothing, rename: nothing
            });
            undoReplacements.push(() => versions.dispose());
            return { scheme: 'older-encrypted', fsPath: databasePath, toString: () => `older-encrypted:${databasePath}?ref=HEAD` };
        }

        /** Opens an editor as VS Code does, with a page that collects the messages it gets. */
        async function openEditor(provider = new DatabaseEditorProvider({} as vscode.ExtensionContext) as any, uri: object = { scheme: 'file', fsPath: databasePath }) {
            await new Promise(resolve => setImmediate(resolve)); // an editor that was closed before is completely gone then
            const messages: any[] = [];
            const listeners = { message: (_: unknown) => { }, close: () => { }, fileEvent: () => { } };
            provider.getHtmlForWebview = () => '';
            provider.databaseWatcher = {
                addWatcher: (_: string, listener: () => void) => { listeners.fileEvent = listener; },
                removeWatcher: () => { }
            };
            const webview = {
                postMessage: async (message: unknown) => messages.push(message) > 0,
                onDidReceiveMessage: (listener: (message: unknown) => void) => { listeners.message = listener; }
            };
            let isClosed = false;
            const panel = {
                get webview() {
                    if (isClosed) {
                        throw new Error('Webview is disposed');
                    }
                    return webview;
                },
                onDidDispose: (listener: () => void) => { listeners.close = listener; }
            };
            const document = await provider.openCustomDocument(uri);
            await provider.resolveCustomEditor(document, panel);
            const received = (type: string) => messages.filter(message => message.type === type);

            return {
                provider,
                received,
                send: (message: object) => listeners.message({ key: KEY, ...message }),
                /** The page leaves out the key here. */
                query: (query: string) => listeners.message({ type: 'executeQuery', query }),
                connect: () => provider.connectOpenEditor({ scheme: 'file', fsPath: databasePath }, KEY),
                showPeople: () => listeners.message({ type: 'getTableData', tableName: 'people', key: KEY, page: 1, pageSize: 10 }),
                rename: (newName: string) => listeners.message({
                    type: 'updateCellData', tableName: 'people', requestId: newName, key: KEY,
                    rowIdentity: received('tableData')[0].rowIdentities[0], columnName: 'name', newValue: newName
                }),
                waitFor: (type: string, count = 1) => waitUntil(() => received(type).length >= count, `the page received ${count} x ${type}`),
                /** The first name in the table each time it was shown. */
                shownNames: () => received('tableData').map(message => message.data[0][1]),
                fileEvent: () => listeners.fileEvent(),
                close: () => {
                    isClosed = true;
                    listeners.close();
                    setImmediate(() => document.dispose()); // VS Code reports this on its own, after the editor
                }
            };
        }

        test('opens the database once for requests that come at the same time', async () => {
            const editor = await openEditor();
            editor.send({ type: 'requestDatabaseInfo' });
            editor.showPeople();
            editor.send({ type: 'getTableSchema', tableName: 'people' });
            editor.query('SELECT 1');
            await Promise.all(['databaseInfo', 'tableData', 'tableSchema', 'queryResult'].map(type => editor.waitFor(type)));
            assert.strictEqual(program.runs, 1);
            editor.close();
            assertNothingLeft();
        });

        test('answers the page after a reload while the database is being opened', async () => {
            const pause = program.pause('before', 1);
            const editor = await openEditor();
            editor.showPeople();
            await pause.reached();
            editor.send({ type: 'reloadDatabase' });
            pause.end();
            await Promise.all(['databaseReloaded', 'tableData'].map(type => editor.waitFor(type)));
            assert.deepStrictEqual(editor.received('error'), []);
            assert.strictEqual(editor.received('databaseInfo').length, 1);
            editor.close();
            await finishSqlCipherWork();
            assertNothingLeft();
        });

        test('leaves nothing behind when it is closed while the database is being opened', async () => {
            const pause = program.pause('after', 1);
            const editor = await openEditor();
            editor.showPeople();
            await pause.reached();
            const [{ dbService }] = editor.provider.openings.values();
            editor.close();
            pause.end();
            await finishSqlCipherWork(50000);
            assertNothingLeft();
            assert.strictEqual(dbService.db, null);
        });

        test('reads the database anew when it is opened again right after it was closed', async () => {
            const pause = program.pause('after', 1);
            const closedEditor = await openEditor();
            closedEditor.send({ type: 'requestDatabaseInfo' });
            await pause.reached();
            closedEditor.close();
            await service.openDatabase(databasePath, KEY);
            await rename('Zoe');
            const editor = await openEditor(closedEditor.provider);
            editor.showPeople();
            pause.end();
            await editor.waitFor('tableData');
            assert.deepStrictEqual(editor.shownNames(), ['Zoe']);
            // What the closed editor had asked for must not end this connection.
            editor.query('SELECT 1');
            await editor.waitFor('queryResult');
            assert.strictEqual(program.runs, 3 + RUNS_TO_SAVE);
            editor.close();
        });

        test('answers a query without a key when the database has to be read again for it', async () => {
            const editor = await openEditor();
            editor.send({ type: 'requestDatabaseInfo' });
            await editor.waitFor('databaseInfo');
            await service.openDatabase(databasePath, KEY);
            await rename('Zoe');
            editor.fileEvent();
            editor.query('SELECT name FROM people WHERE id = 1');
            await editor.waitFor('queryResult');
            assert.deepStrictEqual(editor.received('queryResult')[0].data, [['Zoe']]);
            assert.deepStrictEqual(editor.received('error'), []);
            editor.close();
        });

        test('goes on with a database that another program has decrypted, and says so once', async () => {
            const editor = await openEditor();
            editor.showPeople();
            await editor.waitFor('tableData');
            for (const [index, name] of ['Zoe', 'Eve'].entries()) {
                fs.writeFileSync(databasePath, await createPlainDatabase(`UPDATE people SET name = '${name}' WHERE id = 1;`));
                editor.fileEvent();
                await editor.waitFor('tableData', index + 2);
            }
            editor.send({ type: 'generateERDiagram' });
            await editor.waitFor('erDiagram');
            assert.deepStrictEqual(editor.received('error'), []);
            assert.strictEqual(editor.received('erDiagram')[0].error, undefined);
            assert.deepStrictEqual(editor.shownNames(), ['Ann', 'Zoe', 'Eve']);
            assert.deepStrictEqual(shownWarnings, ['people.db is no longer encrypted. Edits are saved unencrypted.']);
            editor.close();
        });

        test('says that a database was decrypted when it is opened again without a key', async () => {
            const closedEditor = await openEditor();
            closedEditor.send({ type: 'requestDatabaseInfo' });
            await closedEditor.waitFor('databaseInfo');
            closedEditor.close();
            const editor = await openEditor(closedEditor.provider);
            editor.send({ type: 'requestDatabaseInfo', key: '' });
            await editor.waitFor('error');
            fs.writeFileSync(databasePath, await createPlainDatabase());
            editor.send({ type: 'requestDatabaseInfo', key: '' });
            await editor.waitFor('databaseInfo');
            assert.deepStrictEqual(shownWarnings, ['people.db is no longer encrypted. Edits are saved unencrypted.']);
            editor.close();
        });

        test('says once that a database is not encrypted if the page sends a key', async () => {
            const editor = await openEditor();
            editor.send({ type: 'requestDatabaseInfo', key: '' });
            await editor.waitFor('error');
            // While the page asks for the key, another program decrypts the file.
            const plain = await createPlainDatabase();
            fs.writeFileSync(databasePath, plain);
            editor.send({ type: 'requestDatabaseInfo' });
            editor.showPeople();
            await Promise.all(['databaseInfo', 'tableData'].map(type => editor.waitFor(type)));
            // Then another program writes the file again. It is read while it is missing, empty or not complete yet.
            const interruptions = [
                () => fs.rmSync(databasePath),
                () => fs.writeFileSync(databasePath, ''),
                () => fs.writeFileSync(databasePath, plain.subarray(0, 1000))
            ];
            for (const [index, interrupt] of interruptions.entries()) {
                interrupt();
                editor.send({ type: 'reloadDatabase' });
                await editor.waitFor('error', index + 2);
                fs.writeFileSync(databasePath, plain);
                editor.send({ type: 'requestDatabaseInfo' });
                await editor.waitFor('databaseInfo', index + 2);
            }
            assert.deepStrictEqual(shownWarnings, ['people.db is not encrypted. Edits are saved unencrypted.']);
            editor.close();
        });

        test('says so again if the database was encrypted in between', async () => {
            const plain = await createPlainDatabase();
            fs.writeFileSync(databasePath, plain);
            const closedEditor = await openEditor();
            closedEditor.send({ type: 'requestDatabaseInfo' });
            await closedEditor.waitFor('databaseInfo');
            closedEditor.close();
            fs.writeFileSync(databasePath, template);
            const editor = await openEditor(closedEditor.provider);
            editor.send({ type: 'requestDatabaseInfo', key: '' });
            await editor.waitFor('error');
            fs.writeFileSync(databasePath, plain);
            editor.send({ type: 'requestDatabaseInfo' });
            await editor.waitFor('databaseInfo');
            const message = 'people.db is not encrypted. Edits are saved unencrypted.';
            assert.deepStrictEqual(shownWarnings, [message, message]);
            editor.close();
        });

        test('says nothing about a file if a key is sent for an older version of it', async () => {
            fs.writeFileSync(databasePath, await createPlainDatabase());
            const editor = await openEditor();
            editor.send({ type: 'requestDatabaseInfo', key: '' });
            await editor.waitFor('databaseInfo');
            const older = await openEditor(editor.provider, olderVersion());
            older.send({ type: 'requestDatabaseInfo' });
            await older.waitFor('databaseInfo');
            editor.send({ type: 'getTableData', tableName: 'people', key: '', page: 1, pageSize: 10 });
            await editor.waitFor('tableData');
            assert.deepStrictEqual(shownWarnings, []);
            older.close();
            editor.close();
        });

        for (const [what, changeFile] of Object.entries({
            'is gone': async () => fs.rmSync(databasePath),
            'has another key': async () => {
                await encryptDatabase(await createPlainDatabase(), 'another key', SETTINGS,
                    { queries: [], results: [] }, encryptedPath => fs.copyFileSync(encryptedPath, databasePath));
            }
        })) {
            test(`connects an older version of a file that ${what}`, async () => {
                const { provider, connect, shownMessages } = activateExtension();
                const uri = olderVersion();
                replace(vscode.window, { showOpenDialog: async () => [uri] });
                await changeFile();
                const older = await openEditor(provider, uri);
                await connect();
                assert.deepStrictEqual(shownErrors, []);
                assert.strictEqual(shownMessages.pop(), 'Connected to encrypted database successfully!');
                older.showPeople();
                await older.waitFor('tableData');
                assert.deepStrictEqual(older.shownNames(), ['Ann']);
                older.close();
            });
        }

        test('says nothing about encryption if something else than a database is replaced by one', async () => {
            fs.writeFileSync(databasePath, 'version https://git-lfs.github.com/spec/v1\n');
            const editor = await openEditor();
            editor.send({ type: 'requestDatabaseInfo', key: '' });
            await editor.waitFor('error');
            fs.writeFileSync(databasePath, await createPlainDatabase());
            editor.send({ type: 'requestDatabaseInfo', key: '' });
            await editor.waitFor('databaseInfo');
            assert.deepStrictEqual(shownWarnings, []);
            editor.close();
        });

        test('does not say so of an encrypted database that is closed while a request waits for it', async () => {
            const editor = await openEditor();
            editor.send({ type: 'requestDatabaseInfo' });
            await editor.waitFor('databaseInfo');
            editor.send({ type: 'getTableSchema', tableName: 'people' });
            editor.send({ type: 'reloadDatabase' });
            await editor.waitFor('databaseReloaded');
            assert.deepStrictEqual(shownWarnings, []);
            editor.close();
        });

        test('reads a changed file again before the command connects it, and says how it is open', async () => {
            const { provider, connect, shownMessages } = activateExtension();
            const editor = await openEditor(provider);
            await connect();
            assert.strictEqual(shownMessages.pop(), 'Connected to encrypted database successfully!');
            // No file event tells the editor about this.
            fs.writeFileSync(databasePath, await createPlainDatabase(`UPDATE people SET name = 'Eve' WHERE id = 2;`));
            await connect();
            assert.strictEqual(shownMessages.pop(), 'This database is not encrypted, so it was opened without the key.');
            editor.showPeople();
            await editor.waitFor('tableData');
            editor.rename('Zoe');
            await editor.waitFor('cellUpdateSuccess');
            assert.strictEqual(fs.readFileSync(databasePath).toString('latin1', 0, 15), 'SQLite format 3');
            assert.deepStrictEqual(await namesInFile(), ['Zoe', 'Eve', 'Cleo']);
            editor.close();
        });

        test('waits for an opening before the command looks for changes', async () => {
            for (const newContent of [undefined, await createPlainDatabase(`UPDATE people SET name = 'Eve' WHERE id = 1;`)]) {
                program.reset();
                const editor = await openEditor();
                const pause = program.pause('after', 1);
                editor.send({ type: 'requestDatabaseInfo' });
                await pause.reached();
                if (newContent) {
                    fs.writeFileSync(databasePath, newContent);
                }
                const check = editor.provider.checkForChanges({ scheme: 'file', fsPath: databasePath }, KEY);
                pause.end();
                await check;
                editor.showPeople();
                await editor.waitFor('tableData');
                assert.deepStrictEqual(editor.shownNames(), [newContent ? 'Eve' : 'Ann']);
                assert.deepStrictEqual(editor.received('error'), []);
                assert.strictEqual(program.runs, 1);
                editor.close();
            }
        });

        test('says only in one message that the command opened an unencrypted database', async () => {
            fs.writeFileSync(databasePath, await createPlainDatabase());
            const { provider, connect, shownMessages } = activateExtension();
            const editor = await openEditor(provider);
            await connect();
            assert.strictEqual(shownMessages.pop(), 'This database is not encrypted, so it was opened without the key.');
            assert.deepStrictEqual(shownWarnings, []);
            editor.close();
        });

        test('shows the open table again with the key that was entered for the command', async () => {
            const { provider, user, connect } = activateExtension();
            const editor = await openEditor(provider);
            editor.showPeople();
            await editor.waitFor('tableData');
            user.key = 'another key';
            await encryptDatabase(await createPlainDatabase(`UPDATE people SET name = 'Eve' WHERE id = 1;`), user.key, SETTINGS,
                { queries: [], results: [] }, encryptedPath => fs.copyFileSync(encryptedPath, databasePath));
            await connect();
            assert.deepStrictEqual(editor.received('error'), []);
            assert.deepStrictEqual(editor.shownNames(), ['Ann', 'Eve']);
            editor.close();
        });

        test('says so if the editor cannot open the database that the command connects', async () => {
            const { provider, connect, shownMessages } = activateExtension();
            const editor = await openEditor(provider);
            // The Database Explorer opens it first.
            const pause = program.pause('before', 2);
            const connecting = connect();
            await pause.reached();
            program.setFault('fail');
            pause.end();
            await connecting;
            assert.match(shownErrors.join(), /^Failed to connect the encrypted database editor webview/);
            assert.ok(!shownMessages.includes('Connected to encrypted database successfully!'));
            editor.close();
        });

        test('opens an unencrypted database only once, whether a request has a key or not', async () => {
            fs.writeFileSync(databasePath, await createPlainDatabase());
            const editor = await openEditor();
            editor.query('SELECT 1');
            editor.send({ type: 'requestDatabaseInfo' });
            await waitUntil(() => editor.provider.openings.size === 0, 'the database was open');
            // With two connections, one would save its content over the edits of the other.
            assert.strictEqual(editor.provider.activeConnections.size, 1);
            await editor.waitFor('databaseInfo');
            editor.close();
        });

        test('says that a file is missing, also when the request has a key', async () => {
            const editor = await openEditor();
            fs.rmSync(databasePath);
            editor.send({ type: 'requestDatabaseInfo' });
            await editor.waitFor('error');
            assert.match(editor.received('error')[0].message, /Database file not found/);
            editor.close();
        });

        test('tries a database that could not be opened again only after it has changed', async () => {
            program.setFault('fail');
            const editor = await openEditor();
            editor.showPeople();
            await editor.waitFor('error');
            editor.fileEvent();
            assert.strictEqual(editor.received('externalDatabaseChanged').length, 0);
            fs.appendFileSync(databasePath, 'more');
            editor.fileEvent();
            assert.strictEqual(editor.received('externalDatabaseChanged').length, 1);
            editor.close();
        });

        test('saves an edit that is waiting for the database when VS Code is closing', async () => {
            const editor = await openEditor();
            editor.showPeople();
            await editor.waitFor('tableData');
            // Another program has written to the database. Reading it again begins with this file.
            fs.writeFileSync(`${databasePath}-wal`, 'changes');
            const pause = program.pause('before', 2);
            editor.fileEvent();
            await pause.reached();
            editor.rename('Zoe');
            const closing = finishSqlCipherWork(50000);
            pause.end();
            await closing;
            assert.strictEqual(editor.received('cellUpdateSuccess').length, 1);
            assertNothingLeft();
            editor.close();
        });

        test('completes a save after it was closed', async () => {
            const editor = await openEditor();
            editor.showPeople();
            await editor.waitFor('tableData');
            const pause = program.pause('before', 2);
            editor.rename('Zoe');
            await pause.reached();
            editor.close();
            pause.end();
            assert.deepStrictEqual(await namesInFile(), ['Zoe', 'Ben', 'Cleo']);
            assert.deepStrictEqual(shownErrors, []);
            assertNothingLeft();
        });

        for (const [change, message] of [
            ['a cell', { type: 'updateCellData', requestId: '1', columnName: 'name', newValue: 'Zoe' }],
            ['selected rows', { type: 'deleteRows', requestId: '1' }],
            ['a row', { type: 'deleteRow', rowId: { id: 1 } }]
        ] as const) {
            test(`reports that a change to ${change} was not saved even after it was closed`, async () => {
                const editor = await openEditor();
                editor.showPeople();
                await editor.waitFor('tableData');
                const { rowIdentities } = editor.received('tableData')[0];
                const pause = program.pause('before', 2);
                editor.send({ tableName: 'people', rowIdentity: rowIdentities[0], rowIdentities, ...message });
                await pause.reached();
                editor.close();
                program.setFault('fail');
                pause.end();
                await waitUntil(() => shownErrors.length > 0, 'the failure was reported');
                assert.match(shownErrors[0], /^A change to .+ was not saved\. .*disk I\/O error/);
                assert.doesNotMatch(shownErrors[0], /Failed to restore/);
                assert.ok(fs.readFileSync(databasePath).equals(template));
                assertNothingLeft();
            });
        }

        test('saves an edit that was still waiting for another one when it was closed', async () => {
            const editor = await openEditor();
            editor.showPeople();
            await editor.waitFor('tableData');
            const pause = program.pause('before', 2);
            editor.rename('Zoe');
            editor.rename('Zack');
            await pause.reached();
            editor.close();
            pause.end();
            await finishSqlCipherWork(50000);
            startSqlCipherWork();
            assert.deepStrictEqual(await namesInFile(), ['Zack', 'Ben', 'Cleo']);
            assert.deepStrictEqual(shownErrors, []);
        });

        for (const what of ['reloaded twice', 'closed, opened again and closed']) {
            test(`does not read the database for nobody when it is ${what} while an edit is being saved`, async () => {
                const isReloaded = what === 'reloaded twice';
                const editor = await openEditor();
                editor.showPeople();
                await editor.waitFor('tableData');
                const pause = program.pause('before', 2);
                editor.rename('Zoe');
                await pause.reached();
                let last = editor;
                if (isReloaded) {
                    editor.send({ type: 'reloadDatabase' });
                } else {
                    editor.close();
                    last = await openEditor(editor.provider);
                    last.showPeople();
                }
                const [{ dbService }] = editor.provider.openings.values();
                if (isReloaded) {
                    editor.send({ type: 'reloadDatabase' });
                } else {
                    last.close();
                }
                pause.end();
                await finishSqlCipherWork(50000);
                startSqlCipherWork();
                assert.strictEqual(dbService.db, null, 'nobody would ever close this database');
                assert.strictEqual(program.runs, (isReloaded ? 2 : 1) + RUNS_TO_SAVE);
                assert.deepStrictEqual(await namesInFile(), ['Zoe', 'Ben', 'Cleo']);
                editor.provider.closeConnection(databasePath);
            });
        }

        /**
         * An editor whose database is being read again, because the user has asked for it. An edit is waiting
         * for that, and there is text in an open cell of the same row, which the edit gives another key.
         */
        async function editWhileReading({ key = KEY as string | undefined, isSaving = false } = {}) {
            const editor = await openEditor();
            await editor.provider.connectOpenEditor(databasePath, KEY);
            editor.send({ type: 'getTableData', tableName: 'people', page: 1, pageSize: 10, key });
            await editor.waitFor('tableData');
            const { rowIdentities } = editor.received('tableData')[0];
            const ben = { tableName: 'people', rowIdentity: rowIdentities[1], key };
            const pause = program.pause('before', 2);
            if (isSaving) {
                editor.send({ type: 'updateCellData', requestId: '1', ...ben, rowIdentity: rowIdentities[0], columnName: 'name', newValue: 'Zoe' });
                await pause.reached();
            }
            editor.send({ type: 'reloadDatabase' });
            await pause.reached();
            const [{ dbService }] = editor.provider.openings.values();
            editor.send({ type: 'updateCellData', requestId: '2', ...ben, columnName: 'id', expectedValue: 2, newValue: '7' });
            editor.send({ type: 'openCellsChanged', edits: [{ ...ben, columnName: 'name', expectedValue: 'Ben', newValue: 'Bob' }], pendingRequests: ['2'] });
            return { ...editor, pause, dbService, rowIdentities };
        }
        const NUMBERED_NAME = `id || ' ' || name`;

        for (const [from, key] of [['the page', KEY], ['a command', undefined]]) {
            for (const [when, isSaving] of [['is read again', false], ['waits to be read again after a save', true]] as const) {
                test(`saves everything, and forgets a key from ${from}, when it is closed while the database ${when}`, async () => {
                    const editor = await editWhileReading({ key, isSaving });
                    editor.send({ type: 'deleteRows', tableName: 'people', requestId: '3', rowIdentities: [editor.rowIdentities[2]], key });
                    editor.close();
                    editor.pause.end();
                    await finishSqlCipherWork(50000);
                    startSqlCipherWork();
                    assert.deepStrictEqual(shownErrors, []);
                    // It is read twice. Another connection for the last changes would read it once more.
                    assert.strictEqual(program.runs, 2 + (isSaving ? 4 : 3) * RUNS_TO_SAVE);
                    assert.deepStrictEqual(await namesInFile(NUMBERED_NAME), [isSaving ? '1 Zoe' : '1 Ann', '7 Bob']);
                    assert.strictEqual(editor.dbService.db, null);
                    assert.strictEqual(editor.provider.activeConnections.size, 0);

                    const next = await openEditor(editor.provider);
                    next.send({ type: 'requestDatabaseInfo', key: undefined });
                    await next.waitFor('error');
                    // The file does not open without its key. One from the stand-in begins with readable text, so it does not look encrypted.
                    assert.match(next.received('error')[0].message, /Please provide the SQLCipher key|does not appear to be a valid SQLite database/);
                    next.close();
                });
            }
        }

        for (const [what, key] of [['does not know the key', undefined], ['has a wrong key', 'wrong']]) {
            test(`saves everything when it is reloaded and closed while the database is read again, and its page ${what}`, async () => {
                const editor = await editWhileReading({ key });
                editor.send({ type: 'reloadDatabase' });
                editor.close();
                editor.pause.end();
                await finishSqlCipherWork(50000);
                startSqlCipherWork();
                assert.deepStrictEqual(shownErrors, []);
                assert.deepStrictEqual(await namesInFile(NUMBERED_NAME), ['1 Ann', '3 Cleo', '7 Bob']);
                assert.strictEqual(editor.provider.activeConnections.size, 0);
            });
        }

        for (const [what, change, names] of [
            ['an edit', { type: 'updateCellData', columnName: 'name', newValue: 'Bob' }, ['Ann', 'Bob', 'Cleo']],
            ['a deletion', { type: 'deleteRows' }, ['Ann', 'Cleo']]
        ] as const) {
            test(`completes ${what} that was waiting for the database when it was closed, without reading it once more`, async () => {
                const editor = await openEditor();
                editor.showPeople();
                await editor.waitFor('tableData');
                const rowIdentity = editor.received('tableData')[0].rowIdentities[1];
                const pause = program.pause('before', 2);
                editor.send({ type: 'reloadDatabase' });
                await pause.reached();
                editor.send({ tableName: 'people', requestId: '1', rowIdentity, rowIdentities: [rowIdentity], ...change });
                editor.close();
                pause.end();
                await finishSqlCipherWork(50000);
                startSqlCipherWork();
                assert.strictEqual(program.runs, 2 + RUNS_TO_SAVE);
                assert.deepStrictEqual(await namesInFile(), names);
                assert.deepStrictEqual(shownErrors, []);
            });
        }

        test('saves everything when VS Code is closing while the database is read again', async () => {
            const editor = await editWhileReading();
            const closing = closeVsCode(editor);
            editor.pause.end();
            await closing;
            assertNothingLeft();
            startSqlCipherWork();
            assert.deepStrictEqual(await namesInFile(NUMBERED_NAME), ['1 Ann', '3 Cleo', '7 Bob']);
            editor.close();
        });

        for (const what of ['whose page is loaded anew', 'that is closed and opened again']) {
            test(`goes on with everything that was typed in an editor ${what} while the database is read again`, async () => {
                const editor = await editWhileReading();
                let next: Pick<typeof editor, 'send' | 'received' | 'waitFor' | 'close'> = editor;
                if (what === 'that is closed and opened again') {
                    editor.close();
                    next = await openEditor(editor.provider);
                }
                const answers = next.received('databaseInfo').length;
                next.send({ type: 'requestDatabaseInfo', pageLoaded: true });
                editor.pause.end();
                await next.waitFor('databaseInfo', answers + (next === editor ? 2 : 1)); // one more is for the page before
                const count = next.received('tableData').length;
                next.send({ type: 'getTableData', tableName: 'people', page: 1, pageSize: 10 });
                await next.waitFor('tableData', count + 1);
                const { data, rowIdentities } = next.received('tableData')[count];
                assert.deepStrictEqual(data, [[1, 'Ann'], [3, 'Cleo'], [7, 'Bob']]);
                assert.strictEqual(editor.provider.activeConnections.size, 1);

                next.send({ type: 'updateCellData', tableName: 'people', requestId: '3', rowIdentity: rowIdentities[1], columnName: 'name', newValue: 'Clea' });
                await waitUntil(() => next.received('cellUpdateSuccess').some(({ requestId }) => requestId === '3'), 'the last edit was saved');
                assert.deepStrictEqual(await namesInFile(NUMBERED_NAME), ['1 Ann', '3 Clea', '7 Bob']);
                assert.deepStrictEqual(shownErrors, []);
                next.close();
            });
        }

        test('reports what could not be saved when it is closed and opened again, and the database cannot be read any more', async () => {
            const editor = await editWhileReading();
            editor.close();
            const next = await openEditor(editor.provider);
            next.showPeople();
            program.setFault('fail');
            editor.pause.end();
            await next.waitFor('error');
            assert.strictEqual(shownErrors.length, 2);
            shownErrors.forEach(message => assert.match(message, /^A change to .+ was not saved\. .*disk I\/O error/));
            next.close();
        });

        /** VS Code calls deactivate() and ends the extension after five seconds, whether it has finished or not. */
        async function closeVsCode(editor: any): Promise<void> {
            const providers = DatabaseEditorProvider as any, { activeProvider } = providers;
            providers.activeProvider = editor.provider;
            let timer: NodeJS.Timeout | undefined;
            try {
                await Promise.race([
                    deactivate(),
                    new Promise(resolve => { timer = setTimeout(resolve, 5000); })
                ]);
            } finally {
                clearTimeout(timer);
                providers.activeProvider = activeProvider;
            }
        }
        const typeName = (editor: any, name: string) => editor.send({
            type: 'openCellsChanged', edits: [{
                tableName: 'people', rowIdentity: editor.received('tableData')[0].rowIdentities[0], columnName: 'name', newValue: name, key: KEY
            }], pendingRequests: []
        });

        test('saves the text of an open cell when VS Code is closing', async () => {
            const editor = await openEditor();
            editor.showPeople();
            await editor.waitFor('tableData');
            typeName(editor, 'Zoe');
            await closeVsCode(editor);
            assertNothingLeft();
            startSqlCipherWork();
            assert.deepStrictEqual(await namesInFile(), ['Zoe', 'Ben', 'Cleo']);
            editor.close();
        });

        test('leaves no decrypted copy when VS Code does not wait until the text of an open cell is saved', async () => {
            const editor = await openEditor();
            editor.showPeople();
            await editor.waitFor('tableData');
            const pause = program.pause('before', 2);
            typeName(editor, 'Zoe');
            await closeVsCode(editor);
            const left = fs.readdirSync(tempDir);
            pause.end();
            assert.deepStrictEqual(left, []);
            assert.ok(fs.readFileSync(databasePath).equals(template));
            editor.close();
        });

        test('does not take its own reading and saving for a change from outside', async () => {
            const pause = program.pause('before', 1);
            const editor = await openEditor();
            editor.showPeople();
            await pause.reached();
            // This is what sqlcipher does when it reads a database in WAL mode.
            fs.writeFileSync(`${databasePath}-wal`, '');
            editor.fileEvent();
            pause.end();
            await editor.waitFor('tableData');
            editor.fileEvent();
            fs.rmSync(`${databasePath}-wal`, { force: true });
            editor.fileEvent();
            editor.rename('Zoe');
            await editor.waitFor('cellUpdateSuccess');
            editor.fileEvent();
            await new Promise(resolve => setTimeout(resolve, 50));
            assert.deepStrictEqual(editor.received('externalDatabaseChanged'), []);
            assert.strictEqual(program.runs, 1 + RUNS_TO_SAVE);
            editor.close();
        });

        test('shows what another program has changed', async () => {
            const editor = await openEditor();
            editor.showPeople();
            await editor.waitFor('tableData');
            await service.openDatabase(databasePath, KEY);
            await rename('Zoe');
            editor.fileEvent();
            await editor.waitFor('tableData', 2);
            assert.deepStrictEqual(editor.shownNames(), ['Ann', 'Zoe']);
            assert.strictEqual(editor.received('externalDatabaseChanged').length, 1);
            editor.close();
        });

        test('needs a key that was entered as a command only once', async () => {
            const editor = await openEditor();
            await editor.connect();
            // The page does not know it.
            editor.send({ type: 'getTableData', tableName: 'people', key: undefined, page: 1, pageSize: 10 });
            await editor.waitFor('tableData');
            await service.openDatabase(databasePath, KEY);
            await rename('Zoe');
            editor.fileEvent();
            await editor.waitFor('tableData', 2);
            assert.deepStrictEqual(editor.shownNames(), ['Ann', 'Zoe']);
            assert.deepStrictEqual(editor.received('error'), []);
            editor.close();
        });

        test('shows a database that is changed while it is being opened, and then the change', async () => {
            const pause = program.pause('after', 1);
            const editor = await openEditor();
            editor.showPeople();
            await pause.reached();
            await service.openDatabase(databasePath, KEY);
            await rename('Zoe');
            editor.fileEvent();
            pause.end();
            await editor.waitFor('tableData', 2);
            assert.deepStrictEqual(editor.shownNames(), ['Ann', 'Zoe']);
            editor.close();
        });
    });
});

function findProgram(name: string): string | undefined {
    const files = (process.env.PATH ?? '').split(path.delimiter).map(folder => path.join(folder, name));
    return files.find(file => fs.existsSync(file));
}

/** A database with the kinds of tables that need care when it is copied. */
async function createPlainDatabase(change = ''): Promise<Uint8Array> {
    const SQL = await initSqlJs({
        locateFile: file => path.join(__dirname, '..', '..', 'node_modules', 'sql.js', 'dist', file)
    });
    const database = new SQL.Database();
    try {
        database.exec(`
            CREATE TABLE people(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT);
            INSERT INTO people(name) VALUES ('Ann'), ('Ben'), ('Cleo');
            CREATE TABLE "odd ""name"""(a, b, PRIMARY KEY(a, b)) WITHOUT ROWID;
            INSERT INTO "odd ""name""" VALUES (1, 'x'), (1, 'y');
            CREATE INDEX people_by_name ON people(name) WHERE id > 1;
            CREATE VIEW first_names AS SELECT name FROM people;
            CREATE TRIGGER people_deleted AFTER DELETE ON people BEGIN SELECT 1; END;
            CREATE VIRTUAL TABLE notes USING fts3(body);
            INSERT INTO notes VALUES ('a note');
            ${change}
        `);
        return database.export();
    } finally {
        database.close();
    }
}

function assertOnlyUserCanRead(directory: string): void {
    const names = fs.readdirSync(directory, { recursive: true, encoding: 'utf8' });
    assert.ok(names.length > 0, 'There should be a decrypted copy at this moment');
    for (const name of names) {
        const { mode } = fs.statSync(path.join(directory, name));
        assert.strictEqual(mode & 0o077, 0, `Others can open ${name}, its mode is ${(mode & 0o777).toString(8)}`);
    }
}
