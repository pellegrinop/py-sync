const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const { Client } = require('basic-ftp');
const { SaveDebouncer } = require('../out/debounce');
const { FtpTransfer, ignoreMatcher, normalizeRemoteRoot, workspaceRelative } = require('../out/transfer');

test('maps workspace-relative paths and rejects traversal and FTP control characters', () => {
    const root = path.resolve('workspace');
    assert.equal(workspaceRelative(root, path.join(root, 'dir', 'file')), 'dir/file');
    assert.throws(() => workspaceRelative(root, path.resolve('other', 'file')), /Invalid FTP path/);
    assert.throws(() => normalizeRemoteRoot('/a/../b'), /Invalid FTP path/);
    assert.throws(() => normalizeRemoteRoot('/a\r\nb'), /Invalid FTP path/);
    assert.equal(normalizeRemoteRoot('//www//site/'), '/www/site');
});

test('ignore patterns match dotfiles and paths below ignored directories', () => {
    const ignored = ignoreMatcher(['**/.git', '**/node_modules/', '**/*.log', '.vscode/ftp-sync.json']);
    for (const relative of [
        '.git/config', 'app/.git/config', 'app/node_modules/p/index.js', '.build/result.log', '.vscode/ftp-sync.json',
    ]) {
        assert.equal(ignored(relative), true, relative);
    }
    assert.equal(ignored('app/src/index.ts'), false);
});

test('default upload ignores protect workspace settings and project config', () => {
    const manifest = require('../package.json');
    const ignored = ignoreMatcher(manifest.contributes.configuration.properties['ftpSync.ignore'].default);
    assert.equal(ignored('.vscode'), true);
    assert.equal(ignored('.vscode/settings.json'), true);
    assert.equal(ignored('.vscode/ftp-sync.json'), true);
});

test('passes TLS servername for FTPS hostnames, not for FTP or IP literals', async t => {
    const access = t.mock.method(Client.prototype, 'access', async () => {});
    for (const [host, secure, expected] of [
        ['ftp.example.test', true, { servername: 'ftp.example.test' }],
        ['ftp.example.test.', true, { servername: 'ftp.example.test' }],
        ['ftp.example.test', false, undefined],
        ['127.0.0.1', true, undefined],
    ]) {
        await FtpTransfer.run('.', { host, secure, ignore: [] }, () => {}, async () => {});
        const options = access.mock.calls.at(-1).arguments[0];
        assert.equal(options.host, host);
        assert.deepEqual(options.secureOptions, expected);
    }
});

test('debounces rapid saves independently and does not overlap uploads of the same file', async () => {
    const saves = new SaveDebouncer(10);
    const actions = [];
    let start;
    let release;
    let finish;
    const started = new Promise(resolve => { start = resolve; });
    const released = new Promise(resolve => { release = resolve; });
    const finished = new Promise(resolve => { finish = resolve; });
    try {
        saves.schedule('one', async () => { actions.push('first'); });
        saves.schedule('one', async () => {
            actions.push('second');
            start();
            await released;
        });
        await started;
        saves.schedule('one', async () => {
            actions.push('third');
            finish();
        });
        saves.schedule('two', async () => { actions.push('other file'); });
        await delay(30);
        assert.deepEqual(actions, ['second', 'other file']);
        release();
        await finished;
        assert.deepEqual(actions, ['second', 'other file', 'third']);
    } finally {
        saves.dispose();
        release();
    }
});

test('FTP integration: upload, list, preview, download, overwrite and delete', {
    skip: !process.env.FTP_SYNC_TEST_PORT && 'set FTP_SYNC_TEST_PORT to a writable local test server',
}, async t => {
    const source = await fs.mkdtemp(path.join(os.tmpdir(), 'ftp-sync-source-'));
    const destination = await fs.mkdtemp(path.join(os.tmpdir(), 'ftp-sync-destination-'));
    const config = {
        host: '127.0.0.1', port: Number(process.env.FTP_SYNC_TEST_PORT),
        user: 'ftp-test', password: 'ftp-test', secure: false,
        remotePath: '/' + path.basename(source), ignore: ['**/ignored'],
    };
    t.after(async () => {
        await Promise.all([source, destination].map(folder => fs.rm(folder, { recursive: true, force: true })));
    });
    await fs.mkdir(path.join(source, 'nested', 'empty'), { recursive: true });
    await fs.mkdir(path.join(source, 'ignored'));
    await fs.writeFile(path.join(source, 'ignored', 'skip.txt'), 'ignored');
    const file = 'nested/file #+.txt';
    await fs.writeFile(path.join(source, file), 'original');

    const run = (root, action) => FtpTransfer.run(root, config, () => {}, action);
    await run(source, async transfer => {
        await transfer.uploadTree();
        assert.deepEqual((await transfer.list('')).map(item => item.name), ['nested']);
        assert.equal(await transfer.readFile(file), 'original');
        await fs.writeFile(path.join(source, file), 'updated');
        await transfer.uploadFile(file);
        assert.equal(await transfer.readFile(file), 'updated');
    });
    await run(destination, async transfer => {
        await transfer.downloadTree();
        assert.equal(await fs.readFile(path.join(destination, file), 'utf8'), 'updated');
        assert.equal((await fs.stat(path.join(destination, 'nested', 'empty'))).isDirectory(), true);
        await fs.writeFile(path.join(destination, file), 'stale');
        if (process.platform !== 'win32') {
            await fs.chmod(path.join(destination, file), 0o7751);
            assert.equal((await fs.stat(path.join(destination, file))).mode & 0o7777, 0o7751);
        }
        await transfer.downloadFile(file);
        assert.equal(await fs.readFile(path.join(destination, file), 'utf8'), 'updated');
        if (process.platform !== 'win32') {
            assert.equal((await fs.stat(path.join(destination, file))).mode & 0o7777, 0o751);
        }
        await transfer.delete(file, false);
        assert.deepEqual((await transfer.list('nested')).map(item => item.name), ['empty']);
        await transfer.delete('nested', true);
        assert.deepEqual(await transfer.list(''), []);
    });
});
