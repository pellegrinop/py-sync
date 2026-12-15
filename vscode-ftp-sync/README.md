# FTP Sync for VS Code

Upload and download a workspace over FTP or explicit FTPS using a standalone Node.js extension.

## Build and install

From this directory, run:

~~~sh
npm install && npm run compile
npx @vscode/vsce package
~~~

In VS Code, run **Extensions: Install from VSIX…** and select the generated file. In a Remote-SSH window, install it on the **SSH host**. The extension runs as a workspace extension, so it reads and writes the SSH host's workspace and connects to the FTP server **from that host**. The SSH host must be able to reach the server.

## Configure

Search for **FTP Sync** in Settings, or run **FTP Sync: Initialize Project Config** to generate a template at `.vscode/ftp-sync.json`. The project file accepts the same keys without the `ftpSync.` prefix:

| Key | Default | Use |
| --- | --- | --- |
| `host` | Empty | FTP server name or address |
| `port` | `21` | FTP server port |
| `user` | `anonymous` | FTP username |
| `password` | Empty | Plaintext password; prefer SecretStorage |
| `secure` | `false` | Set to `true` for explicit FTPS with certificate validation; the template does this by default |
| `remotePath` | `/` | Absolute FTP directory mapped to the workspace folder |
| `ignore` | `["**/.git", "**/node_modules", ".vscode/**"]` | Workspace-relative upload globs using `/` separators; a matching directory excludes its descendants. Keep `.vscode/**` in custom lists to avoid uploading settings and credentials. |
| `syncOnSave` | `false` | Upload saved workspace files automatically |

Project values override VS Code settings one key at a time. Run **FTP Sync: Set or Clear Stored Password** to use VS Code SecretStorage. The stored password takes precedence over the project file and settings and is scoped to the workspace folder and FTP username, host, and port. Submit a blank value to clear the password for the current endpoint. Don't commit plaintext passwords. Use FTPS whenever possible: plain FTP does not encrypt credentials or transfers. FTPS is not SFTP.

## Use

- Run **FTP Sync: Upload Workspace** to copy the selected workspace folder to the server, creating directories as needed and skipping ignored paths. Run **FTP Sync: Download Workspace** to copy the entire remote tree back. Neither command deletes files missing from the source, but both can overwrite existing files. Only download from servers you trust.
- Run **FTP Sync: Upload File** or **Download File** on the active editor's file, or right-click a file in the local Explorer.
- Run **FTP Sync: Toggle Sync on Save**, or click the status bar item, to enable or disable uploads after saves. The toggle updates the project file if it already sets `syncOnSave`; otherwise it updates VS Code workspace settings. Rapid saves of the same file are combined.
- Expand **FTP Sync: Remote Explorer** in the Explorer sidebar, then expand a workspace folder or remote directory to list its contents. Right-click an item to download it, overwrite it from its matching workspace path, delete it, or refresh it. Deleting a directory is recursive and requires confirmation. Choose **Open Remote File** (or click a file) for a read-only UTF-8 preview; use Download for binary files.

In a multi-root workspace, commands use the active file's folder when possible, or prompt for a folder. The extension is available in trusted, filesystem-backed workspaces. Symbolic links aren't transferred. See **View → Output → ftpSync** for transfer details and errors.
