import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { followLink, getWalFilePaths } from './walUtils';

/** Returns where a file really is if a folder in its path is a symbolic link. The file does not have to exist. */
function followFolderLinks(filePath: string): string {
    try {
        return path.join(fs.realpathSync(path.dirname(filePath)), path.basename(filePath));
    } catch {
        return filePath;
    }
}

/**
 * DatabaseWatcher manages FileSystemWatchers for database files.
 * It notifies via callback when a watched file changes.
 */
export class DatabaseWatcher {
    /** The watchers of each database, by the path that it was opened with */
    private watchers: Map<string, vscode.FileSystemWatcher[]> = new Map();
    private debounceTimers: Map<string, NodeJS.Timeout> = new Map();

    /**
     * Add a watcher for a database file.
     * Also watches associated WAL and SHM files if they exist.
     * @param filePath Absolute path to the database file
     * @param onChange Callback to invoke on file change
     */
    addWatcher(filePath: string, onChange: () => void, debounceMs: number = 500) {
        if (this.watchers.has(filePath)) {
            return;
        }

        const normalizedDebounceMs = Math.max(50, Math.floor(debounceMs));

        // Also watch WAL and SHM files - create watchers even if files don't exist yet
        // SQLite creates WAL/SHM files on first write, so we need to watch for their creation
        const { walPath, shmPath } = getWalFilePaths(filePath);

        // If the path is a symbolic link, programs change the file that it leads to. Inside a workspace, VS Code does not follow links to
        // folders either, and reports a change only for the place where the file really is.
        const files = new Set([filePath, followLink(filePath), walPath, shmPath].flatMap(file => [file, followFolderLinks(file)]));
        this.watchers.set(filePath, Array.from(files, file => this.watchFile(file, onChange, normalizedDebounceMs, filePath)));
    }

    /**
     * Add a file system watcher for a specific file.
     * @param filePath Absolute path to the file to watch
     * @param onChange Callback to invoke on file change
     * @param debounceMs Debounce delay in milliseconds
     * @param debounceKey Shared debounce key (lets DB/WAL/SHM coalesce into one refresh)
     */
    private watchFile(filePath: string, onChange: () => void, debounceMs: number, debounceKey: string): vscode.FileSystemWatcher {
        // Use a glob pattern for the file in its directory
        const dir = path.dirname(filePath);
        const base = path.basename(filePath);
        // Brackets and braces have a meaning of their own there. ? stands for any character, and filterEvent compares the whole path.
        const pattern = new vscode.RelativePattern(dir, base.replace(/[[\]{}]/g, '?'));
        const watcher = vscode.workspace.createFileSystemWatcher(pattern);
        
        const filterEvent = (uri: vscode.Uri) => {
            if (uri.fsPath === filePath) {
                if (this.debounceTimers.has(debounceKey)) {
                    clearTimeout(this.debounceTimers.get(debounceKey));
                }
                this.debounceTimers.set(debounceKey, setTimeout(() => {
                    onChange();
                    this.debounceTimers.delete(debounceKey);
                }, debounceMs));
            }
        };
        
        watcher.onDidChange(filterEvent);
        watcher.onDidCreate(filterEvent);
        watcher.onDidDelete(filterEvent);
        return watcher;
    }

    /**
     * Remove and dispose the watcher for a database file.
     * Also removes associated WAL and SHM watchers.
     * @param filePath Absolute path to the database file
     */
    removeWatcher(filePath: string) {
        const pendingTimer = this.debounceTimers.get(filePath);
        if (pendingTimer) {
            clearTimeout(pendingTimer);
            this.debounceTimers.delete(filePath);
        }

        this.watchers.get(filePath)?.forEach(watcher => watcher.dispose());
        this.watchers.delete(filePath);
    }

    /**
     * Dispose all watchers.
     */
    disposeAll() {
        for (const watchers of this.watchers.values()) {
            watchers.forEach(watcher => watcher.dispose());
        }
        this.watchers.clear();
        for (const timer of this.debounceTimers.values()) {
            clearTimeout(timer);
        }
        this.debounceTimers.clear();
    }
}
