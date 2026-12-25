import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import initSqlJs = require('sql.js');
import { DatabaseService } from '../databaseService';
import { DatabaseEditorProvider } from '../databaseEditorProvider';
import { normalizeRowLimit, normalizePageSize, normalizeTablePage, readRowLimitSettings, RowLimitReader, RowLimitSetting } from '../rowLimits';

suite('Row-limit normalization', () => {
    test('only zero and positive safe integers are accepted as caps', () => {
        for (const invalid of [undefined, null, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, '10']) {
            assert.strictEqual(normalizeRowLimit(invalid, 10000), 10000);
        }
        assert.strictEqual(normalizeRowLimit(0, 10000), 0);
        assert.strictEqual(normalizeRowLimit(5, 10000), 5);
        assert.strictEqual(normalizePageSize(NaN, 5), 5);
        assert.strictEqual(normalizePageSize(Number.MAX_SAFE_INTEGER + 1, 5, 1000), 5);
        assert.strictEqual(normalizePageSize(150000, 0), 150000);
    });

    test('default sizes and maximum settings share one fallback contract', () => {
        const settings = readRowLimitSettings((key, fallback) => key === 'maxTablePageSize' ? 1.5 : key === 'defaultPageSize' ? 200000 : fallback);
        assert.deepStrictEqual(settings, { queryMaxRows: 10000, maxTablePageSize: 100000, defaultPageSize: 100000 });
        assert.strictEqual(readRowLimitSettings((key, fallback) => key === 'maxTablePageSize' ? 5 : fallback).defaultPageSize, 5);
        assert.strictEqual(readRowLimitSettings((key, fallback) => key === 'defaultPageSize' ? 10.5 : fallback).defaultPageSize, 1000);
    });

    test('effective size drives offset and unsafe offsets are rejected', () => {
        assert.deepStrictEqual(normalizeTablePage(2, 200000, 5), { page: 2, pageSize: 5, offset: 5, maxTablePageSize: 5 });
        assert.deepStrictEqual(normalizeTablePage(NaN, NaN, 5), { page: 1, pageSize: 5, offset: 0, maxTablePageSize: 5 });
        assert.throws(() => normalizeTablePage(Number.MAX_SAFE_INTEGER, 100, 0), /integer range/);
    });
});

