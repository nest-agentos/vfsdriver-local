import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createVFS } from '@nestos/vfs-core';
import { NodeFsOps } from '../src/fs/node-fs-ops';
import { openLocalFSBackend } from '../src/localfs-backend';

let root: string;
beforeEach(async () => { root = await fs.mkdtemp(join(tmpdir(), 'localfs-atomic-')); });
afterEach(async () => { vi.restoreAllMocks(); await fs.rm(root, { recursive: true, force: true }); });

it('publishes one complete value when independent instances write the same path', async () => {
    const path = join(root, 'same.bin');
    await Promise.all(Array.from({ length: 24 }, (_, index) => new NodeFsOps().writeFile(path, new Uint8Array(8192).fill(index).buffer)));
    const data = await fs.readFile(path);
    expect(data.length).toBe(8192);
    expect(data.every(byte => byte === data[0])).toBe(true);
    expect(await fs.readdir(root)).toEqual(['same.bin']);
});

it('preserves the existing destination and cleans up when publication fails', async () => {
    const path = join(root, 'same.bin');
    await fs.writeFile(path, 'original');
    vi.spyOn(fs, 'rename').mockRejectedValueOnce(new Error('publication failed'));
    await expect(new NodeFsOps().writeFile(path, new Uint8Array([1]).buffer)).rejects.toThrow('publication failed');
    expect(await fs.readFile(path, 'utf8')).toBe('original');
    expect(await fs.readdir(root)).toEqual(['same.bin']);
});

it('does not overwrite or remove a temporary path created by another writer', async () => {
    const originalOpen = fs.open.bind(fs);
    let temporary = '';
    vi.spyOn(fs, 'open').mockImplementationOnce(async (path, flags, mode) => {
        temporary = String(path);
        await fs.writeFile(temporary, 'other writer');
        return originalOpen(path, flags, mode);
    });
    await expect(new NodeFsOps().writeFile(join(root, 'target'), new Uint8Array([1]).buffer)).rejects.toMatchObject({ code: 'EEXIST' });
    expect(await fs.readFile(temporary, 'utf8')).toBe('other writer');
    expect(await fs.readdir(root)).toEqual([temporary.slice(root.length + 1)]);
});

it('commits one of two writes using the same file revision on independent SQLite connections', async () => {
    const options = {rootDir: join(root, 'files'), sidecarDir: join(root, 'db')};
    const a = (await createVFS({rootBackend: await openLocalFSBackend(options)})).manager;
    const b = (await createVFS({rootBackend: await openLocalFSBackend(options)})).manager;
    try {
        const first = (await a.openFileSystem('/')).driver, second = (await b.openFileSystem('/')).driver;
        const path = '/document.txt';
        await first.createFile({name: 'document.txt', content: 'original'});
        let revision: string | undefined;
        expect(await first.readContent(path, {encoding: 'utf-8', onRevision: value => {revision = value;}})).toBe('original');
        expect(revision).toBeTruthy();
        expect((await first.getNode(path))?.revision).toBe(revision);
        let secondRevision: string | undefined;
        await second.readContent(path, {onRevision: value => {secondRevision = value;}});
        expect(secondRevision).toBe(revision);
        const values = ['first', 'second'];
        const revisions: Array<string | undefined> = [];
        const results = await Promise.allSettled([first, second].map((driver, index) =>
            driver.writeContent(path, values[index], {ifRevision: revision, onRevision: value => {revisions[index] = value;}})));
        const winner = results.findIndex(result => result.status === 'fulfilled');
        expect(winner).toBeGreaterThanOrEqual(0);
        expect(results[1 - winner]).toMatchObject({status: 'rejected', reason: {code: 'ECONFLICT'}});
        expect(revisions[winner]).toBeTruthy();
        expect(revisions[winner]).not.toBe(revision);
        expect((await second.getNode(path))?.revision).toBe(revisions[winner]);
        expect(await first.readContent(path, {encoding: 'utf-8', ifRevision: revisions[winner]})).toBe(values[winner]);
        await first.appendContent(path, '!');
        await expect(second.writeContent(path, 'stale', {ifRevision: revisions[winner]})).rejects.toMatchObject({code: 'ECONFLICT'});
        expect(await second.readContent(path, {encoding: 'utf-8'})).toBe(values[winner] + '!');
    } finally {await b.dispose(); await a.dispose();}
});
