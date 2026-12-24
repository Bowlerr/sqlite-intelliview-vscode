import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { DatabaseEditorProvider } from '../databaseEditorProvider';

const extensionFolder = path.join(__dirname, '..', '..');
const ownFiles = 'https://own-files.test';

/** The page that the extension shows for a database. */
function pageOf(folder: string): string {
    const context = { extensionUri: vscode.Uri.file(folder) } as vscode.ExtensionContext;
    const webview = { cspSource: ownFiles, asWebviewUri: (uri: vscode.Uri) => ownFiles + uri.fsPath };
    return (new DatabaseEditorProvider(context) as any).getHtmlForWebview(webview, { fsPath: '/library.sqlite' });
}

function workerCodeIn(page: string): string {
    const data = /<script type="application\/json" id="monaco-worker-code">([^<]*)<\/script>/.exec(page);
    assert.ok(data, 'the page carries the code of the worker as data');
    return JSON.parse(data[1]);
}

suite('Page of the SQL editor', () => {
    test('may load the icon font of the extension, and nothing from anywhere else', () => {
        const policy = /<meta http-equiv="Content-Security-Policy" content="([^"]*)">/.exec(pageOf(extensionFolder));
        assert.ok(policy);
        const allowed = policy[1].replace(/'nonce-\w+'/, "'nonce'").split(';').map(rule => rule.trim()).filter(Boolean);
        // Every rule is listed, so that no change to the policy goes unnoticed.
        assert.deepStrictEqual(allowed.sort(), [
            "child-src blob:",
            "default-src 'none'",
            `font-src ${ownFiles}`,
            `img-src ${ownFiles} data: blob:`,
            `script-src 'nonce' ${ownFiles} 'unsafe-eval'`,
            `style-src ${ownFiles} 'unsafe-inline'`,
            `worker-src blob: ${ownFiles}`,
        ]);
    });

    test('carries the complete code of the web worker, which the worker cannot load by itself', () => {
        const file = path.join(extensionFolder, 'media', 'monaco-editor', 'vs', 'base', 'worker', 'workerMain.js');
        assert.strictEqual(workerCodeIn(pageOf(extensionFolder)), fs.readFileSync(file, 'utf8'));
    });

    test('keeps any code inside its data block, and opens without the file', () => {
        const folder = fs.mkdtempSync(path.join(__dirname, 'sql-editor-page-'));
        try {
            assert.strictEqual(workerCodeIn(pageOf(folder)), null);

            const code = 'const html = "</script><script>alert(1)</script><!--";\r\n// \u2028 \ud83d\ude00 \\u003c';
            const file = path.join(folder, 'media', 'monaco-editor', 'vs', 'base', 'worker', 'workerMain.js');
            fs.mkdirSync(path.dirname(file), { recursive: true });
            fs.writeFileSync(file, code);
            assert.strictEqual(workerCodeIn(pageOf(folder)), code);
        } finally {
            fs.rmSync(folder, { recursive: true, force: true });
        }
    });
});
