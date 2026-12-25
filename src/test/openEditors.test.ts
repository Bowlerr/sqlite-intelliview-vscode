import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { inspect } from 'util';
import * as vscode from 'vscode';
import { DatabaseEditorProvider } from '../databaseEditorProvider';
import { DatabaseWatcher } from '../databaseWatcher';

const initSqlJs = require('sql.js');

type Message = Record<string, any>;

/** An open editor, as its page sees it. */
interface Editor {
    messages: Message[];
    send(message: Message): void;
    /** The first message of this type that is still to come, or one that has come since the last `messages.length = 0`. */
    answer(type: string, fits?: (message: Message) => boolean): Promise<Message>;
    showTable(tableName: string): Promise<Message>;
    close(): void;
}

suite('Several editors of one database', function () {
    this.timeout(30000);
    let SQL: any;
    let folder: string;
    let databasePath: string;
    let provider: any;
    let documents: Map<string, { document: vscode.CustomDocument; editors: number }>;
    let watchers: Map<string, () => void>;
    let olderVersions: vscode.Disposable;

    suiteSetup(async () => {
        SQL = await initSqlJs({ locateFile: (file: string) => path.join(__dirname, '..', '..', 'node_modules', 'sql.js', 'dist', file) });
        const nothing = () => ({ dispose: () => undefined }) as never;
        olderVersions = vscode.workspace.registerFileSystemProvider('older', {
            readFile: async uri => (uri as unknown as { content: Uint8Array }).content,
            onDidChangeFile: nothing, watch: nothing, stat: nothing, readDirectory: nothing,
            createDirectory: nothing, writeFile: nothing, delete: nothing, rename: nothing
        });
    });

    suiteTeardown(() => olderVersions.dispose());

    setup(() => {
        folder = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlite-intelliview-editors-'));
        databasePath = path.join(folder, 'test.sqlite');
        change("CREATE TABLE people(id INTEGER PRIMARY KEY, name); INSERT INTO people VALUES (1,'one'),(2,'two'); CREATE TABLE visits(id INTEGER PRIMARY KEY)");
        provider = new DatabaseEditorProvider({} as vscode.ExtensionContext);
        provider.getHtmlForWebview = () => '';
        provider.databaseWatcher = {
            addWatcher: (filePath: string, onChange: () => void) => watchers.has(filePath) || watchers.set(filePath, onChange),
            removeWatcher: (filePath: string) => watchers.delete(filePath),
            disposeAll: () => watchers.clear()
        };
        watchers = new Map();
        documents = new Map();
    });

    teardown(() => {
        provider.dispose?.();
        fs.rmSync(folder, { recursive: true, force: true });
    });

    /** What another program does. */
    function change(sql: string): Buffer {
        const db = new SQL.Database(fs.existsSync(databasePath) ? fs.readFileSync(databasePath) : undefined);
        db.exec(sql);
        const content = Buffer.from(db.export());
        db.close();
        fs.writeFileSync(databasePath, content);
        return content;
    }

    /** What VS Code does after that, as long as something watches the file. */
    function reportChange(): void {
        watchers.get(databasePath)?.();
    }

    function readNames(): unknown[] {
        const db = new SQL.Database(fs.readFileSync(databasePath));
        const [names] = db.exec('SELECT name FROM people');
        db.close();
        return names.values.flat();
    }

    const file = () => ({ scheme: 'file', fsPath: databasePath, toString: () => `file://${databasePath}` });
    /** The older side of a Source Control diff has the path of the file too. */
    const olderVersion = (content: Buffer) => ({ scheme: 'older', fsPath: databasePath, toString: () => `older:${databasePath}?ref=HEAD`, content });

    /** Open an editor like VS Code: editors of the same address share a document, which ends with the last of them. */
    async function open(uri: { toString(): string }, tableName = 'people'): Promise<Editor> {
        const address = uri.toString();
        const shared = documents.get(address) ?? { document: await provider.openCustomDocument(uri, {}, undefined), editors: 0 };
        documents.set(address, shared);
        shared.editors++;
        const messages: Message[] = [];
        let receive!: (message: Message) => void;
        let disposed!: () => void;
        let isClosed = false;
        const webview = {
            postMessage: async (message: Message) => messages.push(message),
            onDidReceiveMessage: (handler: typeof receive) => { receive = handler; }
        };
        await provider.resolveCustomEditor(shared.document, {
            get webview() {
                assert.ok(!isClosed, 'Webview is disposed');
                return webview;
            },
            onDidDispose: (handler: typeof disposed) => { disposed = handler; }
        }, undefined);
        const editor: Editor = {
            messages,
            send: message => receive(message),
            async answer(type, fits = () => true) {
                for (const giveUp = Date.now() + 8000; ;) {
                    const message = messages.find(candidate => candidate.type === type && fits(candidate));
                    if (message) { return message; }
                    assert.ok(Date.now() < giveUp, `No fitting ${type} among ${messages.map(candidate => candidate.type)}`);
                    await new Promise(resolve => setTimeout(resolve, 5));
                }
            },
            async showTable(name) {
                editor.send({ type: 'getTableData', tableName: name, page: 1, pageSize: 10 });
                const rows = await editor.answer('tableData', message => message.tableName === name);
                if (!rows.totalRowsKnown) { await editor.answer('tableRowCount', message => message.tableName === name); }
                messages.length = 0;
                return rows;
            },
            close() {
                isClosed = true;
                disposed();
                if (--shared.editors === 0) {
                    shared.document.dispose();
                    documents.delete(address);
                }
            }
        };
        editor.send({ type: 'requestDatabaseInfo' });
        await editor.answer('databaseInfo');
        await editor.showTable(tableName);
        return editor;
    }

    const names = (message: Message) => message.data.map((row: unknown[]) => row[1]);
    const editOfFirst = (rows: Message, newValue: string, columnName = 'name') => ({
        type: 'updateCellData', tableName: rows.tableName, requestId: newValue, rowIdentity: rows.rowIdentities[0], columnName, newValue,
        expectedValue: rows.data[0][rows.columns.indexOf(columnName)], expectedRow: rows.columns.map((name: string, index: number) => [name, rows.data[0][index]])
    });

    test('an editor still shows changes by another program after a diff of the file was closed', async () => {
        const editor = await open(file());
        const older = await open(olderVersion(fs.readFileSync(databasePath)));
        const newer = await open(file());
        older.close();
        newer.close();

        change("UPDATE people SET name = 'changed' WHERE id = 1");
        reportChange();
        assert.deepStrictEqual(names(await editor.answer('tableData')), ['changed', 'two']);
    });

    test('a file is watched whatever characters are in its name', () => {
        const patterns: string[] = [];
        const { createFileSystemWatcher } = vscode.workspace;
        const watcher = new DatabaseWatcher();
        Object.assign(vscode.workspace, {
            createFileSystemWatcher: (glob: vscode.RelativePattern) => {
                patterns.push(glob.pattern);
                return createFileSystemWatcher(glob);
            }
        });
        try {
            watcher.addWatcher(path.join(folder, 'copy [1] {a,b}.sqlite'), () => undefined);
        } finally {
            Object.assign(vscode.workspace, { createFileSystemWatcher });
            watcher.disposeAll();
        }
        assert.strictEqual(patterns[0], 'copy ?1? ?a,b?.sqlite');
    });

    test('changes by another program are shown if a folder in the path is a symbolic link', async () => {
        const target = path.join(fs.realpathSync(folder), 'target');
        fs.mkdirSync(target);
        fs.symlinkSync(target, path.join(folder, 'link'), 'junction');
        databasePath = path.join(folder, 'link', 'test.sqlite');
        change("CREATE TABLE people(id INTEGER PRIMARY KEY, name); INSERT INTO people VALUES (1,'one')");
        // Inside a workspace, VS Code reports a change only to those who watch the file where it really is.
        const reports = new Map<string, (uri: { fsPath: string }) => void>();
        const { createFileSystemWatcher } = vscode.workspace;
        const nothing = () => undefined;
        Object.assign(vscode.workspace, {
            createFileSystemWatcher: ({ baseUri, pattern }: vscode.RelativePattern) => ({
                onDidChange: (report: (uri: { fsPath: string }) => void) => reports.set(path.join(String(baseUri.fsPath ?? baseUri), pattern), report),
                onDidCreate: nothing, onDidDelete: nothing, dispose: nothing
            })
        });
        provider.databaseWatcher = new DatabaseWatcher();
        try {
            const editor = await open(file());
            change("UPDATE people SET name = 'changed'");
            const changed = path.join(target, 'test.sqlite');
            reports.get(changed)?.({ fsPath: changed });
            assert.deepStrictEqual(names(await editor.answer('tableData')), ['changed']);
        } finally {
            Object.assign(vscode.workspace, { createFileSystemWatcher });
        }
    });

    test('a key that is entered as a command reaches every editor of that version, and no other', async () => {
        const [older, first, second] = [await open(olderVersion(fs.readFileSync(databasePath))), await open(file()), await open(file())];
        assert.strictEqual(await provider.connectOpenEditor(file(), 'key'), true);
        assert.deepStrictEqual([older, first, second].map(editor => editor.messages.map(message => message.type)), [[], ['databaseInfo'], ['databaseInfo']]);
        assert.strictEqual(await provider.connectOpenEditor(olderVersion(Buffer.alloc(0)), 'key'), true);
        assert.deepStrictEqual(older.messages.map(message => message.type), ['databaseInfo']);
        older.close();
        assert.strictEqual(await provider.connectOpenEditor(olderVersion(Buffer.alloc(0)), 'key'), false);
    });

    test('each editor shows its own table again after a change by another program', async () => {
        const first = await open(file());
        const second = await open(file(), 'visits');
        change("UPDATE people SET name = 'changed' WHERE id = 1; INSERT INTO visits VALUES (7)");
        reportChange();
        assert.deepStrictEqual(names(await first.answer('tableData')), ['changed', 'two']);
        const visits = await second.answer('tableData');
        assert.deepStrictEqual([visits.tableName, visits.data, visits.totalRows, visits.preserveEditing], ['visits', [[7]], 1, true]);
        assert.deepStrictEqual([first, second].map(editor => editor.messages.filter(message => message.type === 'tableData').length), [1, 1]);
    });

    test('an edit or a deletion in one editor is shown in the others, together with what another program has changed', async () => {
        const first = await open(file());
        const second = await open(file());
        const third = await open(file(), 'visits');
        const rows = await second.showTable('people');

        change('INSERT INTO visits VALUES (7)');
        first.send(editOfFirst(rows, 'edited'));
        await first.answer('cellUpdateSuccess');
        assert.deepStrictEqual(names(await second.answer('tableData')), ['edited', 'two']);
        assert.deepStrictEqual((await third.answer('tableData')).data, [[7]]);
        assert.deepStrictEqual(names(await first.answer('tableData')), ['edited', 'two']);

        second.messages.length = third.messages.length = 0;
        change('INSERT INTO visits VALUES (8)');
        first.send({ type: 'deleteRows', tableName: 'people', requestId: 'deletion', rowIdentities: [rows.rowIdentities[1]], expectedRows: [rows.data[1]] });
        assert.strictEqual((await first.answer('deleteRowsSuccess')).totalRows, 1);
        assert.deepStrictEqual(names(await second.answer('tableData')), ['edited']);
        assert.deepStrictEqual((await third.answer('tableData')).data, [[7], [8]]);
        assert.deepStrictEqual(readNames(), ['edited']);
    });

    test('a log does not say what a cell holds', async () => {
        const editor = await open(file());
        const rows = await editor.showTable('people');
        change("UPDATE people SET name = 'secret' WHERE id = 1");
        const logged: unknown[] = [];
        // VS Code does not let a test replace the functions of the console.
        const log = (...args: unknown[]) => { logged.push(...args); };
        Object.assign(provider, { debugLog: log, debugWarn: log, debugError: log });
        editor.send(editOfFirst(rows, 'edited'));
        assert.match((await editor.answer('cellUpdateError')).message, /secret/);
        const text = inspect(logged, { depth: null, maxArrayLength: null, maxStringLength: null });
        assert.match(text, /Cell update failed/);
        assert.doesNotMatch(text, /secret/);
        editor.close();
    });

    test('the older side of a diff shows its own content and changes nothing', async () => {
        const before = fs.readFileSync(databasePath);
        const editor = await open(file());
        change("UPDATE people SET name = 'changed' WHERE id = 1");
        const older = await open(olderVersion(before));
        const rows = await older.showTable('people');
        assert.deepStrictEqual(names(rows), ['one', 'two']);
        assert.deepStrictEqual([rows.editable, rows.deletable], [false, false]);
        assert.match(rows.editError, /another version of the file/);

        const saved = fs.readFileSync(databasePath);
        older.send(editOfFirst(rows, 'edited'));
        assert.match((await older.answer('cellUpdateError')).message, /another version of the file/);
        older.send({ type: 'deleteRows', tableName: 'people', requestId: 'deletion', rowIdentities: rows.rowIdentities, expectedRows: rows.data });
        assert.match((await older.answer('deleteRowsError')).message, /another version of the file/);
        older.send({ type: 'executeQuery', query: "UPDATE people SET name = 'by a query'" });
        await older.answer('queryResult');
        assert.deepStrictEqual(fs.readFileSync(databasePath), saved);

        older.messages.length = editor.messages.length = 0;
        reportChange();
        assert.deepStrictEqual(names(await editor.answer('tableData')), ['changed', 'two']);
        assert.deepStrictEqual(older.messages, []);
        older.close();
        assert.deepStrictEqual(names(await editor.showTable('people')), ['changed', 'two']);
    });

    test('a refused edit tells the page the new value, and the next one replaces it', async () => {
        const editor = await open(file());
        const rows = await editor.showTable('people');
        change("UPDATE people SET name = 'theirs' WHERE id = 1; INSERT INTO people VALUES (3, 'three')");
        editor.send(editOfFirst(rows, 'mine'));
        const refusal = await editor.answer('cellUpdateError');
        assert.deepStrictEqual([refusal.outdated, refusal.currentValue, refusal.currentValueIsLargeInteger], [true, 'theirs', false]);
        assert.match(refusal.message, /^This cell was changed to "theirs" meanwhile\. Nothing was saved\./);
        const current = await editor.answer('tableData');
        assert.deepStrictEqual([names(current), current.preserveEditing], [['theirs', 'two', 'three'], true]);
        assert.deepStrictEqual(readNames(), ['theirs', 'two', 'three']);

        editor.send({ ...editOfFirst(rows, 'mine again'), expectedValue: refusal.currentValue });
        await editor.answer('cellUpdateSuccess');
        assert.deepStrictEqual(readNames(), ['mine again', 'two', 'three']);
    });

    test('a row that may be another one by now is edited with what the page gets with the question', async () => {
        change("CREATE TABLE tasks(id INTEGER PRIMARY KEY, title, status); INSERT INTO tasks VALUES (1,'Call Ben','todo'),(2,'Write report','todo')");
        const editor = await open(file(), 'tasks');
        const rows = await editor.showTable('tasks');
        change("DELETE FROM tasks WHERE id = 2; INSERT INTO tasks(title, status) VALUES ('Pay rent', 'todo')");
        const edit = { type: 'updateCellData', tableName: 'tasks', columnName: 'status', newValue: 'done' };
        const expectedRow = rows.columns.map((column: string, index: number) => [column, rows.data[1][index]]);
        editor.send({ ...edit, requestId: 'first', rowIdentity: rows.rowIdentities[1], expectedValue: 'todo', expectedRow });
        const refusal = await editor.answer('cellUpdateError');
        assert.deepStrictEqual([refusal.outdated, refusal.mayBeOtherRow, refusal.message],
            [true, true, 'This row was changed meanwhile, or another row has taken its place: its "title" is now "Pay rent". Nothing was saved.']);
        assert.deepStrictEqual(refusal.changedColumns, ['title']);
        const inBetween = await editor.answer('tableData');
        assert.deepStrictEqual(inBetween.data[1], [2, 'Pay rent', 'todo']);

        change("INSERT INTO visits VALUES (7)");
        editor.send({ ...edit, requestId: 'second', rowIdentity: refusal.rowIdentity, expectedValue: refusal.currentValue, expectedRow: refusal.row });
        await editor.answer('cellUpdateSuccess');
        const current = await editor.answer('tableData', message => message !== inBetween);
        assert.deepStrictEqual(current.data[1], [2, 'Pay rent', 'done']);
    });

    test('what the user has saved in one editor is no reason to ask in another one that still shows the old row', async () => {
        change("CREATE TABLE tasks(id INTEGER PRIMARY KEY, title, status); INSERT INTO tasks VALUES (1,'Write report','todo')");
        const [first, second] = [await open(file(), 'tasks'), await open(file(), 'tasks')];
        const rows = await second.showTable('tasks');
        first.send(editOfFirst(rows, 'Send report', 'title'));
        await first.answer('cellUpdateSuccess');
        change('INSERT INTO visits VALUES (7)');
        second.send(editOfFirst(rows, 'done', 'status'));
        await second.answer('cellUpdateSuccess');
        assert.deepStrictEqual((await first.answer('tableData', ({ data }) => data[0][2] === 'done')).data, [[1, 'Send report', 'done']]);
    });

    test('but it does not hide from the other one that another row has taken its place', async () => {
        change("CREATE TABLE tasks(id INTEGER PRIMARY KEY, title, status); INSERT INTO tasks VALUES (1,'Write report','todo')");
        const [first, second] = [await open(file(), 'tasks'), await open(file(), 'tasks')];
        const oldRows = await second.showTable('tasks');
        change("DELETE FROM tasks; INSERT INTO tasks(title, status) VALUES ('Pay rent','todo')");
        reportChange();
        first.send(editOfFirst(await first.answer('tableData'), 'Pay the rent', 'title'));
        await first.answer('cellUpdateSuccess');
        second.send(editOfFirst(oldRows, 'done', 'status'));
        assert.strictEqual((await second.answer('cellUpdateError')).message,
            'This row was changed meanwhile, or another row has taken its place: its "title" is now "Pay the rent". Nothing was saved.');
    });

    test('an open cell is saved when its editor is closed, although the user has replaced a newer value beside it', async () => {
        change("CREATE TABLE tasks(id INTEGER PRIMARY KEY, title, status); INSERT INTO tasks VALUES (1,'Write report','todo')");
        const editor = await open(file(), 'tasks');
        const rows = await editor.showTable('tasks'), edit = editOfFirst(rows, 'Send report', 'title');
        editor.send({ type: 'openCellsChanged', edits: [editOfFirst(rows, 'done', 'status')], pendingRequests: [] });
        change("UPDATE tasks SET title = 'Write the report'");
        editor.send(edit);
        const { rowIdentity, row, currentValue } = await editor.answer('cellUpdateError');
        editor.send({ ...edit, rowIdentity, expectedRow: row, expectedValue: currentValue });
        await editor.answer('cellUpdateSuccess');
        editor.send({ type: 'openCellsChanged', edits: [editOfFirst(rows, 'done', 'status')], pendingRequests: [] });
        editor.close();
        assert.deepStrictEqual((await (await open(file(), 'visits')).showTable('tasks')).data, [[1, 'Send report', 'done']]);
    });

    test('a refused deletion says so without an introduction, and shows the current rows', async () => {
        const editor = await open(file());
        const rows = await editor.showTable('people');
        change("UPDATE people SET name = 'theirs' WHERE id = 1");
        editor.send({ type: 'deleteRows', tableName: 'people', requestId: 'deletion', rowIdentities: rows.rowIdentities, expectedRows: rows.data });
        assert.strictEqual((await editor.answer('deleteRowsError')).message,
            'A selected row was changed or deleted meanwhile. Nothing was deleted, and the table shows the current rows.');
        assert.deepStrictEqual(names(await editor.answer('tableData')), ['theirs', 'two']);
        assert.deepStrictEqual(readNames(), ['theirs', 'two']);
    });

    test('an edit is saved even if its editor is closed at once', async () => {
        const editor = await open(file());
        const rows = await editor.showTable('people');
        change('INSERT INTO visits VALUES (7)');
        editor.send(editOfFirst(rows, 'edited'));
        await new Promise(resolve => setImmediate(resolve));
        editor.close();
        const reopened = await open(file(), 'visits');
        for (let tries = 0; readNames()[0] !== 'edited' && tries < 500; tries++) {
            await new Promise(resolve => setTimeout(resolve, 10));
        }
        assert.deepStrictEqual(readNames(), ['edited', 'two']);
        assert.deepStrictEqual((await reopened.showTable('visits')).data, [[7]]);
    });

    test('an edit is shown even if the database is reloaded right after it', async () => {
        const editor = await open(file());
        const rows = await editor.showTable('people');
        editor.send(editOfFirst(rows, 'edited'));
        await new Promise(resolve => setImmediate(resolve));
        editor.send({ type: 'reloadDatabase' });
        await editor.answer('databaseReloaded');
        editor.messages.length = 0;
        assert.deepStrictEqual(names(await editor.showTable('people')), ['edited', 'two']);
        assert.deepStrictEqual(readNames(), ['edited', 'two']);
    });

    test('a reload in one editor shows a change in the others too, even if nothing has reported it', async () => {
        const [editor, other] = [await open(file()), await open(file())];
        change("UPDATE people SET name = 'theirs' WHERE id = 2");
        editor.send({ type: 'reloadDatabase' });
        assert.deepStrictEqual(names(await other.answer('tableData')), ['one', 'theirs']);
        reportChange();
        assert.deepStrictEqual(names(await editor.showTable('people')), ['one', 'theirs']);
    });

    test('so does one in an editor that is closed before the reload is over', async () => {
        const [editor, other] = [await open(file()), await open(file())];
        change("UPDATE people SET name = 'theirs' WHERE id = 2");
        editor.send({ type: 'reloadDatabase' });
        editor.close();
        assert.deepStrictEqual(names(await other.answer('tableData')), ['one', 'theirs']);
    });

    for (const [what, request] of Object.entries<(rows: Message) => Message>({
        'an edit': rows => editOfFirst(rows, '2', 'id'),
        'a deletion': rows => ({ type: 'deleteRows', tableName: 'locked', requestId: 'delete', rowIdentities: rows.rowIdentities })
    })) {
        test(`${what} that is refused shows the rows of the others again if it was the first to open the file after that could not be read`, async () => {
            change(`CREATE TABLE locked(id INTEGER PRIMARY KEY, name); INSERT INTO locked VALUES (1,'one'),(2,'two');
                CREATE TRIGGER kept BEFORE DELETE ON locked BEGIN SELECT raise(ABORT, 'kept'); END`);
            const [editor, other] = [await open(file(), 'locked'), await open(file())];
            const rows = await editor.showTable('locked'), content = fs.readFileSync(databasePath);
            fs.writeFileSync(databasePath, content.subarray(0, 10)); // another program has not written all of it yet
            reportChange();
            await other.answer('error');
            fs.writeFileSync(databasePath, content);
            editor.send(request(rows));
            await editor.answer(what === 'an edit' ? 'cellUpdateError' : 'deleteRowsError');
            assert.deepStrictEqual(names(await other.answer('tableData')), ['one', 'two']);
        });
    }

    test('editors that are closed while they are being refreshed leave no connection behind', async () => {
        const editors = [await open(file()), await open(file(), 'visits'), await open(file(), 'visits')];
        const connection = provider.findConnection(databasePath);
        const getForeignKeys = connection.getForeignKeys.bind(connection);
        connection.getForeignKeys = (tableName: string) => {
            editors.splice(0).forEach(editor => editor.close());
            return getForeignKeys(tableName);
        };
        change('INSERT INTO visits VALUES (7)');
        reportChange();
        for (let tries = 0; editors.length && tries < 500; tries++) {
            await new Promise(resolve => setTimeout(resolve, 10));
        }
        await new Promise(resolve => setTimeout(resolve, 200));
        assert.strictEqual(editors.length, 0);
        assert.ok(!provider.findConnection(databasePath), 'There is still a connection');
        // Nothing has watched the file meanwhile.
        change('INSERT INTO visits VALUES (8)');
        assert.deepStrictEqual((await (await open(file())).showTable('visits')).data, [[7], [8]]);
    });

    test('an edit that could not be saved after its editor was closed is reported as plain text', async () => {
        const editor = await open(file());
        const rows = await editor.showTable('people');
        change("UPDATE people SET name = '[one](https://example.com)' WHERE id = 1");
        const reports: string[] = [];
        const { showErrorMessage } = vscode.window;
        Object.assign(vscode.window, { showErrorMessage: (message: string) => { reports.push(message); } });
        try {
            editor.send(editOfFirst(rows, 'mine'));
            editor.send({ type: 'openCellsChanged', edits: [], pendingRequests: ['mine'] });
            await new Promise(resolve => setImmediate(resolve));
            editor.close();
            for (let tries = 0; !reports.length && tries < 500; tries++) {
                await new Promise(resolve => setTimeout(resolve, 10));
            }
        } finally {
            Object.assign(vscode.window, { showErrorMessage });
        }
        assert.strictEqual(reports.length, 1);
        assert.match(reports[0], /^A change to test\.sqlite was not saved\. This cell was changed to "\[one\]/);
        assert.doesNotMatch(reports[0], /\]\(/);
    });

    test('an editor that is closed while it is being filled leaves the others their connection', async () => {
        const editor = await open(file());
        const connection = provider.findConnection(databasePath);
        const other = await open(file());
        other.send({ type: 'requestDatabaseInfo' });
        other.close();
        await new Promise(resolve => setTimeout(resolve, 200));
        assert.ok(provider.findConnection(databasePath) === connection, 'their connection was closed');
        await editor.showTable('visits');
    });

    suite('a database in WAL mode, which can be very large', () => {
        // Replacing a function here replaces it for the extension too.
        const originalFs = require('fs') as typeof fs;
        const { readSync } = originalFs;
        let editor: Editor;
        let size: number;

        setup(async () => {
            const content = change('CREATE TABLE pictures(content); INSERT INTO pictures VALUES (zeroblob(3000000))');
            // SQLite does not count the changes of such a database in its header.
            fs.writeFileSync(databasePath, content.fill(2, 18, 20));
            size = content.length;
            editor = await open(file());
        });

        teardown(() => { originalFs.readSync = readSync; });

        /** Returns how often this reads the whole file. VS Code can do nothing else meanwhile. */
        async function countReadings(work: () => unknown): Promise<number> {
            await new Promise(resolve => setTimeout(resolve, 300)); // VS Code reports a change only after a while.
            let bytes = 0;
            originalFs.readSync = (...parameters: any[]) => {
                const length = (readSync as (...parameters: any[]) => number)(...parameters);
                bytes += length;
                return length;
            };
            await work();
            originalFs.readSync = readSync;
            return Math.round(bytes / size);
        }

        test('is not read again whenever something has only touched it', async () => {
            // A program that merely reads creates two files beside the database, and deletes them again.
            const readings = await countReadings(() => { for (let event = 0; event < 10; event++) { reportChange(); } });
            assert.ok(readings <= 1, `The file was read ${readings} times, although nothing has changed`);
        });

        test('is not read over and over for one change', async () => {
            change("UPDATE people SET name = 'changed' WHERE id = 1");
            const readings = await countReadings(async () => {
                reportChange();
                assert.deepStrictEqual(names(await editor.answer('tableData')), ['changed', 'two']);
            });
            assert.ok(readings <= 2, `The file was read ${readings} times for one change`);
        });

        test('is compared as a whole before it is written, whatever its times say', async () => {
            const rows = await editor.showTable('people');
            await countReadings(reportChange);
            const content = fs.readFileSync(databasePath), { mtimeNs, ctimeNs } = fs.statSync(databasePath, { bigint: true });
            Buffer.from('TWO').copy(content, content.indexOf('two'));
            fs.writeFileSync(databasePath, content);
            // The clock of a network drive can stand still for a while, for example.
            const { fstatSync } = originalFs;
            Object.assign(originalFs, { fstatSync: (file: number, options: object) => Object.assign(fstatSync(file, options as { bigint: true }), { mtimeNs, ctimeNs }) });
            try {
                editor.send(editOfFirst(rows, 'mine'));
                await editor.answer('cellUpdateSuccess');
            } finally {
                Object.assign(originalFs, { fstatSync });
            }
            assert.deepStrictEqual(readNames(), ['mine', 'TWO']);
        });
    });

    test('changes that arrive while the file is read again are read together', async () => {
        const editor = await open(file());
        const connection = provider.findConnection(databasePath);
        const readOutsideChanges = connection.readOutsideChanges.bind(connection);
        let readings = 0;
        connection.readOutsideChanges = async () => {
            readings++;
            await new Promise(resolve => setTimeout(resolve, 100));
            await readOutsideChanges();
        };
        for (let id = 3; id < 9; id++) {
            change(`INSERT INTO people VALUES (${id}, 'person ${id}')`);
            provider.handleDatabaseFileEvent(databasePath);
        }
        await editor.answer('tableData', message => message.totalRows === 8);
        change("INSERT INTO people VALUES (9, 'last')");
        provider.handleDatabaseFileEvent(databasePath);
        await editor.answer('tableData', message => message.totalRows === 9);
        assert.ok(readings <= 3, `the file was read ${readings} times`);
    });
});
