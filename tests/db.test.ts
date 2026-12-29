import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import { DatabaseConnection, MessageRepository, ChannelRepository, UserRepository, UploadRepository, NetworkRepository, resetDatabase } from '../src/db/index';
import { unlinkSync, mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const TEST_DB = './data/test-vhs-irc.db';

describe('Database', () => {
  let db: DatabaseConnection;

  beforeEach(async () => {
    resetDatabase();
    try { unlinkSync(TEST_DB); } catch { /* ignore */ }
    db = new DatabaseConnection(TEST_DB);
    await db.init();
  });

  afterEach(async () => {
    await db.close();
    try { unlinkSync(TEST_DB); } catch { /* ignore */ }
  });

  describe('initialization', () => {
    it('creates tables on init', async () => {
      const tables = await db.all<{ name: string }>(
        `SELECT name FROM sqlite_master WHERE type='table' AND name IN ('messages', 'channels', 'users', 'uploads')`
      );
      const names = tables.map(t => t.name).sort();
      assert.deepStrictEqual(names, ['channels', 'messages', 'uploads', 'users']);
    });

    it('creates indexes on init', async () => {
      const indexes = await db.all<{ name: string }>(
        `SELECT name FROM sqlite_master WHERE type='index' AND name LIKE 'idx_messages_%'`
      );
      assert.strictEqual(indexes.length, 3);
    });

    it('is idempotent', async () => {
      await db.init();
      await db.init();
      const count = await db.get<{ count: number }>(`SELECT COUNT(*) as count FROM sqlite_master WHERE type='table'`);
      assert.ok(count && count.count >= 3);
    });
  });
});

describe('MessageRepository', () => {
  let db: DatabaseConnection;
  let messages: MessageRepository;

  beforeEach(async () => {
    resetDatabase();
    try { unlinkSync(TEST_DB); } catch { /* ignore */ }
    db = new DatabaseConnection(TEST_DB);
    await db.init();
    messages = new MessageRepository(db);
  });

  afterEach(async () => {
    await db.close();
    try { unlinkSync(TEST_DB); } catch { /* ignore */ }
  });

  it('creates a message', async () => {
    const msg = await messages.create({
      channel: '#general',
      nick: 'alice',
      content: 'Hello world',
    });

    assert.strictEqual(msg.nick, 'alice');
    assert.strictEqual(msg.content, 'Hello world');
    assert.strictEqual(msg.channel, '#general');
    assert.strictEqual(msg.command, 'PRIVMSG');
    assert.ok(msg.id > 0);
    assert.ok(msg.timestamp > 0);
  });

  it('creates a message without channel', async () => {
    const msg = await messages.create({
      nick: 'bob',
      content: 'Direct message',
    });

    assert.strictEqual(msg.channel, null);
    assert.strictEqual(msg.nick, 'bob');
  });

  it('finds message by id', async () => {
    const created = await messages.create({
      channel: '#test',
      nick: 'charlie',
      content: 'Test message',
    });

    const found = await messages.findById(created.id);
    assert.ok(found);
    assert.strictEqual(found!.content, 'Test message');
  });

  it('finds messages by channel', async () => {
    await messages.create({ channel: '#general', nick: 'a', content: 'msg1' });
    await messages.create({ channel: '#general', nick: 'b', content: 'msg2' });
    await messages.create({ channel: '#other', nick: 'c', content: 'msg3' });

    const general = await messages.findByChannel('#general');
    assert.strictEqual(general.length, 2);
    assert.strictEqual(general[0].content, 'msg1');
    assert.strictEqual(general[1].content, 'msg2');
  });

  it('finds messages by nick', async () => {
    await messages.create({ channel: '#general', nick: 'alice', content: 'msg1' });
    await messages.create({ channel: '#general', nick: 'alice', content: 'msg2' });
    await messages.create({ channel: '#general', nick: 'bob', content: 'msg3' });

    const aliceMsgs = await messages.findByNick('alice');
    assert.strictEqual(aliceMsgs.length, 2);
  });

  it('finds recent messages', async () => {
    await messages.create({ nick: 'a', content: 'old' });
    await messages.create({ nick: 'b', content: 'new' });

    const recent = await messages.findRecent(1);
    assert.strictEqual(recent.length, 1);
  });

  it('searches messages by content', async () => {
    await messages.create({ nick: 'a', content: 'hello world' });
    await messages.create({ nick: 'b', content: 'goodbye world' });
    await messages.create({ nick: 'c', content: 'something else' });

    const results = await messages.search('world');
    assert.strictEqual(results.length, 2);
  });

  it('deletes message by id', async () => {
    const msg = await messages.create({ nick: 'a', content: 'delete me' });
    await messages.deleteById(msg.id);
    const found = await messages.findById(msg.id);
    assert.strictEqual(found, undefined);
  });

  it('deletes messages by channel', async () => {
    await messages.create({ channel: '#general', nick: 'a', content: 'msg1' });
    await messages.create({ channel: '#general', nick: 'b', content: 'msg2' });
    await messages.create({ channel: '#other', nick: 'c', content: 'msg3' });

    await messages.deleteByChannel('#general');
    assert.strictEqual(await messages.count(), 1);
  });

  it('counts messages', async () => {
    assert.strictEqual(await messages.count(), 0);
    await messages.create({ nick: 'a', content: 'msg' });
    assert.strictEqual(await messages.count(), 1);
  });

  it('counts messages by channel', async () => {
    await messages.create({ channel: '#general', nick: 'a', content: 'msg1' });
    await messages.create({ channel: '#general', nick: 'b', content: 'msg2' });
    await messages.create({ channel: '#other', nick: 'c', content: 'msg3' });

    assert.strictEqual(await messages.countByChannel('#general'), 2);
    assert.strictEqual(await messages.countByChannel('#other'), 1);
  });
});

describe('ChannelRepository', () => {
  let db: DatabaseConnection;
  let channels: ChannelRepository;

  beforeEach(async () => {
    resetDatabase();
    try { unlinkSync(TEST_DB); } catch { /* ignore */ }
    db = new DatabaseConnection(TEST_DB);
    await db.init();
    channels = new ChannelRepository(db);
  });

  afterEach(async () => {
    await db.close();
    try { unlinkSync(TEST_DB); } catch { /* ignore */ }
  });

  it('creates a channel', async () => {
    const ch = await channels.create({ networkId: 1, name: '#general' });
    assert.strictEqual(ch.name, '#general');
    assert.ok(ch.id > 0);
    assert.ok(ch.created_at > 0);
  });

  it('creates a channel with topic', async () => {
    const ch = await channels.create({ networkId: 1, name: '#general', topic: 'General chat' });
    assert.strictEqual(ch.topic, 'General chat');
  });

  it('finds channel by id', async () => {
    const created = await channels.create({ networkId: 1, name: '#test' });
    const found = await channels.findById(created.id);
    assert.ok(found);
    assert.strictEqual(found!.name, '#test');
  });

  it('finds channel by name', async () => {
    await channels.create({ networkId: 1, name: '#general' });
    const found = await channels.findByName('#general');
    assert.ok(found);
    assert.strictEqual(found!.name, '#general');
  });

  it('finds all channels', async () => {
    await channels.create({ networkId: 1, name: '#alpha' });
    await channels.create({ networkId: 1, name: '#beta' });

    const all = await channels.findAll();
    assert.strictEqual(all.length, 2);
  });

  it('updates channel topic', async () => {
    const created = await channels.create({ networkId: 1, name: '#general' });
    const updated = await channels.update(created.id, { topic: 'New topic' });
    assert.strictEqual(updated!.topic, 'New topic');
  });

  it('updates topic by name', async () => {
    await channels.create({ networkId: 1, name: '#general' });
    await channels.updateTopic(1, '#general', 'Updated topic');
    const found = await channels.findByName('#general');
    assert.strictEqual(found!.topic, 'Updated topic');
  });

  it('deletes channel by id', async () => {
    const ch = await channels.create({ networkId: 1, name: '#temp' });
    await channels.deleteById(ch.id);
    assert.strictEqual(await channels.findById(ch.id), undefined);
  });

  it('deletes channel by name', async () => {
    await channels.create({ networkId: 1, name: '#temp' });
    await channels.deleteByName('#temp');
    assert.strictEqual(await channels.findByName('#temp'), undefined);
  });

  it('counts channels', async () => {
    assert.strictEqual(await channels.count(), 0);
    await channels.create({ networkId: 1, name: '#general' });
    assert.strictEqual(await channels.count(), 1);
  });
});

describe('UserRepository', () => {
  let db: DatabaseConnection;
  let users: UserRepository;

  beforeEach(async () => {
    resetDatabase();
    try { unlinkSync(TEST_DB); } catch { /* ignore */ }
    db = new DatabaseConnection(TEST_DB);
    await db.init();
    users = new UserRepository(db);
  });

  afterEach(async () => {
    await db.close();
    try { unlinkSync(TEST_DB); } catch { /* ignore */ }
  });

  it('creates a user', async () => {
    const user = await users.create({ nick: 'alice' });
    assert.strictEqual(user.nick, 'alice');
    assert.ok(user.id > 0);
    assert.ok(user.created_at > 0);
  });

  it('creates a user with all fields', async () => {
    const user = await users.create({
      nick: 'alice',
      username: 'aliceuser',
      hostname: 'example.com',
      realname: 'Alice Smith',
      password_hash: 'hash123',
    });

    assert.strictEqual(user.username, 'aliceuser');
    assert.strictEqual(user.hostname, 'example.com');
    assert.strictEqual(user.realname, 'Alice Smith');
    assert.strictEqual(user.password_hash, 'hash123');
  });

  it('finds user by id', async () => {
    const created = await users.create({ nick: 'bob' });
    const found = await users.findById(created.id);
    assert.ok(found);
    assert.strictEqual(found!.nick, 'bob');
  });

  it('finds user by nick', async () => {
    await users.create({ nick: 'charlie' });
    const found = await users.findByNick('charlie');
    assert.ok(found);
    assert.strictEqual(found!.nick, 'charlie');
  });

  it('finds all users', async () => {
    await users.create({ nick: 'alice' });
    await users.create({ nick: 'bob' });

    const all = await users.findAll();
    assert.strictEqual(all.length, 2);
  });

  it('updates user fields', async () => {
    const created = await users.create({ nick: 'alice' });
    const updated = await users.update(created.id, {
      realname: 'Alice Updated',
      hostname: 'newhost.com',
    });

    assert.strictEqual(updated!.realname, 'Alice Updated');
    assert.strictEqual(updated!.hostname, 'newhost.com');
  });

  it('updates user by nick', async () => {
    await users.create({ nick: 'alice' });
    await users.updateByNick('alice', { realname: 'Updated Name' });
    const found = await users.findByNick('alice');
    assert.strictEqual(found!.realname, 'Updated Name');
  });

  it('deletes user by id', async () => {
    const user = await users.create({ nick: 'temp' });
    await users.deleteById(user.id);
    assert.strictEqual(await users.findById(user.id), undefined);
  });

  it('deletes user by nick', async () => {
    await users.create({ nick: 'temp' });
    await users.deleteByNick('temp');
    assert.strictEqual(await users.findByNick('temp'), undefined);
  });

  it('counts users', async () => {
    assert.strictEqual(await users.count(), 0);
    await users.create({ nick: 'alice' });
    assert.strictEqual(await users.count(), 1);
  });
});

describe('UploadRepository', () => {
  let db: DatabaseConnection;
  let uploads: UploadRepository;

  beforeEach(async () => {
    resetDatabase();
    try { unlinkSync(TEST_DB); } catch { /* ignore */ }
    db = new DatabaseConnection(TEST_DB);
    await db.init();
    uploads = new UploadRepository(db);
  });

  afterEach(async () => {
    await db.close();
    try { unlinkSync(TEST_DB); } catch { /* ignore */ }
  });

  it('creates an upload', async () => {
    const upload = await uploads.create({
      filename: 'abc123.png',
      originalName: 'screenshot.png',
      mimeType: 'image/png',
      size: 12345,
      uploadedBy: 'alice',
      channel: '#general',
    });

    assert.strictEqual(upload.filename, 'abc123.png');
    assert.strictEqual(upload.original_name, 'screenshot.png');
    assert.strictEqual(upload.mime_type, 'image/png');
    assert.strictEqual(upload.size, 12345);
    assert.strictEqual(upload.uploaded_by, 'alice');
    assert.strictEqual(upload.channel, '#general');
    assert.ok(upload.id > 0);
    assert.ok(upload.uploaded_at > 0);
  });

  it('creates an upload without optional fields', async () => {
    const upload = await uploads.create({
      filename: 'test.txt',
      originalName: 'test.txt',
      mimeType: 'text/plain',
      size: 100,
    });

    assert.strictEqual(upload.uploaded_by, null);
    assert.strictEqual(upload.channel, null);
  });

  it('finds upload by id', async () => {
    const created = await uploads.create({
      filename: 'findme.jpg',
      originalName: 'findme.jpg',
      mimeType: 'image/jpeg',
      size: 5000,
    });

    const found = await uploads.findById(created.id);
    assert.ok(found);
    assert.strictEqual(found!.filename, 'findme.jpg');
  });

  it('finds upload by filename', async () => {
    await uploads.create({
      filename: 'byname.gif',
      originalName: 'byname.gif',
      mimeType: 'image/gif',
      size: 2000,
    });

    const found = await uploads.findByFilename('byname.gif');
    assert.ok(found);
    assert.strictEqual(found!.mime_type, 'image/gif');
  });

  it('finds uploads by channel', async () => {
    await uploads.create({ filename: 'a.png', originalName: 'a.png', mimeType: 'image/png', size: 100, channel: '#general' });
    await uploads.create({ filename: 'b.png', originalName: 'b.png', mimeType: 'image/png', size: 200, channel: '#general' });
    await uploads.create({ filename: 'c.png', originalName: 'c.png', mimeType: 'image/png', size: 300, channel: '#other' });

    const general = await uploads.findByChannel('#general');
    assert.strictEqual(general.length, 2);
  });

  it('finds recent uploads', async () => {
    await uploads.create({ filename: 'old.png', originalName: 'old.png', mimeType: 'image/png', size: 100 });
    await uploads.create({ filename: 'new.png', originalName: 'new.png', mimeType: 'image/png', size: 200 });

    const recent = await uploads.findRecent(1);
    assert.strictEqual(recent.length, 1);
  });

  it('deletes upload by id', async () => {
    const upload = await uploads.create({ filename: 'del.png', originalName: 'del.png', mimeType: 'image/png', size: 100 });
    await uploads.deleteById(upload.id);
    const found = await uploads.findById(upload.id);
    assert.strictEqual(found, undefined);
  });

  it('counts uploads', async () => {
    assert.strictEqual(await uploads.count(), 0);
    await uploads.create({ filename: 'a.png', originalName: 'a.png', mimeType: 'image/png', size: 100 });
    assert.strictEqual(await uploads.count(), 1);
  });

  it('counts uploads by channel', async () => {
    await uploads.create({ filename: 'a.png', originalName: 'a.png', mimeType: 'image/png', size: 100, channel: '#general' });
    await uploads.create({ filename: 'b.png', originalName: 'b.png', mimeType: 'image/png', size: 200, channel: '#general' });
    await uploads.create({ filename: 'c.png', originalName: 'c.png', mimeType: 'image/png', size: 300, channel: '#other' });

    assert.strictEqual(await uploads.countByChannel('#general'), 2);
    assert.strictEqual(await uploads.countByChannel('#other'), 1);
  });
});

describe('Integration', () => {
  let db: DatabaseConnection;
  let messages: MessageRepository;
  let channels: ChannelRepository;
  let users: UserRepository;
  let uploads: UploadRepository;

  beforeEach(async () => {
    resetDatabase();
    try { unlinkSync(TEST_DB); } catch { /* ignore */ }
    db = new DatabaseConnection(TEST_DB);
    await db.init();
    messages = new MessageRepository(db);
    channels = new ChannelRepository(db);
    users = new UserRepository(db);
    uploads = new UploadRepository(db);
  });

  afterEach(async () => {
    await db.close();
    try { unlinkSync(TEST_DB); } catch { /* ignore */ }
  });

  it('persists full IRC workflow', async () => {
    const user = await users.create({
      nick: 'alice',
      username: 'aliceuser',
      hostname: 'example.com',
      realname: 'Alice Smith',
    });

    const channel = await channels.create({ networkId: 1,
      name: '#general',
      topic: 'General discussion',
    });

    const msg1 = await messages.create({
      channel: channel.name,
      nick: user.nick,
      content: 'Hello everyone!',
      command: 'PRIVMSG',
    });

    const msg2 = await messages.create({
      channel: channel.name,
      nick: 'bob',
      content: 'Hi alice!',
      command: 'PRIVMSG',
    });

    const history = await messages.findByChannel('#general');
    assert.strictEqual(history.length, 2);
    assert.strictEqual(history[0].content, 'Hello everyone!');
    assert.strictEqual(history[1].content, 'Hi alice!');

    assert.strictEqual(await messages.count(), 2);
    assert.strictEqual(await channels.count(), 1);
    assert.strictEqual(await users.count(), 1);

    await channels.deleteByName('#general');
    assert.strictEqual(await channels.count(), 0);
  });

  it('persists file upload workflow', async () => {
    const channel = await channels.create({ networkId: 1, name: '#general', topic: 'General' });
    const user = await users.create({ nick: 'alice' });

    const upload = await uploads.create({
      filename: 'file123.png',
      originalName: 'screenshot.png',
      mimeType: 'image/png',
      size: 45678,
      uploadedBy: user.nick,
      channel: channel.name,
    });

    assert.strictEqual(upload.filename, 'file123.png');
    assert.strictEqual(upload.uploaded_by, 'alice');
    assert.strictEqual(upload.channel, '#general');

    const byChannel = await uploads.findByChannel('#general');
    assert.strictEqual(byChannel.length, 1);
    assert.strictEqual(byChannel[0].original_name, 'screenshot.png');

    assert.strictEqual(await uploads.count(), 1);
    assert.strictEqual(await uploads.countByChannel('#general'), 1);
  });
});

describe('Database concurrency and integrity regressions', () => {
  let tempDir: string;
  let db: DatabaseConnection;
  let messages: MessageRepository;
  let channels: ChannelRepository;
  let users: UserRepository;
  let networks: NetworkRepository;
  let uploads: UploadRepository;

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'vhs-irc-db-'));
    db = new DatabaseConnection(join(tempDir, 'test.db'));
    await db.init();
    messages = new MessageRepository(db);
    channels = new ChannelRepository(db);
    users = new UserRepository(db);
    networks = new NetworkRepository(db);
    uploads = new UploadRepository(db);
  });

  afterEach(async () => {
    await db.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('returns the correct row for concurrent message inserts', async () => {
    const created = await Promise.all([
      messages.create({ nick: 'u1', content: 'first', channel: '#a' }),
      messages.create({ nick: 'u2', content: 'second', channel: '#a' }),
      messages.create({ nick: 'u3', content: 'third', channel: '#a' }),
      messages.create({ nick: 'u4', content: 'fourth', channel: '#a' }),
    ]);

    assert.deepStrictEqual(created.map((m) => m.content), ['first', 'second', 'third', 'fourth']);
    assert.deepStrictEqual(created.map((m) => m.nick), ['u1', 'u2', 'u3', 'u4']);
    assert.strictEqual(new Set(created.map((m) => m.id)).size, 4);
  });

  it('returns the correct rows for concurrent inserts in other repositories', async () => {
    const usersCreated = await Promise.all([
      users.create({ nick: 'u1' }),
      users.create({ nick: 'u2' }),
      users.create({ nick: 'u3' }),
    ]);
    assert.deepStrictEqual(usersCreated.map((u) => u.nick), ['u1', 'u2', 'u3']);

    const uploadsCreated = await Promise.all([
      uploads.create({ filename: 'f1.png', originalName: 'f1.png', mimeType: 'image/png', size: 1 }),
      uploads.create({ filename: 'f2.png', originalName: 'f2.png', mimeType: 'image/png', size: 2 }),
    ]);
    assert.deepStrictEqual(uploadsCreated.map((u) => u.filename), ['f1.png', 'f2.png']);

    const nets = await Promise.all([
      networks.create({ name: 'net1', host: 'h1', port: 6667, nick: 'n' }),
      networks.create({ name: 'net2', host: 'h2', port: 6667, nick: 'n' }),
    ]);
    assert.deepStrictEqual(nets.map((n) => n.name), ['net1', 'net2']);

    const chans = await Promise.all([
      channels.create({ networkId: nets[0].id, name: '#one' }),
      channels.create({ networkId: nets[0].id, name: '#two' }),
    ]);
    assert.deepStrictEqual(chans.map((c) => c.name), ['#one', '#two']);
  });

  it('cascades network deletion to its channels and messages without touching other networks', async () => {
    const net1 = await networks.create({ name: 'net1', host: 'h1', port: 6667, nick: 'n' });
    const net2 = await networks.create({ name: 'net2', host: 'h2', port: 6667, nick: 'n' });

    await channels.create({ networkId: net1.id, name: '#a' });
    await channels.create({ networkId: net2.id, name: '#b' });
    await messages.create({ networkId: net1.id, channel: '#a', nick: 'u', content: 'n1 msg' });
    await messages.create({ networkId: net2.id, channel: '#b', nick: 'u', content: 'n2 msg' });

    await networks.deleteById(net1.id);

    assert.strictEqual(await channels.countByNetwork(net1.id), 0);
    assert.strictEqual(await channels.countByNetwork(net2.id), 1);
    assert.strictEqual((await messages.findByNetwork(net1.id)).length, 0);
    assert.strictEqual((await messages.findByNetwork(net2.id)).length, 1);

    await networks.deleteByName('net2');
    assert.strictEqual(await channels.count(), 0);
    assert.strictEqual(await messages.count(), 0);
  });

  it('treats LIKE wildcards literally in message search', async () => {
    await messages.create({ nick: 'a', content: '100% done' });
    await messages.create({ nick: 'a', content: '100x done' });
    await messages.create({ nick: 'a', content: 'a_b test' });
    await messages.create({ nick: 'a', content: 'axb test' });

    const percent = await messages.search('100%');
    assert.strictEqual(percent.length, 1);
    assert.strictEqual(percent[0].content, '100% done');

    const underscore = await messages.search('a_b');
    assert.strictEqual(underscore.length, 1);
    assert.strictEqual(underscore[0].content, 'a_b test');
  });

  it('orders messages deterministically within the same timestamp', async () => {
    await messages.create({ nick: 'a', channel: '#c', content: 'm1', timestamp: 1000 });
    await messages.create({ nick: 'a', channel: '#c', content: 'm2', timestamp: 1000 });
    await messages.create({ nick: 'a', channel: '#c', content: 'm3', timestamp: 1000 });

    const channelHistory = await messages.findByChannel('#c');
    assert.deepStrictEqual(channelHistory.map((m) => m.content), ['m1', 'm2', 'm3']);

    const recent = await messages.findRecent(3);
    assert.deepStrictEqual(recent.map((m) => m.content), ['m3', 'm2', 'm1']);
  });
});

