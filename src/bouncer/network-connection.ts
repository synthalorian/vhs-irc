import { Socket, connect, isIP } from 'net';
import { connect as tlsConnect } from 'tls';
import { IrcMessage } from '../irc/types';
import { parseBuffer, serializeMessage } from '../irc/index';

export type NetworkConnectionState =
  | 'disconnected'
  | 'connecting'
  | 'connected'
  | 'registered'
  | 'reconnecting';

export interface NetworkConfig {
  id: number;
  name: string;
  host: string;
  port: number;
  tls: boolean;
  nick: string;
  username?: string;
  realname?: string;
  password?: string;
}

export interface NetworkConnectionEvents {
  onConnect: () => void;
  onDisconnect: () => void;
  onMessage: (msg: IrcMessage) => void;
  onError: (err: Error) => void;
  onRawLine: (line: string) => void;
}

export class NetworkConnection {
  private socket: Socket | null = null;
  private state: NetworkConnectionState = 'disconnected';
  private buffer = '';
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempts = 0;
  private readonly maxReconnectDelay = 30000;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private connectTimeout: ReturnType<typeof setTimeout> | null = null;
  private currentNick: string;
  private disconnecting = false;
  public readonly channels = new Set<string>();

  constructor(
    public readonly config: NetworkConfig,
    private events: NetworkConnectionEvents
  ) {
    this.currentNick = config.nick;
  }

  get id(): number {
    return this.config.id;
  }

  get name(): string {
    return this.config.name;
  }

  get nick(): string {
    return this.currentNick;
  }

  get connectionState(): NetworkConnectionState {
    return this.state;
  }

  get isConnected(): boolean {
    return this.state === 'connected' || this.state === 'registered';
  }

  get isRegistered(): boolean {
    return this.state === 'registered';
  }

  connect(): void {
    if (this.state === 'connecting' || this.state === 'connected' || this.state === 'registered') {
      return;
    }

    this.disconnecting = false;
    this.clearReconnect();
    this.clearTimers();
    this.state = 'connecting';
    this.buffer = '';
    this.currentNick = this.config.nick;

    let socket: Socket;
    try {
      socket = this.config.tls
        ? tlsConnect({
            host: this.config.host,
            port: this.config.port,
            servername: isIP(this.config.host) ? undefined : this.config.host,
          })
        : connect({
            host: this.config.host,
            port: this.config.port,
          });
    } catch (err) {
      this.state = 'disconnected';
      this.events.onError(err instanceof Error ? err : new Error(String(err)));
      this.scheduleReconnect();
      return;
    }

    this.socket = socket;
    socket.setEncoding('utf8');

    this.connectTimeout = setTimeout(() => {
      if (this.disconnecting || this.socket !== socket || this.state !== 'connecting') return;
      this.connectTimeout = null;
      this.events.onError(new Error('Connection timeout'));
      socket.destroy();
    }, 2000);

    socket.on('connect', () => {
      if (this.disconnecting || this.socket !== socket) return;
      if (this.connectTimeout) {
        clearTimeout(this.connectTimeout);
        this.connectTimeout = null;
      }
      this.state = 'connected';
      this.reconnectAttempts = 0;
      this.events.onConnect();
      this.sendRegistration();
      this.startPingTimer();
    });

    socket.on('data', (data: string) => {
      if (this.disconnecting || this.socket !== socket) return;
      this.handleData(data);
    });

    socket.on('close', () => {
      if (this.socket !== socket) return;
      this.socket = null;
      if (this.disconnecting) return;
      this.cleanup();
      this.state = 'disconnected';
      this.events.onDisconnect();
      this.scheduleReconnect();
    });

    socket.on('error', (err: Error) => {
      if (this.disconnecting || this.socket !== socket) return;
      if (this.connectTimeout) {
        clearTimeout(this.connectTimeout);
        this.connectTimeout = null;
      }
      this.events.onError(err);
    });
  }

  disconnect(): void {
    this.disconnecting = true;
    this.clearReconnect();
    if (this.socket) {
      const socket = this.socket;
      this.socket = null;
      socket.removeAllListeners();
      socket.destroy();
    }
    this.cleanup();
    this.state = 'disconnected';
  }

