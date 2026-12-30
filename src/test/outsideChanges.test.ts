import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { ChildProcessWithoutNullStreams, spawn, spawnSync } from 'child_process';
import { DatabaseEditorProvider } from '../databaseEditorProvider';
import type { lockDatabase } from '../databaseLock';
import { hasChangedSince, readDatabaseFileState } from '../databaseFileState';
import { DatabaseService, EditableTableData, OutdatedCellError, OutdatedRowError, RowIdentity, RowValues } from '../databaseService';
import { finishSqlCipherWork, startSqlCipherWork } from '../sqlcipher';
import type { Sqlite3CliInfo } from '../walUtils';
import { canAddPages, canReplacePages, waitUntil } from './sqlcipherProgram';

// Replacing a function here replaces it for the extension too.
const walUtils = require('../walUtils') as { getSqlite3CliInfo: () => Promise<Sqlite3CliInfo | null> };
const sqlcipher = require('../sqlcipher') as { decryptDatabase: typeof import('../sqlcipher').decryptDatabase };
const databaseLock = require('../databaseLock') as { replacePages: () => string[]; copyPages: () => string[]; lockDatabase: typeof lockDatabase };
const { getSqlite3CliInfo } = walUtils;
const { decryptDatabase } = sqlcipher;
const { replacePages, copyPages } = databaseLock;
const originalFs = require('fs') as typeof fs;
const { fstatSync, fsyncSync, readFileSync } = originalFs;
const { PATH = '' } = process.env;
const usualSetTimeout = setTimeout;

// With the pages in between, the last table gets another place in the file when SQLCipher writes it anew.
const PEOPLE = `CREATE TABLE people(id INTEGER PRIMARY KEY, name); INSERT INTO people VALUES (1,'one'),(2,'two'),(3,'three');
    CREATE TABLE pages(content); WITH RECURSIVE ids(id) AS (SELECT 1 UNION ALL SELECT id + 1 FROM ids WHERE id < 40) INSERT INTO pages SELECT hex(zeroblob(1500)) FROM ids;
    CREATE TABLE visits(id INTEGER PRIMARY KEY)`;
const SHOWN = [[1, 'one'], [2, 'two'], [3, 'three']];
const BUSY = /Another program is using this file/;
const person = (id: number): RowIdentity => ({ kind: 'primaryKey', parts: [{ column: 'id', value: id }] });
/** What the page knows about a row that it shows. */
const shownRow = ({ columns, rowIdentities, values }: EditableTableData, index: number) => ({
    identity: rowIdentities[index]!, row: columns.map((column, place): RowValues[number] => [column, values[index][place]])
});
/** How the user is told about a row that has changed, or that is another one. */
const anotherRow = (now: string) => `This row was changed meanwhile, or another row has taken its place: its ${now}. Nothing was saved.`;
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** Another program that has a database open. */
class Program {
    private readonly process: ChildProcessWithoutNullStreams;
    private readonly closed: Promise<unknown>;
    private output = '';
    private runs = 0;

    constructor(command: string, databasePath: string, private readonly key?: string) {
        // With the usual PATH, so that this is never a stand-in (see standInFor).
        this.process = spawn(command, [databasePath], { env: { ...process.env, PATH } });
        this.closed = new Promise(resolve => this.process.on('close', resolve));
        this.process.stdout.on('data', data => { this.output += data; });
        this.process.stderr.on('data', data => { this.output += data; });
    }

    /** Returns the rows that the statements print, or their error. */
    async run(sql: string): Promise<string> {
        if (this.key && this.runs === 0) {
            this.runs++;
            await this.run(`PRAGMA key = '${this.key}'`);
        }
        const end = `end of run ${++this.runs}`;
        this.output = '';
        this.process.stdin.write(`${sql};\n.print ${end}\n`);
        while (!this.output.includes(end)) {
            await sleep(2);
        }
        return this.output.replace(end, '').trim().split(/\r?\n/).join(' ');
    }

    close(): Promise<unknown> {
        this.process.stdin.end();
        return this.closed;
    }

    /** Ends the program without giving it the chance to tidy up. */
    kill(): Promise<unknown> {
        this.process.kill('SIGKILL');
        return this.closed;
    }
}

/** Does something once, as soon as the extension has overwritten a file and flushed it. Before that, it flushes once to see whether it can. */
function afterOverwriting(work: () => void): void {
    let hasTried = false;
    originalFs.fsyncSync = file => {
        fsyncSync(file);
        if (hasTried) {
            originalFs.fsyncSync = fsyncSync;
            work();
        }
        hasTried = true;
    };
}

