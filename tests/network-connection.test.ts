import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import { createServer, Server, Socket as NetSocket } from 'net';
import { EventEmitter } from 'events';
import tls = require('tls');
import { NetworkConnection, NetworkConfig, NetworkConnectionEvents } from '../src/bouncer/network-connection';
import { IrcMessage } from '../src/irc/types';

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(cond: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error('Timed out waiting for condition');
    }
    await wait(10);
  }
}

function makeEvents(overrides: Partial<NetworkConnectionEvents> = {}): NetworkConnectionEvents {
  return {
    onConnect: () => {},
    onDisconnect: () => {},
    onMessage: (_msg: IrcMessage) => {},
    onError: (_err: Error) => {},
    onRawLine: (_line: string) => {},
    ...overrides,
  };
}

function makeConfig(overrides: Partial<NetworkConfig> = {}): NetworkConfig {
  return {
    id: 1,
    name: 'testnet',
    host: '127.0.0.1',
    port: 6667,
    tls: false,
    nick: 'mynick',
    ...overrides,
  };
}

describe('NetworkConnection', () => {
  let servers: Server[];
  let networks: NetworkConnection[];

  beforeEach(() => {
    servers = [];
    networks = [];
  });

  afterEach(async () => {
    for (const network of networks) {
      network.disconnect();
    }
    for (const server of servers) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  async function startIrcServer(): Promise<{ port: number; serverSockets: NetSocket[]; connectionCount: () => number }> {
    const serverSockets: NetSocket[] = [];
    let count = 0;
    const server = createServer((socket) => {
      count++;
      serverSockets.push(socket);
      socket.on('error', () => {});
      socket.setEncoding('utf8');
      socket.on('data', (chunk: string) => {
        if (chunk.includes('USER ')) {
          socket.write(':server 001 mynick :Welcome\r\n');
        }
      });
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as { port: number }).port;
    return { port, serverSockets, connectionCount: () => count };
  }

  function track(network: NetworkConnection): NetworkConnection {
    networks.push(network);
    return network;
  }

  it('clears pending reconnect timer when connect() is called manually while reconnecting', async () => {
    const srv = await startIrcServer();
    const network = track(new NetworkConnection(makeConfig({ port: srv.port }), makeEvents()));

    network.connect();
    await waitFor(() => network.isRegistered);
    assert.strictEqual(srv.connectionCount(), 1);

    for (const s of srv.serverSockets) s.destroy();
    await waitFor(() => network.connectionState === 'reconnecting');
    assert.ok((network as any).reconnectTimer);

    network.connect();
    assert.strictEqual((network as any).reconnectTimer, null);
    assert.strictEqual(network.connectionState, 'connecting');

    await waitFor(() => network.isRegistered);
    await wait(50);
    assert.strictEqual(srv.connectionCount(), 2);
  });

  it('ignores stale socket close events after a replacement socket is created', async () => {
    const srv = await startIrcServer();
    let disconnects = 0;
    const network = track(
      new NetworkConnection(
        makeConfig({ port: srv.port }),
        makeEvents({
          onDisconnect: () => {
            disconnects++;
          },
        })
      )
    );

    network.connect();
    await waitFor(() => network.isRegistered);

    const oldSocket = (network as any).socket as NetSocket;
    (network as any).state = 'disconnected';
    network.connect();
    await waitFor(() => network.isRegistered);

    oldSocket.destroy();
    await wait(50);

    assert.strictEqual(network.isRegistered, true);
    assert.strictEqual(disconnects, 0);
    assert.strictEqual((network as any).reconnectTimer, null);
    assert.ok((network as any).pingTimer);
  });

  it('emits connection timeout once and reconnects through close handler', async () => {
    const srv = await startIrcServer();
    const errors: string[] = [];
    let disconnects = 0;
    const network = track(
      new NetworkConnection(
        makeConfig({ port: srv.port, host: '10.255.255.1' }),
        makeEvents({
          onError: (err) => errors.push(err.message),
          onDisconnect: () => {
            disconnects++;
          },
        })
      )
    );

    const realSetTimeout = global.setTimeout;
    let capturedTimeout: (() => void) | null = null;
    (global as any).setTimeout = (cb: (...args: unknown[]) => void, ms?: number) => {
      if (ms === 2000) {
        capturedTimeout = cb as () => void;
        return {} as unknown as ReturnType<typeof setTimeout>;
      }
      return realSetTimeout(cb, ms);
    };
    try {
      network.connect();
    } finally {
      global.setTimeout = realSetTimeout;
    }

    const fireTimeout = capturedTimeout as (() => void) | null;
    assert.ok(fireTimeout);
    fireTimeout();

    await waitFor(() => network.connectionState === 'reconnecting');
    assert.deepStrictEqual(errors, ['Connection timeout']);
    assert.strictEqual(disconnects, 1);
    assert.strictEqual((network as any).socket, null);

    network.disconnect();
    assert.strictEqual(network.connectionState, 'disconnected');
  });

  it('does not throw synchronously on invalid port configuration', () => {
    const errors: Error[] = [];
    const network = track(
      new NetworkConnection(
        makeConfig({ port: 99999 }),
        makeEvents({ onError: (err) => errors.push(err) })
      )
    );

    assert.doesNotThrow(() => network.connect());
    assert.strictEqual(errors.length, 1);
    assert.notStrictEqual(network.connectionState, 'connecting');
    network.disconnect();
    assert.strictEqual(network.connectionState, 'disconnected');
  });

  it('escalates nick suffix on repeated 433 collisions and uses 001 nick', () => {
    const sent: IrcMessage[] = [];
    const network = track(new NetworkConnection(makeConfig({ nick: 'mynick' }), makeEvents()));
    (network as any).send = (msg: IrcMessage) => {
      sent.push(msg);
    };

    (network as any).handleMessage({ command: '433', params: ['*', 'mynick', 'in use'] });
    assert.strictEqual(network.nick, 'mynick_');
    (network as any).handleMessage({ command: '433', params: ['*', 'mynick_', 'in use'] });
    assert.strictEqual(network.nick, 'mynick__');
    assert.deepStrictEqual(sent[sent.length - 1].params, ['mynick__']);

    (network as any).handleMessage({ command: '001', params: ['myNICK', 'Welcome'] });
    assert.strictEqual(network.isRegistered, true);
    assert.strictEqual(network.nick, 'myNICK');
  });

  it('tracks self JOIN/PART case-insensitively and clears channels on disconnect', () => {
    const network = track(new NetworkConnection(makeConfig({ nick: 'mynick' }), makeEvents()));

    (network as any).handleMessage({ command: 'JOIN', prefix: { raw: 'MyNick!u@h', nick: 'MyNick' }, params: ['#chan'] });
    assert.deepStrictEqual(Array.from(network.channels), ['#chan']);

    (network as any).handleMessage({ command: 'PART', prefix: { raw: 'MyNick!u@h', nick: 'mynick' }, params: ['#chan'] });
    assert.strictEqual(network.channels.size, 0);

    (network as any).handleMessage({ command: 'JOIN', prefix: { raw: 'MyNick!u@h', nick: 'MyNick' }, params: ['#chan2'] });
    assert.strictEqual(network.channels.size, 1);
    network.disconnect();
    assert.strictEqual(network.channels.size, 0);
  });

  it('connects with TLS when config.tls is enabled', () => {
    const originalTlsConnect = tls.connect;
    const calls: Array<{ host?: string; port?: number; servername?: string }> = [];
    const fakeSocket = new EventEmitter() as EventEmitter & {
      destroyed: boolean;
      setEncoding: () => void;
      write: (data: string) => boolean;
      destroy: () => void;
    };
    fakeSocket.destroyed = false;
    fakeSocket.setEncoding = () => {};
    const written: string[] = [];
    fakeSocket.write = (data: string) => {
      written.push(data);
      return true;
    };
    fakeSocket.destroy = () => {
      fakeSocket.destroyed = true;
    };

    (tls as any).connect = (opts: { host?: string; port?: number; servername?: string }) => {
      calls.push(opts);
      return fakeSocket;
    };

    try {
      const network = track(
        new NetworkConnection(makeConfig({ tls: true, host: 'irc.example.com', port: 6697 }), makeEvents())
      );
      network.connect();
      assert.strictEqual(calls.length, 1);
      assert.strictEqual(calls[0].port, 6697);
      assert.strictEqual(calls[0].host, 'irc.example.com');
      assert.strictEqual(calls[0].servername, 'irc.example.com');

      fakeSocket.emit('connect');
      assert.strictEqual(network.connectionState, 'connected');
      assert.ok(written.some((line) => line.startsWith('NICK mynick')));

      network.disconnect();
      assert.strictEqual(fakeSocket.destroyed, true);
    } finally {
      (tls as any).connect = originalTlsConnect;
    }
  });
});