  send(msg: IrcMessage): void {
    if (!this.socket || this.socket.destroyed) {
      return;
    }
    const line = serializeMessage(msg);
    this.socket.write(line);
    this.events.onRawLine(`> ${line.trimEnd()}`);
  }

  sendRaw(line: string): void {
    if (!this.socket || this.socket.destroyed) {
      return;
    }
    const clean = line.replace(/\r?\n$/, '');
    if (/[\r\n]/.test(clean)) {
      throw new Error('Raw IRC line cannot contain embedded CR or LF characters');
    }
    this.socket.write(clean + '\r\n');
    this.events.onRawLine(`> ${clean}`);
  }

  join(channel: string): void {
    this.send({ command: 'JOIN', params: [channel] });
    this.channels.add(channel);
  }

  part(channel: string, reason?: string): void {
    const params = reason ? [channel, reason] : [channel];
    this.send({ command: 'PART', params });
    this.channels.delete(channel);
  }

  privmsg(target: string, text: string): void {
    this.send({ command: 'PRIVMSG', params: [target, text] });
  }

  setNick(nick: string): void {
    this.currentNick = nick;
    this.send({ command: 'NICK', params: [nick] });
  }

  private sendRegistration(): void {
    const { password, nick, username, realname } = this.config;

    if (password) {
      this.send({ command: 'PASS', params: [password] });
    }

    this.send({ command: 'NICK', params: [nick] });
    this.send({
      command: 'USER',
      params: [username || nick, '0', '*', realname || nick],
    });
  }

  private handleData(data: string): void {
    this.buffer += data;
    const { messages, remainder } = parseBuffer(this.buffer);
    this.buffer = remainder;

    for (const msg of messages) {
      this.events.onRawLine(`< ${msg.raw || serializeMessage(msg).trimEnd()}`);
      if (msg.command === 'PARSE_ERROR') {
        continue;
      }
      this.handleMessage(msg);
      this.events.onMessage(msg);
    }
  }

  private handleMessage(msg: IrcMessage): void {
    // Track registration completion
    if (msg.command === '001' || msg.command === '002' || msg.command === '003' || msg.command === '004') {
      this.state = 'registered';
      if (msg.command === '001' && msg.params[0]) {
        this.currentNick = msg.params[0];
      }
    }

    // Handle nick changes
    if (msg.command === 'NICK' && this.isSelf(msg)) {
      this.currentNick = msg.params[0] || msg.params[msg.params.length - 1];
    }

    // Handle PING
    if (msg.command === 'PING') {
      this.send({ command: 'PONG', params: msg.params });
    }

    // Handle channel joins/parts from server
    if (msg.command === 'JOIN' && this.isSelf(msg)) {
      const channel = msg.params[0];
      if (channel) this.channels.add(channel);
    }
    if (msg.command === 'PART' && this.isSelf(msg)) {
      const channel = msg.params[0];
      if (channel) this.channels.delete(channel);
    }

    // Handle forced nick change on collision
    if (msg.command === '433' || msg.command === '436') {
      // Nickname is already in use
      this.currentNick = `${this.currentNick}_`;
      this.send({ command: 'NICK', params: [this.currentNick] });
    }
  }

  private isSelf(msg: IrcMessage): boolean {
    return !!msg.prefix?.nick && msg.prefix.nick.toLowerCase() === this.currentNick.toLowerCase();
  }

  private startPingTimer(): void {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    this.pingTimer = setInterval(() => {
      if (this.isConnected) {
        this.send({ command: 'PING', params: [this.config.host] });
      }
    }, 60000);
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer) return;

    const delay = Math.min(5000 * Math.pow(2, this.reconnectAttempts), this.maxReconnectDelay);
    this.reconnectAttempts++;
    this.state = 'reconnecting';

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  private clearReconnect(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private clearTimers(): void {
    if (this.connectTimeout) {
      clearTimeout(this.connectTimeout);
      this.connectTimeout = null;
    }
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  private cleanup(): void {
    this.buffer = '';
    this.channels.clear();
    this.clearReconnect();
    this.clearTimers();
  }
}
