const assert = require('node:assert/strict');
const Module = require('node:module');
const { test } = require('node:test');

test('stored passwords follow the folder and effective FTP endpoint', async () => {
    const settings = { host: 'example.test', user: 'alice', port: 21, password: '', secure: true, remotePath: '/', ignore: [] };
    let project = {};
    let input = 'test-only-password';
    const vscode = {
        Uri: { joinPath: () => ({}) },
        workspace: {
            fs: { readFile: async () => Buffer.from(JSON.stringify(project)) },
            getConfiguration: () => ({ get: key => settings[key] }),
        },
        window: {
            showInputBox: async () => input,
            showInformationMessage: () => {},
        },
    };
    const load = Module._load;
    const { connection, setPassword } = (() => {
        Module._load = function (id, ...args) {
            return id === 'vscode' ? vscode : load.call(this, id, ...args);
        };
        try {
            return require('../out/config');
        } finally {
            Module._load = load;
        }
    })();
    const stored = new Map();
    const secrets = {
        get: async key => stored.get(key),
        store: async (key, value) => stored.set(key, value),
        delete: async key => stored.delete(key),
    };
    const folder = { uri: { toString: () => 'file:///workspace' } };
    await setPassword(folder, secrets);
    assert.equal((await connection(folder, secrets)).password, input);
    for (const override of [{ host: 'other.test' }, { user: 'bob' }, { port: 2121 }]) {
        project = override;
        assert.equal((await connection(folder, secrets)).password, '');
    }
    project = {};
    settings.host = 'other.test';
    assert.equal((await connection(folder, secrets)).password, '');
    settings.host = 'example.test';
    const otherFolder = { uri: { toString: () => 'file:///other' } };
    assert.equal((await connection(otherFolder, secrets)).password, '');
    input = '';
    await setPassword(folder, secrets);
    assert.equal((await connection(folder, secrets)).password, '');
});
