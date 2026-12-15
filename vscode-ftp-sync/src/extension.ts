import * as vscode from 'vscode';
import { connection, initConfig, setPassword, syncOnSave, toggleSyncOnSave } from './config';
import { SaveDebouncer } from './debounce';
import { RemoteExplorer, RemoteItem, remoteScheme } from './remoteExplorer';
import { FtpTransfer, ignoreMatcher, workspaceRelative } from './transfer';

async function selectFolder(uri?: vscode.Uri): Promise<vscode.WorkspaceFolder | undefined> {
    const folder = uri && vscode.workspace.getWorkspaceFolder(uri);
    if (folder?.uri.scheme === 'file') {
        return folder;
    }
    const folders = (vscode.workspace.workspaceFolders ?? []).filter(candidate => candidate.uri.scheme === 'file');
    if (!folders.length) {
        throw new Error('Open a workspace folder first.');
    }
    if (folders.length === 1) {
        return folders[0];
    }
    const selection = await vscode.window.showQuickPick(
        folders.map(candidate => ({ label: candidate.name, description: candidate.uri.fsPath, folder: candidate })),
        { placeHolder: 'Select an FTP Sync workspace folder' },
    );
    return selection?.folder;
}

export function activate(context: vscode.ExtensionContext): void {
    const output = vscode.window.createOutputChannel('ftpSync');
    const status = vscode.window.createStatusBarItem('ftpSync.status', vscode.StatusBarAlignment.Left);
    status.name = 'FTP Sync';
    status.command = 'ftpSync.toggleSyncOnSave';
    status.show();
    const saves = new SaveDebouncer(300);
    let enabled: boolean | undefined;
    let lastAction = '';
    let active = 0;
    let statusVersion = 0;

    function renderStatus(): void {
        status.text = '$(cloud) FTP Sync' + (enabled === undefined ? '' : enabled ? ': On' : ': Off') +
            (active > 0 ? ' · $(sync~spin) Working' : lastAction ? ' · ' + lastAction : '');
        status.tooltip = 'Toggle sync on save. See the ftpSync Output channel for transfer details.';
    }

    async function updateStatus(): Promise<void> {
        const version = ++statusVersion;
        const uri = vscode.window.activeTextEditor?.document.uri;
        const folder = (uri && vscode.workspace.getWorkspaceFolder(uri)) ?? vscode.workspace.workspaceFolders?.[0];
        let current: boolean | undefined;
        try {
            current = folder?.uri.scheme === 'file' ? await syncOnSave(folder) : undefined;
        } catch (error) {
            report(error);
        }
        if (version === statusVersion) {
            enabled = current;
            renderStatus();
        }
    }

    function log(message: string): void {
        output.appendLine(new Date().toISOString() + ' ' + message);
    }

    const reported = new WeakSet<Error>();
    function report(error: unknown): void {
        if (error instanceof Error) {
            if (reported.has(error)) {
                return;
            }
            reported.add(error);
        }
        const message = error instanceof Error ? error.message : String(error);
        log('Error: ' + message);
        lastAction = 'Failed';
        renderStatus();
        void vscode.window.showErrorMessage('FTP Sync: ' + message);
    }

    function run<T>(
        folder: vscode.WorkspaceFolder, label: string, action: (transfer: FtpTransfer) => Promise<T>,
    ): Promise<T>;
    function run<T>(
        folder: vscode.WorkspaceFolder, label: string, action: (transfer: FtpTransfer) => Promise<T>, skipIgnored: string,
    ): Promise<T | undefined>;
    async function run<T>(
        folder: vscode.WorkspaceFolder,
        label: string,
        action: (transfer: FtpTransfer) => Promise<T>,
        skipIgnored?: string,
    ): Promise<T | undefined> {
        try {
            const config = await connection(folder, context.secrets);
            if (skipIgnored && ignoreMatcher(config.ignore)(skipIgnored)) {
                log('Skipped ignored path: ' + skipIgnored);
                return;
            }
            active++;
            renderStatus();
            log(label + ' [' + folder.name + ']');
            try {
                const result = await FtpTransfer.run(folder.uri.fsPath, config, log, action);
                lastAction = label;
                return result;
            } finally {
                active--;
                renderStatus();
            }
        } catch (error) {
            report(error);
            throw error;
        }
    }

    const explorer = new RemoteExplorer(run);
    function command<T>(name: string, action: (item?: T) => Promise<void> | void): vscode.Disposable {
        return vscode.commands.registerCommand('ftpSync.' + name, async (item?: T) => {
            try {
                await action(item);
            } catch (error) {
                report(error);
            }
        });
    }

    function folderCommand(name: string, action: (folder: vscode.WorkspaceFolder) => Promise<void>): vscode.Disposable {
        return command(name, async () => {
            const folder = await selectFolder(vscode.window.activeTextEditor?.document.uri);
            if (folder) {
                await action(folder);
            }
        });
    }

    function fileCommand(name: string, upload: boolean): vscode.Disposable {
        return command<vscode.Uri>(name, async item => {
            const uri = item ?? vscode.window.activeTextEditor?.document.uri;
            const folder = uri?.scheme === 'file' && vscode.workspace.getWorkspaceFolder(uri);
            if (!uri || !folder) {
                throw new Error('Select a workspace file in Explorer or open it in the editor.');
            }
            const relative = workspaceRelative(folder.uri.fsPath, uri.fsPath);
            if (upload) {
                await run(folder, 'Upload file', transfer => transfer.uploadFile(relative), relative);
                explorer.refresh();
            } else {
                await run(folder, 'Download file', transfer => transfer.downloadFile(relative));
            }
        });
    }

    context.subscriptions.push(
        output, status, saves, explorer,
        vscode.window.registerTreeDataProvider('ftpSync.remoteExplorer', explorer),
        vscode.workspace.registerTextDocumentContentProvider(remoteScheme, explorer),
        folderCommand('initConfig', initConfig),
        folderCommand('setPassword', async folder => {
            await setPassword(folder, context.secrets);
            explorer.refresh();
        }),
        folderCommand('fullSyncOut', async folder => {
            await run(folder, 'Upload workspace', transfer => transfer.uploadTree());
            explorer.refresh();
        }),
        folderCommand('fullSyncIn', async folder => {
            await run(folder, 'Download workspace', transfer => transfer.downloadTree());
        }),
        fileCommand('uploadFile', true),
        fileCommand('downloadFile', false),
        folderCommand('toggleSyncOnSave', async folder => {
            const value = await toggleSyncOnSave(folder);
            lastAction = '';
            log('Sync on save ' + (value ? 'enabled' : 'disabled') + ' [' + folder.name + ']');
            await updateStatus();
        }),
        command<RemoteItem>('refreshRemote', item => explorer.refresh(item instanceof RemoteItem ? item : undefined)),
        command<RemoteItem>('openRemote', async item => {
            if (item && !item.directory) {
                await explorer.open(item);
            }
        }),
        command<RemoteItem>('downloadRemote', async item => {
            if (item?.relative) {
                await run(item.folder, 'Download remote item', transfer =>
                    item.directory ? transfer.downloadTree(item.relative) : transfer.downloadFile(item.relative));
            }
        }),
        command<RemoteItem>('uploadRemote', async item => {
            if (item?.relative) {
                await run(item.folder, 'Upload remote item', transfer =>
                    item.directory ? transfer.uploadTree(item.relative) : transfer.uploadFile(item.relative), item.relative);
                explorer.refresh(item);
            }
        }),
        command<RemoteItem>('deleteRemote', async item => {
            if (!item?.relative) {
                return;
            }
            const confirm = await vscode.window.showWarningMessage(
                'Delete remote ' + item.relative + (item.directory ? ' and all its contents?' : '?'),
                { modal: true }, 'Delete',
            );
            if (confirm === 'Delete') {
                await run(item.folder, 'Delete remote item', transfer => transfer.delete(item.relative, item.directory));
                explorer.refresh();
            }
        }),
        vscode.workspace.onDidSaveTextDocument(document => {
            const { uri } = document;
            if (uri.scheme !== 'file') {
                return;
            }
            const folder = vscode.workspace.getWorkspaceFolder(uri);
            if (!folder) {
                return;
            }
            saves.schedule(uri.toString(), async () => {
                try {
                    if (vscode.workspace.getWorkspaceFolder(uri) && await syncOnSave(folder)) {
                        const relative = workspaceRelative(folder.uri.fsPath, uri.fsPath);
                        await run(folder, 'Upload on save', transfer => transfer.uploadFile(relative), relative);
                    }
                } catch (error) {
                    report(error);
                }
            });
        }),
        vscode.window.onDidChangeActiveTextEditor(() => void updateStatus()),
        vscode.workspace.onDidChangeWorkspaceFolders(() => {
            void updateStatus();
            explorer.refresh();
        }),
        vscode.workspace.onDidChangeConfiguration(event => {
            if (event.affectsConfiguration('ftpSync')) {
                void updateStatus();
                explorer.refresh();
            }
        }),
    );
    const watcher = vscode.workspace.createFileSystemWatcher('**/.vscode/ftp-sync.json');
    const configChanged = () => {
        void updateStatus();
        explorer.refresh();
    };
    context.subscriptions.push(watcher, watcher.onDidCreate(configChanged), watcher.onDidChange(configChanged), watcher.onDidDelete(configChanged));
    renderStatus();
    void updateStatus();
}
