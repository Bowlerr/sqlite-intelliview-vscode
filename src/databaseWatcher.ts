import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { getWalFilePaths } from './walUtils';

/**
 * DatabaseWatcher manages FileSystemWatchers for database files.
 * It notifies via callback when a watched file changes.
 */
export class DatabaseWatcher {
    private watchers: Map<string, vscode.FileSystemWatcher> = new Map();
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

        // Add watcher for the main database file
        this.addWatcherForFile(filePath, onChange, normalizedDebounceMs, filePath);
        
        // Also watch WAL and SHM files - create watchers even if files don't exist yet
        // SQLite creates WAL/SHM files on first write, so we need to watch for their creation
        const { walPath, shmPath } = getWalFilePaths(filePath);
        
        // Always create watchers for WAL and SHM files to catch creation events
        this.addWatcherForFile(walPath, onChange, normalizedDebounceMs, filePath);
        this.addWatcherForFile(shmPath, onChange, normalizedDebounceMs, filePath);
    }

    /**
     * Add a file system watcher for a specific file.
     * @param filePath Absolute path to the file to watch
     * @param onChange Callback to invoke on file change
     * @param debounceMs Debounce delay in milliseconds
     * @param debounceKey Shared debounce key (lets DB/WAL/SHM coalesce into one refresh)
     */
    private addWatcherForFile(filePath: string, onChange: () => void, debounceMs: number, debounceKey: string) {
        // Don't add duplicate watchers
        if (this.watchers.has(filePath)) {
            return;
        }
        
        // Use a glob pattern for the file in its directory
        const dir = path.dirname(filePath);
        const base = path.basename(filePath);
        const pattern = new vscode.RelativePattern(dir, base);
        const watcher = vscode.workspace.createFileSystemWatcher(pattern);
        
        const filterEvent = (uri: vscode.Uri) => {
            if (uri.fsPath === filePath) {
                // For main database file, check if it's an internal update
                if (filePath === debounceKey) {
                    if (isInternalUpdate(filePath)) {
                        // Suppress this event, it was triggered by our own write
                        return;
                    }
                }
                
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
        this.watchers.set(filePath, watcher);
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

        // Remove main database watcher
        const watcher = this.watchers.get(filePath);
        if (watcher) {
            watcher.dispose();
            this.watchers.delete(filePath);
        }
        
        // Also remove WAL and SHM watchers
        const { walPath, shmPath } = getWalFilePaths(filePath);
        
        const walWatcher = this.watchers.get(walPath);
        if (walWatcher) {
            walWatcher.dispose();
            this.watchers.delete(walPath);
        }
        
        const shmWatcher = this.watchers.get(shmPath);
        if (shmWatcher) {
            shmWatcher.dispose();
            this.watchers.delete(shmPath);
        }
    }

    /**
     * Dispose all watchers.
     */
    disposeAll() {
        for (const watcher of this.watchers.values()) {
            watcher.dispose();
        }
        this.watchers.clear();
        for (const timer of this.debounceTimers.values()) {
            clearTimeout(timer);
        }
        this.debounceTimers.clear();
    }
}

// Internal update suppression: each database file as the extension last wrote it
const internalUpdates = new Map<string, string>(); // Map<dbPath, size, time and header>

function readFileVersion(dbPath: string): string | undefined {
  let file: number | undefined;
  try {
    file = fs.openSync(dbPath, 'r');
    const { size, mtimeMs } = fs.fstatSync(file);
    // Some disks keep times in steps of up to two seconds. SQLite counts every change
    // in the header, and in an encrypted file each change scrambles these bytes anew.
    const header = Buffer.alloc(100);
    fs.readSync(file, header, 0, header.length, 0);
    return `${size}:${mtimeMs}:${header.toString('base64')}`;
  } catch {
    return undefined;
  } finally {
    if (file !== undefined) {
      fs.closeSync(file);
    }
  }
}

// When the extension writes to the database (e.g., after a cell edit, insert, or delete), call:
export function markInternalUpdate(dbPath: string): void {
  const version = readFileVersion(dbPath);
  if (version) {
    internalUpdates.set(dbPath, version);
  }
}

// In the file watcher or change handler:
export function isInternalUpdate(dbPath: string): boolean {
  // One write can cause several events. They all find the file as it was written,
  // until another program changes it.
  const version = readFileVersion(dbPath);
  if (version && version === internalUpdates.get(dbPath)) {
    return true;
  }
  internalUpdates.delete(dbPath);
  return false;
}

// Example integration in a watcher callback:
// fs.watch(dbPath, (eventType, filename) => {
//   if (isInternalUpdate(dbPath)) {
//     // Ignore this event, it was triggered by our own write
//     return;
//   }
//   // ...existing code for handling external changes...
// });
