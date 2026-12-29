import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import express from 'express';
import { createServer, Server } from 'http';
import { mkdtempSync, rmSync, readdirSync, existsSync, readFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { createUploadMiddleware, createUploadHandler, handleUploadError } from '../src/upload';
import { DatabaseConnection, UploadRepository } from '../src/db';
import { IrcMessage } from '../src/irc/types';

describe('Upload handling', () => {
  let tempDir: string;
  let uploadDir: string;
  let db: DatabaseConnection;
  let uploadRepo: UploadRepository;
  let httpServer: Server;
  let baseUrl: string;
  let broadcasted: IrcMessage[];

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'vhs-irc-upload-'));
    uploadDir = join(tempDir, 'uploads');
    db = new DatabaseConnection(join(tempDir, 'test.db'));
    await db.init();
    uploadRepo = new UploadRepository(db);
    broadcasted = [];
  });

  afterEach(async () => {
    if (httpServer) {
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
    await db.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  async function startApp(repo: UploadRepository = uploadRepo, broadcast?: (msg: IrcMessage) => void): Promise<void> {
    const app = express();
    const upload = createUploadMiddleware(uploadDir);
    app.post(
      '/api/upload',
      upload.single('file'),
      createUploadHandler({
        uploadRepo: repo,
        broadcast: broadcast ?? ((msg) => broadcasted.push(msg)),
      }),
      handleUploadError
    );

    httpServer = createServer(app);
    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()));
    const port = (httpServer.address() as { port: number }).port;
    baseUrl = `http://127.0.0.1:${port}`;
  }

  function makeForm(file?: { content: Buffer; name: string; type?: string }, fields: Record<string, string> = {}): FormData {
    const form = new FormData();
    if (file) {
      form.append('file', new Blob([new Uint8Array(file.content)], { type: file.type || 'image/png' }), file.name);
    }
    for (const [key, value] of Object.entries(fields)) {
      form.append(key, value);
    }
    return form;
  }

  it('stores valid upload, records metadata, and broadcasts FILE_SHARE', async () => {
    await startApp();
    const res = await fetch(`${baseUrl}/api/upload`, {
      method: 'POST',
      body: makeForm({ content: Buffer.from('pngdata'), name: 'pic.png' }, { nick: 'alice', channel: '#general' }),
    });

    assert.strictEqual(res.status, 200);
    const body = await res.json();
    assert.strictEqual(body.success, true);
    assert.strictEqual(body.filename, 'pic.png');
    assert.strictEqual(body.mimeType, 'image/png');
    assert.strictEqual(body.size, 7);
    assert.ok(body.url.startsWith('/uploads/'));

    const storedName = body.url.slice('/uploads/'.length);
    const storedPath = join(uploadDir, storedName);
    assert.ok(existsSync(storedPath));
    assert.strictEqual(readFileSync(storedPath).toString(), 'pngdata');

    assert.strictEqual(broadcasted.length, 1);
    assert.strictEqual(broadcasted[0].command, 'FILE_SHARE');
    assert.deepStrictEqual(broadcasted[0].params, ['alice', '#general', 'pic.png', body.url, 'image/png', '7']);

    const record = await uploadRepo.findByFilename(storedName);
    assert.ok(record);
    assert.strictEqual(record!.original_name, 'pic.png');
  });

  it('returns 400 JSON when no file is provided', async () => {
    await startApp();
    const res = await fetch(`${baseUrl}/api/upload`, {
      method: 'POST',
      body: makeForm(undefined, { nick: 'alice' }),
    });
    assert.strictEqual(res.status, 400);
    assert.deepStrictEqual(await res.json(), { error: 'No file provided' });
    assert.deepStrictEqual(readdirSync(uploadDir), []);
  });

  it('removes uploaded file from disk when database insert fails', async () => {
    const failingRepo = {
      create: async () => {
        throw new Error('database is closed');
      },
    } as unknown as UploadRepository;

    const originalError = console.error;
    console.error = () => {};
    try {
      await startApp(failingRepo);
      const res = await fetch(`${baseUrl}/api/upload`, {
        method: 'POST',
        body: makeForm({ content: Buffer.from('payload'), name: 'doc.txt' }, { nick: 'bob' }),
      });

      assert.strictEqual(res.status, 500);
      assert.deepStrictEqual(await res.json(), { error: 'Upload failed' });
    } finally {
      console.error = originalError;
    }

    assert.deepStrictEqual(readdirSync(uploadDir), []);
    assert.strictEqual(broadcasted.length, 0);
  });

  it('keeps committed upload and file consistent when broadcast fails', async () => {
    const originalError = console.error;
    console.error = () => {};
    try {
      await startApp(uploadRepo, () => {
        throw new Error('socket write failed');
      });
      const res = await fetch(`${baseUrl}/api/upload`, {
        method: 'POST',
        body: makeForm({ content: Buffer.from('payload'), name: 'doc.txt' }),
      });

      assert.strictEqual(res.status, 200);
      const body = await res.json();
      assert.strictEqual(body.success, true);
    } finally {
      console.error = originalError;
    }

    const files = readdirSync(uploadDir);
    assert.strictEqual(files.length, 1);
    assert.strictEqual(await uploadRepo.count(), 1);
  });

  it('returns JSON error and leaves no partial file on oversized upload', async () => {
    await startApp();
    const big = Buffer.alloc(10 * 1024 * 1024 + 1024, 65);
    const res = await fetch(`${baseUrl}/api/upload`, {
      method: 'POST',
      body: makeForm({ content: big, name: 'huge.bin', type: 'application/octet-stream' }),
    });

    assert.strictEqual(res.status, 413);
    assert.ok((res.headers.get('content-type') || '').includes('application/json'));
    const body = await res.json();
    assert.strictEqual(typeof body.error, 'string');
    assert.deepStrictEqual(readdirSync(uploadDir), []);
  });
});
