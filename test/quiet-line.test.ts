import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { Cnct, memoryTokenStore, type CnctChatClient } from '../src/index.js';
import { startMockCnct, type MockCnct } from './support/server.js';

/**
 * A line that has died without either end being told: the phone changed networks, or slept past what
 * the carrier keeps open. The socket still says it is open, HTTP works, and nothing arrives.
 */

let cnct: MockCnct;
const chats: CnctChatClient[] = [];
const lines: Line[] = [];
/** Every line opened from here on is dead from the start. */
let allDead = false;

/** A real socket that can be cut off: nothing out, nothing in, and no word that anything is wrong. */
class Line {
  cut = false;
  sent: string[] = [];
  private readonly ws: WebSocket;

  constructor(url: string, dead = false) {
    this.cut = dead;
    this.ws = new WebSocket(url);
    // `ws` throws an error nobody listens to, and a cut line passes none on.
    this.ws.on('error', () => {});
    lines.push(this);
  }

  get readyState() {
    return this.ws.readyState;
  }

  addEventListener(type: string, handler: (event: never) => void) {
    this.ws.addEventListener(type as 'message', (event) => {
      if (!this.cut) handler(event as never);
    });
  }

  send(frame: string) {
    this.sent.push(frame);
    if (!this.cut) this.ws.send(frame);
  }

  close(code?: number, reason?: string) {
    this.ws.close(code, reason);
  }
}

const inRealTime = globalThis.setTimeout;
/** Lets the server answer. The client's own clock stands still meanwhile. */
const answer = () => new Promise((resolve) => inRealTime(resolve, 60));
const pass = async (ms: number) => {
  await vi.advanceTimersByTimeAsync(ms);
  await answer();
};

const pings = (line: Line) => line.sent.filter((frame) => frame.includes('"ping"')).length;

const started = async (options: { deadAtFirst?: boolean } = {}) => {
  let first = true;
  const chat = new Cnct({
    baseUrl: cnct.baseUrl,
    WebSocket: (url: string) => {
      const line = new Line(url, allDead || (Boolean(options.deadAtFirst) && first));
      first = false;
      return line as unknown as globalThis.WebSocket;
    },
  }).chat('inbox-public-key', { tokenStore: memoryTokenStore() });
  chats.push(chat);
  const heard: string[] = [];
  for (const event of ['connected', 'disconnected', 'closed'] as const)
    chat.on(event, () => void heard.push(event));
  await chat.start({ displayName: 'Layla' });
  await answer();
  return { chat, heard };
};

beforeEach(async () => {
  cnct = await startMockCnct();
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
  });
});

afterEach(async () => {
  chats.splice(0).forEach((chat) => chat.disconnect());
  lines.splice(0);
  allDead = false;
  vi.useRealTimers();
  await cnct.close();
});

