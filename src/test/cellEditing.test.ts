import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import initSqlJs = require('sql.js');
import { DatabaseEditorProvider } from '../databaseEditorProvider';
import { announceEdit, DatabaseService, EditableTableData, RowIdentity } from '../databaseService';
import { finishSqlCipherWork, startSqlCipherWork } from '../sqlcipher';
import { isWebviewToExtensionMessage } from '../webviewMessages';

suite('Stable cell editing', function () {
    this.timeout(20000);
    let tempDir: string;
    let databasePath: string;
    let service: DatabaseService;
    let SQL: initSqlJs.SqlJsStatic;

    suiteSetup(async () => {
        SQL = await initSqlJs({
            locateFile: file => path.join(__dirname, '..', '..', 'node_modules', 'sql.js', 'dist', file)
        });
    });

    setup(() => {
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlite-intelliview-cell-edit-'));
        databasePath = path.join(tempDir, 'test.sqlite');
        service = new DatabaseService();
    });

    teardown(() => {
        service.closeDatabase();
        fs.rmSync(tempDir, { recursive: true, force: true });
    });

    function createDatabase(sql: string): void {
        const db = new SQL.Database();
        db.exec(sql);
        fs.writeFileSync(databasePath, Buffer.from(db.export()));
        db.close();
    }

    /** What another program does. */
    function changeFile(sql: string): void {
        const db = new SQL.Database(fs.readFileSync(databasePath));
        db.run(sql);
        fs.writeFileSync(databasePath, db.export());
        db.close();
    }

    function readRows<T = Record<string, unknown>>(sql: string): T[] {
        const db = new SQL.Database(fs.readFileSync(databasePath));
        const statement = db.prepare(sql);
        const rows: T[] = [];
        try {
            while (statement.step()) {
                rows.push(statement.getAsObject() as unknown as T);
            }
            return rows;
        } finally {
            statement.free();
            db.close();
        }
    }

    function identityFor(data: EditableTableData, column: string, value: unknown): RowIdentity {
        const columnIndex = data.columns.indexOf(column);
        const rowIndex = data.values.findIndex(row => row[columnIndex] === value);
        assert.ok(rowIndex >= 0, `Expected a row whose ${column} is ${String(value)}`);
        const identity = data.rowIdentities[rowIndex];
        assert.ok(identity, 'Expected the row to have a stable identity');
        return identity;
    }

    test('persists edited control characters and literal escapes without changing their bytes', async () => {
        const original = 'A newline:\nthen some slashes\\and a carriage return\r.\t\b\f\0';
        const database = new SQL.Database();
        database.run('CREATE TABLE notes(body TEXT)');
        database.run('INSERT INTO notes VALUES (?)', [original]);
        fs.writeFileSync(databasePath, database.export());
        database.close();
        await service.openDatabase(databasePath);
        const data = await service.getTableData('notes');
        assert.ok(data.rowIdentities[0]);
        assert.strictEqual(data.values[0][0], original);
        assert.strictEqual((await service.executeQuery('SELECT body FROM notes')).values[0][0], original);
        const edited = data.values[0][0] + ' changed';
        await service.updateCellData('notes', data.rowIdentities[0], 'body', edited);
        assert.deepStrictEqual(readRows('SELECT hex(body) AS bytes FROM notes'), [
            { bytes: Buffer.from(edited, 'utf8').toString('hex').toUpperCase() }
        ]);
        assert.strictEqual((await service.getTableDataPaginated('notes', 1, 100)).values[0][0], edited);
    });

    test('preserves controls and spaces around numeric-looking text, including a NUL primary key', async () => {
        const database = new SQL.Database();
        database.run('CREATE TABLE notes(code TEXT PRIMARY KEY NOT NULL, body TEXT) WITHOUT ROWID');
        database.run('INSERT INTO notes VALUES (?, ?)', ['key\0suffix', '\t123\r\n']);
        fs.writeFileSync(databasePath, database.export());
        database.close();
        await service.openDatabase(databasePath);
        const data = await service.getTableData('notes');
        assert.strictEqual(data.rowIdentities[0]?.parts[0].value, 'key\0suffix');
        for (const text of ['\t456\r\n', ' 789 ', '123\t', '\n0\n']) {
            await service.updateCellData('notes', data.rowIdentities[0]!, 'body', text);
            assert.strictEqual((await service.getTableData('notes')).values[0][1], text);
            assert.deepStrictEqual(readRows('SELECT hex(body) AS bytes FROM notes'), [
                { bytes: Buffer.from(text).toString('hex').toUpperCase() }
            ]);
        }
    });

    test('reproduces the reported Id 1 to 5 and Id 5 to 40 OFFSET mismatch', async () => {
        createDatabase(`
            CREATE TABLE records (
                record_key TEXT PRIMARY KEY,
                Id INTEGER,
                display_order INTEGER,
                value TEXT
            );
            INSERT INTO records VALUES
                ('a', 99, 0, 'ninety-nine'),
                ('b', 5, 5, 'five'),
                ('c', 2, 2, 'two'),
                ('d', 3, 3, 'three'),
                ('e', 4, 4, 'four'),
                ('f', 40, 6, 'forty'),
                ('g', 1, 1, 'one');
        `);

        const disk = new SQL.Database(fs.readFileSync(databasePath));
        const rowidStatement = disk.prepare('SELECT rowid FROM records ORDER BY rowid LIMIT 1 OFFSET ?');
        const idStatement = disk.prepare('SELECT Id FROM records WHERE rowid = ?');
        const oldOffsetTargets = [1, 5].map(offset => {
            const rowid = rowidStatement.get([offset])[0];
            rowidStatement.reset();
            const id = idStatement.get([rowid])[0];
            idStatement.reset();
            return id;
        });
        rowidStatement.free();
        idStatement.free();
        disk.close();
        assert.deepStrictEqual(oldOffsetTargets, [5, 40]);

        await service.openDatabase(databasePath);
        const data = await service.getTableData('records');
        const displayOrderIndex = data.columns.indexOf('display_order');
        const idIndex = data.columns.indexOf('Id');
        const visible = data.values
            .map((row, sourceIndex) => ({ row, identity: data.rowIdentities[sourceIndex] }))
            .sort((a, b) => Number(a.row[displayOrderIndex]) - Number(b.row[displayOrderIndex]));
        assert.strictEqual(visible[1].row[idIndex], 1);
        assert.strictEqual(visible[5].row[idIndex], 5);

        await service.updateCellData('records', visible[1].identity!, 'value', 'selected-one');
        await service.updateCellData('records', visible[5].identity!, 'value', 'selected-five');

        service.closeDatabase();
        assert.deepStrictEqual(readRows('SELECT Id, value FROM records WHERE Id IN (1, 5, 40) ORDER BY Id'), [
            { Id: 1, value: 'selected-one' },
            { Id: 5, value: 'selected-five' },
            { Id: 40, value: 'forty' }
        ]);
    });

    test('keeps identity attached through first/middle row sorting, filtering, and virtual source ordering', async () => {
        createDatabase(`
            CREATE TABLE records (Id INTEGER PRIMARY KEY, value TEXT);
            INSERT INTO records VALUES (1, 'one'), (5, 'five'), (40, 'forty'), (75, 'seventy-five');
        `);
        await service.openDatabase(databasePath);
        const data = await service.getTableDataPaginated('records', 1, 100);

        const pairedRows = data.values.map((row, index) => ({ row, identity: data.rowIdentities[index] }));
        const sorted = [...pairedRows].sort((a, b) => Number(b.row[0]) - Number(a.row[0]));
        const firstVisibleId1 = sorted.find(item => item.row[0] === 1);
        assert.ok(firstVisibleId1?.identity);
        await service.updateCellData('records', firstVisibleId1.identity, 'value', 'sorted-one');

        const filtered = pairedRows.filter(item => String(item.row[0]).includes('5'));
        const middleId5 = filtered.find(item => item.row[0] === 5);
        assert.ok(middleId5?.identity);
        await service.updateCellData('records', middleId5.identity, 'value', 'filtered-five');

        const virtualOrder = [3, 0, 2, 1];
        const virtualRows = virtualOrder.map(sourceIndex => pairedRows[sourceIndex]);
        const virtualVisibleRow = virtualRows[2];
        assert.strictEqual(virtualVisibleRow.row[0], 40);
        assert.ok(virtualVisibleRow.identity);
        await service.updateCellData('records', virtualVisibleRow.identity, 'value', 'virtual-forty');

        service.closeDatabase();
        assert.deepStrictEqual(readRows('SELECT Id, value FROM records ORDER BY Id'), [
            { Id: 1, value: 'sorted-one' },
            { Id: 5, value: 'filtered-five' },
            { Id: 40, value: 'virtual-forty' },
            { Id: 75, value: 'seventy-five' }
        ]);
    });

    test('uses implicit rowid on a later pagination page and leaves neighbouring rows unchanged', async () => {
        createDatabase(`
            CREATE TABLE notes (value TEXT);
            INSERT INTO notes(value) VALUES ('one'), ('two'), ('three'), ('four'), ('five'), ('six');
        `);
        await service.openDatabase(databasePath);
        const secondPage = await service.getTableDataPaginated('notes', 2, 2);

        assert.strictEqual(secondPage.rowIdentities[0]?.kind, 'rowid');
        assert.strictEqual(secondPage.rowIdentities[0]?.parts[0].value, 3);
        assert.deepStrictEqual(secondPage.values.map(row => row[0]), ['three', 'four']);
        await service.updateCellData('notes', secondPage.rowIdentities[0]!, 'value', 'page-two-first');

        service.closeDatabase();
        assert.deepStrictEqual(readRows('SELECT rowid, value FROM notes ORDER BY rowid'), [
            { rowid: 1, value: 'one' },
            { rowid: 2, value: 'two' },
            { rowid: 3, value: 'page-two-first' },
            { rowid: 4, value: 'four' },
            { rowid: 5, value: 'five' },
            { rowid: 6, value: 'six' }
        ]);
    });

    test('paginates deterministically by the stable row identity', async () => {
        createDatabase(`
            CREATE TABLE ordered_records (code TEXT PRIMARY KEY NOT NULL, value TEXT);
            INSERT INTO ordered_records VALUES ('charlie', 'C'), ('alpha', 'A'), ('bravo', 'B');
        `);
        await service.openDatabase(databasePath);

        const firstPage = await service.getTableDataPaginated('ordered_records', 1, 2);
        const secondPage = await service.getTableDataPaginated('ordered_records', 2, 2);

        assert.deepStrictEqual(firstPage.values.map(row => row[0]), ['alpha', 'bravo']);
        assert.deepStrictEqual(secondPage.values.map(row => row[0]), ['charlie']);
        assert.deepStrictEqual(
            firstPage.rowIdentities.map(identity => identity?.parts[0].value),
            ['alpha', 'bravo']
        );
    });

    test('caps read limits and falls back for unsafe integer limits', async () => {
        createDatabase(`
            CREATE TABLE many_rows (id INTEGER PRIMARY KEY);
            WITH RECURSIVE sequence(id) AS (
                SELECT 1
                UNION ALL
                SELECT id + 1 FROM sequence WHERE id < 100001
            )
            INSERT INTO many_rows SELECT id FROM sequence;
        `);
        await service.openDatabase(databasePath);

        const capped = await service.getTableData('many_rows', 100001);
        const unsafe = await service.getTableData('many_rows', Number.MAX_SAFE_INTEGER + 1);
        const secondCappedPage = await service.getTableDataPaginated('many_rows', 2, 200000);

        assert.strictEqual(capped.values.length, 100000);
        assert.strictEqual(unsafe.values.length, 1000);
        assert.deepStrictEqual(secondCappedPage.values, [[100001]]);
    });

    test('supports text and composite primary keys, WITHOUT ROWID, and primary-key edits', async () => {
        createDatabase(`
            CREATE TABLE text_keys (code TEXT PRIMARY KEY NOT NULL, value TEXT);
            INSERT INTO text_keys VALUES ('alpha', 'A'), ('beta', 'B');
            CREATE TABLE memberships (
                account TEXT,
                region TEXT,
                value TEXT,
                PRIMARY KEY (account, region)
            ) WITHOUT ROWID;
            INSERT INTO memberships VALUES ('acct', 'eu', 'old'), ('acct', 'us', 'untouched');
        `);
        await service.openDatabase(databasePath);

        const textRows = await service.getTableData('text_keys');
        const originalTextIdentity = identityFor(textRows, 'code', 'alpha');
        const keyEdit = await service.updateCellData('text_keys', originalTextIdentity, 'code', 'alpha-renamed');
        await service.updateCellData('text_keys', keyEdit.identity, 'value', 'renamed-value');

        const compositeRows = await service.getTableData('memberships');
        assert.strictEqual(compositeRows.rowIdentities[0]?.parts.length, 2);
        const euIdentity = identityFor(compositeRows, 'region', 'eu');
        await service.updateCellData('memberships', euIdentity, 'value', 'composite-updated');

        service.closeDatabase();
        assert.deepStrictEqual(readRows('SELECT code, value FROM text_keys ORDER BY code'), [
            { code: 'alpha-renamed', value: 'renamed-value' },
            { code: 'beta', value: 'B' }
        ]);
        assert.deepStrictEqual(readRows('SELECT account, region, value FROM memberships ORDER BY region'), [
            { account: 'acct', region: 'eu', value: 'composite-updated' },
            { account: 'acct', region: 'us', value: 'untouched' }
        ]);
    });

    test('edits and deletes in a table with as many columns as SQLite allows', async () => {
        createDatabase(`CREATE TABLE wide(id INTEGER PRIMARY KEY, ${Array.from({ length: 1999 }, (_, index) => `c${index}`).join(', ')});
            INSERT INTO wide(id, c0) VALUES (1, 'before'), (2, 'last')`);
        await service.openDatabase(databasePath);
        const { columns, rowIdentities: [first, second], values: [firstRow, secondRow] } = await service.getTableData('wide');
        await service.updateCellData('wide', first!, 'c0', 'after', 'before', columns.map((column, index) => [column, firstRow[index]]));
        await service.deleteRows('wide', [second!], [secondRow]);
        assert.deepStrictEqual(readRows('SELECT c0 FROM wide'), [{ c0: 'after' }]);
    });

    test('uses rowid when a declared primary key permits null values', async () => {
        createDatabase(`
            CREATE TABLE nullable_keys (code TEXT PRIMARY KEY, value TEXT);
            INSERT INTO nullable_keys VALUES (NULL, 'first'), (NULL, 'second');
        `);
        await service.openDatabase(databasePath);

        const data = await service.getTableData('nullable_keys');
        assert.deepStrictEqual(data.rowIdentities.map(identity => identity?.kind), ['rowid', 'rowid']);
        await service.updateCellData('nullable_keys', data.rowIdentities[1]!, 'value', 'updated-second');

        service.closeDatabase();
        assert.deepStrictEqual(readRows('SELECT rowid, code, value FROM nullable_keys ORDER BY rowid'), [
            { rowid: 1, code: null, value: 'first' },
            { rowid: 2, code: null, value: 'updated-second' }
        ]);
    });

    test('binds quotes, Unicode, and null values without changing the selected identity', async () => {
        createDatabase(`
            CREATE TABLE content (id INTEGER PRIMARY KEY, value TEXT);
            INSERT INTO content VALUES (1, 'first'), (5, 'second'), (6, 'nonempty'), (40, 'third');
            CREATE TABLE "odd""table" ("key""part" TEXT PRIMARY KEY, "value""text" TEXT);
            INSERT INTO "odd""table" VALUES ('quoted-key', 'old');
        `);
        await service.openDatabase(databasePath);
        const data = await service.getTableData('content');

        await service.updateCellData('content', identityFor(data, 'id', 1), 'value', "O'Reilly — 雪");
        await service.updateCellData('content', identityFor(data, 'id', 5), 'value', null);
        const emptyStringEdit = await service.updateCellData('content', identityFor(data, 'id', 6), 'value', '');
        assert.strictEqual(emptyStringEdit.value, '');
        const quoted = await service.getTableData('odd"table');
        await service.updateCellData(
            'odd"table',
            identityFor(quoted, 'key"part', 'quoted-key'),
            'value"text',
            'safe " identifier'
        );

        service.closeDatabase();
        assert.deepStrictEqual(readRows('SELECT id, value FROM content ORDER BY id'), [
            { id: 1, value: "O'Reilly — 雪" },
            { id: 5, value: null },
            { id: 6, value: '' },
            { id: 40, value: 'third' }
        ]);
        assert.deepStrictEqual(readRows('SELECT "value""text" AS value FROM "odd""table"'), [
            { value: 'safe " identifier' }
        ]);
    });

    test('preserves exact 64-bit rowid and INTEGER PRIMARY KEY identities', async () => {
        createDatabase(`
            CREATE TABLE integer_keys (id INTEGER PRIMARY KEY, value TEXT);
            INSERT INTO integer_keys VALUES (9223372036854775806, 'integer-key');
            CREATE TABLE rowid_keys (value TEXT);
            INSERT INTO rowid_keys(rowid, value) VALUES (9223372036854775805, 'rowid-key');
        `);
        await service.openDatabase(databasePath);

        const integerRows = await service.getTableData('integer_keys');
        assert.strictEqual(integerRows.values[0][0], '9223372036854775806');
        assert.deepStrictEqual(integerRows.rowIdentities[0]?.parts[0].value, { type: 'integer', decimal: '9223372036854775806' });
        await service.updateCellData('integer_keys', integerRows.rowIdentities[0]!, 'value', 'updated-integer-key');

        const rowidRows = await service.getTableData('rowid_keys');
        assert.strictEqual(rowidRows.values[0][0], 'rowid-key');
        assert.deepStrictEqual(rowidRows.rowIdentities[0]?.parts[0].value, { type: 'integer', decimal: '9223372036854775805' });
        await service.updateCellData('rowid_keys', rowidRows.rowIdentities[0]!, 'value', 'updated-rowid-key');

        service.closeDatabase();
        assert.deepStrictEqual(
            readRows('SELECT CAST(id AS TEXT) AS id, value FROM integer_keys'),
            [{ id: '9223372036854775806', value: 'updated-integer-key' }]
        );
        assert.deepStrictEqual(
            readRows('SELECT CAST(rowid AS TEXT) AS rowid, value FROM rowid_keys'),
            [{ rowid: '9223372036854775805', value: 'updated-rowid-key' }]
        );
    });

    test('updates the selected large INTEGER key without changing its same-looking TEXT neighbour', async () => {
        createDatabase(`CREATE TABLE records(id PRIMARY KEY NOT NULL, body TEXT) WITHOUT ROWID;
            INSERT INTO records VALUES (9007199254740993, 'integer'), ('9007199254740993', 'text');`);
        await service.openDatabase(databasePath);
        const data = await service.getTableData('records');
        const integerIdentity = JSON.parse(JSON.stringify(identityFor(data, 'body', 'integer')));
        await service.updateCellData('records', integerIdentity, 'body', 'updated-integer');
        assert.deepStrictEqual(readRows('SELECT typeof(id) AS type, CAST(id AS TEXT) AS id, body FROM records ORDER BY id'), [
            { type: 'integer', id: '9007199254740993', body: 'updated-integer' },
            { type: 'text', id: '9007199254740993', body: 'text' }
        ]);
        await service.updateCellData('records', identityFor(data, 'body', 'text'), 'body', 'updated-text');
        assert.deepStrictEqual(readRows('SELECT typeof(id) AS type, body FROM records ORDER BY id'), [
            { type: 'integer', body: 'updated-integer' }, { type: 'text', body: 'updated-text' }
        ]);
    });

    test('round-trips BLOB primary-key identities through webview messages', async () => {
        createDatabase(`
            CREATE TABLE blob_keys (id BLOB PRIMARY KEY NOT NULL, value TEXT);
            INSERT INTO blob_keys VALUES (X'0001FF', 'first'), (X'0002FF', 'second');
        `);
        await service.openDatabase(databasePath);
        const data = await service.getTableData('blob_keys');
        const message = JSON.parse(JSON.stringify({
            type: 'updateCellData',
            tableName: 'blob_keys',
            requestId: 'blob-update',
            rowIdentity: data.rowIdentities[0],
            columnName: 'value',
            newValue: 'updated-first'
        }));

        assert.deepStrictEqual(message.rowIdentity.parts[0].value, { type: 'blob', base64: 'AAH/' });
        assert.ok(isWebviewToExtensionMessage(message));
        assert.ok(isWebviewToExtensionMessage({ ...message, expectedValue: null }));
        assert.ok(!isWebviewToExtensionMessage({ ...message, expectedValue: { shown: 'first' } }));
        assert.strictEqual(message.type, 'updateCellData');
        await service.updateCellData(message.tableName, message.rowIdentity, message.columnName, message.newValue);

        const invalidMessage = {
            ...message,
            rowIdentity: {
                ...message.rowIdentity,
                parts: [{ column: 'id', value: { type: 'blob', base64: 'not-base64' } }]
            }
        };
        assert.strictEqual(isWebviewToExtensionMessage(invalidMessage), false);

        service.closeDatabase();
        assert.deepStrictEqual(readRows('SELECT hex(id) AS id, value FROM blob_keys ORDER BY id'), [
            { id: '0001FF', value: 'updated-first' },
            { id: '0002FF', value: 'second' }
        ]);
    });

    test('restores committed in-memory state when persistence fails', async () => {
        createDatabase(`
            CREATE TABLE records (id INTEGER PRIMARY KEY, value TEXT);
            INSERT INTO records VALUES (1, 'original');
        `);
        await service.openDatabase(databasePath);
        const data = await service.getTableData('records');
        (service as any).saveChangesToFile = async () => {
            throw new Error('forced persistence failure');
        };

        await assert.rejects(
            service.updateCellData('records', data.rowIdentities[0]!, 'value', 'must-not-stick'),
            /forced persistence failure/
        );

        const afterFailure = await service.getTableData('records');
        assert.strictEqual(afterFailure.values[0][1], 'original');
        assert.deepStrictEqual(readRows('SELECT id, value FROM records'), [{ id: 1, value: 'original' }]);
    });

    test('gives the page the reason for a refused or failed save, without an introduction', async () => {
        createDatabase(`
            CREATE TABLE records (id INTEGER PRIMARY KEY, name TEXT, low INTEGER, high INTEGER, CHECK (low<high AND length(name)<20));
            INSERT INTO records VALUES (1, 'short', 1, 2);
        `);
        await service.openDatabase(databasePath);
        const [identity] = (await service.getTableData('records')).rowIdentities;
        const reasons: string[] = [];
        const panel = { webview: { postMessage: async ({ message }: { message: string }) => { reasons.push(message); } } };
        const provider = new DatabaseEditorProvider({} as vscode.ExtensionContext) as any;
        provider.getOrCreateConnection = async () => service;
        const save = (name: string, shown = 'short') =>
            provider.handleCellUpdateRequest(panel, databasePath, 'records', 'edit', identity, 'name', name, undefined, shown);

        await save('much too long for this table');
        await save('fits', 'an older value');
        (service as any).saveChangesToFile = async () => { throw new Error('forced persistence failure'); };
        await save('fits');
        (service as any).restoreDatabaseState = () => { throw new Error('forced restore failure'); };
        await save('fits');

        // The page adds the introduction. Its tests use the first two reasons: media/tests/cellEditTarget.test.cjs.
        assert.deepStrictEqual(reasons, [
            'CHECK constraint failed: low<high AND length(name)<20',
            'This cell was changed to "short" meanwhile. Nothing was saved.',
            'forced persistence failure',
            'Error: forced persistence failure. Failed to restore the previous database state: Error: forced restore failure'
        ]);
    });

    /** An open editor on a table of names. Its page sends what is typed in an open cell all the time. */
    async function openEditor() {
        createDatabase(`
            CREATE TABLE records (id INTEGER PRIMARY KEY, name TEXT CHECK (length(name)<20));
            INSERT INTO records VALUES (1, 'short');
        `);
        await service.openDatabase(databasePath);
        const [rowIdentity] = (await service.getTableData('records')).rowIdentities;
        const provider = new DatabaseEditorProvider({} as vscode.ExtensionContext) as any;
        provider.getHtmlForWebview = () => '';
        provider.databaseWatcher = { addWatcher: () => { }, removeWatcher: () => { } };
        const running: Promise<unknown>[] = [];
        for (const name of ['handleCellUpdateRequest', 'handleDatabaseInfoRequest', 'saveOpenCells']) {
            const method = provider[name];
            provider[name] = (...parameters: unknown[]) => {
                const end = method.apply(provider, parameters);
                running.push(end);
                return end;
            };
        }
        let receive!: (message: unknown) => void, dispose!: () => void;
        const document = await provider.openCustomDocument({ scheme: 'file', fsPath: databasePath });
        await provider.resolveCustomEditor(document, {
            webview: { postMessage: async () => true, onDidReceiveMessage: (handler: typeof receive) => { receive = handler; } },
            onDidDispose: (handler: typeof dispose) => { dispose = handler; }
        });
        const edit = { tableName: 'records', rowIdentity, columnName: 'name', expectedValue: 'short' };
        const key = { ...edit, columnName: 'id', expectedValue: 1 };
        const nextEvent = () => new Promise(resolve => setImmediate(resolve)); // VS Code reports one thing at a time
        const report = (edits: unknown[], pendingRequests: string[] = []) => receive({ type: 'openCellsChanged', edits, pendingRequests });
        const editor = {
            provider, receive, rowIdentity: rowIdentity!,
            /** Resolves when everything is done that was asked for. */
            finish: () => Promise.all(running),
            type: (newValue: string, details = {}, pendingRequests?: string[]) => report([{ ...edit, newValue, ...details }], pendingRequests),
            typeKeyAndName: (newKey: string, name: string) => report([{ ...key, newValue: newKey }, { ...edit, newValue: name }]),
            cancel: () => report([]),
            /** The first of the two messages that the page sends for a save */
            sendText(newValue: string, details = {}) {
                receive({ type: 'updateCellData', requestId: 'edit', ...edit, ...details, newValue });
                return nextEvent();
            },
            async save(newValue: string, details = {}) {
                const saving = editor.sendText(newValue, details);
                report([], ['edit']); // the page does not count it as open any more
                await saving;
            },
            saveKey: (newValue: string) => editor.save(newValue, key),
            /** What VS Code does. It takes no notice of anything that is still running. */
            async dispose() {
                dispose();
                await nextEvent();
                document.dispose();
            },
            async close() {
                await editor.dispose();
                await editor.finish();
                const next = new DatabaseService();
                await next.openDatabase(databasePath); // this waits for the edits of connections that are closed
                next.closeDatabase();
            }
        };
        return editor;
    }
    type Editor = Awaited<ReturnType<typeof openEditor>>;

    /** The next connection waits for an edit of an earlier one, so opening it takes more than one event. */
    function delayReading(): void {
        announceEdit(databasePath, new Promise(resolve => setTimeout(resolve, 30)));
    }
    function assertNothingStays({ provider }: Editor): void {
        for (const left of ['activeConnections', 'openings', 'encryptionKeys', 'openCells']) {
            assert.strictEqual(provider[left].size, 0, `nothing stays in ${left}`);
        }
    }

    const notSaved = (reason: string) => `A change to test.sqlite was not saved. ${reason}`;
    for (const [end, close] of Object.entries({
        'its editor is closed': async (editor: Editor) => editor.close(),
        'its editor is closed without a connection': async (editor: Editor) => {
            editor.provider.closeConnection(databasePath);
            delayReading();
            await editor.close();
            assertNothingStays(editor);
        },
        'VS Code closes': async (editor: Editor) => {
            await editor.provider.saveAllOpenCells();
            await finishSqlCipherWork(); // this waits for all edits
            startSqlCipherWork();
        }
    })) {
        for (const [what, { act, name = 'short', says = [] }] of Object.entries<{ act: (editor: Editor) => unknown; name?: string; says?: string[] }>({
            'text in an open cell is saved': { act: ({ type }) => { type('ty'); type('typed'); }, name: 'typed' },
            'text that was cancelled is not saved': { act: ({ type, cancel }) => { type('typed'); cancel(); } },
            'text that the page has sent to be saved is saved once': { act: ({ type, save }) => { type('typed'); return save('typed'); }, name: 'typed' },
            'it is also saved only once if the page could not say any more that its cell is not open': {
                act: ({ type, sendText }) => { type('typed'); return sendText('typed'); }, name: 'typed'
            },
            'refused text is reported only once then': {
                act: async ({ type, sendText, finish }) => { type('much too long for this table'); await sendText('much too long for this table'); await finish(); },
                says: [notSaved('CHECK constraint failed: length(name)<20')]
            },
            'refused text does not stop another from being saved, and is reported': { act: ({ typeKeyAndName }) => typeKeyAndName('no number', 'typed'), name: 'typed', says: [notSaved('datatype mismatch')] },
            'each text that the database refuses is reported': {
                act: ({ typeKeyAndName }) => typeKeyAndName('no number', 'much too long for this table'),
                says: [notSaved('datatype mismatch'), notSaved('CHECK constraint failed: length(name)<20')]
            },
            'text with an invalid escape is reported': { act: ({ type }) => type('C:\\q', { error: 'Invalid escape' }), says: [notSaved('Invalid escape')] },
            'text does not replace a newer value, and is reported': { act: ({ type }) => type('typed', { expectedValue: 'older' }), says: [notSaved('This cell was changed to "short" meanwhile. Nothing was saved.')] },
            'text that has just been refused is reported, even if the page does not know of that yet': {
                act: async ({ save, finish }) => { await save('typed', { expectedValue: 'older' }); await finish(); },
                says: [notSaved('This cell was changed to "short" meanwhile. Nothing was saved.')]
            },
            'text that has just been refused is reported, and other text that was typed before the page knew of that is saved': {
                act: async ({ saveKey, finish, type }) => { await saveKey('no number'); await finish(); type('typed', {}, ['edit']); },
                name: 'typed', says: [notSaved('datatype mismatch')]
            },
            'refused text is reported once if its cell is open again': {
                act: async ({ save, finish, type }) => { await save('much too long for this table'); await finish(); type('much too long for this table'); },
                says: [notSaved('CHECK constraint failed: length(name)<20')]
            },
            'refused text that was cancelled then is not reported': {
                act: async ({ save, finish, cancel }) => { await save('much too long for this table'); await finish(); cancel(); }
            },
            'text is not saved in another row that has taken the place of the old one, and is reported': {
                act: ({ type }) => type('typed', { expectedRow: [['id', 5], ['name', 'short']] }),
                says: [notSaved('This row was changed meanwhile, or another row has taken its place: its "id" is now 1. Nothing was saved.')]
            }
        })) {
            test(`${what} when ${end}`, async () => {
                const editor = await openEditor();
                await editor.provider.getOrCreateConnection(databasePath);
                const { showErrorMessage } = vscode.window, said: string[] = [];
                Object.assign(vscode.window, { showErrorMessage: (message: string) => { said.push(message); } });
                try {
                    await act(editor);
                    await close(editor);
                } finally {
                    Object.assign(vscode.window, { showErrorMessage });
                }
                assert.deepStrictEqual(readRows('SELECT name FROM records'), [{ name }]);
                assert.deepStrictEqual(said, says);
            });
        }
    }

    for (const [what, act] of Object.entries({
        'was still in an open cell': (editor: Editor) => editor.type('typed'),
        'was already being saved': (editor: Editor) => editor.save('typed'),
        'was typed while the key of its row was being saved': async (editor: Editor) => { await editor.saveKey('7'); editor.type('typed'); },
        'was in an open cell beside a new key': (editor: Editor) => editor.typeKeyAndName('7', 'typed')
    })) {
        test(`an editor that is opened again at once shows the text that ${what} when it was closed`, async () => {
            const editor = await openEditor();
            const connection = await editor.provider.getOrCreateConnection(databasePath);
            const saveChangesToFile = connection.saveChangesToFile.bind(connection);
            connection.saveChangesToFile = async (state: Uint8Array) => {
                await new Promise(resolve => setTimeout(resolve, 30)); // an encrypted database takes a while
                await saveChangesToFile(state);
            };
            await act(editor);
            await editor.dispose();
            const next = await editor.provider.getOrCreateConnection(databasePath);
            assert.deepStrictEqual((await next.getTableData('records')).values, [[what.includes('key') ? 7 : 1, 'typed']]);
            next.closeDatabase();
        });
    }

    test('text beside a new key is saved when the editor is closed, even if another program has changed the file meanwhile', async () => {
        const editor = await openEditor(), row = { expectedRow: [['id', 1], ['name', 'short']] };
        await editor.save('7', { columnName: 'id', expectedValue: 1, ...row });
        await editor.finish();
        changeFile('CREATE TABLE visits(id)');
        editor.type('typed', row);
        await editor.close();
        assert.deepStrictEqual(readRows('SELECT * FROM records'), [{ id: 7, name: 'typed' }]);
    });

    test('what was changed in a file is forgotten once its last editor is closed', async () => {
        const editor = await openEditor();
        const saveInOldRow = async () => {
            const next = new DatabaseService();
            await next.openDatabase(databasePath);
            return next.updateCellData('records', editor.rowIdentity, 'name', 'typed', 'short').finally(() => next.closeDatabase());
        };
        await editor.saveKey('7');
        await editor.finish();
        await saveInOldRow();
        await editor.close();
        await assert.rejects(saveInOldRow(), /No row was updated/);
    });

    test('an edit that was waiting for the database to be read again is saved when its editor is closed', async () => {
        const editor = await openEditor();
        delayReading();
        await editor.save('typed');
        assert.strictEqual(editor.provider.openings.size, 1);
        await editor.close();
        assert.deepStrictEqual(readRows('SELECT name FROM records'), [{ name: 'typed' }]);
    });

    // In a remote window, everything that arrives while the extension is busy comes in one go.
    for (const [what, act, rows] of [
        ['an edit is saved', (editor: Editor) => editor.save('typed'), [{ name: 'typed' }]],
        ['a row is deleted', (editor: Editor) => editor.receive({ type: 'deleteRows', tableName: 'records', requestId: 'deletion', rowIdentities: [editor.rowIdentity] }), []]
    ] as const) {
        for (const isReloaded of [false, true]) {
            test(`${what} even if the editor is ${isReloaded ? 'reloaded and ' : ''}closed in the same moment`, async () => {
                const editor = await openEditor();
                await editor.provider.getOrCreateConnection(databasePath);
                void act(editor);
                if (isReloaded) {
                    editor.receive({ type: 'reloadDatabase' });
                }
                await editor.close();
                assert.deepStrictEqual(readRows('SELECT name FROM records'), rows);
            });
        }
    }

    test('an editor that is closed while its page is loaded anew leaves no connection open', async () => {
        const editor = await openEditor();
        delayReading();
        editor.type('typed');
        editor.receive({ type: 'requestDatabaseInfo', key: '', pageLoaded: true });
        await editor.close();
        assertNothingStays(editor);
        assert.deepStrictEqual(readRows('SELECT name FROM records'), [{ name: 'typed' }]);
    });

    test('rows are counted again after an open cell was saved, because a trigger can have added some', async () => {
        const editor = await openEditor(), { rowCountCache } = editor.provider;
        await editor.provider.getOrCreateConnection(databasePath);
        rowCountCache.set(editor.provider.getTableCacheKey(databasePath, 'records'), 1);
        editor.type('typed');
        await editor.close();
        assert.strictEqual(rowCountCache.size, 0);
    });

    test('a page that is loaded anew shows what was typed in the page before it', async () => {
        const editor = await openEditor();
        editor.receive({ type: 'requestDatabaseInfo', key: '', pageLoaded: true });
        editor.type('typed');
        editor.receive({ type: 'requestDatabaseInfo', key: '' });
        await editor.finish();
        assert.deepStrictEqual(readRows('SELECT name FROM records'), [{ name: 'short' }], 'the page is still there, and the cell still open');

        // VS Code loads the page anew when its editor moves to another window.
        const connection = await editor.provider.getOrCreateConnection(databasePath), { getTables } = connection;
        let shown: unknown;
        connection.getTables = async () => {
            shown = (await connection.getTableData('records')).values;
            return getTables.call(connection);
        };
        editor.receive({ type: 'requestDatabaseInfo', key: '', pageLoaded: true });
        await editor.finish();
        assert.deepStrictEqual(shown, [[1, 'typed']]);
        assert.deepStrictEqual(readRows('SELECT name FROM records'), [{ name: 'typed' }]);
        await editor.close();
    });

    test('only the tables and views that can show an edit wait until it is saved', async () => {
        createDatabase(`
            CREATE TABLE plain (id INTEGER PRIMARY KEY, name TEXT); INSERT INTO plain VALUES (1, 'one'); CREATE VIEW names AS SELECT name FROM plain;
            CREATE TABLE logged (id INTEGER PRIMARY KEY, name TEXT); INSERT INTO logged VALUES (1, 'one'); CREATE TABLE log (id INTEGER PRIMARY KEY, name TEXT);
            CREATE TRIGGER added AFTER UPDATE ON logged BEGIN INSERT INTO log(name) VALUES (new.name); END;
        `);
        await service.openDatabase(databasePath);
        const saveChangesToFile = (service as any).saveChangesToFile.bind(service);
        const readDuringEdit = async (tableName: string) => {
            const read: string[] = [];
            let atOnce: string[] = [], readings: Promise<unknown>[] = [];
            (service as any).saveChangesToFile = async (content: Uint8Array) => {
                readings = ['plain', 'names', 'logged', 'log'].map(name => service.getTableData(name).then(() => read.push(name)));
                await new Promise(resolve => setImmediate(resolve));
                atOnce = [...read];
                await saveChangesToFile(content);
            };
            await service.updateCellData(tableName, { kind: 'primaryKey', parts: [{ column: 'id', value: 1 }] }, 'name', 'typed', 'one');
            await Promise.all(readings);
            return atOnce;
        };
        assert.deepStrictEqual(await readDuringEdit('plain'), ['logged', 'log']);
        assert.deepStrictEqual(await readDuringEdit('logged'), []);
    });

    suite('an edit that names an earlier key of its row', () => {
        /** When the page got the rows */
        let revision: number | undefined;
        const withKey = (value: number, since = Infinity): RowIdentity => ({ kind: 'primaryKey', parts: [{ column: 'id', value }], revision: since });
        const changeKey = (from: number, to: number) => service.updateCellData('records', withKey(from), 'id', String(to), from);
        const rename = (key: number, name: string, oldName: string) => service.updateCellData('records', withKey(key, revision), 'name', name, oldName);
        const names = () => Object.fromEntries(readRows('SELECT * FROM records').map(({ id, name }) => [id, name]));

        setup(async () => {
            createDatabase(`
                CREATE TABLE records (id INTEGER PRIMARY KEY, name TEXT); INSERT INTO records VALUES (1, 'one'), (2, 'two');
                CREATE TABLE codes (code TEXT PRIMARY KEY NOT NULL, name TEXT); INSERT INTO codes VALUES ('a', 'one'), ('b', 'two');
            `);
            await service.openDatabase(databasePath);
            revision = (await service.getTableData('records')).rowIdentities[0]!.revision;
        });

        test('is saved in that row', async () => {
            const [, renamed] = await Promise.all([changeKey(1, 7), rename(1, 'typed', 'one')]);
            assert.deepStrictEqual(renamed.identity.parts, withKey(7).parts);
            assert.deepStrictEqual(names(), { 2: 'two', 7: 'typed' });
        });

        test('is saved in that row when its key has changed twice and another row has got the one in between', async () => {
            await changeKey(1, 7);
            await changeKey(7, 8);
            await changeKey(2, 7);
            await rename(1, 'typed', 'one');
            assert.deepStrictEqual(names(), { 7: 'two', 8: 'typed' });
        });

        test('is saved in that row even if another one has got this key, but in the other one if the page has read the rows since', async () => {
            // The page can send all of this before the first answer.
            await Promise.all([changeKey(1, 7), changeKey(2, 1), rename(1, 'typed', 'one')]);
            assert.deepStrictEqual(names(), { 1: 'two', 7: 'typed' });
            revision = (await service.getTableData('records')).rowIdentities[0]!.revision;
            await rename(1, 'typed too', 'two');
            assert.deepStrictEqual(names(), { 1: 'typed too', 7: 'typed' });
        });

        test('is saved in that row even if the database was opened again since', async () => {
            await changeKey(1, 7);
            service.closeDatabase();
            await service.openDatabase(databasePath);
            await rename(1, 'typed', 'one');
            assert.deepStrictEqual(names(), { 2: 'two', 7: 'typed' });
        });

        test('is saved in that row even if its key is a text and another row has got it', async () => {
            const [first, second] = (await service.getTableData('codes')).rowIdentities.map(identity => identity!);
            await Promise.all([
                service.updateCellData('codes', first, 'code', 'c', 'a'), service.updateCellData('codes', second, 'code', 'a', 'b'),
                service.updateCellData('codes', first, 'name', 'typed', 'one')
            ]);
            assert.deepStrictEqual(readRows('SELECT * FROM codes ORDER BY code'), [{ code: 'a', name: 'two' }, { code: 'c', name: 'typed' }]);
        });

        for (const [what, { meanwhile = () => { }, refusal, rows = [[1, 'one'], [2, 'two']], result }] of Object.entries<{
            meanwhile?: () => void; refusal?: RegExp; rows?: unknown[][]; result: Record<number, string>;
        }>({
            'was being saved': { rows: [[2, 'two'], [7, 'one']], result: { 2: 'two', 7: 'typed' } },
            'could not be saved': {
                meanwhile: () => { throw new Error('disk full'); }, refusal: /disk full/, result: { 1: 'typed', 2: 'two' }
            },
            'had to be saved again, because another program has added a row': {
                meanwhile: () => changeFile("INSERT INTO records VALUES (3, 'three')"), result: { 2: 'two', 3: 'three', 7: 'typed' }
            },
            'was refused, because another program has added a row with it': {
                meanwhile: () => changeFile("INSERT INTO records VALUES (7, 'one')"), refusal: /UNIQUE/, result: { 1: 'typed', 2: 'two', 7: 'one' }
            }
        })) {
            test(`is saved in that row if the page has asked for the rows while a new key ${what}`, async () => {
                (service as any).canLock = false; // With a lock, no other program could write meanwhile.
                const saveChangesToFile = (service as any).saveChangesToFile.bind(service);
                let reading!: Promise<EditableTableData>;
                (service as any).saveChangesToFile = async (content: Uint8Array) => {
                    (service as any).saveChangesToFile = saveChangesToFile;
                    reading = service.getTableData('records');
                    const early = await Promise.race([reading, new Promise(resolve => setImmediate(resolve))]);
                    assert.strictEqual(early, undefined, 'the page has got rows that are not in the file yet');
                    meanwhile();
                    await saveChangesToFile(content);
                };
                await (refusal ? assert.rejects(changeKey(1, 7), refusal) : changeKey(1, 7));
                const data = await reading;
                assert.deepStrictEqual(data.values, rows);
                await service.updateCellData('records', identityFor(data, 'name', 'one'), 'name', 'typed', 'one');
                assert.deepStrictEqual(names(), result);
            });
        }

        test('is saved in that row if a new key for it could not be saved', async () => {
            const saveChangesToFile = (service as any).saveChangesToFile.bind(service);
            (service as any).saveChangesToFile = async () => { throw new Error('disk full'); };
            await assert.rejects(changeKey(1, 7), /disk full/);
            (service as any).saveChangesToFile = saveChangesToFile;
            await rename(1, 'typed', 'one');
            assert.deepStrictEqual(names(), { 1: 'typed', 2: 'two' });
        });

        for (const [what, replaceRow] of Object.entries({
            'was deleted and a new row has got its last key': async () => {
                await service.deleteRows('records', [withKey(7)]);
                await service.executeQuery(`INSERT INTO records VALUES (7, 'new')`);
            },
            'is gone and another row has got its last key': async () => {
                await service.executeQuery('DELETE FROM records WHERE id = 7');
                await changeKey(2, 7);
            },
            'was deleted, and so was the next one with its first key': async () => {
                await service.deleteRows('records', [withKey(7)]);
                await changeKey(2, 1);
                await service.deleteRows('records', [withKey(1)]);
                await service.executeQuery(`INSERT INTO records VALUES (1, 'new'), (7, 'new')`);
            }
        })) {
            test(`is refused when that row ${what}`, async () => {
                await changeKey(1, 7);
                await replaceRow();
                const [[name]] = (await service.executeQuery('SELECT name FROM records WHERE id = 7')).values;
                await assert.rejects(rename(1, 'typed', name), /No row was updated/);
            });
        }
    });

    test('accepts the texts of open cells only together with their cells and the requests that the page waits for', () => {
        const edit = { tableName: 'records', rowIdentity: { kind: 'rowid', parts: [{ column: 'rowid', value: 1 }] }, columnName: 'name', newValue: 'typed' };
        const message = { type: 'openCellsChanged', edits: [], pendingRequests: [] };
        assert.ok(isWebviewToExtensionMessage(message));
        assert.ok(isWebviewToExtensionMessage({ ...message, edits: [edit, { ...edit, error: 'Invalid escape' }], pendingRequests: ['edit 1', 'edit 2'] }));
        assert.ok(isWebviewToExtensionMessage({ ...message, edits: [{ ...edit, expectedRow: [['name', null], ['photo', new Uint8Array(2)]] }] }));
        const invalidRows = [{}, ['name'], [['name']], [[1, 'one']], [['name', {}]]].map(expectedRow => ({ ...edit, expectedRow }));
        for (const invalid of [null, 'typed', { ...edit, rowIdentity: undefined }, { ...edit, tableName: 1 }, { ...edit, error: 1 }, ...invalidRows]) {
            assert.ok(!isWebviewToExtensionMessage({ ...message, edits: [edit, invalid] }), JSON.stringify(invalid));
        }
        assert.ok(!isWebviewToExtensionMessage({ ...message, edits: undefined }));
        for (const pendingRequests of [undefined, 'edit 1', ['edit 1', 2]]) {
            assert.ok(!isWebviewToExtensionMessage({ ...message, pendingRequests }), JSON.stringify(pendingRequests));
        }
    });

    test('restores deleted rows in memory and on disk when persistence fails', async () => {
        createDatabase(`
            CREATE TABLE records (id INTEGER PRIMARY KEY, value TEXT);
            INSERT INTO records VALUES (1, 'original');
        `);
        await service.openDatabase(databasePath);
        (service as any).saveChangesToFile = async (databaseState?: Uint8Array) => {
            assert.ok(databaseState instanceof Uint8Array);
            throw new Error('forced delete persistence failure');
        };

        await assert.rejects(
            service.deleteRow('records', { column: 'id', value: 1 }),
            /forced delete persistence failure/
        );

        const afterFailure = await service.getTableData('records');
        assert.deepStrictEqual(afterFailure.values, [[1, 'original']]);
        assert.deepStrictEqual(readRows('SELECT id, value FROM records'), [{ id: 1, value: 'original' }]);
    });

    test('preserves earlier in-memory query changes when later persistence fails', async () => {
        createDatabase(`
            CREATE TABLE records (id INTEGER PRIMARY KEY, value TEXT);
            INSERT INTO records VALUES (1, 'disk-one'), (2, 'disk-two'), (3, 'disk-three');
        `);
        await service.openDatabase(databasePath);
        await service.executeQuery("UPDATE records SET value = 'query-change' WHERE id = 1");
        const data = await service.getTableData('records');
        (service as any).saveChangesToFile = async () => {
            throw new Error('forced persistence failure');
        };

        await assert.rejects(
            service.updateCellData('records', identityFor(data, 'id', 2), 'value', 'must-not-stick'),
            /forced persistence failure/
        );
        await assert.rejects(
            service.deleteRow('records', { column: 'id', value: 3 }),
            /forced persistence failure/
        );

        const afterFailures = await service.getTableData('records');
        assert.deepStrictEqual(afterFailures.values, [
            [1, 'query-change'],
            [2, 'disk-two'],
            [3, 'disk-three']
        ]);
        assert.deepStrictEqual(readRows('SELECT id, value FROM records ORDER BY id'), [
            { id: 1, value: 'disk-one' },
            { id: 2, value: 'disk-two' },
            { id: 3, value: 'disk-three' }
        ]);
    });

    test('rolls back deletes unless exactly one row matches', async () => {
        createDatabase(`
            CREATE TABLE records (id INTEGER PRIMARY KEY, category TEXT, value TEXT);
            INSERT INTO records VALUES (1, 'duplicate', 'one'), (2, 'duplicate', 'two'), (3, 'unique', 'three');
        `);
        await service.openDatabase(databasePath);
        const saveChangesToFile = (service as any).saveChangesToFile.bind(service);
        let persistenceAttempts = 0;
        (service as any).saveChangesToFile = async (databaseState?: Uint8Array) => {
            persistenceAttempts++;
            await saveChangesToFile(databaseState);
        };

        await assert.rejects(
            service.deleteRow('records', { column: 'category', value: 'duplicate' }),
            /expected one changed row but SQLite reported 2/
        );
        await assert.rejects(
            service.deleteRow('records', { column: 'id', value: 99 }),
            /No row was deleted/
        );

        assert.strictEqual(persistenceAttempts, 0);
        assert.deepStrictEqual((await service.getTableData('records')).values, [
            [1, 'duplicate', 'one'],
            [2, 'duplicate', 'two'],
            [3, 'unique', 'three']
        ]);
        assert.deepStrictEqual(readRows('SELECT id, category, value FROM records ORDER BY id'), [
            { id: 1, category: 'duplicate', value: 'one' },
            { id: 2, category: 'duplicate', value: 'two' },
            { id: 3, category: 'unique', value: 'three' }
        ]);
    });

    test('replaces only the value that the page shows, whatever its type', async () => {
        createDatabase(`
            CREATE TABLE content (id INTEGER PRIMARY KEY, value);
            INSERT INTO content VALUES (1, 'text'), (2, ''), (3, NULL), (4, 42), (5, 9223372036854775807), (6, 0.1),
                (7, 9e999), (8, -0.0), (9, 'a' || char(0) || 'b'), (10, '42'), (11, CAST(x'ff41' AS TEXT)), (12, 'gone');
        `);
        await service.openDatabase(databasePath);
        // The page gets the values as JSON and sends them back like that.
        const data = JSON.parse(JSON.stringify(await service.getTableData('content')));
        for (const [id, shown] of data.values) {
            const identity = identityFor(data, 'id', id);
            await service.updateCellData('content', identity, 'value', `edited ${id}`, shown);
            await assert.rejects(service.updateCellData('content', identity, 'value', 'must-not-stick', shown), /was changed to "edited \d+" meanwhile/);
        }
        assert.deepStrictEqual(readRows("SELECT id FROM content WHERE value <> 'edited ' || id"), []);

        await service.executeQuery('DELETE FROM content WHERE id = 12');
        await assert.rejects(service.updateCellData('content', identityFor(data, 'id', 12), 'value', 'must-not-stick', 'gone'), /No row was updated/);
    });

    test('serializes persistence for concurrent updates and deletes', async () => {
        createDatabase(`
            CREATE TABLE records (id INTEGER PRIMARY KEY, value TEXT);
            INSERT INTO records VALUES (1, 'one'), (2, 'two'), (3, 'three');
        `);
        await service.openDatabase(databasePath);
        const data = await service.getTableData('records');
        const saveChangesToFile = (service as any).saveChangesToFile.bind(service);
        let activeSaves = 0;
        let maxActiveSaves = 0;
        (service as any).saveChangesToFile = async (databaseState?: Uint8Array) => {
            activeSaves++;
            maxActiveSaves = Math.max(maxActiveSaves, activeSaves);
            await new Promise(resolve => setTimeout(resolve, 10));
            try {
                await saveChangesToFile(databaseState);
            } finally {
                activeSaves--;
            }
        };

        await Promise.all([
            service.updateCellData('records', identityFor(data, 'id', 1), 'value', 'updated-one'),
            service.updateCellData('records', identityFor(data, 'id', 2), 'value', 'updated-two'),
            service.deleteRow('records', { column: 'id', value: 3 })
        ]);

        assert.strictEqual(maxActiveSaves, 1);
        assert.deepStrictEqual(readRows('SELECT id, value FROM records ORDER BY id'), [
            { id: 1, value: 'updated-one' },
            { id: 2, value: 'updated-two' }
        ]);
    });

    test('rejects stale and unavailable row identities without persisting changes', async () => {
        createDatabase(`
            CREATE TABLE stable (a TEXT NOT NULL, b TEXT NOT NULL, value TEXT, PRIMARY KEY (a, b));
            INSERT INTO stable VALUES ('one', 'same', 'first'), ('two', 'same', 'second');
            CREATE TABLE shadowed (rowid TEXT, _rowid_ TEXT, oid TEXT, value TEXT);
            INSERT INTO shadowed VALUES ('r', 'u', 'o', 'unchanged');
            CREATE VIEW stable_view AS SELECT * FROM stable;
        `);
        await service.openDatabase(databasePath);

        const staleIdentity: RowIdentity = {
            kind: 'primaryKey',
            parts: [{ column: 'a', value: 'missing' }, { column: 'b', value: 'missing' }]
        };
        await assert.rejects(
            service.updateCellData('stable', staleIdentity, 'value', 'must-not-write'),
            /No row was updated/
        );

        const shadowed = await service.getTableData('shadowed');
        assert.strictEqual(shadowed.editable, false);
        assert.ok(shadowed.rowIdentities.every(identity => identity === null));
        assert.match(shadowed.editError || '', /rowid aliases are shadowed/);
        const forgedShadowedIdentity: RowIdentity = {
            kind: 'rowid',
            parts: [{ column: 'rowid', value: 'r' }]
        };
        await assert.rejects(
            service.updateCellData('shadowed', forgedShadowedIdentity, 'value', 'must-not-write'),
            /rowid aliases are shadowed/
        );
        const shadowedAfterUpdate = await service.getTableData('shadowed');
        assert.strictEqual(shadowedAfterUpdate.values[0][3], 'unchanged');

        const view = await service.getTableData('stable_view');
        assert.strictEqual(view.editable, false);
        assert.match(view.editError || '', /Views cannot be edited safely/);

        service.closeDatabase();
        assert.deepStrictEqual(readRows('SELECT value FROM stable ORDER BY rowid'), [
            { value: 'first' },
            { value: 'second' }
        ]);
        assert.deepStrictEqual(readRows('SELECT value FROM shadowed'), [{ value: 'unchanged' }]);
    });
});
