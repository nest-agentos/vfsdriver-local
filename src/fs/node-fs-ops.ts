/**
 * @file vfsdriver-local/src/fs/node-fs-ops.ts
 * IFsOps implementation backed by node:fs (Node.js / Electron).
 */

import { constants, promises as fs, type BigIntStats } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import nodePath from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { FSError } from '@nestos/vfs-core';
import type { IFsOps, StatResult, DirEntry } from './fs-ops';

function revisionOf(stat: BigIntStats): string {
    if (stat.isDirectory()) throw new FSError('EISDIR', 'Cannot read a directory as a file');
    if (!stat.isFile()) throw new FSError('EACCES', 'Only regular files support revisioned access');
    return createHash('sha256').update(
        `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`,
    ).digest('base64url');
}

function missingPath(error: NodeJS.ErrnoException): null {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    throw error;
}

function asFileBuffer(buffer: Buffer): ArrayBuffer {
    return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength) as ArrayBuffer;
}

async function readRange(file: FileHandle, offset: number, length: number): Promise<ArrayBuffer> {
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await file.read(buffer, 0, length, offset);
    return asFileBuffer(buffer.subarray(0, bytesRead));
}

export class NodeFsOps implements IFsOps {
    async fileRevision(path: string): Promise<string | null> {
        const stat = await fs.lstat(path, { bigint: true }).catch(missingPath);
        return stat && revisionOf(stat);
    }

    async statWithRevision(path: string): Promise<StatResult | null> {
        const stat = await fs.lstat(path, { bigint: true }).catch(missingPath);
        if (!stat) return null;
        return {
            size: Number(stat.size),
            mtimeMs: Number(stat.mtimeNs) / 1_000_000,
            birthtimeMs: Number(stat.birthtimeNs) / 1_000_000,
            isDirectory: stat.isDirectory(),
            isSymbolicLink: stat.isSymbolicLink(),
            isFile: stat.isFile(),
            revision: stat.isFile() ? revisionOf(stat) : undefined,
        };
    }

    async readFileVersion(path: string, offset = 0, length?: number): Promise<{ data: ArrayBuffer; revision: string } | null> {
        const file = await fs.open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(missingPath);
        if (!file) return null;
        try {
            const revision = revisionOf(await file.stat({ bigint: true }));
            const data = length === undefined
                ? asFileBuffer((await file.readFile()).subarray(offset))
                : await readRange(file, offset, length);
            if (revision !== revisionOf(await file.stat({ bigint: true })))
                throw new FSError('EBUSY', 'File changed during the read; retry to obtain a consistent revision', 'read', path);
            return { data, revision };
        } finally { await file.close(); }
    }

    async readFileRange(path: string, offset: number, length: number): Promise<ArrayBuffer | null> {
        const file = await fs.open(path, 'r').catch((error: NodeJS.ErrnoException) => {
            if (error.code === 'ENOENT') return null;
            throw error;
        });
        if (!file) return null;
        try { return await readRange(file, offset, length); }
        finally { await file.close(); }
    }

    async readFile(p: string): Promise<ArrayBuffer | null> {
        try {
            const buf = await fs.readFile(p);
            return asFileBuffer(buf);
        } catch (e: unknown) {
            if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
            throw e;
        }
    }

    async writeFile(p: string, data: ArrayBuffer): Promise<void> {
        await fs.mkdir(nodePath.dirname(p), { recursive: true });
        const tmp = `${p}.${randomUUID()}.tmp`;
        // Exclusive creation prevents overwriting a stale or pre-existing temporary path.
        const file = await fs.open(tmp, 'wx');
        try {
            try { await file.writeFile(Buffer.from(data)); } finally { await file.close(); }
            await fs.rename(tmp, p);
        } catch (err) {
            await fs.unlink(tmp).catch(() => {});
            throw err;
        }
    }

    async appendFile(p: string, data: ArrayBuffer): Promise<void> {
        await fs.appendFile(p, Buffer.from(data));
    }

    async stat(p: string): Promise<StatResult | null> {
        const s = await fs.lstat(p).catch((error: NodeJS.ErrnoException) => {
            if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
            throw error;
        });
        if (!s) return null;
        return {
            size:        s.size,
            mtimeMs:     s.mtimeMs,
            birthtimeMs: s.birthtimeMs || 0,
            isDirectory: s.isDirectory(),
            isSymbolicLink: s.isSymbolicLink(),
            isFile: s.isFile(),
        };
    }

    /** Local stats are one syscall each; the batch form only saves per-call overhead. */
    async statMany(paths: string[]): Promise<Array<StatResult | null>> {
        return Promise.all(paths.map(path => this.stat(path)));
    }

    async readDir(p: string): Promise<DirEntry[]> {
        let entries: { name: string; isDirectory(): boolean }[];
        try {
            entries = (await fs.readdir(p, { withFileTypes: true, encoding: 'utf8' })) as unknown as { name: string; isDirectory(): boolean }[];
        } catch {
            return [];
        }
        return entries.map(e => ({ name: e.name, isDirectory: e.isDirectory() }));
    }

    async mkdir(p: string): Promise<void> {
        await fs.mkdir(p, { recursive: true });
    }

    async rename(from: string, to: string): Promise<void> {
        await fs.rename(from, to);
    }

    async unlink(p: string): Promise<void> {
        await fs.unlink(p).catch((e: NodeJS.ErrnoException) => {
            if (e.code !== 'ENOENT') throw e;
        });
    }

    async rmdir(p: string): Promise<void> {
        await fs.rmdir(p).catch(() => {});
    }

    async exists(p: string): Promise<boolean> {
        return fs.access(p).then(() => true).catch(() => false);
    }
}