describe('a line that has gone quiet', () => {
  it('is replaced once a ping goes unanswered, and what was missed is there', async () => {
    const { chat, heard } = await started();
    lines[0]!.cut = true;
    cnct.push({
      type: 'chat.message',
      payload: {
        message: {
          id: 'missed',
          speaker: 'OPERATOR',
          body: 'Hello, this is Sara.',
          createdAt: '2026-09-19T08:05:00.000Z',
        },
      },
    });
    await pass(25_000);
    expect(chat.state.status).toBe('live');

    await pass(10_000);
    expect(heard).toEqual(['connected', 'disconnected']);
    await pass(1_000);

    expect(lines).toHaveLength(2);
    expect(chat.state.status).toBe('live');
    expect(chat.state.messages.map((m) => m.body)).toContain('Hello, this is Sara.');
    expect(heard).toEqual(['connected', 'disconnected', 'connected']);
  });

  it('is left alone while the server answers, however long the chat goes on', async () => {
    const { chat } = await started();
    for (let minute = 0; minute < 8; minute += 1) await pass(25_000);
    expect(lines).toHaveLength(1);
    expect(pings(lines[0]!)).toBe(8);
    expect(chat.state.status).toBe('live');
  });

  it('costs a message nothing but time: it goes again on the next line, once and in order', async () => {
    const { chat, heard } = await started();
    lines[0]!.cut = true;
    const first = chat.send('Is anybody there?');
    await pass(10_000);
    // Between the two lines: this one waits as well.
    expect(heard).toEqual(['connected', 'disconnected']);
    const second = chat.send('Hello?');
    expect(chat.state.messages.filter((m) => m.pending)).toHaveLength(2);
    await pass(1_000);

    expect((await first).body).toBe('Is anybody there?');
    expect((await second).body).toBe('Hello?');
    expect(chat.state.messages.map((m) => m.body)).toEqual(['Is anybody there?', 'Hello?']);
    expect(chat.state.messages.some((m) => m.failed || m.pending)).toBe(false);
    expect(cnct.requests.filter((r) => r.path === '/api/chat/public/messages')).toHaveLength(0);
    expect(lines).toHaveLength(2);
  });

  it('fails a message in its own time where no other line opens, and it can be retried', async () => {
    const { chat } = await started();
    lines[0]!.cut = true;
    allDead = true;
    const sending = chat.send('Is anybody there?').catch((error: { code: string }) => error.code);
    await pass(15_000);
    expect(await sending).toBe('timeout');
    allDead = false;
    // The line that never signed in is given up on, and from then on HTTP is what there is.
    await pass(16_000);
    await chat.retry(chat.state.messages.find((m) => m.failed)!.clientKey!);
    expect(chat.state.messages.map((m) => m.body)).toEqual(['Is anybody there?']);
  });

  it('leaves messages to HTTP on a network that swallows every socket', async () => {
    allDead = true;
    const { chat } = await started();
    for (const body of ['One', 'Two', 'Three']) {
      expect((await chat.send(body)).body).toBe(body);
      await pass(21_000);
    }
    expect(chat.state.status).not.toBe('live');
  });

  it('reloads until it works, for what was missed is nowhere else', async () => {
    const { chat } = await started();
    lines[0]!.cut = true;
    cnct.push({
      type: 'chat.message',
      payload: {
        message: {
          id: 'missed',
          speaker: 'OPERATOR',
          body: 'Hello, this is Sara.',
          createdAt: '2026-09-19T08:05:00.000Z',
        },
      },
    });
    cnct.stub('GET /api/chat/public/session', { status: 503, body: { error: 'No.' } });
    await pass(36_000);
    expect(chat.state.status).toBe('live');
    expect(chat.state.messages).toHaveLength(0);
    await pass(1_000);
    expect(chat.state.messages.map((m) => m.body)).toEqual(['Hello, this is Sara.']);
  });

  it('is not what a server slow to store a message has: that send times out and the line stays', async () => {
    const { chat, heard } = await started();
    cnct.unanswered.push('Take your time');
    const sending = chat.send('Take your time').catch((error: { code: string }) => error.code);
    await pass(15_000);
    expect(await sending).toBe('timeout');
    await pass(5_000);
    expect(lines).toHaveLength(1);
    expect(heard).toEqual(['connected']);
  });

  it('is replaced by resume() at once when nothing has been heard for longer than a ping takes', async () => {
    const { chat } = await started();
    lines[0]!.cut = true;
    // Asleep: the clock moved and no timer ran.
    vi.setSystemTime(Date.now() + 5 * 60_000);
    await chat.resume();
    await answer();
    expect(lines).toHaveLength(2);
    await chat.send('Back again');
    expect(chat.state.messages.at(-1)).toMatchObject({ body: 'Back again' });
  });

  it('is replaced by resume() even where reading the session back fails', async () => {
    const { chat } = await started();
    lines[0]!.cut = true;
    vi.setSystemTime(Date.now() + 5 * 60_000);
    cnct.stub('GET /api/chat/public/session', { status: 503, body: { error: 'No.' } });
    await expect(chat.resume()).rejects.toThrow();
    await pass(1_000);
    expect(lines).toHaveLength(2);
    expect(chat.state.status).toBe('live');
  });

  it('is asked about by resume() when it was heard from a moment ago', async () => {
    const { chat } = await started();
    await chat.resume();
    await answer();
    expect(pings(lines[0]!)).toBe(1);
    await pass(10_000);
    expect(lines).toHaveLength(1);

    lines[0]!.cut = true;
    await chat.resume();
    await pass(10_000);
    await pass(1_000);
    expect(lines).toHaveLength(2);
    expect(chat.state.status).toBe('live');
  });

  it('is given up on when it never signs in', async () => {
    const { chat } = await started({ deadAtFirst: true });
    expect(chat.state.status).toBe('connecting');
    await pass(20_000);
    await pass(1_000);
    expect(lines).toHaveLength(2);
    expect(chat.state.status).toBe('live');
  });

  it('is not asked anything after disconnect()', async () => {
    const { chat } = await started();
    lines[0]!.cut = true;
    await pass(25_000);
    chat.disconnect();
    await pass(60_000);
    expect(lines).toHaveLength(1);
  });
});
