import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { ChildProcessWithoutNullStreams, spawn, spawnSync } from 'child_process';
import { DatabaseEditorProvider } from '../databaseEditorProvider';
import type { lockDatabase } from '../databaseLock';
import { readDatabaseFileState } from '../databaseFileState';
import { DatabaseService, OutdatedCellError, OutdatedRowError, RowIdentity } from '../databaseService';
import { finishSqlCipherWork, startSqlCipherWork } from '../sqlcipher';
import type { Sqlite3CliInfo } from '../walUtils';
import { canReplacePages } from './sqlcipherProgram';

// Replacing a function here replaces it for the extension too.
const walUtils = require('../walUtils') as { getSqlite3CliInfo: () => Promise<Sqlite3CliInfo | null> };
const sqlcipher = require('../sqlcipher') as { decryptDatabase: typeof import('../sqlcipher').decryptDatabase };
const databaseLock = require('../databaseLock') as { replacePages: () => string[]; copyPages: () => string[]; lockDatabase: typeof lockDatabase };
const { getSqlite3CliInfo } = walUtils;
const { decryptDatabase } = sqlcipher;
const { replacePages, copyPages } = databaseLock;
const originalFs = require('fs') as typeof fs;
const { fstatSync, fsyncSync, readFileSync } = originalFs;

// With the pages in between, the last table gets another place in the file when SQLCipher writes it anew.
const PEOPLE = `CREATE TABLE people(id INTEGER PRIMARY KEY, name); INSERT INTO people VALUES (1,'one'),(2,'two'),(3,'three');
    CREATE TABLE pages(content); WITH RECURSIVE ids(id) AS (SELECT 1 UNION ALL SELECT id + 1 FROM ids WHERE id < 40) INSERT INTO pages SELECT hex(zeroblob(1500)) FROM ids;
    CREATE TABLE visits(id INTEGER PRIMARY KEY)`;
const SHOWN = [[1, 'one'], [2, 'two'], [3, 'three']];
const BUSY = /Another program is using this file/;
const person = (id: number): RowIdentity => ({ kind: 'primaryKey', parts: [{ column: 'id', value: id }] });
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** Another program that has a database open. */
class Program {
    private readonly process: ChildProcessWithoutNullStreams;
    private readonly closed: Promise<unknown>;
    private output = '';
    private runs = 0;