suite('Changes by another program', function () {
    this.timeout(30000);
    let sqlite3: string;
    let folder: string;
    let databasePath: string;
    let service: DatabaseService;
    let programs: Program[];

    suiteSetup(async function () {
        const found = await getSqlite3CliInfo();
        if (!found) {
            this.skip();
        }
        sqlite3 = found!.command;
    });

    setup(() => {
        folder = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlite-intelliview-outside-'));
        databasePath = path.join(folder, 'test.sqlite');
        service = new DatabaseService((_setting, fallback) => fallback);
        programs = [];
    });

    teardown(async () => {
        process.env.PATH = PATH;
        Object.assign(globalThis, { setTimeout: usualSetTimeout });
        Object.assign(walUtils, { getSqlite3CliInfo });
        Object.assign(databaseLock, { replacePages, copyPages });
        Object.assign(sqlcipher, { decryptDatabase });
        Object.assign(originalFs, { fstatSync, fsyncSync, readFileSync });
        service.closeDatabase();
        await Promise.all(programs.map(program => program.close()));
        fs.rmSync(folder, { recursive: true, force: true });
    });

    function start(key?: string): Program {
        const program = new Program(key ? 'sqlcipher' : sqlite3, databasePath, key);
        programs.push(program);
        return program;
    }

    /** Runs something at the last moment before an edit is saved, but only once. */
    function beforeSaving(work: () => Promise<void>): void {
        const save = (service as any).saveChangesToFile.bind(service);
        (service as any).saveChangesToFile = async (content: Uint8Array) => {
            (service as any).saveChangesToFile = save;
            await work();
            await save(content);
        };
    }

    for (const [kind, { journal, key }] of Object.entries<{ journal: string; key?: string }>({
        'an ordinary database': { journal: 'delete' },
        'a database in WAL mode': { journal: 'wal' },
        'an encrypted database': { journal: 'delete', key: 'secret' },
        'an encrypted database in WAL mode': { journal: 'wal', key: 'secret' }
    })) {
        suite(`in ${kind}`, () => {
            let program: Program;

            suiteSetup(function () {
                // Otherwise, edits are refused in WAL mode, and SQLCipher 3 locks the other program out.
                if ((key || journal === 'wal') && !canReplacePages(key ? 'sqlcipher' : sqlite3)) {
                    this.skip();
                }
            });

            setup(async () => {
                program = start(key);
                await program.run(`PRAGMA journal_mode=${journal}; ${PEOPLE}`);
                await service.openDatabase(databasePath, key);
            });

            /** What a program finds that opens the file afterwards. */
            async function read(): Promise<string> {
                return start(key).run('SELECT * FROM people; SELECT count(*) FROM visits; PRAGMA integrity_check');
            }

            test('an edit and a deletion are added to them, and the program goes on with both', async () => {
                await program.run('INSERT INTO visits VALUES (1)');
                await service.updateCellData('people', person(1), 'name', 'edited', 'one');
                assert.strictEqual(await program.run('SELECT name FROM people WHERE id = 1'), 'edited');
                await program.run('INSERT INTO visits VALUES (2)');
                await service.deleteRows('people', [person(2)], [SHOWN[1]]);
                assert.strictEqual(await program.run('INSERT INTO visits VALUES (3); SELECT count(*) FROM visits; PRAGMA integrity_check'), '3 ok');
                assert.strictEqual(await read(), '1|edited 3|three 3 ok');
                assert.strictEqual(await start(key).run('PRAGMA journal_mode'), journal);
            });

            /** An encrypted database gets more pages in another way, which every version can do. */
            const canGrow = () => !!key || journal !== 'wal' || canAddPages(sqlite3);

            test('the file grows and shrinks with its content while the program has it open', async function () {
                if (!canGrow()) {
                    this.skip();
                }
                const long = 'x'.repeat(300000);
                const { revision } = service;
                await service.updateCellData('people', person(1), 'name', long, 'one');
                assert.strictEqual(await program.run('INSERT INTO visits VALUES (1); SELECT sum(length(name)) FROM people; PRAGMA integrity_check'), '300008 ok');
                await service.updateCellData('people', person(1), 'name', 'short', long);
                assert.notStrictEqual(service.revision, revision);
                assert.strictEqual(await program.run('INSERT INTO visits VALUES (2); SELECT * FROM people; PRAGMA integrity_check'), '1|short 2|two 3|three ok');
                assert.strictEqual(await read(), '1|short 2|two 3|three 2 ok');
            });

            test('the file can be longer than the database in it', async function () {
                if (!canGrow()) {
                    this.skip();
                }
                // Some programs make it larger in big steps.
                await program.run('PRAGMA wal_checkpoint(TRUNCATE)');
                await program.close();
                fs.appendFileSync(databasePath, Buffer.alloc(20 * 4096, 'left over'));
                program = start(key);
                await program.run('INSERT INTO visits VALUES (1)');
                await service.updateCellData('people', person(1), 'name', 'x'.repeat(30000), 'one');
                assert.strictEqual(await program.run('INSERT INTO visits VALUES (2); SELECT sum(length(name)) FROM people; PRAGMA integrity_check'), '30008 ok');
                await service.updateCellData('people', person(1), 'name', 'x'.repeat(300000), 'x'.repeat(30000));
                assert.strictEqual(await program.run('INSERT INTO visits VALUES (3); SELECT sum(length(name)) FROM people; PRAGMA integrity_check'), '300008 ok');
            });

            test('what a killed program has saved is kept, and what it has not is undone', async () => {
                // With little memory, a program writes to the file before the transaction ends.
                for (const [index, memory] of ['', 'PRAGMA cache_size = 2;'].entries()) {
                    await program.run('INSERT INTO visits DEFAULT VALUES');
                    await program.run(`${memory} BEGIN; UPDATE pages SET content = 'unfinished' || content; UPDATE people SET name = 'unfinished'`);
                    await program.kill();
                    assert.ok(fs.readdirSync(folder).length > 1, 'the program has left nothing behind');
                    await service.updateCellData('people', person(1), 'name', `edit ${index}`, ['one', 'edit 0'][index]);
                    assert.strictEqual(await read(), `1|edit ${index} 2|two 3|three ${index + 1} ok`);
                    program = start(key);
                    assert.strictEqual(await program.run("SELECT count(*) FROM pages WHERE content LIKE 'unfinished%'"), '0');
                }
            });

            test('the file is not read again after a save if nobody else has changed it', async () => {
                await service.updateCellData('people', person(1), 'name', 'edited', 'one');
                const { revision } = service;
                await service.updateCellData('people', person(1), 'name', 'edited again', 'edited');
                await service.readOutsideChanges();
                assert.strictEqual(service.revision, revision);
                assert.strictEqual(await read(), '1|edited again 2|two 3|three 0 ok');
            });

            test('they are noticed even if the clock of the disk stands still', async () => {
                // Some disks keep times in steps of up to two seconds.
                Object.assign(originalFs, {
                    fstatSync: (file: number, options: fs.StatOptions & { bigint: true }) => Object.assign(fstatSync(file, options), { mtimeNs: 0n })
                });
                await service.updateCellData('people', person(1), 'name', 'edited', 'one');
                await program.run("UPDATE people SET name = 'their' WHERE id = 2; PRAGMA wal_checkpoint(TRUNCATE)");
                await service.updateCellData('people', person(3), 'name', 'edited too', 'three');
                assert.strictEqual(await read(), '1|edited 2|their 3|edited too 0 ok');
            });

            test('what the query editor has changed is saved with the next edit if the program has only opened the file', async () => {
                await service.executeUserQuery('INSERT INTO visits VALUES (99)');
                await service.updateCellData('people', person(1), 'name', 'edited', 'one');
                assert.strictEqual(await read(), '1|edited 2|two 3|three 1 ok');
            });

            test('a table can have any name', async function () {
                if (!canGrow()) {
                    this.skip();
                }
                await program.run('CREATE TABLE new_pages(id); CREATE TABLE new(id); INSERT INTO new_pages VALUES (1)');
                await service.updateCellData('people', person(1), 'name', 'x'.repeat(300000), 'one');
                assert.strictEqual(await program.run('SELECT sum(length(name)) FROM people; SELECT * FROM new_pages; PRAGMA integrity_check'), '300008 1 ok');
            });

            test('an edit through a symbolic link keeps what is still waiting in the -wal file', async function () {
                if (journal !== 'wal' || process.platform === 'win32') {
                    this.skip(); // On Windows, creating a link needs special rights.
                }
                const link = path.join(folder, 'link.sqlite');
                fs.symlinkSync(databasePath, link);
                await service.openDatabase(link, key);
                // As long as another program reads older content, SQLite can't copy the changes to the main file.
                const reader = start(key);
                await reader.run('BEGIN; SELECT count(*) FROM people');
                await program.run('INSERT INTO visits VALUES (1)');
                await assert.rejects(service.updateCellData('people', person(1), 'name', 'edited', 'one'), BUSY);
                assert.strictEqual(await program.run('SELECT * FROM people; SELECT count(*) FROM visits'), '1|one 2|two 3|three 1');
                await reader.run('COMMIT');
                await service.updateCellData('people', person(1), 'name', 'edited', 'one');
                assert.strictEqual(await read(), '1|edited 2|two 3|three 1 ok');
                assert.ok(fs.lstatSync(link).isSymbolicLink());
            });

            test('if SQLite can not replace the pages, the file is only overwritten when that does no harm', async () => {
                databaseLock.replacePages = databaseLock.copyPages = () => ['SELECT * FROM something_missing;'];
                const long = 'x'.repeat(300000);
                await program.run('INSERT INTO visits VALUES (1)');
                if (journal === 'wal') {
                    // The program would go on with the size that the file had before.
                    await assert.rejects(service.updateCellData('people', person(1), 'name', long, 'one'), BUSY);
                    assert.strictEqual(await program.run('SELECT * FROM people'), '1|one 2|two 3|three');
                    await program.close();
                    program = start(key);
                }
                await service.updateCellData('people', person(1), 'name', long, 'one');
                assert.strictEqual(await program.run('INSERT INTO visits VALUES (2); SELECT sum(length(name)) FROM people; SELECT count(*) FROM visits; PRAGMA integrity_check'), '300008 2 ok');
                assert.strictEqual(await start(key).run('PRAGMA journal_mode'), journal);
            });

            test('the file is not overwritten when the disk is full', async () => {
                databaseLock.replacePages = databaseLock.copyPages = () => ['PRAGMA max_page_count = 1;', 'CREATE TABLE more AS SELECT zeroblob(100000);'];
                await program.run('INSERT INTO visits VALUES (1)');
                await assert.rejects(service.updateCellData('people', person(1), 'name', 'edited', 'one'), /disk is full/);
                assert.strictEqual((await service.getTableData('people')).values[0][1], 'one');
                assert.strictEqual(await read(), '1|one 2|two 3|three 1 ok');
            });

            test('a changed cell is only replaced when the user has seen its value', async () => {
                await program.run("UPDATE people SET name = 'theirs' WHERE id = 1; INSERT INTO visits VALUES (1)");
                await assert.rejects(service.updateCellData('people', person(1), 'name', 'mine', 'one'), (error: unknown) =>
                    error instanceof OutdatedCellError && error.value === 'theirs' &&
                    error.message === 'This cell was changed to "theirs" meanwhile. Nothing was saved.');
                assert.strictEqual(await read(), '1|theirs 2|two 3|three 1 ok');
                await service.updateCellData('people', person(1), 'name', 'mine', 'theirs');
                assert.strictEqual(await read(), '1|mine 2|two 3|three 1 ok');
            });

            test('no row of a selection is deleted if one has changed', async () => {
                const all = [person(1), person(2), person(3)];
                await program.run("UPDATE people SET name = 'theirs' WHERE id = 2");
                await assert.rejects(service.deleteRows('people', all, SHOWN), /A selected row was changed or deleted meanwhile. Nothing was deleted/);
                assert.strictEqual(await read(), '1|one 2|theirs 3|three 0 ok');
                await service.deleteRows('people', all, (await service.getTableData('people')).values);
                assert.strictEqual(await read(), '0 ok');
            });

            test('what was saved is neither called refused nor done twice if the program ended before it could say so', async function () {
                if (!canReplacePages(key ? 'sqlcipher' : sqlite3)) {
                    this.skip(); // The extension overwrites the file itself then.
                }
                const endAfterSaving = () => {
                    for (const name of ['replacePages', 'copyPages'] as const) {
                        const getStatements = databaseLock[name];
                        databaseLock[name] = (...pages) => {
                            Object.assign(databaseLock, { replacePages, copyPages });
                            return [...getStatements(...pages), 'COMMIT;', '.quit'];
                        };
                    }
                };
                await program.run(`CREATE TRIGGER edited AFTER UPDATE ON people BEGIN
                        UPDATE people SET name = upper(name) WHERE id = new.id; INSERT INTO visits VALUES (NULL); END;
                    CREATE TRIGGER deleted AFTER DELETE ON people BEGIN INSERT INTO visits VALUES (NULL); END`);
                endAfterSaving();
                const { identity, value } = await service.updateCellData('people', person(1), 'name', 'edited', 'one');
                assert.deepStrictEqual([value, await read()], ['EDITED', '1|EDITED 2|two 3|three 1 ok']);
                endAfterSaving();
                const { identity: moved } = await service.updateCellData('people', identity, 'id', '7', 1);
                assert.deepStrictEqual([moved.parts, await read()], [person(7).parts, '2|two 3|three 7|EDITED 2 ok']);
                endAfterSaving();
                await assert.rejects(service.deleteRows('people', [moved, person(2)], [[7, 'EDITED'], [2, 'two']]), (error: Error) =>
                    error.message === 'The selected rows no longer exist. The table shows the current rows.');
                assert.strictEqual(await read(), '3|three 4 ok');
            });

            test('a program that writes while an edit is being saved either has to wait or is heard', async () => {
                let answer: string | undefined;
                beforeSaving(async () => { answer = await program.run('INSERT INTO visits VALUES (1)'); });
                await service.updateCellData('people', person(1), 'name', 'edited', 'one');
                assert.match(answer!, key ? /^$/ : /database is locked/);
                assert.strictEqual(await read(), `1|edited 2|two 3|three ${key ? 1 : 0} ok`);
            });

            test('an edit is saved even if the program changes something each time before', async () => {
                const save = (service as any).saveChangesToFile.bind(service);
                let answer = '';
                (service as any).saveChangesToFile = async (content: Uint8Array) => {
                    answer ||= await program.run('INSERT INTO visits DEFAULT VALUES');
                    await save(content);
                };
                await service.updateCellData('people', person(1), 'name', 'edited', 'one');
                assert.match(answer, /database is locked/);
                assert.strictEqual(await read(), `1|edited 2|two 3|three ${key ? 2 : 0} ok`);
            });

            test('an edit waits for a transaction, but not forever', async () => {
                await program.run('.timeout 5000\nBEGIN; INSERT INTO visits VALUES (1)');
                const editing = service.updateCellData('people', person(1), 'name', 'edited', 'one');
                await sleep(300);
                assert.deepStrictEqual((await service.getTableData('people')).values, SHOWN, 'the page can read rows meanwhile');
                await program.run('COMMIT');
                await editing;
                assert.strictEqual(await read(), '1|edited 2|two 3|three 1 ok');

                await program.run('BEGIN; INSERT INTO visits VALUES (2)');
                const files = fs.readdirSync(folder);
                await assert.rejects(service.updateCellData('people', person(1), 'name', 'too late', 'edited'), BUSY);
                assert.deepStrictEqual(fs.readdirSync(folder), files);
                assert.strictEqual((await service.getTableData('people')).values[0][1], 'edited');
                await program.run('COMMIT');
                assert.strictEqual(await read(), '1|edited 2|two 3|three 2 ok');
            });
        });
    }

    test('a rowid that belongs to another row by now is only edited if the user agrees, but other changes are no obstacle', async () => {
        const program = start();
        await program.run("CREATE TABLE notes(title, body); INSERT INTO notes VALUES ('one','a'),('two','b'),('three','c'); CREATE TABLE visits(id INTEGER PRIMARY KEY)");
        await service.openDatabase(databasePath);
        const { identity, row } = shownRow(await service.getTableData('notes'), 1);
        const edit = (body: string) => service.updateCellData('notes', identity, 'body', body, 'b', row);

        await program.run('INSERT INTO visits VALUES (1)');
        await service.readOutsideChanges();
        await edit('edited');
        assert.strictEqual(await program.run('SELECT body FROM notes'), 'a edited c');

        await program.run("DELETE FROM notes WHERE title = 'one'; VACUUM");
        assert.strictEqual(await program.run("SELECT rowid FROM notes WHERE title = 'three'"), '2');
        let refusal: OutdatedCellError | undefined;
        await assert.rejects(edit('for the second'), (error: OutdatedCellError) => {
            refusal = error;
            return error.message === anotherRow('"title" is now "three", and this cell holds "c"');
        });
        assert.strictEqual(await program.run('SELECT * FROM notes'), 'two|edited three|c');
        await service.updateCellData('notes', refusal!.identity, 'body', 'for the third', refusal!.value, refusal!.row);
        assert.strictEqual(await program.run('SELECT * FROM notes'), 'two|edited three|for the third');

        await program.run("DELETE FROM notes WHERE title = 'three'");
        await assert.rejects(edit('for none'), (error: unknown) => error instanceof OutdatedRowError &&
            error.message === 'No row was updated, because this row was changed or deleted meanwhile.');
    });

    test('a rowid that belongs to another row by now is noticed even if only the edited cell is different', async () => {
        const program = start();
        await program.run("CREATE TABLE tasks(list, title); INSERT INTO tasks VALUES ('home','one'),('home','two'),('home','three')");
        await service.openDatabase(databasePath);
        const { identity, row } = shownRow(await service.getTableData('tasks'), 1);
        const current = await program.run("DELETE FROM tasks WHERE title = 'two'; VACUUM; SELECT * FROM tasks");
        await assert.rejects(service.updateCellData('tasks', identity, 'title', 'edited', 'two', row), { message: anotherRow('"title" is now "three"') });
        assert.strictEqual(await program.run('SELECT * FROM tasks'), current);
    });

    // A new row gets the number of the deleted last one, and a table that is filled again starts at 1.
    const TASKS = `CREATE TABLE tasks(id INTEGER PRIMARY KEY, added TEXT, title TEXT, owner TEXT, status TEXT, done_at);
        INSERT INTO tasks VALUES (1,'12:01','Buy milk','me','done',5),(2,'12:02','Call Ben','me','todo',NULL),(3,'12:03','Write the report','me','todo',NULL)`;
    const replaceLastTask = (title: string, owner: string, status = "'todo'") =>
        `DELETE FROM tasks WHERE id = 3; INSERT INTO tasks(added, title, owner, status) VALUES ('12:04','${title}','${owner}',${status})`;
    for (const [what, { changes, now, row }] of Object.entries({
        'the deleted last row was replaced': {
            changes: replaceLastTask('Pay rent', 'me'), now: '"title" is now "Pay rent"', row: '3|12:04|Pay rent|me|by me|'
        },
        'the replaced row also holds something else in the cell': {
            changes: replaceLastTask('Pay rent', 'me', 'NULL'), now: '"title" is now "Pay rent", and this cell holds NULL', row: '3|12:04|Pay rent|me|by me|'
        },
        'the table was filled again without its first row': {
            changes: `CREATE TEMP TABLE rows AS SELECT added, title, owner, status, done_at FROM tasks WHERE id > 1; DELETE FROM tasks;
                INSERT INTO tasks(added, title, owner, status, done_at) SELECT * FROM rows; ${replaceLastTask('Pay rent', 'you')}`,
            now: '"title" is now "Pay rent"', row: '3|12:04|Pay rent|you|by me|'
        },
        'the new row only differs in its time': {
            changes: replaceLastTask('Write the report', 'me'), now: '"added" is now "12:04"', row: '3|12:04|Write the report|me|by me|'
        },
        // The title could have been changed, too, or swapped with another one. So nobody can know, whatever has stayed the same.
        'it may also have been finished meanwhile': {
            changes: 'UPDATE tasks SET done_at = 7 WHERE id = 3', now: '"done_at" is now 7', row: '3|12:03|Write the report|me|by me|7'
        },
        'a value is gone': {
            changes: 'UPDATE tasks SET owner = NULL WHERE id = 3', now: '"owner" is now NULL', row: '3|12:03|Write the report||by me|'
        }
    })) {
        test(`a row that may be another one by now is only changed if the user agrees: ${what}`, async () => {
            const program = start();
            await program.run(TASKS);
            await service.openDatabase(databasePath);
            const shown = shownRow(await service.getTableData('tasks'), 2);
            await program.run(changes);
            const before = await program.run('SELECT * FROM tasks');
            let refusal: OutdatedCellError | undefined;
            await assert.rejects(service.updateCellData('tasks', shown.identity, 'status', 'by me', 'todo', shown.row), (error: OutdatedCellError) => {
                refusal = error;
                assert.strictEqual(error.message, anotherRow(now));
                return error.mayBeOtherRow;
            });
            assert.strictEqual(await program.run('SELECT * FROM tasks'), before);

            // Changes in other rows are no reason to ask again.
            await program.run("INSERT INTO tasks(title) VALUES ('another')");
            await service.updateCellData('tasks', refusal!.identity, 'status', 'by me', refusal!.value, refusal!.row);
            assert.strictEqual(await program.run('SELECT * FROM tasks WHERE id = 3'), row);

            // The answer was only about that cell. The others can still show the old row.
            await assert.rejects(service.updateCellData('tasks', shown.identity, 'id', '30', 3, shown.row), OutdatedCellError);
        });
    }

    test('the answer to that question counts for the row that it named, not for the next one with this number', async () => {
        const program = start();
        await program.run(TASKS);
        await service.openDatabase(databasePath);
        let known: { identity: RowIdentity; row?: RowValues } = shownRow(await service.getTableData('tasks'), 2);
        for (const title of ['Pay rent', 'Water the plants', 'Feed the cat']) {
            await program.run(replaceLastTask(title, 'me'));
            await assert.rejects(service.updateCellData('tasks', known.identity, 'status', 'by me', 'todo', known.row), (error: OutdatedCellError) => {
                known = error;
                return error.message === anotherRow(`"title" is now "${title}"`);
            });
        }
        await service.updateCellData('tasks', known.identity, 'status', 'by me', 'todo', known.row);
        assert.strictEqual(await program.run('SELECT title, status FROM tasks WHERE id = 3'), 'Feed the cat|by me');
    });

    for (const [what, giveNumbersAgain] of Object.entries({
        'makes the table anew': (createTasks: string) => `DROP TABLE tasks; ${createTasks}`,
        'empties the table and lets its numbers begin again': () => "DELETE FROM tasks; DELETE FROM sqlite_sequence WHERE name = 'tasks'",
        'sets the numbers itself': () => 'DELETE FROM tasks WHERE id < 3; UPDATE tasks SET id = 4'
    })) {
        test(`the same is true with AUTOINCREMENT, for example if another program ${what}`, async () => {
            const program = start();
            const [createTasks, addTasks] = TASKS.replace('PRIMARY KEY', 'PRIMARY KEY AUTOINCREMENT').split(';');
            await program.run(`${createTasks}; ${addTasks}`);
            await service.openDatabase(databasePath);
            const { identity, row } = shownRow(await service.getTableData('tasks'), 2);
            await program.run(`${giveNumbersAgain(createTasks)};
                INSERT INTO tasks(id, title, status) VALUES (1, 'Buy bread', 'todo'), (2, 'Feed the cat', 'todo'), (3, 'Pay rent', 'todo')`);
            let refusal: OutdatedCellError | undefined;
            await assert.rejects(service.updateCellData('tasks', identity, 'status', 'by me', 'todo', row), (error: OutdatedCellError) => {
                refusal = error;
                return error.message === anotherRow('"title" is now "Pay rent"');
            });
            await service.updateCellData('tasks', refusal!.identity, 'status', 'by me', 'todo', refusal!.row);
            assert.strictEqual(await program.run('SELECT id, title, status FROM tasks WHERE id < 4'), '1|Buy bread|todo 2|Feed the cat|todo 3|Pay rent|by me');
        });
    }

    test('a row that only differs in a long text or a BLOB is noticed as well, although the page only sends what stands for these', async () => {
        const page = fs.readFileSync(path.join(__dirname, '..', '..', 'media', 'table.js'), 'utf8');
        const shortenValue = new Function(`${/^function shortenValue[^]*?^}/m.exec(page)}; return shortenValue;`)();
        const long = (end: number) => `hex(zeroblob(5000)) || 'ä€😀${end}'`;
        const program = start();
        await program.run(`CREATE TABLE pages(id INTEGER PRIMARY KEY, content, note); CREATE TABLE visits(id);
            INSERT INTO pages(content) VALUES (${long(1)}), (CAST(${long(1)} AS BLOB)), (x'01'), (${long(1)}), (hex(zeroblob(50))), (hex(zeroblob(50)) || '1')`);
        await service.openDatabase(databasePath);
        const pages = await service.getTableData('pages');
        const edit = (index: number, note: string, shownNote: string | null) => {
            const { identity, row } = shownRow(pages, index);
            return service.updateCellData('pages', identity, 'note', note, shownNote, row.map(([column, value]) => [column, shortenValue(value)]));
        };
        await program.run('INSERT INTO visits VALUES (1)');
        for (const index of pages.values.keys()) {
            await edit(index, 'edited', null);
        }
        await program.run(`UPDATE pages SET content = ${long(2)} WHERE id = 1; UPDATE pages SET content = CAST(${long(2)} AS BLOB) WHERE id = 2; UPDATE pages SET content = x'02' WHERE id = 3`);
        for (const [index, now] of ['"0000', 'a BLOB', 'a BLOB'].entries()) {
            await assert.rejects(edit(index, 'again', 'edited'), (error: OutdatedCellError) => error.message.includes(`its "content" is now ${now}`));
        }
        await edit(3, 'again', 'edited');
        assert.strictEqual(await program.run('SELECT note FROM pages'), 'edited edited edited again edited edited');
    });

    for (const [what, change, isSaved] of [
        ['is still there', 'INSERT INTO visits VALUES (1)', true],
        ['has changed', "UPDATE settings SET note = 'new' WHERE typeof(key) = 'integer'", true],
        ['has another place', "REPLACE INTO settings SELECT * FROM settings WHERE typeof(key) = 'integer'", false],
        ['is gone', "DELETE FROM settings WHERE typeof(key) = 'integer'", false]
    ] as const) {
        test(`a row is not taken for another one if its key is a large number, and that of the other one a text with the same digits (it ${what})`, async () => {
            const program = start();
            await program.run("CREATE TABLE settings(key PRIMARY KEY, value, note); INSERT INTO settings VALUES (9007199254740993, 'a', 'x'), ('9007199254740993', 'a', 'x'); CREATE TABLE visits(id)");
            await service.openDatabase(databasePath);
            const { identity, row } = shownRow(await service.getTableData('settings'), 0);
            await program.run(change);
            const edit = service.updateCellData('settings', identity, 'value', 'edited', 'a', row);
            await (isSaved ? edit : assert.rejects(edit, /Nothing was saved|No row was updated/));
            assert.strictEqual(await program.run("SELECT typeof(key) FROM settings WHERE value = 'edited'"), isSaved ? 'integer' : '');
        });
    }

    for (const [type, key, isFound] of [
        // Without a type, nobody knows whether such a key was a number or a text.
        ['', "'9007199254740993'", false], ['', '9007199254740993', false], ['', "'12'", true], ['', '12', true], ['BIGINT', '9007199254740993', true], ['TEXT', "'9007199254740993'", true]
    ] as const) {
        test(`a row ${isFound ? 'is found' : 'is not looked for'} at another place if its key is ${key} in a column ${type ? `of type ${type}` : 'without a type'}`, async () => {
            const program = start();
            await program.run(`CREATE TABLE settings(key ${type} PRIMARY KEY, value); INSERT INTO settings VALUES (${key}, 'a'), ('other', 'b')`);
            await service.openDatabase(databasePath);
            const { identity, row } = shownRow(await service.getTableData('settings'), 0);
            await program.run(`REPLACE INTO settings VALUES (${key}, 'a')`);
            const edit = service.updateCellData('settings', identity, 'value', 'edited', 'a', row);
            await (isFound ? edit : assert.rejects(edit, /No row was updated/));
            assert.strictEqual(await program.run("SELECT count(*) FROM settings WHERE value = 'edited'"), isFound ? '1' : '0');
        });
    }

    test('if it is not known whether an edit was saved, and another program has changed the row as well, the user is asked', async function () {
        if (process.platform === 'win32' || !canReplacePages(sqlite3)) {
            this.skip(); // The other program is started by a shell.
        }
        const program = start();
        await program.run(`${TASKS}; CREATE TABLE edits(id INTEGER PRIMARY KEY); CREATE TRIGGER edited AFTER UPDATE OF status ON tasks BEGIN INSERT INTO edits VALUES (NULL); END`);
        await service.openDatabase(databasePath);
        const { identity, row } = shownRow(await service.getTableData('tasks'), 2);
        const change = path.join(folder, 'change.sql');
        fs.writeFileSync(change, 'UPDATE tasks SET done_at = 9 WHERE id = 3;');
        databaseLock.replacePages = (...pages) => {
            databaseLock.replacePages = replacePages;
            return [...replacePages(...pages), 'COMMIT;', `.shell '${sqlite3}' '${databasePath}' < '${change}'`, '.quit'];
        };
        await assert.rejects(service.updateCellData('tasks', identity, 'status', 'by me', 'todo', row), {
            message: anotherRow('"done_at" is now 9, and this cell holds "by me"')
        });
        assert.strictEqual(await program.run('SELECT * FROM tasks WHERE id = 3; SELECT count(*) FROM edits'), '3|12:03|Write the report|me|by me|9 1');
    });

    // The row is the same before and after an edit, but the table "edits" is not.
    const UNSEEN_EDITS = `${TASKS}; CREATE TABLE edits(status); CREATE TRIGGER edited AFTER UPDATE OF status ON tasks WHEN NEW.status = 'by me' BEGIN
        INSERT INTO edits VALUES (NEW.status); UPDATE tasks SET status = OLD.status WHERE id = NEW.id; END`;

    test('an edit that certainly was not saved is done again, even if nobody can see it in its row', async () => {
        const program = start();
        await program.run(UNSEEN_EDITS);
        await service.openDatabase(databasePath);
        const { identity, row } = shownRow(await service.getTableData('tasks'), 2);
        // As long as another program reads, SQLite can lock the file, but not save anything in it.
        beforeSaving(async () => { await program.run('BEGIN; SELECT count(*) FROM tasks'); });
        const editing = service.updateCellData('tasks', identity, 'status', 'by me', 'todo', row);
        await sleep(500);
        // Then the file is read again before the next attempt.
        await program.run('.timeout 5000\nCOMMIT; UPDATE tasks SET done_at = 9 WHERE id = 1');
        assert.strictEqual((await editing).value, 'todo');
        assert.strictEqual(await program.run('SELECT * FROM edits'), 'by me');
    });

    test('so is one that sqlite3 has refused, if the file was replaced as well', async function () {
        if (process.platform === 'win32' || !canReplacePages(sqlite3)) {
            this.skip(); // Windows does not let a program replace a file while another one has it open.
        }
        const newPath = path.join(folder, 'new.sqlite');
        for (const file of [databasePath, newPath]) {
            const program = new Program(sqlite3, file);
            await program.run(`${UNSEEN_EDITS}; UPDATE tasks SET done_at = ${file === newPath ? 9 : 8} WHERE id = 1`);
            await program.close();
        }
        await service.openDatabase(databasePath);
        const { identity, row } = shownRow(await service.getTableData('tasks'), 2);
        databaseLock.replacePages = () => {
            databaseLock.replacePages = replacePages;
            return [`.shell mv '${newPath}' '${databasePath}'`, 'SELECT * FROM something_missing;'];
        };
        assert.strictEqual((await service.updateCellData('tasks', identity, 'status', 'by me', 'todo', row)).value, 'todo');
        assert.strictEqual(await start().run('SELECT * FROM edits'), 'by me');
    });

    // Another program puts a new file in the place of the old one while an edit is saved. Nobody knows then whether the new one has that edit.
    for (const way of ['by replacing pages', 'by overwriting the file']) {
        test(`an edit that was saved ${way} is recognized in a new file that is a copy of the old one`, async function () {
            if (process.platform === 'win32' || !canReplacePages(sqlite3)) {
                this.skip();
            }
            const creator = new Program(sqlite3, databasePath);
            await creator.run(`${PEOPLE}; CREATE TRIGGER edited AFTER UPDATE ON people BEGIN INSERT INTO visits VALUES (NULL); END`);
            await creator.close();
            await service.openDatabase(databasePath);
            const { identity, row } = shownRow(await service.getTableData('people'), 0);
            const copy = path.join(folder, 'copy.sqlite');
            databaseLock.replacePages = (...pages) => {
                databaseLock.replacePages = replacePages;
                return way === 'by replacing pages'
                    ? [...replacePages(...pages), 'COMMIT;', `.shell cp '${databasePath}' '${copy}' && mv '${copy}' '${databasePath}'`, 'BEGIN;'] : ['SELECT * FROM something_missing;'];
            };
            afterOverwriting(() => {
                fs.copyFileSync(databasePath, copy);
                fs.renameSync(copy, databasePath);
            });
            assert.strictEqual((await service.updateCellData('people', identity, 'name', 'edited', 'one', row)).value, 'edited');
            const program = start();
            assert.strictEqual(await program.run('SELECT * FROM people; SELECT count(*) FROM visits'), '1|edited 2|two 3|three 1');
            // So this is no reason to ask before the next one.
            await service.updateCellData('people', identity, 'id', '7', 1, row);
            assert.strictEqual(await program.run('SELECT * FROM people'), '2|two 3|three 7|edited');
        });
    }
    for (const [what, { table, setUp, edit: [columnName, value], changes, refusal }] of Object.entries({
        'a new row holds the same value': {
            table: 'tasks', setUp: TASKS, edit: ['owner', 'by me'], changes: replaceLastTask('Pay rent', 'by me'),
            refusal: anotherRow('"title" is now "Pay rent", and this cell holds "by me"')
        },
        ...Object.fromEntries(([['TEXT PRIMARY KEY NOT NULL', 'a', 'b'], ['TEXT PRIMARY KEY', 'a', 'b'], ['INTEGER PRIMARY KEY', 1, 2]] as const).flatMap(([type, key, newKey]) => {
            const settings = { table: 'settings', setUp: `CREATE TABLE settings(key ${type}, value); INSERT INTO settings VALUES ('${key}','same')`, edit: ['key', String(newKey)] };
            return [
                [`another program has added a row with the new key (${type})`, {
                    ...settings, changes: `INSERT INTO settings VALUES ('${newKey}','same')`, refusal: 'UNIQUE constraint failed: settings.key'
                }],
                [`another program has replaced the row by one with the new key (${type})`, {
                    ...settings, changes: `DELETE FROM settings; INSERT INTO settings VALUES ('${newKey}','other')`,
                    refusal: type === 'TEXT PRIMARY KEY' ? anotherRow('"value" is now "other", and this cell holds "b"') : 'No row was updated, because this row was changed or deleted meanwhile.'
                }]
            ];
        }))
    })) {
        test(`an edit is not taken for saved because ${what}`, async function () {
            if (process.platform === 'win32' || !canReplacePages(sqlite3)) {
                this.skip(); // Windows does not let a program replace a file while another one has it open.
            }
            const newPath = path.join(folder, 'new.sqlite');
            for (const [file, sql] of [[databasePath, setUp], [newPath, `${setUp}; ${changes}`]]) {
                const program = new Program(sqlite3, file);
                await program.run(sql);
                await program.close();
            }
            await service.openDatabase(databasePath);
            const data = await service.getTableData(table), { identity, row } = shownRow(data, data.values.length - 1);
            const before = spawnSync(sqlite3, [newPath, '.dump'], { encoding: 'utf8' }).stdout;
            databaseLock.replacePages = (...pages) => {
                databaseLock.replacePages = replacePages;
                return [...replacePages(...pages), `.shell mv '${newPath}' '${databasePath}'`];
            };
            await assert.rejects(service.updateCellData(table, identity, columnName, value, new Map(row).get(columnName), row), { message: refusal });
            assert.strictEqual(spawnSync(sqlite3, [databasePath, '.dump'], { encoding: 'utf8' }).stdout, before);
        });
    }

    test('a saved key is recognized even if SQLite also finds it by the old one', async function () {
        if (!canReplacePages(sqlite3)) {
            this.skip();
        }
        const program = start();
        await program.run("CREATE TABLE people(code TEXT PRIMARY KEY NOT NULL COLLATE NOCASE, name) WITHOUT ROWID; INSERT INTO people VALUES ('abc', 'one')");
        await service.openDatabase(databasePath);
        const { identity } = shownRow(await service.getTableData('people'), 0);
        databaseLock.replacePages = (...pages) => {
            databaseLock.replacePages = replacePages;
            return [...replacePages(...pages), 'COMMIT;', '.quit'];
        };
        const { value } = await service.updateCellData('people', identity, 'code', 'ABC', 'abc');
        assert.deepStrictEqual([value, await program.run('SELECT * FROM people')], ['ABC', 'ABC|one']);
    });

    test('rows that the page has asked for during a save lead to the edited row, even if nobody knows at first whether it was saved', async function () {
        if (process.platform === 'win32' || !canReplacePages(sqlite3)) {
            this.skip(); // The other program is started by a shell.
        }
        const program = start();
        await program.run(PEOPLE);
        await service.openDatabase(databasePath);
        const save = (service as any).saveChangesToFile.bind(service), readings: Promise<EditableTableData>[] = [];
        (service as any).saveChangesToFile = (content: Uint8Array) => {
            readings.push(service.getTableData('people'));
            return save(content);
        };
        // The program ends without saving, and another one changes the file. The next time, it ends right after saving.
        databaseLock.replacePages = () => {
            databaseLock.replacePages = (...pages) => {
                databaseLock.replacePages = replacePages;
                return [...replacePages(...pages), 'COMMIT;', '.quit'];
            };
            return ['ROLLBACK;', `.shell '${sqlite3}' '${databasePath}' 'INSERT INTO visits VALUES (1)'`, '.quit'];
        };
        await service.updateCellData('people', person(1), 'id', '7', 1);
        assert.strictEqual(readings.length, 2);
        for (const [index, people] of (await Promise.all(readings)).entries()) {
            assert.deepStrictEqual(people.values, SHOWN);
            const { identity, row } = shownRow(people, 0);
            await service.updateCellData('people', identity, 'name', `edit ${index}`, ['one', 'edit 0'][index], row);
        }
        assert.strictEqual(await program.run('SELECT * FROM people; SELECT count(*) FROM visits'), '2|two 3|three 7|edit 1 1');
    });

    test('what a trigger changes in the row after an edit is no reason to ask before the next one', async () => {
        const program = start();
        await program.run(`CREATE TABLE counters(id INTEGER PRIMARY KEY, low, high, edits DEFAULT 0); INSERT INTO counters(low, high) VALUES (1, 5);
            CREATE TRIGGER count AFTER UPDATE OF low, high ON counters BEGIN UPDATE counters SET edits = edits + 1 WHERE id = NEW.id; END; CREATE TABLE visits(id)`);
        await service.openDatabase(databasePath);
        const shown = shownRow(await service.getTableData('counters'), 0);
        await program.run('INSERT INTO visits VALUES (1)');
        await service.updateCellData('counters', shown.identity, 'low', '2', 1, shown.row);
        await program.run('INSERT INTO visits VALUES (2)');
        await service.updateCellData('counters', shown.identity, 'high', '6', 5, shown.row);
        assert.strictEqual(await program.run('SELECT * FROM counters'), '1|2|6|2');
    });

    test('what the user has just changed in the row is no reason to refuse the next edit, only what another program changes after that', async () => {
        const program = start();
        await program.run(`${TASKS}; CREATE TABLE visits(id)`);
        await service.openDatabase(databasePath);
        const { identity, row } = shownRow(await service.getTableData('tasks'), 2);
        const edit = (column: string, value: string) => service.updateCellData('tasks', identity, column, value, new Map(row).get(column), row);
        await program.run('INSERT INTO visits VALUES (1)');
        // When an editor is closed, all of its open cells are saved at once.
        await Promise.all([edit('title', 'Send it'), edit('id', '30'), edit('status', 'by me')]);
        assert.strictEqual(await program.run('SELECT * FROM tasks WHERE id > 2'), '30|12:03|Send it|me|by me|');
        // The page can still show the old row when the user has reloaded the database.
        service.closeDatabase();
        await service.openDatabase(databasePath);

        await program.run("UPDATE tasks SET title = 'Write the report' WHERE id = 30");
        let refusal: OutdatedCellError | undefined;
        await assert.rejects(edit('done_at', '7'), (error: OutdatedCellError) => {
            refusal = error;
            return error.message === anotherRow('"title" is now "Write the report"');
        });
        await service.updateCellData('tasks', refusal!.identity, 'done_at', '7', null, refusal!.row);
        assert.strictEqual(await program.run('SELECT * FROM tasks WHERE id > 2'), '30|12:03|Write the report|me|by me|7');
    });

    for (const newer of ['waiting', 'by me']) {
        test(`a newer value that the user has replaced is no reason to ask before the next edit in its row, here "${newer}" by "by me"`, async () => {
            const program = start();
            await program.run(TASKS);
            await service.openDatabase(databasePath);
            const { identity, row } = shownRow(await service.getTableData('tasks'), 2);
            await program.run(`UPDATE tasks SET status = '${newer}' WHERE id = 3`);
            await assert.rejects(service.updateCellData('tasks', identity, 'status', 'by me', 'todo', row), (error: OutdatedCellError) => {
                assert.strictEqual(error.message, `This cell was changed to "${newer}" meanwhile. Nothing was saved.`);
                return !error.mayBeOtherRow;
            });
            await service.updateCellData('tasks', identity, 'status', 'by me', newer, row);
            await service.updateCellData('tasks', identity, 'title', 'Send it', 'Write the report', row);
            assert.strictEqual(await program.run('SELECT * FROM tasks WHERE id = 3'), '3|12:03|Send it|me|by me|');
        });
    }

    test('a column that another program adds or puts elsewhere is no reason to ask either, but one that it removes or renames is', async () => {
        const program = start();
        await program.run('CREATE TABLE sizes(id INTEGER PRIMARY KEY, width, height); INSERT INTO sizes VALUES (1, 10, 20)');
        await service.openDatabase(databasePath);
        const { identity, row } = shownRow(await service.getTableData('sizes'), 0);
        await program.run('ALTER TABLE sizes ADD COLUMN depth DEFAULT 5');
        await service.updateCellData('sizes', identity, 'width', '11', 10, row);
        await program.run('CREATE TABLE new_sizes(height, id INTEGER PRIMARY KEY, width); INSERT INTO new_sizes SELECT height, id, width FROM sizes; DROP TABLE sizes; ALTER TABLE new_sizes RENAME TO sizes');
        await service.updateCellData('sizes', identity, 'width', '12', 11, row);
        // The rows could also have got other numbers with that.
        await program.run('ALTER TABLE sizes RENAME COLUMN height TO total_height');
        let refusal: OutdatedCellError | undefined;
        await assert.rejects(service.updateCellData('sizes', identity, 'width', '13', 12, row), (error: OutdatedCellError) => {
            refusal = error;
            return error.message === anotherRow('"height" no longer exists');
        });
        await service.updateCellData('sizes', refusal!.identity, 'width', '13', 12, refusal!.row);
        assert.strictEqual(await program.run('SELECT * FROM sizes'), '20|1|13');
    });

    test('a key that SQLite has not given to the row belongs to it, whatever else changes', async () => {
        const program = start();
        await program.run("CREATE TABLE prices(symbol TEXT PRIMARY KEY, price, note) WITHOUT ROWID; INSERT INTO prices VALUES ('A',1,'x'),('B',2,'x')");
        await service.openDatabase(databasePath);
        const { identity, row } = shownRow(await service.getTableData('prices'), 0);
        await program.run('UPDATE prices SET price = price + 10');
        await service.updateCellData('prices', identity, 'note', 'edited', 'x', row);
        assert.strictEqual(await program.run('SELECT * FROM prices'), 'A|11|edited B|12|x');
    });

    test('a row with a key is recognized by it, even if the table also allows rows without one', async () => {
        const program = start();
        await program.run("CREATE TABLE people(code TEXT PRIMARY KEY, name, age); INSERT INTO people VALUES ('AB','one',1),(NULL,'two',2)");
        await service.openDatabase(databasePath);
        const people = await service.getTableData('people'), withKey = shownRow(people, 0), withoutKey = shownRow(people, 1);
        assert.strictEqual(withKey.identity.kind, 'rowid');
        await program.run('UPDATE people SET age = age + 10');
        await service.updateCellData('people', withKey.identity, 'name', 'edited', 'one', withKey.row);
        await assert.rejects(service.updateCellData('people', withoutKey.identity, 'name', 'edited', 'two', withoutKey.row), { message: anotherRow('"age" is now 12') });
        await program.run("UPDATE people SET name = 'theirs'");
        await assert.rejects(service.updateCellData('people', withKey.identity, 'name', 'edited again', 'edited', withKey.row),
            { message: 'This cell was changed to "theirs" meanwhile. Nothing was saved.', mayBeOtherRow: false });
        assert.strictEqual(await program.run('SELECT * FROM people'), 'AB|theirs|11 |theirs|12');
    });

    for (const [what, statements] of Object.entries({
        'saved all rows again': "INSERT OR REPLACE INTO settings VALUES ('theme','dark'),('language','en'),('size','12')",
        'filled the table again in another order': "DELETE FROM settings; INSERT INTO settings VALUES ('size','12'),('theme','dark'),('language','en')"
    })) {
        test(`also if another program has ${what}, which gives them other rowids`, async () => {
            const program = start();
            await program.run("CREATE TABLE settings(key TEXT PRIMARY KEY, value); INSERT INTO settings VALUES ('theme','dark'),('language','en'),('size','12')");
            await service.openDatabase(databasePath);
            const { identity, row } = shownRow(await service.getTableData('settings'), 1);
            await program.run(statements);
            await service.updateCellData('settings', identity, 'value', 'de', 'en', row);
            assert.strictEqual(await program.run('SELECT * FROM settings ORDER BY key'), 'language|de size|12 theme|dark');
        });
    }

    test('if something else in a row that was saved again is different, the user is asked', async () => {
        const program = start();
        await program.run("CREATE TABLE settings(key TEXT PRIMARY KEY, value, saved_at); INSERT INTO settings VALUES ('theme','dark',1),('language','en',1)");
        await service.openDatabase(databasePath);
        const settings = await service.getTableData('settings'), [theme, language] = [shownRow(settings, 0), shownRow(settings, 1)];
        await program.run("INSERT OR REPLACE INTO settings VALUES ('theme','light',1),('language','en',2)");
        await assert.rejects(service.updateCellData('settings', theme.identity, 'value', 'blue', 'dark', theme.row), { message: 'This cell was changed to "light" meanwhile. Nothing was saved.' });
        let refusal: OutdatedCellError | undefined;
        await assert.rejects(service.updateCellData('settings', language.identity, 'value', 'de', 'en', language.row), (error: OutdatedCellError) => {
            refusal = error;
            return error.message === anotherRow('"saved_at" is now 2');
        });
        await service.updateCellData('settings', refusal!.identity, 'value', 'de', 'en', refusal!.row);
        assert.strictEqual(await program.run('SELECT * FROM settings'), 'theme|light|1 language|de|2');
    });

    test('but not if another program has exchanged the keys of two rows', async () => {
        const program = start();
        await program.run("CREATE TABLE people(code TEXT PRIMARY KEY, name, note); INSERT INTO people VALUES ('a','Ann',NULL),('b','Ben',NULL)");
        await service.openDatabase(databasePath);
        const { identity, row } = shownRow(await service.getTableData('people'), 0);
        await program.run("UPDATE people SET code = NULL WHERE name = 'Ann'; UPDATE people SET code = 'a' WHERE name = 'Ben'; UPDATE people SET code = 'b' WHERE name = 'Ann'");
        await assert.rejects(service.updateCellData('people', identity, 'note', 'about Ann', null, row), { message: anotherRow('"code" is now "b"') });
        assert.strictEqual(await program.run('SELECT * FROM people'), 'b|Ann| a|Ben|');
    });

    test('a key that was typed here does not lead to its new row from an older one', async () => {
        const program = start();
        await program.run("CREATE TABLE settings(key TEXT PRIMARY KEY, value); INSERT INTO settings VALUES ('theme','dark'),('language','en')");
        await service.openDatabase(databasePath);
        const settings = await service.getTableData('settings'), [theme, language] = [shownRow(settings, 0), shownRow(settings, 1)];
        await program.run("DELETE FROM settings WHERE key = 'theme'");
        await service.updateCellData('settings', language.identity, 'key', 'theme', 'language', language.row);
        await assert.rejects(service.updateCellData('settings', theme.identity, 'value', 'light', 'dark', theme.row), OutdatedRowError);
        assert.strictEqual(await program.run('SELECT * FROM settings'), 'theme|en');
    });

    test('but not by a key that the user has typed over that of another row', async () => {
        const program = start();
        await program.run("CREATE TABLE people(code TEXT PRIMARY KEY, name, note); INSERT INTO people VALUES ('a','Ann',NULL),('c','Cat',NULL)");
        await service.openDatabase(databasePath);
        const { identity, row } = shownRow(await service.getTableData('people'), 1);
        await program.run("DELETE FROM people WHERE code = 'c'; INSERT INTO people VALUES ('d','Dan',NULL)");
        let refusal: OutdatedCellError | undefined;
        await assert.rejects(service.updateCellData('people', identity, 'code', 'c2', 'c', row), (error: OutdatedCellError) => {
            refusal = error;
            return error.message === anotherRow('"name" is now "Dan", and this cell holds "d"');
        });
        await service.updateCellData('people', refusal!.identity, 'code', 'c2', refusal!.value, refusal!.row);
        await assert.rejects(service.updateCellData('people', identity, 'note', 'allergic to nuts', null, row), { message: anotherRow('"name" is now "Dan"') });
        assert.strictEqual(await program.run('SELECT * FROM people'), 'a|Ann| c2|Dan|');
    });

    test('a row is found by an older spelling of its key and by the current one, if both are the same for SQLite', async () => {
        const program = start();
        await program.run("CREATE TABLE codes(code TEXT PRIMARY KEY NOT NULL COLLATE NOCASE, name, note); INSERT INTO codes VALUES ('fr','French',NULL)");
        await service.openDatabase(databasePath);
        const older = shownRow(await service.getTableData('codes'), 0);
        await program.run("UPDATE codes SET code = 'FR'");
        await service.readOutsideChanges();
        const current = shownRow(await service.getTableData('codes'), 0);
        await service.updateCellData('codes', older.identity, 'note', 'typed', null, older.row);
        await service.updateCellData('codes', current.identity, 'name', 'typed too', 'French', current.row);
        assert.strictEqual(await program.run('SELECT * FROM codes'), 'FR|typed too|typed');
    });

    for (const [when, onceAtThatMoment] of Object.entries<(newPath: string) => void>({
        'right before a save': newPath => {
            const takeInOutsideChanges = (service as any).takeInOutsideChanges.bind(service);
            (service as any).takeInOutsideChanges = async (locked: string) => {
                // The old file is locked at this moment.
                (service as any).takeInOutsideChanges = takeInOutsideChanges;
                fs.renameSync(databasePath, path.join(folder, 'old.sqlite'));
                fs.renameSync(newPath, databasePath);
                await takeInOutsideChanges(locked);
            };
        },
        'during a save': newPath => {
            for (const name of ['replacePages', 'copyPages'] as const) {
                const getStatements = databaseLock[name];
                databaseLock[name] = (...pages) => {
                    Object.assign(databaseLock, { replacePages, copyPages });
                    return [...getStatements(...pages), `.shell mv '${newPath}' '${databasePath}'`];
                };
            }
        },
        'while it is overwritten': newPath => {
            databaseLock.replacePages = databaseLock.copyPages = () => ['SELECT * FROM something_missing;'];
            afterOverwriting(() => fs.renameSync(newPath, databasePath));
        }
    })) {
        for (const [journal, key] of [['delete'], ['wal'], ['delete', 'secret'], ['wal', 'secret']]) {
            test(`edits go into the file that another program puts in place of the old one ${when} (${journal}${key ? ', encrypted' : ''})`, async function () {
                if (process.platform === 'win32' || !canReplacePages(key ? 'sqlcipher' : sqlite3)) {
                    this.skip(); // Windows does not let a program do that while another one has the file open.
                }
                const newPath = path.join(folder, 'new.sqlite');
                for (const [file, visits] of [[databasePath, 0], [newPath, 1]] as const) {
                    const program = new Program(key ? 'sqlcipher' : sqlite3, file, key);
                    await program.run(`PRAGMA journal_mode=${journal}; ${PEOPLE}; ${visits ? 'INSERT INTO visits VALUES (1)' : ''}`);
                    await program.close();
                }
                await service.openDatabase(databasePath, key);
                onceAtThatMoment(newPath);
                await service.updateCellData('people', person(1), 'name', 'edited', 'one');
                assert.ok(!fs.existsSync(newPath), 'the file was replaced');
                await service.updateCellData('people', person(2), 'name', 'edited too', 'two');
                assert.strictEqual(await start(key).run('SELECT * FROM people; SELECT count(*) FROM visits; PRAGMA integrity_check'), '1|edited 2|edited too 3|three 1 ok');
                if (when === 'right before a save') {
                    const oldFile = new Program(key ? 'sqlcipher' : sqlite3, path.join(folder, 'old.sqlite'), key);
                    const people = await oldFile.run('SELECT * FROM people');
                    await oldFile.close();
                    assert.strictEqual(people, '1|one 2|two 3|three', 'the old file stays as it was');
                }
            });
        }
    }

    test('a row that was deleted is reported as such', async () => {
        const program = start();
        await program.run(PEOPLE);
        await service.openDatabase(databasePath);
        await program.run('DELETE FROM people WHERE id = 1');
        await assert.rejects(service.updateCellData('people', person(1), 'name', 'edited', 'one'), (error: unknown) =>
            error instanceof OutdatedRowError && /No row was updated, because this row was changed or deleted meanwhile\./.test(error.message));
        assert.strictEqual(await program.run('SELECT * FROM people'), '2|two 3|three');
    });

    test('nothing is overwritten if the program that locks the file fails', async () => {
        const program = start();
        await program.run(PEOPLE);
        await service.openDatabase(databasePath);
        walUtils.getSqlite3CliInfo = async () => ({ command: path.join(folder, 'missing'), source: 'bundled' });
        await assert.rejects(service.updateCellData('people', person(1), 'name', 'edited', 'one'), /Failed to run .*missing/);
        assert.strictEqual(await program.run('SELECT * FROM people'), '1|one 2|two 3|three');
    });

    test('an edit that is still waiting when VS Code is closed is not saved without a lock', async () => {
        const program = start();
        await program.run(PEOPLE);
        await service.openDatabase(databasePath);
        // The program has read what it is about to change.
        await program.run('BEGIN IMMEDIATE; SELECT count(*) FROM people');
        const edits = [1, 3].map(id => service.updateCellData('people', person(id), 'name', 'x'.repeat(30000)));
        try {
            const [results] = await Promise.all([Promise.allSettled(edits), finishSqlCipherWork(3000)]);
            assert.deepStrictEqual(results.map(result => result.status), ['rejected', 'rejected']);
        } finally {
            startSqlCipherWork();
        }
        assert.strictEqual(await program.run("UPDATE people SET name = 'theirs' WHERE id = 2; COMMIT; SELECT * FROM people; PRAGMA integrity_check"), '1|one 2|theirs 3|three ok');
    });

    test('a file that is gone is not created again', async () => {
        await start().run(PEOPLE);
        await service.openDatabase(databasePath);
        fs.rmSync(databasePath);
        await assert.rejects(service.updateCellData('people', person(1), 'name', 'edited', 'one'), /Database file not found/);
        assert.strictEqual(fs.existsSync(databasePath), false);
    });

    for (const pageSize of [512, 4096, 65536]) {
        test(`a file with pages of ${pageSize} bytes grows and shrinks with its content`, async () => {
            for (const autoVacuum of [0, 1]) {
                databasePath = path.join(folder, `vacuum-${autoVacuum}.sqlite`);
                await start().run(`PRAGMA page_size=${pageSize}; PRAGMA auto_vacuum=${autoVacuum}; CREATE TABLE people(id INTEGER PRIMARY KEY, name);
                    WITH RECURSIVE ids(id) AS (SELECT 1 UNION ALL SELECT id + 1 FROM ids WHERE id < 60) INSERT INTO people SELECT id, hex(zeroblob(3000)) FROM ids`);
                const sizes = [fs.statSync(databasePath).size];
                await service.openDatabase(databasePath);
                await service.updateCellData('people', person(60), 'name', 'x'.repeat(400000));
                sizes.push(fs.statSync(databasePath).size);
                await service.deleteRows('people', Array.from({ length: 50 }, (_, index) => person(index + 11)));
                sizes.push(fs.statSync(databasePath).size);
                assert.ok(sizes[1] > sizes[0]);
                assert.strictEqual(sizes[2] < sizes[1], autoVacuum === 1);
                assert.strictEqual(await start().run('SELECT count(*), sum(length(name)) FROM people; PRAGMA integrity_check'), '10|60000 ok');
            }
        });
    }

    test('an edit cuts nothing off after the query editor has switched auto_vacuum from full to incremental', async () => {
        await start().run(`PRAGMA auto_vacuum=FULL; ${PEOPLE}; INSERT INTO people VALUES (4, hex(zeroblob(50000)))`);
        await service.openDatabase(databasePath);
        await service.executeUserQuery('PRAGMA auto_vacuum=INCREMENTAL');
        await service.executeUserQuery('INSERT INTO people VALUES (5, hex(zeroblob(90000)))');
        await service.executeUserQuery('DELETE FROM people WHERE id = 4');
        await service.updateCellData('people', person(1), 'name', 'edited', 'one');
        assert.strictEqual(await start().run('SELECT id, length(name) FROM people; PRAGMA integrity_check'), '1|6 2|3 3|5 5|180000 ok');
    });

    for (const autoVacuum of [0, 1]) {
        test(`an edit is also saved after a table was dropped in the query editor while another program has the file open (auto_vacuum=${autoVacuum})`, async function () {
            if (!canAddPages(sqlite3)) {
                this.skip();
            }
            const program = start();
            await program.run(`PRAGMA auto_vacuum=${autoVacuum}; PRAGMA journal_mode=wal; ${PEOPLE}`);
            await service.openDatabase(databasePath);
            await service.executeUserQuery('DROP TABLE pages');
            await service.updateCellData('people', person(1), 'name', 'edited', 'one');
            assert.strictEqual(await program.run('SELECT * FROM people; SELECT name FROM sqlite_master; INSERT INTO visits VALUES (1); PRAGMA integrity_check'),
                '1|edited 2|two 3|three people visits ok');
        });
    }

    for (const isOpen of [false, true]) {
        test(`the query editor can end WAL mode, ${isOpen ? 'but not while another program has the file open' : 'if no other program has the file open'}`, async () => {
            const program = start();
            await program.run(`PRAGMA journal_mode=wal; ${PEOPLE}`);
            if (!isOpen) {
                await program.close();
            }
            await service.openDatabase(databasePath);
            await service.executeUserQuery('PRAGMA journal_mode=DELETE');
            const edit = service.updateCellData('people', person(1), 'name', 'edited', 'one');
            await (isOpen ? assert.rejects(edit, BUSY) : edit);
            // Otherwise, programs that are started now don't look into the -wal file, and can't write.
            assert.strictEqual(await start().run('INSERT INTO visits VALUES (1); PRAGMA journal_mode; SELECT * FROM people; PRAGMA integrity_check'),
                isOpen ? 'wal 1|one 2|two 3|three ok' : 'delete 1|edited 2|two 3|three ok');
        });
    }

    test('what the query editor changes after it has switched to WAL mode is saved with the next edit', async () => {
        await start().run(PEOPLE);
        await service.openDatabase(databasePath);
        await service.executeUserQuery('PRAGMA journal_mode=WAL');
        await service.updateCellData('people', person(1), 'name', 'edited', 'one');
        await service.executeUserQuery('INSERT INTO visits VALUES (99)');
        await service.updateCellData('people', person(2), 'name', 'edited too', 'two');
        assert.strictEqual(await start().run('PRAGMA journal_mode; SELECT * FROM people; SELECT * FROM visits; PRAGMA integrity_check'), 'wal 1|edited 2|edited too 3|three 99 ok');
    });

    /** Lets edits use the SQLite in sqlcipher, which can also open databases that are not encrypted. */
    function useOldSqlite(test: Mocha.Context): void {
        const [, major, minor] = /^(\d+)\.(\d+)/.exec(String(spawnSync('sqlcipher', ['-version']).stdout)) ?? [];
        if (!major || Number(major) !== 3 || Number(minor) >= 47 || !canReplacePages('sqlcipher')) {
            test.skip();
        }
        walUtils.getSqlite3CliInfo = async () => ({ command: 'sqlcipher', source: 'system' });
    }

    test('an old sqlite3 replaces pages too, but can not add any', async function () {
        const program = start();
        await program.run(`PRAGMA journal_mode=wal; ${PEOPLE}`);
        await service.openDatabase(databasePath);
        useOldSqlite(this);
        await service.updateCellData('people', person(1), 'name', 'edited', 'one');
        assert.strictEqual(await program.run('INSERT INTO visits VALUES (1); SELECT * FROM people; PRAGMA integrity_check'), '1|edited 2|two 3|three ok');
        await assert.rejects(service.updateCellData('people', person(1), 'name', 'x'.repeat(300000), 'edited'), BUSY);
        assert.strictEqual(await program.run('SELECT * FROM people; SELECT count(*) FROM visits; PRAGMA integrity_check'), '1|edited 2|two 3|three 1 ok');
        await program.close();
        await service.updateCellData('people', person(1), 'name', 'x'.repeat(300000), 'edited');
        assert.strictEqual(await start().run('SELECT sum(length(name)) FROM people; SELECT count(*) FROM visits; PRAGMA integrity_check'), '300008 1 ok');
    });

    test('an old sqlite3 that does not know a feature of the database is no obstacle', async function () {
        const program = start();
        // Version 3.47 was the first one to allow more than a plain text here.
        await program.run(`${PEOPLE}; CREATE TRIGGER keep BEFORE DELETE ON people BEGIN SELECT RAISE(ABORT, 'keep ' || OLD.name); END`);
        await service.openDatabase(databasePath);
        useOldSqlite(this);
        await program.run('INSERT INTO visits VALUES (1)');
        await service.updateCellData('people', person(1), 'name', 'edited', 'one');
        assert.strictEqual(await program.run('SELECT * FROM people; SELECT count(*) FROM visits; PRAGMA integrity_check'), '1|edited 2|two 3|three 1 ok');
        await program.run('BEGIN; INSERT INTO visits VALUES (2)');
        await assert.rejects(service.updateCellData('people', person(1), 'name', 'too late', 'edited'), BUSY);
        assert.strictEqual(await program.run('COMMIT; SELECT * FROM people; SELECT count(*) FROM visits'), '1|edited 2|two 3|three 2');
    });

    for (const journal of ['delete', 'wal']) {
        test(`with SQLCipher 3, nothing that another program has saved is lost either, in journal mode ${journal}`, async function () {
            if (spawnSync('sqlcipher', ['-version']).error) {
                this.skip();
            }
            // It can't replace pages, and gives the file another salt with each save.
            databaseLock.copyPages = () => ['.something_missing'];
            sqlcipher.decryptDatabase = async (...file) => {
                const { data, settings } = await decryptDatabase(...file);
                return { data, settings: { ...settings, salt: undefined } };
            };
            const program = start('secret');
            await program.run(`PRAGMA journal_mode=${journal}; ${PEOPLE}`);
            await service.openDatabase(databasePath, 'secret');
            await program.run('INSERT INTO visits VALUES (1)');
            const edit = () => service.updateCellData('people', person(1), 'name', 'edited', 'one');
            if (journal === 'wal') {
                await assert.rejects(edit(), BUSY);
                assert.strictEqual(await program.run('INSERT INTO visits VALUES (2); SELECT * FROM people'), '1|one 2|two 3|three');
                await program.close();
                await edit();
            } else {
                await edit();
                // It gets an error instead of writing to the file, and has to open it again.
                assert.match(await program.run('INSERT INTO visits VALUES (2)'), /not a database/);
            }
            assert.strictEqual(await start('secret').run('INSERT INTO visits VALUES (3); SELECT * FROM people; SELECT count(*) FROM visits; PRAGMA integrity_check'),
                `1|edited 2|two 3|three ${journal === 'wal' ? 3 : 2} ok`);
        });
    }

    // This is what sqlite3 says on such a drive, whatever it is asked to do.
    for (const message of ['database is locked (5)', 'disk I/O error (10)']) {
        test(`an edit is saved on a drive where files can not be locked: ${message}`, async function () {
            if (process.platform === 'win32') {
                this.skip(); // The program is a shell script.
            }
            const refusing = path.join(folder, 'sqlite3');
            const starts = path.join(folder, 'starts');
            fs.writeFileSync(refusing, `#!/bin/sh\necho x >> '${starts}'\necho "Runtime error near line 7: ${message}" >&2\nexit 1\n`, { mode: 0o755 });
            const program = start();
            await program.run(PEOPLE);
            await service.openDatabase(databasePath);
            await program.run('INSERT INTO visits VALUES (1)');
            const files = fs.readdirSync(folder);
            walUtils.getSqlite3CliInfo = async () => ({ command: refusing, source: 'system' });
            await service.updateCellData('people', person(1), 'name', 'edited', 'one');
            fs.rmSync(starts);
            await service.updateCellData('people', person(1), 'name', 'edited again', 'edited');
            assert.strictEqual(fs.readFileSync(starts, 'utf8'), 'x\n', 'It should only be looked at once whether files can be locked now');
            fs.rmSync(starts);
            assert.deepStrictEqual(fs.readdirSync(folder), files);
            assert.strictEqual(await program.run('SELECT * FROM people; SELECT count(*) FROM visits; PRAGMA integrity_check'), '1|edited again 2|two 3|three 1 ok');
        });
    }

    /**
     * Puts a script in the place of sqlite3 or sqlcipher that passes each line on as `change` returns it. `change` runs in another process, so
     * it only knows its parameters. (A shell script would wait for the next line even if the program has ended.)
     */
    function standInFor(name: 'sqlite3' | 'sqlcipher', change: (line: string, files: string[]) => string, files: string[] = [], options: string[] = []): void {
        const bin = path.join(folder, 'bin'), script = path.join(bin, 'stand-in.js');
        fs.mkdirSync(bin);
        // With the usual PATH: the script would find itself again otherwise, without end.
        fs.writeFileSync(script, `
            const program = require('child_process').spawn(${JSON.stringify(name === 'sqlite3' ? sqlite3 : name)}, [...${JSON.stringify(options)}, ...process.argv.slice(2)],
                { stdio: ['pipe', 'inherit', 'inherit'], env: { ...process.env, PATH: ${JSON.stringify(PATH)} } });
            program.stdin.on('error', () => undefined);
            program.on('close', code => process.exit(code ?? 1));
            require('readline').createInterface({ input: process.stdin })
                .on('line', line => program.stdin.write((${change})(line, ${JSON.stringify(files)}) + '\\n'))
                .on('close', () => program.stdin.end());`);
        const command = path.join(bin, name);
        fs.writeFileSync(command, `#!/bin/sh\nELECTRON_RUN_AS_NODE=1 exec '${process.execPath}' '${script}' "$@"\n`, { mode: 0o755 });
        process.env.PATH = `${bin}${path.delimiter}${PATH}`;
        walUtils.getSqlite3CliInfo = async () => ({ command, source: 'system' });
    }

    /** Lets the real sqlite3 run where no file can get larger than that. SQLite calls it an error of the disk. */
    function limitFileSize(blocks: number): void {
        const limited = path.join(folder, 'sqlite3');
        fs.writeFileSync(limited, `#!/bin/sh\ntrap '' XFSZ\nulimit -f ${blocks}\nexec '${sqlite3.replace(/'/g, `'\\''`)}' "$@"\n`, { mode: 0o755 });
        walUtils.getSqlite3CliInfo = async () => ({ command: limited, source: 'system' });
    }

    test('an error of the disk is reported as such, and edits work again once it is gone', async function () {
        if (process.platform === 'win32' || !canReplacePages(sqlite3)) {
            this.skip(); // The program is a shell script.
        }
        const program = start();
        await program.run(`PRAGMA journal_mode=wal; ${PEOPLE}`);
        await service.openDatabase(databasePath);
        const edit = () => service.updateCellData('people', person(1), 'name', 'edited', 'one');
        // SQLite first has to bring this into the main file. If that fails, it must not look as if the drive could not lock files.
        await program.run('INSERT INTO visits VALUES (1)');
        limitFileSize(0);
        await assert.rejects(edit, /disk I\/O error/);
        walUtils.getSqlite3CliInfo = getSqlite3CliInfo;
        await edit();
        assert.strictEqual(await program.run('SELECT * FROM people; SELECT count(*) FROM visits'), '1|edited 2|two 3|three 1');
    });

    test('a database in WAL mode can be edited on a drive where programs can not share memory', async function () {
        if (process.platform === 'win32') {
            this.skip(); // The program is a shell script.
        }
        const creator = start();
        await creator.run("PRAGMA page_size=512; PRAGMA journal_mode=wal; CREATE TABLE people(id INTEGER PRIMARY KEY, name); INSERT INTO people VALUES (1,'one'),(2,'two')");
        await creator.close();
        await service.openDatabase(databasePath);
        limitFileSize(16); // SQLite wants to share 32 KB.
        await service.updateCellData('people', person(1), 'name', 'edited', 'one');
        assert.strictEqual(await start().run('SELECT * FROM people; PRAGMA integrity_check'), '1|edited 2|two ok');
    });

    for (const isInUse of [false, true]) {
        test(`a write-protected database in WAL mode is reported as such${isInUse ? ', also while another program has it open' : ', and nothing is left beside it'}`, async function () {
            const program = start();
            await program.run(`PRAGMA journal_mode=wal; ${PEOPLE}; PRAGMA wal_checkpoint(TRUNCATE)`);
            await (isInUse ? program.run('INSERT INTO visits VALUES (1)') : program.close());
            const files = fs.readdirSync(folder);
            // So it is if it belongs to another user, for example to a program in a container.
            fs.chmodSync(databasePath, 0o444);
            try {
                fs.accessSync(databasePath, fs.constants.W_OK);
                this.skip(); // This user may write to every file.
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== 'EACCES') {
                    throw error;
                }
            }
            await service.openDatabase(databasePath);
            await assert.rejects(service.updateCellData('people', person(1), 'name', 'edited', 'one'), {
                message: "test.sqlite can't be changed. It is write-protected, or belongs to another user."
            });
            assert.deepStrictEqual(fs.readdirSync(folder), files);
            fs.chmodSync(databasePath, 0o644);
            // Otherwise a -shm file that nobody else may write to would stop the program that owns the database.
            await start().run('INSERT INTO visits VALUES (2)');
        });
    }

    for (const [error, change] of [
        // Where memory can't be shared, SQLite can only use a database in WAL mode if it wants to have it for itself.
        ['disk I/O error', (line: string) => {
            const seen = globalThis as { isAlone?: boolean };
            seen.isAlone ||= /EXCLUSIVE/.test(line);
            if (seen.isAlone || !/wal_checkpoint/.test(line)) {
                return line;
            }
            console.error('disk I/O error (10)');
            return 'stop;';
        }],
        // On a Mac, SQLite uses other locks for network drives, and does not even try to share memory there.
        ['unable to open database file', (line: string) => line]
    ] as const) {
        test(`what a program saves is kept if it has a database in WAL mode open on the other side of such a drive (${error})`, async function () {
            if (process.platform === 'win32') {
                this.skip(); // The program is a script.
            }
            const program = start();
            await program.run(`PRAGMA journal_mode=wal; ${PEOPLE}; INSERT INTO visits VALUES (1); PRAGMA wal_checkpoint(TRUNCATE)`);
            await service.openDatabase(databasePath);
            // The program and this sqlite3 don't see each other's locks.
            standInFor('sqlite3', change, [], ['-vfs', 'unix-none']);
            await assert.rejects(service.updateCellData('people', person(1), 'name', 'edited', 'one'), /may have this database open[^]*Close that program, or delete that file/);
            await program.run('INSERT INTO visits VALUES (2)');
            await program.kill();
            assert.strictEqual(await start().run('SELECT count(*) FROM visits; PRAGMA integrity_check'), '2 ok');
        });
    }

    test('an edit does not open the -shm file, because that would end the locks of other extensions on it', async function () {
        if (!canReplacePages(sqlite3)) {
            this.skip();
        }
        // On a Mac and on Linux, a process loses all its locks on a file when it closes that file once. Extensions run in one process. Without its
        // lock, SQLite takes the other extension for gone and deletes the -wal file, to which that one goes on writing.
        const program = start();
        await program.run(`PRAGMA journal_mode=wal; ${PEOPLE}`);
        const { openSync } = originalFs;
        const opened = new Set<string>();
        Object.assign(originalFs, { openSync: (file: string, ...options: [string]) => { opened.add(path.basename(file)); return openSync(file, ...options); } });
        try {
            await service.openDatabase(databasePath);
            await program.run('INSERT INTO visits VALUES (1)');
            await service.updateCellData('people', person(1), 'name', 'edited', 'one');
            await service.readOutsideChanges();
        } finally {
            Object.assign(originalFs, { openSync });
        }
        assert.deepStrictEqual(['test.sqlite', 'test.sqlite-wal', 'test.sqlite-shm'].map(name => opened.has(name)), [true, true, false]);
    });

    /** Without a sqlite3 program, the extension overwrites the file itself. From then on, this many attempts to flush it to its drive fail. */
    function failWhenFlushing(count: number): void {
        walUtils.getSqlite3CliInfo = async () => null;
        const { ino } = fs.statSync(databasePath);
        let hasTried = false;
        Object.assign(originalFs, { fsyncSync: (file: number) => {
            // The first time, nothing has been written yet.
            if (fs.fstatSync(file).ino !== ino || !hasTried || count-- <= 0) {
                hasTried = true;
                return fsyncSync(file);
            }
            throw Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT' });
        } });
    }

    test('what the query editor has changed is kept if a network drive refuses an edit, and saved with the next one', async () => {
        const program = start();
        await program.run(PEOPLE);
        await program.close();
        await service.openDatabase(databasePath);
        await service.executeUserQuery('INSERT INTO visits VALUES (99)');
        failWhenFlushing(1);
        await assert.rejects(service.updateCellData('people', person(1), 'name', 'edited', 'one'), /ETIMEDOUT/);
        assert.strictEqual(await start().run('SELECT * FROM people; SELECT count(*) FROM visits; PRAGMA integrity_check'), '1|one 2|two 3|three 0 ok');
        await programs.at(-1)!.close();
        // The file has a new time now, but the page must not say that another program has changed it.
        assert.strictEqual(hasChangedSince(service.fileState, databasePath), false);
        await service.updateCellData('people', person(1), 'name', 'edited', 'one');
        assert.strictEqual(await start().run('SELECT * FROM people; SELECT * FROM visits; PRAGMA integrity_check'), '1|edited 2|two 3|three 99 ok');
    });

    for (const isSaved of [false, true]) {
        test(`a file that gets the content from before a failed edit much later is read again (${isSaved ? 'after another edit' : "after another program's change"})`, async () => {
            const program = start();
            await program.run(PEOPLE);
            await service.openDatabase(databasePath);
            const content = fs.readFileSync(databasePath);
            const edit = () => service.updateCellData('people', person(1), 'name', 'ONE', 'one');
            failWhenFlushing(1);
            await assert.rejects(edit(), /ETIMEDOUT/);
            await (isSaved ? edit() : program.run("UPDATE people SET name = 'ONE' WHERE id = 1"));
            await service.readOutsideChanges();
            await program.close();
            // For example from a backup
            fs.writeFileSync(databasePath, content);
            await service.updateCellData('people', person(2), 'name', 'edited', 'two');
            assert.strictEqual(await start().run('SELECT * FROM people; PRAGMA integrity_check'), '1|one 2|edited 3|three ok');
        });
    }

    for (const [way, isReplaced] of [['', false], [' (a new file)', true], [' (a new file, and the edit fails)', true]] as const) {
        test(`a database that a program builds anew during an edit is not taken for the old one, even if it only differs in its rows${way}`, async function () {
            const isFailing = way.includes('fails');
            if ((process.platform === 'win32' && isReplaced) || (isFailing && !canReplacePages(sqlite3))) {
                this.skip(); // Windows does not let a program do that while another one has the file open.
            }
            // Built by the same statements, both have the same size, and SQLite has counted as many changes.
            const build = async (file: string, name: string) => {
                const program = new Program(sqlite3, file);
                await program.run(`CREATE TABLE people(id INTEGER PRIMARY KEY, name); INSERT INTO people VALUES (1,'${name}'),(2,'two')`);
                await program.close();
            };
            await build(databasePath, 'one');
            await service.openDatabase(databasePath);
            const next = path.join(folder, 'next.sqlite');
            await build(next, 'new');
            const fsBefore = fs.readFileSync(databasePath), fsNext = fs.readFileSync(next);
            assert.ok(fsBefore.subarray(0, 100).equals(fsNext.subarray(0, 100)) && fsBefore.length === fsNext.length);
            const edit = () => service.updateCellData('people', person(2), 'name', 'edited', 'two').catch(() => undefined);
            if (isFailing) {
                databaseLock.replacePages = (...pages) => {
                    databaseLock.replacePages = replacePages;
                    return [...replacePages(...pages), `.shell mv '${next}' '${databasePath}'`, 'SELECT * FROM "disk I/O error (10)";'];
                };
                await edit();
            } else {
                beforeSaving(async () => isReplaced ? fs.renameSync(next, databasePath) : fs.copyFileSync(next, databasePath));
            }
            await edit();
            assert.match(await start().run('SELECT * FROM people; PRAGMA integrity_check'), /^1\|new 2\|(two|edited) ok$/);
        });
    }

    test('VS Code says where a copy is if a failed edit can have damaged the file', async () => {
        const program = start();
        await program.run(PEOPLE);
        await program.close();
        const content = fs.readFileSync(databasePath);
        await service.openDatabase(databasePath);
        failWhenFlushing(2);
        const messages: string[] = [];
        const { showErrorMessage } = vscode.window;
        Object.assign(vscode.window, { showErrorMessage: async (message: string) => { messages.push(message); } });
        try {
            await assert.rejects(service.updateCellData('people', person(1), 'name', 'edited', 'one'), /Its previous content is in/);
        } finally {
            Object.assign(vscode.window, { showErrorMessage });
        }
        assert.strictEqual(messages.length, 1);
        const copy = /^test\.sqlite was not saved\. [^]*Its previous content is in (.*)$/.exec(messages[0])?.[1] ?? assert.fail(messages[0]);
        assert.ok(fs.readFileSync(copy).equals(content));
        fs.rmSync(path.dirname(copy), { recursive: true });
    });

    /** Linux mounts drives of Samba servers like that: a program's own lock for reading is in the way of the last one, which it needs to write. */
    const refuseLastLock = (line: string) => /^(COMMIT|BEGIN EXCLUSIVE)/.test(line) ? 'SELECT * FROM "database is locked (5)";' : line;

    for (const key of [undefined, 'secret']) {
        const name = key ? 'sqlcipher' : 'sqlite3';

        test(`${key ? 'an encrypted' : 'a'} database can be edited on a drive where files can only be locked against writers`, async function () {
            if (process.platform === 'win32' || (key && spawnSync('sqlcipher', ['-version']).error)) {
                this.skip(); // The program is a script.
            }
            const program = start(key);
            await program.run(PEOPLE);
            await program.close();
            await service.openDatabase(databasePath, key);
            standInFor(name, refuseLastLock);
            await service.updateCellData('people', person(1), 'name', 'edited', 'one');
            await service.deleteRows('people', [person(2)], [[2, 'two']]);
            assert.deepStrictEqual(fs.readdirSync(folder), ['bin', 'test.sqlite']);
            assert.strictEqual(await start(key).run('SELECT * FROM people; PRAGMA integrity_check'), '1|edited 3|three ok');
        });

        test(`${key ? 'an encrypted' : 'a'} database is not overwritten on such a drive while another program is in a transaction`, async function () {
            if (process.platform === 'win32' || (key && spawnSync('sqlcipher', ['-version']).error)) {
                this.skip(); // The program is a script.
            }
            const program = start(key);
            await program.run(PEOPLE);
            await service.openDatabase(databasePath, key);
            standInFor(name, refuseLastLock);
            // It has not written anything yet, so there is no -journal file. But it goes on with what it has read.
            await program.run('BEGIN IMMEDIATE; SELECT count(*) FROM pages');
            const edit = () => service.updateCellData('people', person(1), 'name', 'x'.repeat(30000), 'one');
            await assert.rejects(edit(), BUSY);
            await program.run('INSERT INTO visits VALUES (1); INSERT INTO pages VALUES (hex(zeroblob(9000))); COMMIT');
            await edit();
            assert.strictEqual(await start(key).run('SELECT id, length(name) FROM people; SELECT count(*) FROM visits; PRAGMA integrity_check'), '1|30000 2|3 3|5 1 ok');
        });
    }

    test('a database is not overwritten if its lock is lost at the last moment, for example because VS Code is closing', async function () {
        if (process.platform === 'win32') {
            this.skip(); // The program is a script.
        }
        const program = start();
        await program.run(PEOPLE);
        await service.openDatabase(databasePath);
        standInFor('sqlite3', refuseLastLock);
        await service.updateCellData('people', person(1), 'name', 'edited', 'one');
        beforeSaving(async () => {
            await finishSqlCipherWork(0);
            await program.run('BEGIN IMMEDIATE; SELECT count(*) FROM pages');
        });
        try {
            await assert.rejects(service.updateCellData('people', person(2), 'name', 'x'.repeat(30000), 'two'), /VS Code is closing/);
        } finally {
            startSqlCipherWork();
        }
        await program.run('INSERT INTO visits VALUES (1); INSERT INTO pages VALUES (hex(zeroblob(9000))); COMMIT');
        assert.strictEqual(await start().run('SELECT * FROM people; SELECT count(*) FROM visits; PRAGMA integrity_check'), '1|edited 2|two 3|three 1 ok');
    });

    test('a change is not lost if the lock is gone, and it comes while the file is read for a save', async function () {
        if (process.platform === 'win32' || !canReplacePages(sqlite3)) {
            this.skip(); // The program is a script.
        }
        await start().run(PEOPLE);
        await service.openDatabase(databasePath);
        // This one locks nothing, as if a network drive had been connected again meanwhile.
        standInFor('sqlite3', (line: string) => line, [], ['-vfs', 'unix-none']);
        beforeSaving(async () => {
            Object.assign(originalFs, {
                readFileSync: (file: string, ...options: []) => {
                    if (file === databasePath) {
                        Object.assign(originalFs, { readFileSync });
                        spawnSync(sqlite3, [databasePath, 'INSERT INTO visits VALUES (1)']);
                    }
                    return readFileSync(file, ...options);
                }
            });
        });
        await service.updateCellData('people', person(1), 'name', 'edited', 'one');
        assert.strictEqual(await start().run('SELECT * FROM people; SELECT count(*) FROM visits; PRAGMA integrity_check'), '1|edited 2|two 3|three 1 ok');
    });

    test('files are locked again as soon as a drive can do that, for example after a network drive was gone for a moment', async function () {
        if (process.platform === 'win32') {
            this.skip(); // The program is a script.
        }
        const program = start();
        await program.run(PEOPLE);
        await service.openDatabase(databasePath);
        const gone = path.join(folder, 'gone');
        fs.writeFileSync(gone, '');
        standInFor('sqlite3', (line, [goneFile]) => /^BEGIN/.test(line) && (require('fs') as typeof fs).existsSync(goneFile) ? 'SELECT * FROM "database is locked (5)";' : line, [gone]);
        await service.updateCellData('people', person(1), 'name', 'edited', 'one');
        fs.rmSync(gone);
        await program.run('BEGIN IMMEDIATE; SELECT count(*) FROM pages');
        await assert.rejects(service.updateCellData('people', person(2), 'name', 'x'.repeat(30000), 'two'), BUSY);
        await program.run('INSERT INTO visits VALUES (1); COMMIT');
        assert.strictEqual(await start().run('SELECT * FROM people; SELECT count(*) FROM visits; PRAGMA integrity_check'), '1|edited 2|two 3|three 1 ok');
    });

    for (const [drive, usually] of [['one that can lock files', (line: string) => line], ['one that can only lock files against writers', refuseLastLock]] as const) {
        test(`a drive that refuses every lock for a moment is not taken for one without locks if it is ${drive}`, async function () {
            if (process.platform === 'win32') {
                this.skip(); // The program is a script.
            }
            const program = start();
            await program.run(PEOPLE);
            await service.openDatabase(databasePath);
            standInFor('sqlite3', usually);
            await service.updateCellData('people', person(1), 'name', 'edited', 'one');
            // It has not written anything yet, so nothing but its lock tells about it.
            await program.run('BEGIN IMMEDIATE; SELECT count(*) FROM pages');
            fs.rmSync(path.join(folder, 'bin'), { recursive: true });
            standInFor('sqlite3', (line: string) => /^BEGIN/.test(line) ? 'SELECT * FROM "disk I/O error (10)";' : line);
            await assert.rejects(service.updateCellData('people', person(2), 'name', 'x'.repeat(30000), 'two'), /disk I\/O error/);
            await program.run('INSERT INTO visits VALUES (1); INSERT INTO pages VALUES (hex(zeroblob(9000))); COMMIT');
            assert.strictEqual(await start().run('SELECT * FROM people; SELECT count(*) FROM visits; PRAGMA integrity_check'), '1|edited 2|two 3|three 1 ok');
        });
    }

    test('without any locks, an edit waits a moment for a program that has a database in WAL mode open', async function () {
        if (process.platform === 'win32') {
            this.skip(); // The program is a script.
        }
        const program = start();
        await program.run(`PRAGMA journal_mode=wal; ${PEOPLE}`);
        await service.openDatabase(databasePath);
        standInFor('sqlite3', (line: string) => /^BEGIN/.test(line) ? 'SELECT * FROM "database is locked (5)";' : line);
        const edit = service.updateCellData('people', person(1), 'name', 'edited', 'one');
        // The extension first tries for two seconds whether it can lock the file.
        await waitUntil(() => (service as any).lockSupport === 'none', 'the extension had found no locks');
        await sleep(300);
        await program.close();
        await edit;
        assert.strictEqual(await start().run('SELECT * FROM people; PRAGMA integrity_check'), '1|edited 2|two 3|three ok');
    });

    test('a database in WAL mode can be edited on such a drive as anywhere else, also after another program was in the way once', async function () {
        if (process.platform === 'win32' || !canReplacePages(sqlite3)) {
            this.skip(); // The program is a script.
        }
        const program = start(), reader = start();
        await program.run(`PRAGMA journal_mode=wal; ${PEOPLE}`);
        await service.openDatabase(databasePath);
        standInFor('sqlite3', (line: string) => /^BEGIN EXCLUSIVE/.test(line) ? 'SELECT * FROM "database is locked (5)";' : line);
        await program.run('BEGIN IMMEDIATE; INSERT INTO visits VALUES (1)');
        const edit = () => service.updateCellData('people', person(1), 'name', 'edited', 'one');
        await assert.rejects(edit(), BUSY);
        await program.run('COMMIT; PRAGMA wal_checkpoint(TRUNCATE)');
        await reader.run('BEGIN; SELECT count(*) FROM visits');
        await edit();
        // A program that was already reading goes on with what was there when it began.
        assert.strictEqual(await reader.run('SELECT * FROM people; COMMIT'), '1|one 2|two 3|three');
        assert.strictEqual(await program.run('INSERT INTO visits VALUES (2); SELECT * FROM people; SELECT count(*) FROM visits; PRAGMA integrity_check'), '1|edited 2|two 3|three 2 ok');
    });

    test('a change that another program makes in WAL mode right after an edit is not taken for a part of it', async function () {
        if (process.platform === 'win32' || !canReplacePages(sqlite3)) {
            this.skip(); // The program is a script.
        }
        const program = start(), reader = start();
        await program.run(`PRAGMA journal_mode=wal; ${PEOPLE}`);
        await service.openDatabase(databasePath);
        // Once the edit is in the main file, sqlite3 waits here before it locks the database again to look at its state.
        const waiting = path.join(folder, 'waiting'), going = path.join(folder, 'going');
        standInFor('sqlite3', (line, [walFile, waitingFile, goingFile]) => {
            const { existsSync, statSync, writeFileSync } = require('fs') as typeof fs;
            const seen = globalThis as { isSaved?: boolean };
            if (/^BEGIN/.test(line) && seen.isSaved) {
                while (statSync(walFile).size > 0) { /* The edit is not in the main file yet. */ }
                writeFileSync(waitingFile, '');
                while (!existsSync(goingFile)) { /* The test is not ready yet. */ }
            }
            seen.isSaved = /^COMMIT/.test(line) || (seen.isSaved && !/^BEGIN/.test(line));
            return line;
        }, [`${databasePath}-wal`, waiting, going]);
        const edit = service.updateCellData('people', person(1), 'name', 'edited', 'one');
        await waitUntil(() => fs.existsSync(waiting), 'sqlite3 had saved the edit');
        // As long as a program is reading, SQLite can't bring a change from the -wal file into the main one.
        await reader.run('BEGIN; SELECT count(*) FROM visits');
        await program.run('INSERT INTO visits VALUES (1)');
        fs.writeFileSync(going, '');
        await edit;
        walUtils.getSqlite3CliInfo = getSqlite3CliInfo;
        assert.strictEqual(hasChangedSince(service.fileState, databasePath), true);
        await reader.run('COMMIT');
        await service.readOutsideChanges();
        assert.deepStrictEqual((await service.getTableData('visits')).values, [[1]]);
    });

    const LARGE = 'INSERT INTO pages VALUES (hex(zeroblob(2500000)))'; // five megabytes

    /** SQLite has 30 seconds for each answer, and more if there is much to do. The next time, or from now on, these 30 seconds are shorter. */
    function shortenTime(ms: number, isForGood = false): void {
        Object.assign(globalThis, { setTimeout: (work: () => void, limit: number) => {
            if (limit < 30000) {
                return usualSetTimeout(work, limit);
            }
            Object.assign(globalThis, isForGood ? {} : { setTimeout: usualSetTimeout });
            return usualSetTimeout(work, limit - 30000 + ms);
        } });
    }

    /** A statement that keeps a program busy, for a few minutes at most */
    const countTo = (last: number) => `WITH RECURSIVE steps(step) AS (SELECT 1 UNION ALL SELECT step + 1 FROM steps WHERE step < ${last}) SELECT count(*) FROM steps;`;

    for (const key of [undefined, 'secret']) {
        test(`an edit and what the query editor has changed are saved even if writing them takes long, as on a slow drive${key ? ' (encrypted)' : ''}`, async function () {
            if (key ? !canReplacePages('sqlcipher') : !canAddPages(sqlite3)) {
                this.skip();
            }
            const program = start(key);
            await program.run(PEOPLE);
            await service.openDatabase(databasePath, key);
            await service.executeUserQuery(LARGE);
            await service.executeUserQuery('INSERT INTO visits VALUES (99)');
            for (const name of ['replacePages', 'copyPages'] as const) {
                const getStatements = databaseLock[name];
                databaseLock[name] = (...pages) => {
                    shortenTime(1000);
                    return [...getStatements(...pages), countTo(25_000_000)];
                };
            }
            await service.updateCellData('people', person(1), 'name', 'edited', 'one');
            assert.strictEqual(await program.run('SELECT * FROM people; SELECT * FROM visits; SELECT count(*) FROM pages; PRAGMA integrity_check'), '1|edited 2|two 3|three 99 41 ok');
        });
    }

    test('what the query editor has changed is kept if a save has to be stopped, and SQLite only undoes it before the next one', async function () {
        if (!canReplacePages(sqlite3)) {
            this.skip();
        }
        const program = start();
        await program.run(PEOPLE);
        await service.openDatabase(databasePath);
        await service.executeUserQuery('INSERT INTO visits VALUES (99)');
        let isStopped = false;
        databaseLock.replacePages = (...pages) => {
            databaseLock.replacePages = replacePages;
            isStopped = true;
            shortenTime(500);
            // With so little memory, SQLite writes to the file before the end.
            return ['PRAGMA main.cache_size = 1;', ...replacePages(...pages), countTo(10_000_000_000)];
        };
        await service.updateCellData('people', person(1), 'name', 'x'.repeat(30000), 'one');
        assert.ok(isStopped);
        assert.strictEqual(await program.run('SELECT id, length(name) FROM people; SELECT * FROM visits; PRAGMA integrity_check'), '1|30000 2|3 3|5 99 ok');
    });

    test('an edit is saved even if SQLite can not replace the pages, and only notices that after it has written some of them', async function () {
        if (!canReplacePages(sqlite3)) {
            this.skip();
        }
        const program = start();
        await program.run(PEOPLE);
        await service.openDatabase(databasePath);
        await service.executeUserQuery('INSERT INTO visits VALUES (99)');
        // So it is before version 3.47 if the file needs more pages, and many others have changed. They do not fit into its memory then.
        databaseLock.replacePages = (...pages) => ['PRAGMA main.cache_size = 1;', ...replacePages(...pages), 'SELECT * FROM something_missing;'];
        await service.updateCellData('people', person(1), 'name', 'x'.repeat(30000), 'one');
        assert.strictEqual(await program.run('SELECT id, length(name) FROM people; SELECT * FROM visits; PRAGMA integrity_check'), '1|30000 2|3 3|5 99 ok');
    });

    test('what the query editor has changed is kept if a save was stopped, and another program undoes it', async function () {
        if (process.platform === 'win32' || !canAddPages(sqlite3)) {
            this.skip(); // There is no such command.
        }
        const program = start();
        await program.run(PEOPLE);
        await service.openDatabase(databasePath);
        await service.executeUserQuery('INSERT INTO visits VALUES (99)');
        const edit = () => service.updateCellData('people', person(1), 'name', 'x'.repeat(30000), 'one');
        databaseLock.replacePages = (...pages) => ['PRAGMA main.cache_size = 1;', ...replacePages(...pages), '.shell kill -9 $PPID'];
        await assert.rejects(edit(), BUSY);
        databaseLock.replacePages = replacePages;
        assert.ok(fs.existsSync(`${databasePath}-journal`));
        // The file watcher reports the file. It is a mixture of old and new pages now, which must not be shown.
        await service.readOutsideChanges();
        assert.deepStrictEqual((await service.getTableData('people')).values, SHOWN);
        assert.strictEqual(await program.run('SELECT * FROM people; SELECT count(*) FROM visits'), '1|one 2|two 3|three 0');
        await service.readOutsideChanges();
        await edit();
        assert.strictEqual(await program.run('SELECT id, length(name) FROM people; SELECT * FROM visits; PRAGMA integrity_check'), '1|30000 2|3 3|5 99 ok');
    });

    test('an edit whose save was stopped is not taken for saved because the query editor has set the same value before', async function () {
        if (process.platform === 'win32' || !canReplacePages(sqlite3)) {
            this.skip(); // There is no such command.
        }
        const program = start();
        await program.run(PEOPLE);
        await service.openDatabase(databasePath);
        await service.executeUserQuery("UPDATE people SET name = 'edited' WHERE id = 1");
        await service.executeUserQuery('INSERT INTO visits VALUES (99)');
        databaseLock.replacePages = (...pages) => {
            databaseLock.replacePages = replacePages;
            return ['PRAGMA main.cache_size = 1;', ...replacePages(...pages), '.shell kill -9 $PPID'];
        };
        // The page still shows the old value. So the user was asked, and has confirmed the edit.
        await service.updateCellData('people', person(1), 'name', 'edited', 'edited');
        assert.strictEqual(await program.run('SELECT * FROM people; SELECT * FROM visits; PRAGMA integrity_check'), '1|edited 2|two 3|three 99 ok');
    });

    for (const [what, fileName] of [['undo a transaction that was stopped', 'test.sqlite-journal'], ['empty a large -wal file', 'test.sqlite-wal']]) {
        test(`an edit is saved even if SQLite first has to ${what}, and needs long for that`, async function () {
            if (process.platform === 'win32' || !canReplacePages(sqlite3)) {
                this.skip(); // The program is a script.
            }
            const program = start();
            await program.run(`${fileName.endsWith('-wal') ? 'PRAGMA journal_mode=wal;' : ''} ${PEOPLE}; ${LARGE}`);
            await service.openDatabase(databasePath);
            if (fileName.endsWith('-journal')) {
                // It keeps every page that is cleared.
                await program.run('PRAGMA secure_delete=ON; PRAGMA cache_size=1; BEGIN; DELETE FROM pages');
                await program.kill();
            }
            assert.ok(fs.statSync(path.join(folder, fileName)).size > 5_000_000);
            standInFor('sqlite3', (line: string) => {
                const seen = globalThis as { isDone?: boolean };
                if (/wal_checkpoint/.test(line) && !seen.isDone) {
                    seen.isDone = true;
                    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500);
                }
                return line;
            });
            shortenTime(500);
            await service.updateCellData('people', person(1), 'name', 'edited', 'one');
            assert.strictEqual(await start().run('SELECT * FROM people; SELECT count(*) FROM pages; PRAGMA integrity_check'), '1|edited 2|two 3|three 41 ok');
        });
    }

    test('an edit is saved even if the extension needs longer for the file than the time in which SQLite has to answer', async function () {
        if (!canReplacePages(sqlite3)) {
            this.skip();
        }
        const program = start();
        await program.run(`PRAGMA journal_mode=wal; ${PEOPLE}`);
        await service.openDatabase(databasePath);
        const save = (service as any).saveChangesToFile.bind(service);
        (service as any).saveChangesToFile = async (content: Uint8Array) => {
            await new Promise(resolve => usualSetTimeout(resolve, 2500));
            await save(content);
        };
        shortenTime(1500, true);
        await service.updateCellData('people', person(1), 'name', 'edited', 'one');
        assert.strictEqual(await program.run('SELECT * FROM people; PRAGMA integrity_check'), '1|edited 2|two 3|three ok');
    });

    test('an edit is refused if SQLite never answers, and the next one is saved', async function () {
        if (process.platform === 'win32') {
            this.skip(); // The program is a script.
        }
        const program = start();
        await program.run(PEOPLE);
        await service.openDatabase(databasePath);
        // On some network drives, a program waits for a lock without end.
        standInFor('sqlite3', () => '');
        shortenTime(500);
        await assert.rejects(service.updateCellData('people', person(1), 'name', 'edited', 'one'), /timed out/);
        process.env.PATH = PATH;
        walUtils.getSqlite3CliInfo = getSqlite3CliInfo;
        Object.assign(globalThis, { setTimeout: usualSetTimeout });
        await service.updateCellData('people', person(1), 'name', 'edited', 'one');
        assert.strictEqual(await program.run('SELECT * FROM people; PRAGMA integrity_check'), '1|edited 2|two 3|three ok');
    });

    test('what the query editor has changed is kept if the disk is full, and saved with the next edit', async function () {
        if (process.platform === 'win32' || !canAddPages(sqlite3)) {
            this.skip(); // The program is a shell script.
        }
        const program = start();
        await program.run(PEOPLE);
        await program.close();
        await service.openDatabase(databasePath);
        await service.executeUserQuery('INSERT INTO visits VALUES (99)');
        limitFileSize(fs.statSync(databasePath).size / 512);
        await assert.rejects(service.updateCellData('people', person(1), 'name', 'x'.repeat(300000), 'one'), /disk/);
        walUtils.getSqlite3CliInfo = getSqlite3CliInfo;
        await service.updateCellData('people', person(1), 'name', 'edited', 'one');
        assert.strictEqual(await start().run('SELECT * FROM people; SELECT * FROM visits; PRAGMA integrity_check'), '1|edited 2|two 3|three 99 ok');
    });

    test("the user's own settings for sqlite3 have no effect on an edit", async () => {
        await start().run(PEOPLE);
        await service.openDatabase(databasePath);
        fs.mkdirSync(path.join(folder, 'sqlite3'));
        fs.writeFileSync(path.join(folder, 'sqlite3', 'sqliterc'), 'PRAGMA journal_mode = WAL;\nBEGIN;\n');
        const { XDG_CONFIG_HOME: usual } = process.env;
        process.env.XDG_CONFIG_HOME = folder;
        try {
            await service.updateCellData('people', person(1), 'name', 'edited', 'one');
        } finally {
            if (usual === undefined) {
                delete process.env.XDG_CONFIG_HOME;
            } else {
                process.env.XDG_CONFIG_HOME = usual;
            }
        }
        assert.strictEqual(await start().run('PRAGMA journal_mode; SELECT * FROM people'), 'delete 1|edited 2|two 3|three');
    });

    // SQLCipher reads them, and the statements for both programs are the same.
    for (const setting of ['.headers on', '.mode box', '.echo on', '.timer on', '.changes on', '.stats on', '.eqp on', '.output /dev/null']) {
        test(`a change right after saving is noticed, even if the program begins with the user's "${setting}"`, async function () {
            if (process.platform === 'win32') {
                this.skip(); // The program is a shell script.
            }
            const script = (name: string, args: string) => {
                const file = path.join(folder, name);
                fs.writeFileSync(file, `#!/bin/sh\nexec '${sqlite3.replace(/'/g, `'\\''`)}' ${args}\n`, { mode: 0o755 });
                return file;
            };
            const program = script('sqlite3', `-cmd '${setting}' "$@"`);
            const change = script('change', `'${databasePath}' 'INSERT INTO visits DEFAULT VALUES'`);
            await start().run(PEOPLE);
            const edit = "UPDATE people SET name = 'edited' WHERE id = 1;";
            for (const isChanged of [false, true]) {
                const lock = await databaseLock.lockDatabase(program, databasePath, null);
                const state = await lock.save(isChanged ? [edit, 'COMMIT;', `.shell '${change}'`, 'BEGIN;'] : [edit], 0);
                await lock.release();
                assert.strictEqual(state, isChanged ? undefined : readDatabaseFileState(databasePath));
            }
            assert.strictEqual(await start().run('SELECT * FROM people; SELECT count(*) FROM visits'), '1|edited 2|two 3|three 1');
        });
    }

    suite('without a program that can lock the file', () => {
        setup(() => { walUtils.getSqlite3CliInfo = async () => null; });

        test('an edit is still added to them, even to one that comes at the last moment', async () => {
            const program = start();
            await program.run(PEOPLE);
            await service.openDatabase(databasePath);
            await program.run('INSERT INTO visits VALUES (1)');
            beforeSaving(async () => { await program.run('INSERT INTO visits VALUES (2)'); });
            await service.updateCellData('people', person(1), 'name', 'edited', 'one');
            assert.strictEqual(await program.run('SELECT * FROM people; SELECT count(*) FROM visits; PRAGMA integrity_check'), '1|edited 2|two 3|three 2 ok');

            await program.run('BEGIN; INSERT INTO visits VALUES (3)');
            await assert.rejects(service.updateCellData('people', person(1), 'name', 'too late', 'edited'), BUSY);
            await program.run('COMMIT');
            assert.strictEqual(await program.run('SELECT * FROM people; SELECT count(*) FROM visits'), '1|edited 2|two 3|three 3');
        });

        test('what they add while the previous content of the file is read is kept too', async () => {
            await start().run(PEOPLE);
            await service.openDatabase(databasePath);
            Object.assign(originalFs, {
                readFileSync: (file: number | string, ...options: []) => {
                    const content = readFileSync(file, ...options);
                    if (typeof file === 'number') {
                        Object.assign(originalFs, { readFileSync });
                        spawnSync(sqlite3, [databasePath, 'INSERT INTO visits VALUES (1)']);
                    }
                    return content;
                }
            });
            await service.updateCellData('people', person(1), 'name', 'edited', 'one');
            assert.strictEqual(await start().run('SELECT * FROM people; SELECT count(*) FROM visits; PRAGMA integrity_check'), '1|edited 2|two 3|three 1 ok');
        });

        for (const autoVacuum of [0, 1]) {
            test(`what they add while the file is flushed to the disk is not cut off${autoVacuum ? ', even if the file gets shorter' : ''}`, async () => {
                await start().run(`PRAGMA auto_vacuum=${autoVacuum}; ${PEOPLE}; INSERT INTO people VALUES (4, hex(zeroblob(9000)))`);
                await service.openDatabase(databasePath);
                afterOverwriting(() => spawnSync(sqlite3, [databasePath, 'INSERT INTO pages SELECT * FROM pages']));
                await service.deleteRows('people', [person(4)]);
                assert.strictEqual(await start().run('SELECT count(*) FROM people; SELECT count(*) FROM pages; PRAGMA integrity_check'), '3 80 ok');
            });
        }

        for (const [left, statements] of [
            ['changes in a -wal file', `PRAGMA journal_mode=wal; ${PEOPLE}; PRAGMA wal_checkpoint(TRUNCATE); INSERT INTO visits VALUES (1)`],
            ['only a -shm file', `PRAGMA journal_mode=wal; ${PEOPLE}; PRAGMA wal_checkpoint(TRUNCATE)`],
            ['a -journal file', `${PEOPLE}; PRAGMA cache_size=1; BEGIN; UPDATE pages SET content = hex(zeroblob(1499))`]
        ]) {
            test(`if a killed program has left ${left}, the user is told what helps, and it does`, async () => {
                const program = start();
                await program.run(statements);
                await program.kill();
                await service.openDatabase(databasePath);
                const edit = () => service.updateCellData('people', person(1), 'name', 'edited', 'one');
                await assert.rejects(edit, /or was stopped.*install sqlite3/); // There is no program that the user could close.
                Object.assign(walUtils, { getSqlite3CliInfo });
                await edit();
                assert.strictEqual(await start().run('SELECT * FROM people; SELECT DISTINCT length(content) FROM pages; PRAGMA integrity_check'), '1|edited 2|two 3|three 3000 ok');
            });
        }

        test('a database in WAL mode is not edited while another program has it open', async () => {
            const program = start();
            await program.run(`PRAGMA journal_mode=wal; ${PEOPLE}; PRAGMA wal_checkpoint(TRUNCATE)`);
            await service.openDatabase(databasePath);
            const long = 'x'.repeat(300000);
            await assert.rejects(service.updateCellData('people', person(1), 'name', long, 'one'), BUSY);
            assert.strictEqual(await program.run('INSERT INTO visits VALUES (1); SELECT * FROM people; PRAGMA integrity_check'), '1|one 2|two 3|three ok');
            await program.close();
            await service.updateCellData('people', person(1), 'name', long, 'one');
            assert.strictEqual(await start().run('SELECT sum(length(name)) FROM people; SELECT count(*) FROM visits; PRAGMA integrity_check'), '300008 1 ok');
        });
    });

    for (const key of [undefined, 'secret']) {
        test(`an edit is saved in a folder where SQLite can create no journal${key ? ', in an encrypted database' : ''}`, async function () {
            if (process.platform === 'win32' || process.getuid?.() === 0 || (key && spawnSync('sqlcipher', ['-version']).error)) {
                this.skip();
            }
            const program = start(key);
            await program.run(PEOPLE);
            await service.openDatabase(databasePath, key);
            await program.run('INSERT INTO visits VALUES (1)');
            fs.chmodSync(folder, 0o555);
            try {
                await service.updateCellData('people', person(1), 'name', 'edited', 'one');
            } finally {
                fs.chmodSync(folder, 0o755);
            }
            assert.strictEqual(await start(key).run('SELECT * FROM people; SELECT count(*) FROM visits; PRAGMA integrity_check'), '1|edited 2|two 3|three 1 ok');
        });
    }
});