describe('ChannelRepository cross-network isolation', () => {
  let db: DatabaseConnection;
  let channels: ChannelRepository;
  let messages: MessageRepository;
  let networks: NetworkRepository;

  beforeEach(async () => {
    db = new DatabaseConnection(':memory:');
    await db.init();
    channels = new ChannelRepository(db);
    messages = new MessageRepository(db);
    networks = new NetworkRepository(db);
  });

  afterEach(async () => {
    await db.close();
  });

  async function twoNetworksWithChannel(name: string) {
    const netA = await networks.create({ name: 'net-a', host: '127.0.0.1', port: 6667, nick: 'botA' });
    const netB = await networks.create({ name: 'net-b', host: '127.0.0.1', port: 6667, nick: 'botB' });
    const chA = await channels.create({ networkId: netA.id, name, topic: 'topic on A' });
    const chB = await channels.create({ networkId: netB.id, name, topic: 'topic on B' });
    await messages.create({ networkId: netA.id, channel: name, nick: 'alice', content: 'msg A1' });
    await messages.create({ networkId: netA.id, channel: name, nick: 'alice', content: 'msg A2' });
    await messages.create({ networkId: netB.id, channel: name, nick: 'bob', content: 'msg B1' });
    await messages.create({ networkId: netB.id, channel: name, nick: 'bob', content: 'msg B2' });
    return { netA, netB, chA, chB };
  }

  it('scopes findByName to networkId when provided', async () => {
    const { netB, chB } = await twoNetworksWithChannel('#shared');

    const foundB = await channels.findByName('#shared', netB.id);
    assert.ok(foundB);
    assert.strictEqual(foundB!.id, chB.id);
    assert.strictEqual(foundB!.network_id, netB.id);
    assert.strictEqual(foundB!.topic, 'topic on B');
  });

  it('deletes by name only on the specified network and cleans up its messages', async () => {
    const { netA, netB } = await twoNetworksWithChannel('#shared');

    await channels.deleteByName('#shared', netB.id);

    assert.strictEqual(await channels.findByNetworkAndName(netB.id, '#shared'), undefined);
    assert.ok(await channels.findByNetworkAndName(netA.id, '#shared'));

    const messagesA = await messages.findByNetwork(netA.id, 100);
    assert.strictEqual(messagesA.length, 2);
    const messagesB = await messages.findByNetwork(netB.id, 100);
    assert.strictEqual(messagesB.length, 0);
  });

  it('does not delete same-named channels across all networks on unscoped deleteByName', async () => {
    await twoNetworksWithChannel('#general');
    assert.strictEqual(await channels.count(), 2);

    await channels.deleteByName('#general');

    assert.strictEqual(await channels.count(), 1);
    assert.strictEqual((await channels.findAll()).length, 1);
  });

  it('deletes only the target channel messages on deleteById without touching other networks', async () => {
    const { netA, netB, chA, chB } = await twoNetworksWithChannel('#general');
    await messages.create({ channel: '#general', nick: 'global', content: 'unscoped message' });

    await channels.deleteById(chA.id);

    assert.strictEqual(await channels.findById(chA.id), undefined);
    assert.ok(await channels.findById(chB.id));

    assert.strictEqual((await messages.findByNetwork(netA.id, 100)).length, 0);
    assert.strictEqual((await messages.findByNetwork(netB.id, 100)).length, 2);
    assert.strictEqual(await messages.count(), 3);

    await channels.deleteById(chA.id);
    assert.strictEqual(await channels.count(), 1);
  });

  it('rolls back message deletions if channel deletion fails and leaves the connection usable', async () => {
    const { netA, chA } = await twoNetworksWithChannel('#general');

    const originalRun = db.run.bind(db);
    db.run = (sql: string, params: unknown[] = []) => {
      if (sql.includes('DELETE FROM channels')) {
        return Promise.reject(new Error('forced channel delete failure'));
      }
      return originalRun(sql, params);
    };

    try {
      await assert.rejects(channels.deleteById(chA.id), /forced channel delete failure/);
    } finally {
      db.run = originalRun;
    }

    assert.ok(await channels.findById(chA.id));
    assert.strictEqual((await messages.findByNetwork(netA.id, 100)).length, 2);

    await channels.deleteById(chA.id);
    assert.strictEqual(await channels.findById(chA.id), undefined);
    assert.strictEqual((await messages.findByNetwork(netA.id, 100)).length, 0);
  });
});
