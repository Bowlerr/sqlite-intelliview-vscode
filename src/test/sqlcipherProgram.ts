import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import { spawnSync } from 'child_process';

/** Whether sqlite3 or sqlcipher can replace single pages of a database. SQLCipher 3 can't, nor can a program that was built without sqlite_dbpage. */
export function canReplacePages(program: string): boolean {
    return spawnSync(program, [':memory:', 'SELECT iif(1, count(*), 0) FROM sqlite_dbpage']).status === 0;
}

/** Before version 3.47, SQLite can only change pages, not add or remove any. */
export function canAddPages(program: string): boolean {
    const [major, minor] = String(spawnSync(program, ['-version']).stdout).split('.').map(Number);
    return canReplacePages(program) && major * 1000 + minor >= 3047;
}

export async function waitUntil(condition: () => boolean, description: string): Promise<void> {
    for (const end = Date.now() + 50000; !condition();) {
        assert.ok(Date.now() < end, `Waited in vain until ${description}`);
        await new Promise(resolve => setTimeout(resolve, 5));
    }
}

/**
 * A program named sqlcipher that a test can stop at a certain point, or let go wrong. It leaves its work to
 * the real program, or to a stand-in. The runs of a test are numbered from 1.
 */
export class SqlCipherProgram {
    private readonly originalPath = process.env.PATH;
    private state = '';

    /** @param folder An empty folder for this program alone */
    constructor(private readonly folder: string, private readonly command: string) {
        this.reset();
        process.env.PATH = `${folder}${path.delimiter}${this.originalPath}`;
    }

    /** Forgets everything about the previous test. A program that this has left running goes on in its old folder. */
    reset(): void {
        this.state = fs.mkdtempSync(path.join(this.folder, 'state-'));
        fs.writeFileSync(path.join(this.folder, 'sqlcipher'), `#!/bin/sh
[ "$1" = -version ] && exit 0
cd '${this.state}' || exit 1
run=1
until mkdir "run$run" 2>/dev/null; do run=$((run + 1)); done
pause() {
    [ -e "$1$run" ] || return 0
    touch "reached-$1$run"
    while [ -e "$1$run" ]; do sleep 0.01; done
}
pause before
if [ -e fail ]; then
    echo 'Error: disk I/O error' >&2
    exit 1
fi
if [ -e lose ]; then
    case "$3" in */decrypted*) set -- "$1" "$2" "$PWD/missing.db" ;; esac
fi
[ -e "after$run" ] || exec ${this.command} "$@"
${this.command} "$@"
code=$?
pause after
exit $code
`, { mode: 0o755 });
    }

    dispose(): void {
        process.env.PATH = this.originalPath;
    }

    get runs(): number {
        return fs.readdirSync(this.state).filter(name => /^run\d+$/.test(name)).length;
    }

    /** Stops a run before the program does its work, or when it has done it. */
    pause(point: 'before' | 'after', run: number) {
        const file = path.join(this.state, `${point}${run}`);
        fs.writeFileSync(file, '');
        return {
            reached: () => waitUntil(() => fs.existsSync(path.join(this.state, `reached-${point}${run}`)), `run ${run} of sqlcipher began`),
            end: () => fs.rmSync(file)
        };
    }

    /**
     * What goes wrong from now on:
     * - `fail`: the program reports an error.
     * - `lose`: the decrypted file that it should read has disappeared. It copies nothing then and reports success.
     */
    setFault(fault: 'fail' | 'lose' | undefined): void {
        for (const name of ['fail', 'lose']) {
            fs.rmSync(path.join(this.state, name), { force: true });
        }
        if (fault) {
            fs.writeFileSync(path.join(this.state, fault), '');
        }
    }
}
