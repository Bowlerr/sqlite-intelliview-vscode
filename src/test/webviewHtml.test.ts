import * as assert from 'assert';
import * as vscode from 'vscode';
import { DatabaseEditorProvider } from '../databaseEditorProvider';

suite('Page of a database', () => {
    test('shows the path of the file as it is', () => {
        const context = { extensionUri: vscode.Uri.file('/extension') } as vscode.ExtensionContext;
        const provider = new DatabaseEditorProvider(context) as any;
        const webview = { cspSource: '', asWebviewUri: (uri: vscode.Uri) => uri.fsPath };
        const fsPath = '/R&amp;D/"it\'s" <b>bold</b>.sqlite';

        const html: string = provider.getHtmlForWebview(webview, { fsPath });
        const shown = html.split('<div class="database-path">')[1].split('</div>')[0];
        assert.doesNotMatch(shown, /[<>"']|&(?!#\d+;)/);
        assert.strictEqual(shown.replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code))), fsPath);
    });
});
