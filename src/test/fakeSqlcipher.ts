import * as fs from 'fs';
import * as path from 'path';
import { randomBytes } from 'crypto';
import initSqlJs = require('sql.js');

// Runs in place of the sqlcipher program on machines that don't have it. It understands the statements that
// this extension sends, and no others. What it calls an encrypted database is one line of text with the salt,
// the key and the journal mode, followed by the plain database.

interface EncryptedFile {
    path: string;
    key: string;
    salt: string;
    journalMode: string;
    database?: initSqlJs.Database;
}

async function run(databasePath: string, options: string[], statements: string[]): Promise<void> {
    const SQL = await initSqlJs({
        locateFile: file => path.join(__dirname, '..', '..', 'node_modules', 'sql.js', 'dist', file)
    });
    const main: EncryptedFile = { path: databasePath, key: '', salt: '', journalMode: 'delete' };
    let attached: EncryptedFile = { ...main };

    for (const statement of statements) {
        let match: RegExpExecArray | null;
        if ((match = /^PRAGMA key = '(.*)';$/.exec(statement))) {
            main.key = match[1].replace(/''/g, `'`);
        } else if ((match = /^ATTACH DATABASE '(.*)' AS \w+ KEY '(.*)';$/.exec(statement))) {
            const [, attachedPath, key] = match.map(text => text.replace(/''/g, `'`));
            attached = { path: attachedPath, key, salt: randomBytes(16).toString('hex'), journalMode: 'delete' };
        } else if (/^SELECT sqlcipher_export\(/.test(statement)) {
            attached.database = new SQL.Database(open(SQL, main).export());
            attached.database.exec('PRAGMA user_version = 0; PRAGMA application_id = 0');
        } else if ((match = /^PRAGMA encrypted\.(\w+) = (.*);$/.exec(statement))) {
            const [, name, value] = match;
            if (name === 'cipher_salt') {
                attached.salt = /[0-9a-f]{32}/.exec(value)![0];
            } else if (name === 'journal_mode') {
                attached.journalMode = value.toLowerCase();
            } else if (name !== 'schema_version' || options.includes('.dbconfig defensive off')) {
                // The real program ignores a new schema_version without a word, too.
                attached.database!.exec(`PRAGMA ${name} = ${value}`);
            }
        } else if (/^DETACH DATABASE /.test(statement)) {
            save(attached);
        } else if (statement === 'PRAGMA journal_mode;') {
            console.log(main.journalMode);
        } else if (statement === 'PRAGMA cipher_salt;') {
            console.log(main.salt);
        } else if (statement && !statement.startsWith('.')) {
            for (const { values } of open(SQL, main).exec(statement)) {
                values.forEach(row => console.log(row.join('|')));
            }
        }
    }
}

/** Like SQLite, this opens a file when it is needed for the first time, and takes a missing one for an empty database. */
function open(SQL: initSqlJs.SqlJsStatic, file: EncryptedFile): initSqlJs.Database {
    if (!file.database) {
        let content = fs.existsSync(file.path) ? fs.readFileSync(file.path) : Buffer.alloc(0);
        if (file.key) {
            const firstLine = /^([0-9a-f]{32}):([0-9a-f]*):(\w+)\n/.exec(content.toString('latin1'));
            if (firstLine?.[2] !== Buffer.from(file.key).toString('hex')) {
                throw new Error('file is not a database (26)');
            }
            file.salt = firstLine[1];
            file.journalMode = firstLine[3];
            content = content.subarray(firstLine[0].length);
        }
        file.database = new SQL.Database(content);
    }
    return file.database;
}

function save({ path: filePath, key, salt, journalMode, database }: EncryptedFile): void {
    const line = key ? `${salt}:${Buffer.from(key).toString('hex')}:${journalMode}\n` : '';
    fs.writeFileSync(filePath, Buffer.concat([Buffer.from(line), database!.export()]));
}

async function main(): Promise<void> {
    let input = '';
    for await (const text of process.stdin.setEncoding('utf8')) {
        input += text;
    }
    const options = process.argv.slice(2);
    await run(options.pop()!, options, input.split('\n'));
}

main().catch(error => {
    console.error(`Error: ${error instanceof Error ? error.message : error}`);
    process.exitCode = 1;
});
