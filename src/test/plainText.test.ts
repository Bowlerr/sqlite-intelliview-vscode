import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import initSqlJs = require('sql.js');
import * as vscode from 'vscode';
import { DatabaseExplorerProvider } from '../databaseExplorerProvider';
import { plainText } from '../plainText';

/** What a reader sees: the helper only adds invisible characters. */
const visible = (text: string) => text.replace(/\u200B/g, '');

suite('Messages and lists of VS Code', () => {
    const name = '[books](other) $(books)';

    test('show text as it is', () => {
        assert.strictEqual(visible(plainText(name)), name);
        assert.doesNotMatch(plainText(name), /[\]$]\(/);
        const ordinary = 'no such table: main.books (1) [2] $3';
        assert.strictEqual(plainText(ordinary), ordinary);
    });

    test('no message with a value in it leaves this out', () => {
        const folder = path.join(__dirname, '..', '..', 'src');
        const calls = fs.readdirSync(folder).filter(file => file.endsWith('.ts')).flatMap(file =>
            fs.readFileSync(path.join(folder, file), 'utf8').match(/\.show(Error|Information|Warning)Message\([^;]*;/g) ?? []);
        assert.ok(calls.length > 0);
        assert.deepStrictEqual(calls.filter(call => call.includes('${') && !call.includes('Message(plainText(')), []);
    });

    test('an error in the Database Explorer shows a name as it is', async () => {
        const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlite-intelliview-plain-text-'));
        const provider = new DatabaseExplorerProvider();
        const showErrorMessage = vscode.window.showErrorMessage;
        const shown: string[] = [];
        try {
            const SQL = await initSqlJs();
            const db = new SQL.Database();
            db.exec(`CREATE TABLE "${name}"(x); CREATE VIEW orders AS SELECT * FROM "${name}"; DROP TABLE "${name}";`);
            fs.writeFileSync(path.join(folder, 'test.sqlite'), Buffer.from(db.export()));
            db.close();
            await provider.setDatabase(path.join(folder, 'test.sqlite'));
            const [database] = await provider.getChildren();
            const [orders] = await provider.getChildren(database);

            (vscode.window as any).showErrorMessage = (message: string) => { shown.push(message); };
            assert.deepStrictEqual(await provider.getChildren(orders), []);
        } finally {
            (vscode.window as any).showErrorMessage = showErrorMessage;
            provider.closeDatabase();
            fs.rmSync(folder, { recursive: true, force: true });
        }
        assert.strictEqual(shown.length, 1);
        assert.ok(visible(shown[0]).endsWith(`no such table: main.${name}`), shown[0]);
        assert.doesNotMatch(shown[0], /[\]$]\(/);
    });
});
