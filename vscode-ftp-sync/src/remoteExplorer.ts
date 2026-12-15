import * as vscode from 'vscode';
import { FtpTransfer, validateSegment } from './transfer';

export class RemoteItem extends vscode.TreeItem {
    constructor(
        readonly folder: vscode.WorkspaceFolder,
        readonly relative: string,
        readonly directory: boolean,
    ) {
        super(relative.split('/').at(-1) || folder.name, directory
            ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None);
        this.id = JSON.stringify([folder.uri.toString(), relative]);
        this.contextValue = !relative ? 'ftpSyncRoot' : directory ? 'ftpSyncDirectory' : 'ftpSyncFile';
        this.iconPath = directory ? vscode.ThemeIcon.Folder : vscode.ThemeIcon.File;
        if (!directory) {
            this.command = { command: 'ftpSync.openRemote', title: 'Open Remote File', arguments: [this] };
        }
    }
}

type RunTransfer = <T>(
    folder: vscode.WorkspaceFolder, label: string, action: (transfer: FtpTransfer) => Promise<T>
) => Promise<T>;

export const remoteScheme = 'ftpsync-remote';

export class RemoteExplorer implements vscode.TreeDataProvider<RemoteItem>, vscode.TextDocumentContentProvider, vscode.Disposable {
    private readonly treeChange = new vscode.EventEmitter<RemoteItem | undefined>();
    private readonly contentChange = new vscode.EventEmitter<vscode.Uri>();
    readonly onDidChangeTreeData = this.treeChange.event;
    readonly onDidChange = this.contentChange.event;

    constructor(private readonly run: RunTransfer) {}

    dispose(): void {
        this.treeChange.dispose();
        this.contentChange.dispose();
    }

    refresh(item?: RemoteItem): void {
        this.treeChange.fire(item);
        for (const document of vscode.workspace.textDocuments) {
            if (document.uri.scheme === remoteScheme && document.uri.query === item?.folder.uri.toString() &&
                document.uri.path === '/' + item.relative) {
                this.contentChange.fire(document.uri);
            }
        }
    }

    getTreeItem(item: RemoteItem): RemoteItem {
        return item;
    }

    async getChildren(item?: RemoteItem): Promise<RemoteItem[]> {
        if (!item) {
            return (vscode.workspace.workspaceFolders ?? [])
                .filter(folder => folder.uri.scheme === 'file')
                .map(folder => new RemoteItem(folder, '', true));
        }
        if (!item.directory) {
            return [];
        }
        try {
            return await this.run(item.folder, 'List remote directory', async transfer =>
                (await transfer.list(item.relative))
                    .map(entry => new RemoteItem(
                        item.folder, [item.relative, validateSegment(entry.name)].filter(Boolean).join('/'), entry.isDirectory
                    ))
                    .sort((a, b) => Number(b.directory) - Number(a.directory) || a.relative.localeCompare(b.relative))
            );
        } catch {
            return [];
        }
    }

    async open(item: RemoteItem): Promise<void> {
        const uri = vscode.Uri.from({
            scheme: remoteScheme,
            authority: 'ftp',
            path: '/' + item.relative,
            query: item.folder.uri.toString(),
        });
        await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(uri), { preview: true });
    }

    async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
        const folder = vscode.workspace.workspaceFolders?.find(candidate => candidate.uri.toString() === uri.query);
        if (!folder || folder.uri.scheme !== 'file' || uri.authority !== 'ftp' || uri.path.length < 2) {
            throw new Error('Remote file is not associated with an open workspace folder.');
        }
        return this.run(folder, 'Open remote file', transfer => transfer.readFile(uri.path.slice(1)));
    }
}
