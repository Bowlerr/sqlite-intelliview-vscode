import Module = require('module');

const moduleWithLoader = Module as unknown as {
    _load: (request: string, parent: unknown, isMain: boolean) => unknown;
};
const originalLoad = moduleWithLoader._load;
// One object each for all modules, so that a test can replace a function, for example to see what is shown.
const commands = { executeCommand: async () => undefined };
const window = {
    showWarningMessage: () => undefined,
    showErrorMessage: () => undefined,
    showInformationMessage: () => undefined,
    tabGroups: {}
};
const fileSystems = new Map<string, { readFile(uri: unknown): Promise<Uint8Array> }>();
let vscode: unknown;

moduleWithLoader._load = function loadWithVscodeMock(request: string, parent: unknown, isMain: boolean): unknown {
    if (request === 'vscode') {
        return vscode ??= {
            RelativePattern: class { constructor(readonly baseUri: unknown, readonly pattern: string) { } },
            workspace: {
                getConfiguration: () => ({
                    get: (_name: string, defaultValue: unknown) => defaultValue
                }),
                createFileSystemWatcher: () => ({
                    onDidChange: () => undefined,
                    onDidCreate: () => undefined,
                    onDidDelete: () => undefined,
                    dispose: () => undefined
                }),
                registerFileSystemProvider: (scheme: string, provider: { readFile(uri: unknown): Promise<Uint8Array> }) => {
                    fileSystems.set(scheme, provider);
                    return { dispose: () => fileSystems.delete(scheme) };
                },
                fs: { readFile: async (uri: { scheme: string }) => fileSystems.get(uri.scheme)!.readFile(uri) }
            },
            window,
            commands,
            EventEmitter: class { fire() { } },
            ThemeIcon: class { },
            TabInputCustom: class { },
            TreeItem: class { },
            TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
            env: {
                appName: 'SQLite IntelliView Test'
            },
            Uri: {
                file: (fsPath: string) => ({ fsPath }),
                joinPath: (base: { fsPath: string }, ...parts: string[]) => ({ fsPath: [base.fsPath, ...parts].join('/') })
            }
        };
    }
    return originalLoad.call(this, request, parent, isMain);
};
