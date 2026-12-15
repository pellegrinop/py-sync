import * as vscode from 'vscode';
import { normalizeRemoteRoot } from './transfer';
import type { ConnectionConfig } from './transfer';

const filename = 'ftp-sync.json';

function configUri(folder: vscode.WorkspaceFolder): vscode.Uri {
    return vscode.Uri.joinPath(folder.uri, '.vscode', filename);
}

async function readProject(folder: vscode.WorkspaceFolder): Promise<Record<string, unknown>> {
    let bytes: Uint8Array;
    try {
        bytes = await vscode.workspace.fs.readFile(configUri(folder));
    } catch (error) {
        if (error instanceof vscode.FileSystemError && error.code === 'FileNotFound') {
            return {};
        }
        throw error;
    }
    let parsed: unknown;
    try {
        parsed = JSON.parse(Buffer.from(bytes).toString('utf8'));
    } catch {
        throw new Error('.vscode/ftp-sync.json is not valid JSON.');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('.vscode/ftp-sync.json must contain a JSON object.');
    }
    return parsed as Record<string, unknown>;
}

function setting(folder: vscode.WorkspaceFolder, project: Record<string, unknown>, name: string): unknown {
    return Object.hasOwn(project, name) ? project[name] : vscode.workspace.getConfiguration('ftpSync', folder.uri).get(name);
}

function secretKey(folder: vscode.WorkspaceFolder): string {
    return 'ftpSync.password:' + folder.uri.toString();
}

export async function connection(folder: vscode.WorkspaceFolder, secrets: vscode.SecretStorage): Promise<ConnectionConfig> {
    const project = await readProject(folder);
    const get = (name: string) => setting(folder, project, name);
    const host = get('host');
    const port = get('port');
    const user = get('user');
    const password = (await secrets.get(secretKey(folder))) ?? get('password');
    const secure = get('secure');
    const remotePath = get('remotePath');
    const ignore = get('ignore');
    if (typeof host !== 'string' || !host.trim()) {
        throw new Error('Set ftpSync.host or initialize .vscode/ftp-sync.json first.');
    }
    if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) {
        throw new Error('ftpSync.port must be an integer between 1 and 65535.');
    }
    if (typeof user !== 'string' || typeof password !== 'string' || /[\r\n\u0000]/.test(user + password)) {
        throw new Error('FTP username and password must be single-line strings.');
    }
    if (typeof secure !== 'boolean' || typeof remotePath !== 'string') {
        throw new Error('ftpSync.secure must be a boolean and ftpSync.remotePath must be a string.');
    }
    if (!Array.isArray(ignore) || !ignore.every(pattern => typeof pattern === 'string')) {
        throw new Error('ftpSync.ignore must be an array of strings.');
    }
    return { host: host.trim(), port, user, password, secure, remotePath: normalizeRemoteRoot(remotePath), ignore };
}

function saveSetting(folder: vscode.WorkspaceFolder, project: Record<string, unknown>): boolean {
    const value = setting(folder, project, 'syncOnSave');
    if (typeof value !== 'boolean') {
        throw new Error('ftpSync.syncOnSave must be a boolean.');
    }
    return value;
}

export async function syncOnSave(folder: vscode.WorkspaceFolder): Promise<boolean> {
    return saveSetting(folder, await readProject(folder));
}

export async function toggleSyncOnSave(folder: vscode.WorkspaceFolder): Promise<boolean> {
    const project = await readProject(folder);
    const enabled = !saveSetting(folder, project);
    if (Object.hasOwn(project, 'syncOnSave')) {
        project.syncOnSave = enabled;
        await vscode.workspace.fs.writeFile(configUri(folder), Buffer.from(JSON.stringify(project, null, 2) + '\n'));
    } else {
        const target = vscode.workspace.workspaceFolders?.length === 1 && !vscode.workspace.workspaceFile
            ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.WorkspaceFolder;
        await vscode.workspace.getConfiguration('ftpSync', folder.uri).update('syncOnSave', enabled, target);
    }
    return enabled;
}

export async function initConfig(folder: vscode.WorkspaceFolder): Promise<void> {
    const uri = configUri(folder);
    const edit = new vscode.WorkspaceEdit();
    edit.createFile(uri, {
        contents: Buffer.from(JSON.stringify({
            host: 'ftp.example.com',
            port: 21,
            user: 'username',
            secure: true,
            remotePath: '/',
            ignore: ['**/.git', '**/node_modules', '.vscode/ftp-sync.json'],
            syncOnSave: false,
        }, null, 2) + '\n'),
        ignoreIfExists: true,
    });
    if (!await vscode.workspace.applyEdit(edit)) {
        throw new Error('Could not create ' + uri.fsPath);
    }
    await vscode.window.showTextDocument(uri);
}

export async function setPassword(folder: vscode.WorkspaceFolder, secrets: vscode.SecretStorage): Promise<void> {
    const value = await vscode.window.showInputBox({
        title: 'FTP Sync: Stored Password',
        prompt: 'Enter the password for ' + folder.name + ', or submit an empty value to clear it.',
        password: true,
        ignoreFocusOut: true,
    });
    if (value === undefined) {
        return;
    }
    if (value) {
        await secrets.store(secretKey(folder), value);
    } else {
        await secrets.delete(secretKey(folder));
    }
    void vscode.window.showInformationMessage(value ? 'FTP password stored.' : 'Stored FTP password cleared.');
}
