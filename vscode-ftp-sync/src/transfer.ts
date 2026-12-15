import { randomUUID } from 'node:crypto';
import { chmod, lstat, mkdir, readdir, rename, rm } from 'node:fs/promises';
import { isIP } from 'node:net';
import * as path from 'node:path';
import { Writable } from 'node:stream';
import { Client } from 'basic-ftp';
import type { FileInfo } from 'basic-ftp';
import { Minimatch } from 'minimatch';

export interface ConnectionConfig {
    host: string;
    port: number;
    user: string;
    password: string;
    secure: boolean;
    remotePath: string;
    ignore: string[];
}

export function validateSegment(name: string): string {
    if (!name || name === '.' || name === '..' || /[\\/\u0000-\u001f\u007f]/.test(name)) {
        throw new Error('Invalid FTP path component: ' + JSON.stringify(name));
    }
    return name;
}

function parts(relative: string): string[] {
    return relative ? relative.split('/').map(validateSegment) : [];
}

export function ignoreMatcher(patterns: string[]): (relative: string) => boolean {
    const globs = patterns.map(pattern => new Minimatch(pattern, { dot: true }));
    return relative => parts(relative).some((_, index, segments) => {
        const prefix = segments.slice(0, index + 1).join('/');
        return globs.some(glob => glob.match(prefix) || glob.match(prefix + '/'));
    });
}

export function normalizeRemoteRoot(value: string): string {
    if (!value.startsWith('/')) {
        throw new Error('ftpSync.remotePath must be an absolute FTP path.');
    }
    return '/' + value.split('/').filter(Boolean).map(validateSegment).join('/');
}

export function workspaceRelative(root: string, file: string): string {
    const relative = path.relative(root, file);
    if (!relative || path.isAbsolute(relative)) {
        throw new Error('Select a file inside a workspace folder.');
    }
    return relative.split(path.sep).map(validateSegment).join('/');
}

async function statIfExists(file: string) {
    try {
        return await lstat(file);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
            throw error;
        }
    }
}

export class FtpTransfer {
    readonly isIgnored: (relative: string) => boolean;

    private constructor(
        private readonly client: Client,
        private readonly root: string,
        private readonly config: ConnectionConfig,
        private readonly log: (message: string) => void,
    ) {
        this.isIgnored = ignoreMatcher(config.ignore);
    }

    static async run<T>(
        root: string,
        config: ConnectionConfig,
        log: (message: string) => void,
        action: (transfer: FtpTransfer) => Promise<T>,
    ): Promise<T> {
        const client = new Client();
        try {
            const servername = config.host.replace(/\.$/, '');
            await client.access({
                host: config.host,
                port: config.port,
                user: config.user,
                password: config.password,
                secure: config.secure,
                secureOptions: config.secure && !isIP(servername) ? { servername } : undefined,
            });
            return await action(new FtpTransfer(client, root, config, log));
        } finally {
            client.close();
        }
    }

    private remote(relative: string): string {
        return path.posix.join(this.config.remotePath, ...parts(relative));
    }

    private async local(relative: string, createParents: boolean): Promise<string> {
        const segments = parts(relative);
        let target = this.root;
        for (const [index, name] of segments.entries()) {
            if (process.platform === 'win32' &&
                (/[<>:"|?*]|[. ]$/.test(name) || /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(name))) {
                throw new Error('Invalid Windows path component: ' + JSON.stringify(name));
            }
            target = path.join(target, name);
            const info = await statIfExists(target);
            if (info?.isSymbolicLink()) {
                throw new Error('Refusing to follow a workspace symlink: ' + target);
            }
            if (createParents && index < segments.length - 1 && !info) {
                await mkdir(target);
            }
        }
        return target;
    }

    async list(relative: string): Promise<FileInfo[]> {
        return (await this.client.list(this.remote(relative))).filter(
            item => item.name !== '.' && item.name !== '..' && (item.isDirectory || item.isFile),
        );
    }

    async uploadFile(relative: string): Promise<void> {
        if (this.isIgnored(relative)) {
            this.log('Skipped ignored path: ' + relative);
            return;
        }
        const local = await this.local(relative, false);
        if (!(await lstat(local)).isFile()) {
            throw new Error('Not a workspace file: ' + local);
        }
        const remote = this.remote(relative);
        await this.client.ensureDir(path.posix.dirname(remote));
        await this.client.uploadFrom(local, remote);
        this.log('Uploaded ' + local + ' → ' + remote);
    }

    async uploadTree(relative = ''): Promise<void> {
        if (this.isIgnored(relative)) {
            this.log('Skipped ignored path: ' + relative);
            return;
        }
        const local = await this.local(relative, false);
        await this.client.ensureDir(this.remote(relative));
        for (const item of await readdir(local, { withFileTypes: true })) {
            if (item.isDirectory() || item.isFile()) {
                const child = [relative, validateSegment(item.name)].filter(Boolean).join('/');
                if (item.isDirectory()) {
                    await this.uploadTree(child);
                } else {
                    await this.uploadFile(child);
                }
            }
        }
    }

    async downloadFile(relative: string): Promise<void> {
        const local = await this.local(relative, true);
        const remote = this.remote(relative);
        const temporary = path.join(path.dirname(local), '.ftp-sync-' + randomUUID());
        try {
            await this.client.downloadTo(temporary, remote);
            const existing = await statIfExists(local);
            if (existing?.isFile()) {
                await chmod(temporary, existing.mode & 0o777);
            }
            await rename(temporary, local);
            this.log('Downloaded ' + remote + ' → ' + local);
        } finally {
            await rm(temporary, { force: true });
        }
    }

    async downloadTree(relative = ''): Promise<void> {
        const local = await this.local(relative, true);
        if (relative && !(await statIfExists(local))) {
            await mkdir(local);
        }
        for (const item of await this.list(relative)) {
            const child = [relative, validateSegment(item.name)].filter(Boolean).join('/');
            if (item.isDirectory) {
                await this.downloadTree(child);
            } else {
                await this.downloadFile(child);
            }
        }
    }

    async readFile(relative: string): Promise<string> {
        const remote = this.remote(relative);
        const chunks: Buffer[] = [];
        await this.client.downloadTo(new Writable({
            write(chunk: Buffer, _encoding, callback) {
                chunks.push(chunk);
                callback();
            },
        }), remote);
        this.log('Opened ' + remote + ' (read-only)');
        return Buffer.concat(chunks).toString('utf8');
    }

    async delete(relative: string, directory: boolean): Promise<void> {
        if (!relative) {
            throw new Error('Refusing to delete the configured FTP root.');
        }
        const remote = this.remote(relative);
        if (directory) {
            await this.client.removeDir(remote);
        } else {
            await this.client.remove(remote);
        }
        this.log('Deleted ' + remote);
    }
}