    constructor(command: string, databasePath: string, private readonly key?: string) {
        this.process = spawn(command, [databasePath]);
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

            test('the file grows and shrinks with its content while the program has it open', async () => {
                const long = 'x'.repeat(300000);
                const { revision } = service;
                await service.updateCellData('people', person(1), 'name', long, 'one');
                assert.strictEqual(await program.run('INSERT INTO visits VALUES (1); SELECT sum(length(name)) FROM people; PRAGMA integrity_check'), '300008 ok');
                await service.updateCellData('people', person(1), 'name', 'short', long);
                assert.notStrictEqual(service.revision, revision);
                assert.strictEqual(await program.run('INSERT INTO visits VALUES (2); SELECT * FROM people; PRAGMA integrity_check'), '1|short 2|two 3|three ok');
                assert.strictEqual(await read(), '1|short 2|two 3|three 2 ok');
            });

            test('the file can be longer than the database in it', async () => {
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

            test('a table can have any name', async () => {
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
        const [, second] = (await service.getTableData('notes')).rowIdentities;
        const edit = (body: string) => service.updateCellData('notes', second!, 'body', body, 'b', ['two', 'b']);

        await program.run('INSERT INTO visits VALUES (1)');
        await service.readOutsideChanges();
        await edit('edited');
        assert.strictEqual(await program.run('SELECT body FROM notes'), 'a edited c');

        await program.run("DELETE FROM notes WHERE title = 'one'; VACUUM");
        assert.strictEqual(await program.run("SELECT rowid FROM notes WHERE title = 'three'"), '2');
        let refusal: OutdatedCellError | undefined;
        await assert.rejects(edit('for the second'), (error: OutdatedCellError) => {
            refusal = error;
            return error.message === 'This may be a different row by now: its "title" is "three", and this cell holds "c". Nothing was saved.';
        });
        assert.strictEqual(await program.run('SELECT * FROM notes'), 'two|edited three|c');
        await service.updateCellData('notes', refusal!.identity!, 'body', 'for the third', refusal!.value);
        assert.strictEqual(await program.run('SELECT * FROM notes'), 'two|edited three|for the third');

        await program.run("DELETE FROM notes WHERE title = 'three'");
        await assert.rejects(edit('for none'), (error: unknown) => error instanceof OutdatedRowError &&
            error.message === 'No row was updated, because this row was changed or deleted meanwhile.');
    });

    for (const [what, { rows, column }] of Object.entries({
        'only the edited cell is different': { rows: "tasks(list, title); INSERT INTO tasks VALUES ('home','one'),('home','two'),('home','three')", column: 'title' },
        'both rows have the same long text': { rows: "tasks(title, status, note); INSERT INTO tasks VALUES ('one','open',0),('two','in progress',0),('three','in progress',0)", column: 'note' }
    })) {
        test(`a rowid that belongs to another row by now is noticed even if ${what}`, async () => {
            const program = start();
            await program.run(`CREATE TABLE ${rows}`);
            await service.openDatabase(databasePath);
            const { columns, rowIdentities: { 1: shown }, values: { 1: shownRow } } = await service.getTableData('tasks');
            const current = await program.run("DELETE FROM tasks WHERE title = 'two'; VACUUM; SELECT * FROM tasks");
            await assert.rejects(service.updateCellData('tasks', shown!, column, 'edited', shownRow[columns.indexOf(column)], shownRow), (error: Error) =>
                error.message === 'This may be a different row by now: its "title" is "three". Nothing was saved.');
            assert.strictEqual(await program.run('SELECT * FROM tasks'), current);
        });
    }

    // A new row gets the number of the deleted last one, and a table that is filled again starts at 1.
    const TASKS = `CREATE TABLE tasks(id INTEGER PRIMARY KEY, place, title TEXT, owner TEXT, status TEXT, done_at);
        INSERT INTO tasks VALUES (1,1,'Buy milk','me','done',5),(2,2,'Call Ben','me','todo',NULL),(3,3,'Write report','me','todo',NULL)`;
    for (const [what, { changes, now, row }] of Object.entries({
        'the deleted last row was replaced': {
            changes: "DELETE FROM tasks WHERE id = 3; INSERT INTO tasks(place, title, owner, status) VALUES (3,'Pay rent','me','todo')",
            now: 'its "title" is "Pay rent".', row: "3|3|Pay rent|me|by me|"
        },
        'the replaced row also holds something else in the cell': {
            changes: "DELETE FROM tasks WHERE id = 3; INSERT INTO tasks(place, title, owner) VALUES (3,'Pay rent','me')",
            now: 'its "title" is "Pay rent", and this cell holds NULL.', row: '3|3|Pay rent|me|by me|'
        },
        'the table was filled again without its first row': {
            changes: `CREATE TEMP TABLE rows AS SELECT place - 1, title, owner, status, done_at FROM tasks WHERE id > 1; DELETE FROM tasks;
                INSERT INTO tasks(place, title, owner, status, done_at) SELECT * FROM rows; INSERT INTO tasks VALUES (3,3,'Pay rent','you','todo',NULL)`,
            now: 'its "title" is "Pay rent".', row: '3|3|Pay rent|you|by me|'
        },
        'no text tells whether it is still the same': {
            changes: 'UPDATE tasks SET title = NULL, place = 9 WHERE id = 3', now: 'its "place" is 9.', row: '3|9||me|by me|'
        }
    })) {
        test(`a row that may be another one by now is only changed if the user agrees: ${what}`, async () => {
            const program = start();
            await program.run(TASKS);
            await service.openDatabase(databasePath);
            const { rowIdentities: { 2: shown }, values: { 2: shownRow } } = await service.getTableData('tasks');
            const edit = (identity: RowIdentity, expected: unknown) => service.updateCellData('tasks', identity, 'status', 'by me', expected, shownRow);
            await program.run(changes);
            const before = await program.run('SELECT * FROM tasks');
            let refusal: OutdatedCellError | undefined;
            await assert.rejects(edit(shown!, 'todo'), (error: OutdatedCellError) => {
                refusal = error;
                return error.message === `This may be a different row by now: ${now} Nothing was saved.`;
            });
            assert.strictEqual(await program.run('SELECT * FROM tasks'), before);

            // Other changes in the meantime are no reason to ask again.
            await program.run("INSERT INTO tasks(title) VALUES ('another')");
            const { identity } = await edit(refusal!.identity!, refusal!.value);
            assert.strictEqual(await program.run('SELECT * FROM tasks WHERE id = 3'), row);
            assert.strictEqual(identity.revision, service.revision);
        });
    }

    /** Edits a cell like the page, which sends the identity from each question back with the answer. Returns the questions. */
    async function editAndAnswer(table: string, column: string, value: string, changeBefore: (attempt: number) => Promise<unknown>): Promise<string[]> {
        const { columns, rowIdentities, values } = await service.getTableData(table);
        const row = values.length - 1;
        let answer: { identity: RowIdentity, value: unknown, row?: unknown[] } = { identity: rowIdentities[row]!, value: values[row][columns.indexOf(column)], row: values[row] };
        const questions: string[] = [];
        for (;;) {
            await changeBefore(questions.length + 1);
            try {
                await service.updateCellData(table, answer.identity, column, value, answer.value, answer.row);
                return questions;
            } catch (error) {
                if (!(error instanceof OutdatedCellError) || questions.length > 5) {
                    throw error;
                }
                questions.push(error.message.replace(/^This may be a different row by now: its (.*)\. Nothing was saved\.$/, '$1'));
                answer = { identity: error.identity ?? answer.identity, value: error.value };
            }
        }
    }

    const replaceLastTask = (title: string, owner: string) =>
        `DELETE FROM tasks WHERE id = 3; INSERT INTO tasks(place, title, owner, status) VALUES (3,'${title}','${owner}','todo')`;

    test('the answer to that question counts for the row that it named, not for the next one with this number', async () => {
        const program = start();
        await program.run(TASKS);
        await service.openDatabase(databasePath);
        const rows = [['Pay rent', 'me'], ['Water plants', 'me'], ['Feed the cat', 'you']];
        const questions = await editAndAnswer('tasks', 'status', 'by me', attempt =>
            program.run(attempt > rows.length ? 'SELECT 1' : replaceLastTask(rows[attempt - 1][0], rows[attempt - 1][1])));
        assert.deepStrictEqual(questions, ['"title" is "Pay rent"', '"title" is "Water plants"', '"owner" is "you"']);
        assert.strictEqual(await program.run('SELECT * FROM tasks WHERE id = 3'), '3|3|Feed the cat|you|by me|');
    });

    test('the row that the question has named is still the same one, whatever else changes in it', async () => {
        const program = start();
        await program.run(TASKS);
        await service.openDatabase(databasePath);
        const questions = await editAndAnswer('tasks', 'done_at', 'today', attempt =>
            program.run(attempt === 1 ? replaceLastTask('Pay the rent', 'me') : "UPDATE tasks SET owner = 'you', place = 7 WHERE id = 3"));
        assert.deepStrictEqual(questions, ['"title" is "Pay the rent"']);
        assert.strictEqual(await program.run('SELECT * FROM tasks WHERE id = 3'), '3|7|Pay the rent|you|todo|today');
    });

    for (const [what, type, value, questions] of [
        ['a number', 'INTEGER', (attempt: number) => String(attempt), 1],
        ['a number that the page gets as a text', 'INTEGER', (attempt: number) => `170000000000000000${attempt}`, 1],
        ['a text', 'TEXT', (attempt: number) => `'12:00:0${attempt}'`, 2]
    ] as const) {
        test(`a program that changes ${what} in the row all the time can not prevent an edit`, async () => {
            const program = start();
            await program.run(`CREATE TABLE sensors(id INTEGER PRIMARY KEY, seen ${type}, enabled); INSERT INTO sensors VALUES (1, 0, 'yes'), (2, 0, 'yes')`);
            await service.openDatabase(databasePath);
            const asked = await editAndAnswer('sensors', 'enabled', 'no', attempt => program.run(`UPDATE sensors SET seen = ${value(attempt)}`));
            assert.strictEqual(asked.length, questions);
            assert.strictEqual(await program.run('SELECT enabled FROM sensors'), 'yes no');
        });
    }

    test('a row is still the same one if it has kept a text that no other row has', async () => {
        const program = start();
        await program.run(`${TASKS}; INSERT INTO tasks SELECT id + 3, place, owner || id, owner, status, done_at FROM tasks`);
        // Only the other program knows how to compare these texts.
        await program.run(`.dbconfig defensive off
            PRAGMA writable_schema = ON; UPDATE sqlite_master SET sql = replace(sql, 'title TEXT', 'title TEXT COLLATE LOCALIZED')`);
        await service.openDatabase(databasePath);
        const { rowIdentities, values } = await service.getTableData('tasks');
        await program.run("UPDATE tasks SET place = 7, owner = 'you', status = 'doing' WHERE id = 3");
        await service.updateCellData('tasks', rowIdentities[2]!, 'done_at', 'today', null, values[2]);
        assert.strictEqual(await program.run('SELECT * FROM tasks WHERE id = 3'), '3|7|Write report|you|doing|today');
    });

    test('a short text is enough if the rows have many different ones', async () => {
        const program = start();
        await program.run(`CREATE TABLE users(id INTEGER PRIMARY KEY, name TEXT, seen, city TEXT);
            INSERT INTO users(name, seen, city) VALUES ('Ann',0,'Rome'),('Ben',0,'Rome'),('Cat',0,'Rome'),('Dan',0,'Rome'),('Eve',0,'Rome'),('Flo',0,'Rome'),('Gus',0,'Rome'),('Hal',0,'Rome'),('Ida',0,'Rome'),('Jim',0,'Rome')`);
        await service.openDatabase(databasePath);
        const { rowIdentities, values } = await service.getTableData('users');
        await program.run('UPDATE users SET seen = seen + 1');
        await service.updateCellData('users', rowIdentities[9]!, 'city', 'Oslo', 'Rome', values[9]);
        assert.strictEqual(await program.run('SELECT * FROM users WHERE id = 10'), '10|Jim|1|Oslo');
    });

    for (const [what, { code = 'NULL', id = '1', note = 'NULL', status = 'todo', titles: [title, newTitle] = ['Report', 'Report'] }] of Object.entries<{ code?: string; id?: string; note?: string; status?: string; titles?: string[] }>({
        'the text of the edited cell itself': { status: 'waiting for an answer' },
        'the date of today': { note: "'2026-12-24'" },
        'a short text that no other row has at the moment': { note: "'Ben'" },
        'a text that is made from the number of the row': { code: "'Task number ' || id" },
        'a text with a number that ends like that of the row': { code: "'ORDER-' || (id + 1000)" },
        'the number itself, even if it is so large that the page gets it as a text': { id: '9007199254740993' },
        'a long text that no other row has, but not its title': { note: "'in progress'", titles: ['Write report', 'Pay rent'] }
    })) {
        test(`it is no sign of the same row if it has kept ${what}`, async () => {
            const program = start();
            const last = (hours: number, name: string) => `INSERT INTO tasks(hours, title, status, note) VALUES (${hours},'${name}','${status}',${note})`;
            await program.run(`CREATE TABLE tasks(id INTEGER PRIMARY KEY, hours, title TEXT, status TEXT, note TEXT, code TEXT AS (${code}));
                INSERT INTO tasks(id, hours, title, status) VALUES (${id},1,'Report','done'); INSERT INTO tasks(hours, title, status) VALUES (2,'Report','done'); ${last(3, title)}`);
            await service.openDatabase(databasePath);
            const { rowIdentities: { 2: shown }, values: { 2: shownRow } } = await service.getTableData('tasks');
            await program.run(`DELETE FROM tasks WHERE hours = 3; ${last(7, newTitle)}`);
            await assert.rejects(service.updateCellData('tasks', shown!, 'status', 'by me', status, shownRow), (error: Error) =>
                error.message === `This may be a different row by now: its ${title === newTitle ? '"hours" is 7' : `"title" is "${newTitle}"`}. Nothing was saved.`);
            assert.strictEqual(await program.run('SELECT status FROM tasks WHERE hours = 7'), status);
        });
    }

    test('text that the user has saved in a row that may be another one says nothing about it', async () => {
        const program = start();
        await program.run(TASKS);
        await service.openDatabase(databasePath);
        const { rowIdentities: { 2: shown }, values: { 2: shownRow } } = await service.getTableData('tasks');
        const edit = () => service.updateCellData('tasks', { ...shown!, saved: ['title'] }, 'done_at', 'today', null, shownRow);
        await program.run(replaceLastTask('typed by the user', 'you'));
        await assert.rejects(edit(), (error: OutdatedCellError) => {
            assert.strictEqual(error.message, 'This may be a different row by now: its "owner" is "you". Nothing was saved.');
            assert.deepStrictEqual(error.identity?.texts, [['id', null], ['place', null], ['owner', 'you'], ['status', 'todo']]);
            return true;
        });
        await program.run(replaceLastTask('typed by the user', 'me'));
        await edit();
        assert.strictEqual(await program.run('SELECT * FROM tasks WHERE id = 3'), '3|3|typed by the user|me|todo|today');
    });

    test('the user is asked again if a row has a title that had none when the question came', async () => {
        const program = start();
        await program.run(TASKS);
        await service.openDatabase(databasePath);
        const questions = await editAndAnswer('tasks', 'done_at', 'today', attempt =>
            program.run([replaceLastTask('Pay rent', 'me').replace("'Pay rent'", 'NULL'), replaceLastTask('Pay rent', 'me')][attempt - 1] ?? 'SELECT 1'));
        assert.deepStrictEqual(questions, ['"title" is NULL', '"title" is "Pay rent"']);
        assert.strictEqual(await program.run('SELECT * FROM tasks WHERE id = 3'), '3|3|Pay rent|me|todo|today');
    });

    test('a saved edit is recognized even if another program changes the row before the file is read again', async function () {
        if (process.platform === 'win32' || !canReplacePages(sqlite3)) {
            this.skip(); // The other program is started by a shell.
        }
        const program = start();
        await program.run(`${TASKS}; CREATE TABLE edits(id INTEGER PRIMARY KEY); CREATE TRIGGER edited AFTER UPDATE OF status ON tasks BEGIN INSERT INTO edits VALUES (NULL); END`);
        await service.openDatabase(databasePath);
        const { rowIdentities: { 2: shown }, values: { 2: shownRow } } = await service.getTableData('tasks');
        const change = path.join(folder, 'change.sql');
        fs.writeFileSync(change, 'UPDATE tasks SET place = 9 WHERE id = 3;');
        databaseLock.replacePages = (...pages) => {
            databaseLock.replacePages = replacePages;
            return [...replacePages(...pages), 'COMMIT;', `.shell '${sqlite3}' '${databasePath}' < '${change}'`, '.quit'];
        };
        await service.updateCellData('tasks', shown!, 'status', 'by me', 'todo', shownRow);
        assert.strictEqual(await program.run('SELECT * FROM tasks WHERE id = 3; SELECT count(*) FROM edits'), '3|9|Write report|me|by me| 1');
    });

    test('what a trigger changes in the row after an edit is no reason to ask before the next one', async () => {
        const program = start();
        await program.run(`CREATE TABLE counters(id INTEGER PRIMARY KEY, low, high, edits DEFAULT 0); INSERT INTO counters(low, high) VALUES (1, 5);
            CREATE TRIGGER count AFTER UPDATE OF low, high ON counters BEGIN UPDATE counters SET edits = edits + 1 WHERE id = NEW.id; END; CREATE TABLE visits(id)`);
        await service.openDatabase(databasePath);
        const { rowIdentities: [shown], values: [shownRow] } = await service.getTableData('counters');
        await program.run('INSERT INTO visits VALUES (1)');
        const { identity, row } = await service.updateCellData('counters', shown!, 'low', '2', 1, shownRow);
        assert.deepStrictEqual(row, [1, 2, 5, 1]);
        // The page sends an edit again if the row got another identity while it had to wait.
        assert.notStrictEqual(identity.revision, shown!.revision);
        await program.run('INSERT INTO visits VALUES (2)');
        await service.updateCellData('counters', identity, 'high', '6', 5, row);
        assert.strictEqual(await program.run('SELECT * FROM counters'), '1|2|6|2');
    });

    test('a column that another program adds or removes is no reason to ask either', async () => {
        const program = start();
        await program.run('CREATE TABLE sizes(id INTEGER PRIMARY KEY, width, height); INSERT INTO sizes VALUES (1, 10, 20)');
        await service.openDatabase(databasePath);
        const { rowIdentities: [shown], values: [shownRow] } = await service.getTableData('sizes');
        await program.run('ALTER TABLE sizes ADD COLUMN depth DEFAULT 5');
        await service.updateCellData('sizes', shown!, 'width', '11', 10, shownRow);
        await program.run('ALTER TABLE sizes DROP COLUMN depth; ALTER TABLE sizes DROP COLUMN height');
        await service.updateCellData('sizes', shown!, 'width', '12', 11, [1, 11, 20]);
        assert.strictEqual(await program.run('SELECT * FROM sizes'), '1|12');
    });

    test('a key that SQLite has not given to the row belongs to it, whatever else changes', async () => {
        const program = start();
        await program.run("CREATE TABLE prices(symbol TEXT PRIMARY KEY, price, note) WITHOUT ROWID; INSERT INTO prices VALUES ('A',1,'x'),('B',2,'x')");
        await service.openDatabase(databasePath);
        const { rowIdentities: [shown], values: [shownRow] } = await service.getTableData('prices');
        assert.strictEqual(shown!.revision, undefined);
        await program.run('UPDATE prices SET price = price + 10');
        await service.updateCellData('prices', shown!, 'note', 'edited', 'x', shownRow);
        assert.strictEqual(await program.run('SELECT * FROM prices'), 'A|11|edited B|12|x');
    });

    test('a row with a key is recognized by it, even if the table also allows rows without one', async () => {
        const program = start();
        await program.run("CREATE TABLE people(code TEXT PRIMARY KEY, name, age); INSERT INTO people VALUES ('AB','one',1),(NULL,'two',2)");
        await service.openDatabase(databasePath);
        const { rowIdentities: [withKey, withoutKey], values: [first, second] } = await service.getTableData('people');
        assert.strictEqual(withKey!.kind, 'rowid');
        await program.run('UPDATE people SET age = age + 10');
        await service.updateCellData('people', withKey!, 'name', 'edited', 'one', first);
        await assert.rejects(service.updateCellData('people', withoutKey!, 'name', 'edited', 'two', second), /This may be a different row by now: its "age" is 12\./);
        await program.run("UPDATE people SET name = 'theirs'");
        await assert.rejects(service.updateCellData('people', withKey!, 'name', 'edited again', 'edited', first), (error: unknown) =>
            error instanceof OutdatedCellError && error.value === 'theirs');
        assert.strictEqual(await program.run('SELECT * FROM people'), 'AB|theirs|11 |theirs|12');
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
            originalFs.fsyncSync = file => {
                originalFs.fsyncSync = fsyncSync;
                fsyncSync(file);
                fs.renameSync(newPath, databasePath);
            };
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
            fs.writeFileSync(refusing, `#!/bin/sh\necho "Runtime error near line 7: ${message}" >&2\nexit 1\n`, { mode: 0o755 });
            const program = start();
            await program.run(PEOPLE);
            await service.openDatabase(databasePath);
            await program.run('INSERT INTO visits VALUES (1)');
            const files = fs.readdirSync(folder);
            walUtils.getSqlite3CliInfo = async () => ({ command: refusing, source: 'system' });
            await service.updateCellData('people', person(1), 'name', 'edited', 'one');
            walUtils.getSqlite3CliInfo = async () => assert.fail('It was tried again although it can not work');
            await service.updateCellData('people', person(1), 'name', 'edited again', 'edited');
            assert.deepStrictEqual(fs.readdirSync(folder), files);
            assert.strictEqual(await program.run('SELECT * FROM people; SELECT count(*) FROM visits; PRAGMA integrity_check'), '1|edited again 2|two 3|three 1 ok');
        });
    }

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
    for (const setting of ['.headers on', '.mode box', '.echo on', '.timer on', '.changes on', '.stats on']) {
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
                const state = await lock.save(isChanged ? [edit, 'COMMIT;', `.shell '${change}'`, 'BEGIN;'] : [edit]);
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

        test('an edit that was not saved is not taken for saved because a new row holds the same value', async () => {
            const program = start();
            await program.run(TASKS);
            await service.openDatabase(databasePath);
            const { rowIdentities: { 2: shown }, values: { 2: shownRow } } = await service.getTableData('tasks');
            beforeSaving(async () => { await program.run(replaceLastTask('Pay rent', 'by me')); });
            await assert.rejects(service.updateCellData('tasks', shown!, 'owner', 'by me', 'me', shownRow), (error: Error) =>
                error.message === 'This may be a different row by now: its "title" is "Pay rent", and this cell holds "by me". Nothing was saved.');
        });

        for (const [type, key, newKey] of [['TEXT PRIMARY KEY NOT NULL', 'a', 'b'], ['TEXT PRIMARY KEY', 'a', 'b'], ['INTEGER PRIMARY KEY', 1, 2]] as const) {
            for (const [what, { changes, refusal }] of Object.entries({
                'has added a row with it': { changes: `INSERT INTO settings VALUES ('${newKey}','same')`, refusal: /UNIQUE constraint failed/ },
                'has replaced the row by one with it': { changes: `DELETE FROM settings; INSERT INTO settings VALUES ('${newKey}','other')`, refusal: /this row was changed or deleted meanwhile|This may be a different row by now/ }
            })) {
                test(`a new key is not taken for saved because another program ${what} (${type})`, async () => {
                    const program = start();
                    await program.run(`CREATE TABLE settings(key ${type}, value); INSERT INTO settings VALUES ('${key}','same')`);
                    await service.openDatabase(databasePath);
                    const { rowIdentities: [shown], values: [shownRow] } = await service.getTableData('settings');
                    let current = '';
                    beforeSaving(async () => { current = await program.run(`${changes}; SELECT * FROM settings`); });
                    await assert.rejects(service.updateCellData('settings', shown!, 'key', String(newKey), key, shownRow), refusal);
                    assert.strictEqual(await program.run('SELECT * FROM settings'), current);
                });
            }
        }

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
                Object.assign(originalFs, {
                    fsyncSync: (file: number) => {
                        Object.assign(originalFs, { fsyncSync });
                        fsyncSync(file);
                        spawnSync(sqlite3, [databasePath, 'INSERT INTO pages SELECT * FROM pages']);
                    }
                });
                await service.deleteRows('people', [person(4)]);
                assert.strictEqual(await start().run('SELECT count(*) FROM people; SELECT count(*) FROM pages; PRAGMA integrity_check'), '3 80 ok');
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