suite('Configurable row limits', function () {
    this.timeout(20000);
    let SQL: initSqlJs.SqlJsStatic;
    let tempDir: string;
    let databasePath: string;
    let service: DatabaseService;
    let settings: Partial<Record<RowLimitSetting, unknown>>;
    let read: RowLimitReader;

    suiteSetup(async () => {
        SQL = await initSqlJs({ locateFile: file => path.join(__dirname, '..', '..', 'node_modules', 'sql.js', 'dist', file) });
    });

    setup(() => {
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlite-intelliview-row-limits-'));
        databasePath = path.join(tempDir, 'test.sqlite');
        settings = {};
        read = (key, fallback) => Object.prototype.hasOwnProperty.call(settings, key) ? settings[key] : fallback;
        service = new DatabaseService(read);
    });

    teardown(() => {
        service.closeDatabase();
        fs.rmSync(tempDir, { recursive: true, force: true });
    });

    async function createRows(count: number): Promise<void> {
        const db = new SQL.Database();
        try {
            db.exec(`
                CREATE TABLE records (id INTEGER PRIMARY KEY, body TEXT, parent_id INTEGER);
                WITH RECURSIVE sequence(id) AS (
                    SELECT 1 UNION ALL SELECT id + 1 FROM sequence WHERE id < ${count}
                ) INSERT INTO records SELECT id, 'row-' || id, NULL FROM sequence;
            `);
            fs.writeFileSync(databasePath, Buffer.from(db.export()));
        } finally {
            db.close();
        }
        await service.openDatabase(databasePath);
    }

    function providerHarness() {
        const messages: any[] = [];
        const panel = { webview: { postMessage: (message: unknown) => { messages.push(message); return Promise.resolve(true); } } };
        const provider = new DatabaseEditorProvider({} as vscode.ExtensionContext, read) as any;
        provider.getOrCreateConnection = async () => service;
        provider.webviewPanels.set(databasePath, new Set([panel]));
        return { provider, panel, messages };
    }

    test('query editor defaults, custom caps, unlimited mode, and exact-size results', async () => {
        await createRows(10001);
        const defaults = await service.executeUserQuery('SELECT * FROM records');
        assert.strictEqual(defaults.values.length, 10000);
        assert.strictEqual(defaults.truncated, true);
        assert.strictEqual(defaults.maxRows, 10000);
        settings.queryMaxRows = 3;
        assert.strictEqual((await service.executeUserQuery('SELECT * FROM records')).values.length, 3);
        const exact = await service.executeUserQuery('SELECT * FROM records LIMIT 3');
        assert.strictEqual(exact.truncated, false);
        settings.queryMaxRows = 0;
        const unlimited = await service.executeUserQuery('SELECT * FROM records');
        assert.strictEqual(unlimited.values.length, 10001);
        assert.strictEqual(unlimited.truncated, false);
        assert.strictEqual(unlimited.maxRows, 0);
    });

    test('small query caps do not truncate schema, ER metadata, counts or internal reads', async () => {
        await createRows(12);
        settings.queryMaxRows = 1;
        assert.strictEqual((await service.executeUserQuery('SELECT * FROM records')).values.length, 1);
        assert.deepStrictEqual((await service.getTableSchema('records')).values.map(row => row[1]), ['id', 'body', 'parent_id']);
        assert.strictEqual((await service.getTableInfo('records')).length, 3);
        assert.strictEqual(await service.getRowCount('records'), 12);
        assert.strictEqual((await service.executeQuery('SELECT * FROM records')).values.length, 12);
        const { provider, panel, messages } = providerHarness();
        await provider.handleERDiagramRequest(panel, databasePath);
        const diagram = messages.find(message => message.type === 'erDiagram');
        assert.strictEqual(diagram.success, true);
        assert.strictEqual(diagram.tables[0].columns.length, 3);
        await provider.handleQueryExecution(panel, databasePath, 'SELECT * FROM records');
        const result = messages.find(message => message.type === 'queryResult');
        assert.strictEqual(result.data.length, 1);
        assert.strictEqual(result.truncated, true);
        assert.strictEqual(result.maxRows, 1);
        messages.length = 0;
        await provider.handleQueryExecution(panel, databasePath, 'PRAGMA table_info(records)');
        assert.strictEqual(messages[0].type, 'queryResult');
        assert.strictEqual(messages[0].truncated, true);
        assert.ok(!messages.some(message => message.type === 'tableSchema'));
    });

    test('finite and unlimited table caps can exceed the former 100000-row limit', async () => {
        await createRows(100005);
        assert.strictEqual((await service.getTableData('records', 200000)).values.length, 100000);
        settings.maxTablePageSize = 100003;
        const first = await service.getTableDataPaginated('records', 1, 200000);
        assert.strictEqual(first.values.length, 100003);
        assert.strictEqual(first.pageSize, 100003);
        const second = await service.getTableDataPaginated('records', 2, 200000);
        assert.deepStrictEqual(second.values.map(row => row[0]), [100004, 100005]);
        assert.strictEqual(second.offset, 100003);
        settings.maxTablePageSize = 0;
        assert.strictEqual((await service.getTableData('records', 200000)).values.length, 100005);
    });

    test('capped pages cover all rows and invalid fallbacks also respect small caps', async () => {
        await createRows(12);
        settings.maxTablePageSize = 5;
        const pages = await Promise.all([1, 2, 3].map(page => service.getTableDataPaginated('records', page, 200000)));
        assert.deepStrictEqual(pages.map(page => page.values.map(row => row[0])), [[1, 2, 3, 4, 5], [6, 7, 8, 9, 10], [11, 12]]);
        for (const invalid of [NaN, Infinity, -1, 0, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
            assert.strictEqual((await service.getTableData('records', invalid)).values.length, 5);
            const second = await service.getTableDataPaginated('records', 2, invalid);
            assert.strictEqual(second.values[0][0], 6);
            assert.strictEqual(second.pageSize, 5);
            assert.strictEqual(second.offset, 5);
        }
        await assert.rejects(service.getTableDataPaginated('records', Number.MAX_SAFE_INTEGER, 5), /integer range/);
    });

    test('provider stores and returns effective sizes for loads, counts, cell edits and external refreshes', async () => {
        await createRows(12);
        settings.maxTablePageSize = 5;
        const { provider, panel, messages } = providerHarness();
        await provider.handleTableDataRequest(panel, databasePath, 'records', undefined, 2, 200000);
        await new Promise<void>(resolve => setImmediate(resolve));
        const initial = messages.find(message => message.type === 'tableData');
        const count = messages.find(message => message.type === 'tableRowCount');
        assert.strictEqual(initial.pageSize, 5);
        assert.strictEqual(initial.page, 2);
        assert.strictEqual(initial.maxTablePageSize, 5);
        assert.strictEqual(initial.deletable, true);
        assert.strictEqual(count.pageSize, 5);
        assert.strictEqual(count.totalRows, 12);
        assert.ok(messages.indexOf(initial) < messages.indexOf(count));
        assert.strictEqual(provider.lastSync.get(panel).pageSize, 5);
        messages.length = 0;
        await provider.handleCellUpdateRequest(panel, databasePath, 'records', 'edit-1', initial.rowIdentities[0], 'body', 'changed');
        const afterEdit = messages.find(message => message.type === 'tableData');
        assert.strictEqual(afterEdit.pageSize, 5);
        assert.deepStrictEqual(afterEdit.data[0], [6, 'changed', null]);
        messages.length = 0;
        await provider.handleExternalDatabaseChange(databasePath);
        const afterRefresh = messages.find(message => message.type === 'tableData');
        assert.strictEqual(afterRefresh.pageSize, 5);
        assert.strictEqual(afterRefresh.page, 2);
        assert.strictEqual(afterRefresh.maxTablePageSize, 5);
        assert.strictEqual(provider.lastSync.get(panel).pageSize, 5);
        settings.maxTablePageSize = 3;
        messages.length = 0;
        await provider.handleExternalDatabaseChange(databasePath);
        const changedCap = messages.find(message => message.type === 'tableData');
        assert.strictEqual(changedCap.pageSize, 3);
        assert.strictEqual(changedCap.maxTablePageSize, 3);
        assert.strictEqual(provider.lastSync.get(panel).pageSize, 3);
    });

    test('provider ignores counts and data from replaced requests', async () => {
        await createRows(12);
        settings.maxTablePageSize = 5;
        const { provider, panel, messages } = providerHarness();
        const originalCount = service.getRowCount.bind(service);
        let finishOldCount!: (count: number) => void;
        service.getRowCount = () => new Promise(resolve => { finishOldCount = resolve; });
        await provider.handleTableDataRequest(panel, databasePath, 'records', undefined, 1, 1000);
        service.getRowCount = originalCount;
        await provider.handleTableDataRequest(panel, databasePath, 'records', undefined, 2, 1000);
        finishOldCount(999);
        await new Promise<void>(resolve => setImmediate(resolve));
        assert.ok(!messages.some(message => message.type === 'tableRowCount' && message.totalRows === 999));
        assert.strictEqual(provider.rowCountCache.get(`${databasePath}:records`), 12);

        const originalRead = service.getTableDataPaginated.bind(service);
        const oldPage = await originalRead('records', 1, 1000);
        let finishOldRead!: (result: typeof oldPage) => void;
        service.getTableDataPaginated = () => new Promise(resolve => { finishOldRead = resolve; });
        const pending = provider.handleTableDataRequest(panel, databasePath, 'records', undefined, 1, 1000);
        await Promise.resolve();
        service.getTableDataPaginated = originalRead;
        await provider.handleTableDataRequest(panel, databasePath, 'records', undefined, 3, 1000);
        messages.length = 0;
        finishOldRead(oldPage);
        await pending;
        assert.deepStrictEqual(messages, []);
        assert.strictEqual(provider.lastSync.get(panel).page, 3);
    });

    test('provider names the table whose rows could not be loaded, also when a refresh replaces the load', async () => {
        await createRows(2);
        await service.executeQuery('CREATE VIEW broken AS SELECT * FROM missing');
        const { provider, panel, messages } = providerHarness();
        const failure = { type: 'error', failedTable: 'broken', reason: 'no such table: main.missing' };
        await provider.handleTableDataRequest(panel, databasePath, 'broken', undefined, 1, 10);
        assert.deepStrictEqual(messages, [{
            ...failure, message: 'Failed to load table data: Error: no such table: main.missing'
        }]);

        // The file changes while the table is being opened. Only the refresh
        // answers then, so it has to name the table as well.
        messages.length = 0;
        const loading = provider.handleTableDataRequest(panel, databasePath, 'broken', undefined, 1, 10);
        await provider.handleExternalDatabaseChange(databasePath);
        await loading;
        assert.deepStrictEqual(messages, [{
            ...failure, message: 'Failed to refresh database: Error: no such table: main.missing'
        }]);
    });

    test('provider names the table whose columns could not be read, apart from its rows', async () => {
        await createRows(2);
        await service.executeQuery('CREATE VIEW broken AS SELECT * FROM missing');
        const { provider, panel, messages } = providerHarness();
        await provider.handleTableSchemaRequest(panel, databasePath, 'broken');
        assert.deepStrictEqual(messages, [{
            type: 'error', failedSchema: 'broken', reason: 'no such table: main.missing',
            message: 'Failed to load table schema: Error: Query execution failed: Error: no such table: main.missing'
        }]);
    });

    test('an external refresh shows rows that can be read but not counted, as a normal load does', async () => {
        await createRows(30);
        await service.executeQuery(`UPDATE records SET body = CASE id WHEN 25 THEN '{bad' ELSE '{"a":1}' END`);
        await service.executeQuery(`CREATE VIEW readable AS SELECT id FROM records WHERE json_extract(body, '$.a') = 1`);
        await assert.rejects(service.getRowCount('readable'), /malformed JSON/);
        const { provider, panel, messages } = providerHarness();
        await provider.handleTableDataRequest(panel, databasePath, 'readable', undefined, 1, 10);
        const loaded = messages.find(message => message.type === 'tableData');
        assert.deepStrictEqual(loaded.data[0], [1]);

        messages.length = 0;
        await provider.handleExternalDatabaseChange(databasePath);
        assert.ok(!messages.some(message => message.type === 'error'));
        const refreshed = messages.filter(message => message.type === 'tableData');
        assert.strictEqual(refreshed.length, 1);
        assert.deepStrictEqual(refreshed[0].data, loaded.data);
        assert.strictEqual(refreshed[0].totalRows, null);
        assert.strictEqual(refreshed[0].totalRowsKnown, false);
        assert.strictEqual(provider.rowCountCache.has(`${databasePath}:readable`), false);
    });

    test('an external refresh supersedes pending row counts from the previous load', async () => {
        await createRows(12);
        settings.maxTablePageSize = 5;
        const { provider, panel, messages } = providerHarness();
        const originalCount = service.getRowCount.bind(service);
        let finishOldCount!: (count: number) => void;
        service.getRowCount = () => new Promise(resolve => { finishOldCount = resolve; });
        await provider.handleTableDataRequest(panel, databasePath, 'records', undefined, 1, 1000);
        service.getRowCount = originalCount;
        await provider.handleExternalDatabaseChange(databasePath);
        finishOldCount(999);
        await new Promise<void>(resolve => setImmediate(resolve));
        assert.ok(!messages.some(message => message.type === 'tableRowCount' && message.totalRows === 999));
        assert.strictEqual(provider.rowCountCache.get(`${databasePath}:records`), 12);
    });

    test('batch deletion invalidates counts for cascaded tables and returns the actual remaining count', async () => {
        await createRows(20);
        await service.executeQuery('CREATE TABLE children(id INTEGER PRIMARY KEY, parent_id INTEGER REFERENCES records(id) ON DELETE CASCADE)');
        await service.executeQuery('INSERT INTO children VALUES (1,1),(2,20)');
        await service.executeQuery('CREATE TRIGGER delete_neighbours AFTER DELETE ON records WHEN OLD.id=1 BEGIN DELETE FROM records WHERE id BETWEEN 2 AND 18; END');
        await service.executeQuery('PRAGMA foreign_keys=ON');
        const { provider, panel, messages } = providerHarness();
        await provider.handleTableDataRequest(panel, databasePath, 'children', undefined, 1, 10);
        await new Promise<void>(resolve => setImmediate(resolve));
        assert.strictEqual(provider.rowCountCache.get(`${databasePath}:children`), 2);
        const identity = (await service.getTableData('records')).rowIdentities[0];
        await provider.handleDeleteRowsRequest(panel, databasePath, 'records', 'delete-cascade', [identity]);
        const deleted = messages.find(message => message.type === 'deleteRowsSuccess');
        assert.strictEqual(deleted.changes, 1);
        assert.strictEqual(deleted.totalRows, 2, 'trigger deletions are reflected in the authoritative total');
        assert.strictEqual(provider.rowCountCache.has(`${databasePath}:children`), false);
        messages.length = 0;
        await provider.handleTableDataRequest(panel, databasePath, 'children', undefined, 1, 10);
        await new Promise<void>(resolve => setImmediate(resolve));
        assert.deepStrictEqual(messages.find(message => message.type === 'tableData').data, [[2, 20]]);
        assert.strictEqual(messages.find(message => message.type === 'tableRowCount').totalRows, 1);
    });

    test('a committed deletion rejects late pre-delete counts and remains successful when recounting fails', async () => {
        await createRows(12);
        const { provider, panel, messages } = providerHarness();
        const originalCount = service.getRowCount.bind(service);
        let finishOldCount!: (count: number) => void;
        service.getRowCount = () => new Promise(resolve => { finishOldCount = resolve; });
        await provider.handleTableDataRequest(panel, databasePath, 'records', undefined, 1, 10);
        const identity = messages.find(message => message.type === 'tableData').rowIdentities[0];
        messages.length = 0;
        service.getRowCount = async () => { throw new Error('count unavailable'); };
        await provider.handleDeleteRowsRequest(panel, databasePath, 'records', 'delete-count-failure', [identity]);
        finishOldCount(12);
        await new Promise<void>(resolve => setImmediate(resolve));
        assert.ok(!messages.some(message => message.type === 'tableRowCount' || message.type === 'deleteRowsError'));
        const deleted = messages.find(message => message.type === 'deleteRowsSuccess');
        assert.strictEqual(deleted.changes, 1);
        assert.strictEqual(deleted.totalRows, undefined);
        assert.strictEqual(provider.rowCountCache.has(`${databasePath}:records`), false);
        service.getRowCount = originalCount;
        assert.strictEqual(await service.getRowCount('records'), 11);
    });

    for (const timing of ['queued', 'saving'] as const) {
        test(`deletion refreshes a destination table opened while the write is ${timing}`, async () => {
            await createRows(2);
            await service.executeQuery('CREATE TABLE children(id INTEGER PRIMARY KEY, parent_id INTEGER REFERENCES records(id) ON DELETE CASCADE)');
            await service.executeQuery('INSERT INTO children VALUES (1,1),(2,2)');
            await service.executeQuery('PRAGMA foreign_keys=ON');
            const { provider, panel, messages } = providerHarness();
            await provider.handleTableDataRequest(panel, databasePath, 'children', undefined, 1, 10);
            await new Promise<void>(resolve => setImmediate(resolve));
            await provider.handleTableDataRequest(panel, databasePath, 'records', undefined, 1, 10);
            const rows = (await service.getTableData('records')).rowIdentities;
            const originalSave = (service as any).saveChangesToFile.bind(service);
            let enterSave!: () => void;
            let releaseSave!: () => void;
            const enteredSave = new Promise<void>(resolve => { enterSave = resolve; });
            const saveGate = new Promise<void>(resolve => { releaseSave = resolve; });
            let saves = 0;
            (service as any).saveChangesToFile = async (bytes: Uint8Array) => {
                if (++saves === 1) { enterSave(); await saveGate; }
                await originalSave(bytes);
            };
            const editing = timing === 'queued'
                ? service.updateCellData('records', rows[1]!, 'body', 'updated') : undefined;
            if (editing) {
                await enteredSave;
            }
            const deleting = provider.handleDeleteRowsRequest(panel, databasePath, 'records', `delete-${timing}`, [rows[0]]);
            if (!editing) {
                await enteredSave;
            }
            messages.length = 0;
            const opening = provider.handleTableDataRequest(panel, databasePath, 'children', undefined, 1, 10);
            await new Promise<void>(resolve => setImmediate(resolve));
            assert.strictEqual(messages.some(message => message.type === 'tableData'), timing === 'queued', 'only rows that the write can change wait until it is saved');
            releaseSave();
            await opening;
            await editing;
            await deleting;
            await new Promise<void>(resolve => setImmediate(resolve));
            assert.strictEqual(messages.filter(message => message.type === 'deleteRowsSuccess').length, 1);
            const loads = messages.filter(message => message.type === 'tableData' && message.tableName === 'children');
            assert.deepStrictEqual(loads.map(load => load.data), [timing === 'queued' ? [[1, 1], [2, 2]] : [[2, 2]], [[2, 2]]]);
            const [, refreshed] = loads;
            assert.strictEqual(refreshed.preserveEditing, true, 'destination edits must not be overwritten by an automatic refresh');
            assert.strictEqual(messages.find(message => message.type === 'tableRowCount' && message.tableName === 'children').totalRows, 1);
        });
    }

    test('rows sent after a cell save or a change by another program do not replace an open editor', async () => {
        await createRows(2);
        const { provider, panel, messages } = providerHarness();
        await provider.handleTableDataRequest(panel, databasePath, 'records', undefined, 1, 10);
        const [identity] = messages.find(message => message.type === 'tableData').rowIdentities;
        await provider.handleCellUpdateRequest(panel, databasePath, 'records', 'edit', identity, 'body', 'edited');
        await provider.handleExternalDatabaseChange(databasePath);
        const loads = messages.filter(message => message.type === 'tableData');
        assert.deepStrictEqual(loads.map(load => load.preserveEditing), [false, true, true]);
        assert.deepStrictEqual(loads.map(load => load.data[0][1]), ['row-1', 'edited', 'edited']);
    });

    test('a save that waited for a new key of its row is answered after the page got that key', async () => {
        await createRows(1);
        const { provider, panel, messages } = providerHarness();
        const { rowIdentities: [identity] } = await service.getTableData('records');
        const save = (requestId: string, rowIdentity: unknown, column: string, value: string) =>
            provider.handleCellUpdateRequest(panel, databasePath, 'records', requestId, rowIdentity, column, value);
        await Promise.all([save('key', identity, 'id', '10'), save('text', identity, 'body', 'edited')]);
        assert.deepStrictEqual(messages.map(({ type, requestId }) => [type, requestId]), [['cellUpdateSuccess', 'key'], ['cellUpdateSuccess', 'text']]);
        assert.deepStrictEqual((await service.executeQuery('SELECT id, body FROM records')).values, [[10, 'edited']]);
    });

    test('the page can ask for rows that wait for an open cell, and cannot save over a value that changed since', async () => {
        await createRows(1);
        const { provider, panel, messages } = providerHarness();
        let receive!: (message: unknown) => void;
        Object.assign(panel, { onDidDispose() {} });
        Object.assign(panel.webview, { onDidReceiveMessage: (handler: typeof receive) => { receive = handler; } });
        provider.getHtmlForWebview = () => '';
        await provider.resolveCustomEditor({ uri: { scheme: 'file', fsPath: databasePath } }, panel);
        const answer = async (type: string) => {
            for (;;) {
                const message = messages.find(candidate => candidate.type === type);
                if (message) { return message; }
                await new Promise(resolve => setTimeout(resolve, 5));
            }
        };

        receive({ type: 'getTableData', tableName: 'records', page: 1, pageSize: 10, preserveEditing: true });
        const { preserveEditing, rowIdentities: [rowIdentity], data: [[, expectedValue]] } = await answer('tableData');
        assert.strictEqual(preserveEditing, true);

        await service.executeQuery("UPDATE records SET body = 'newer'");
        const save = { type: 'updateCellData', tableName: 'records', requestId: 'edit', rowIdentity, columnName: 'body', newValue: 'edited', expectedValue };
        receive(save);
        const refusal = await answer('cellUpdateError');
        assert.match(refusal.message, /was changed to "newer" meanwhile/);
        assert.deepStrictEqual([refusal.outdated, refusal.currentValue], [true, 'newer']);
        assert.strictEqual((await service.executeQuery('SELECT body FROM records')).values[0][0], 'newer');

        messages.length = 0;
        receive({ ...save, columnName: 'missing' });
        assert.strictEqual((await answer('cellUpdateError')).outdated, false, 'the rows on screen are right, so they need not be read again');
    });

    /** Records whose changes are logged by a trigger, and a page that has shown the log and then the records. */
    async function openLoggedRecords() {
        await createRows(2);
        await service.executeQuery('CREATE TABLE log(id INTEGER PRIMARY KEY, entry TEXT)');
        await service.executeQuery('CREATE TRIGGER log_changes AFTER UPDATE ON records BEGIN INSERT INTO log(entry) VALUES (NEW.body); END');
        const { provider, panel, messages } = providerHarness();
        provider.activeConnections.set(`${databasePath}:`, service);
        const open = async (table: string) => {
            await provider.handleTableDataRequest(panel, databasePath, table, undefined, 1, 10);
            await new Promise<void>(resolve => setImmediate(resolve));
        };
        await open('log');
        await open('records');
        const [identity] = messages.find(message => message.tableName === 'records').rowIdentities;
        messages.length = 0;
        return {
            open, messages,
            async save() {
                await provider.handleCellUpdateRequest(panel, databasePath, 'records', 'edit', identity, 'body', 'edited');
                await new Promise<void>(resolve => setImmediate(resolve));
            },
            /** What the page was told about the log: its rows, or its total when that has been counted. */
            log: () => messages.filter(message => message.tableName === 'log' && ['tableData', 'tableRowCount'].includes(message.type))
                .map(message => message.data ?? message.totalRows)
        };
    }

    test('a cell save refreshes another table that was opened just before it, with its total', async () => {
        const { open, save, messages, log } = await openLoggedRecords();
        await open('log');
        await save();
        assert.deepStrictEqual(log(), [[], [[1, 'edited']], 1]);
        assert.strictEqual(messages.filter(message => message.type === 'tableData').pop().preserveEditing, true, 'an edit begun in that table must survive');
    });

    test('a cell save that fails does not show in rows that are asked for meanwhile, and no others are read again', async () => {
        const { open, save, messages, log } = await openLoggedRecords();
        (service as any).saveChangesToFile = async () => { throw new Error('disk full'); };
        await save();
        assert.deepStrictEqual(messages.map(message => message.type), ['cellUpdateError']);
        let opening!: Promise<void>;
        (service as any).saveChangesToFile = async () => {
            opening = open('log');
            await new Promise<void>(resolve => setImmediate(resolve));
            throw new Error('disk full');
        };
        await save();
        await opening;
        assert.deepStrictEqual(log(), [[]]);
        assert.strictEqual(messages.find(message => message.type === 'tableData').totalRows, 0);
    });

    test('a stored cell is not reported as failed when the rows on screen cannot be read again', async () => {
        const { save, messages } = await openLoggedRecords();
        service.getTableDataPaginated = async () => { throw new Error('malformed JSON'); };
        await save();
        assert.deepStrictEqual(messages.map(message => message.type), ['cellUpdateSuccess', 'error']);
    });

    test('provider preserves separate virtual-table editing and deletion capabilities on loads and refreshes', async () => {
        await createRows(2);
        await service.executeQuery('CREATE VIRTUAL TABLE documents USING fts3(title)');
        await service.executeQuery("INSERT INTO documents(title) VALUES ('before')");
        const data = await service.getTableData('documents');
        await service.updateCellData('documents', data.rowIdentities[0]!, 'title', 'edited');
        const { provider, panel, messages } = providerHarness();
        await provider.handleTableDataRequest(panel, databasePath, 'documents', undefined, 1, 10);
        await provider.handleExternalDatabaseChange(databasePath);
        const snapshots = messages.filter(message => message.type === 'tableData');
        assert.strictEqual(snapshots.length, 2);
        for (const snapshot of snapshots) {
            assert.strictEqual(snapshot.editable, true);
            assert.strictEqual(snapshot.deletable, false);
            assert.match(snapshot.deleteError, /virtual table/i);
            assert.deepStrictEqual(snapshot.data, [['edited']]);
            assert.ok(snapshot.rowIdentities[0]);
        }
    });
});
