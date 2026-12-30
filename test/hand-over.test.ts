import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import {
  Cnct,
  CnctError,
  memoryTokenStore,
  type CnctChatClient,
  type CnctImageTranscoder,
} from '../src/index.js';
import { signUser, startMockCnct, type MockCnct } from './support/server.js';

/**
 * What 1.1 adds: an app whose own assistant answers hands a chat to the team, says which lines are
 * the assistant's, and never loses what is written after a chat has closed.
 */

let cnct: MockCnct;
const chats: CnctChatClient[] = [];

beforeEach(async () => {
  cnct = await startMockCnct();
  cnct.handover = { waiting: false, agentsOnline: true, position: null };
});

afterEach(async () => {
  chats.splice(0).forEach((chat) => chat.disconnect());
  await cnct.close();
});

const settle = () => new Promise((resolve) => setTimeout(resolve, 50));
const until = (true_: () => boolean) => vi.waitFor(() => expect(true_()).toBe(true), 4000);

/** `socket: false` is the moment between connections, when everything goes over HTTP. */
const clientFor = (
  options: {
    socket?: boolean;
    tokenStore?: unknown;
    fetch?: typeof fetch;
    transcoder?: CnctImageTranscoder;
  } = {},
) => {
  const chat = new Cnct({
    baseUrl: cnct.baseUrl,
    ...(options.fetch ? { fetch: options.fetch } : {}),
    WebSocket:
      options.socket === false
        ? () => ({ addEventListener() {}, readyState: 3 }) as unknown as globalThis.WebSocket
        : (url: string) => new WebSocket(url) as unknown as globalThis.WebSocket,
  }).chat('inbox-public-key', {
    tokenStore: (options.tokenStore as never) ?? memoryTokenStore(),
    ...(options.transcoder ? { imageTranscoder: options.transcoder } : {}),
  });
  chats.push(chat);
  return chat;
};

/** `fetch`, with the answers to some requests kept back until they are let go. */
const holding = (which: (url: string, init?: RequestInit) => boolean) => {
  let letGo = () => {};
  const released = new Promise<void>((resolve) => (letGo = resolve));
  let holdingNow = false;
  return {
    hold: () => (holdingNow = true),
    letGo: () => letGo(),
    fetch: (async (url: string, init?: RequestInit) => {
      const response = await fetch(url, init);
      if (holdingNow && which(String(url), init)) await released;
      return response;
    }) as typeof fetch,
  };
};

const started = async (options: { socket?: boolean; fetch?: typeof fetch } = {}) => {
  const chat = clientFor(options);
  await chat.start({ displayName: 'Layla' });
  await settle();
  return chat;
};

/** Everything announced, in order, and every state that was ever on screen. */
const watch = (chat: CnctChatClient) => {
  const said: string[] = [];
  const failed: string[] = [];
  chat.on('closed', () => void said.push('closed'));
  chat.on('conversation', (conversation) => void said.push(`conversation ${conversation?.id}`));
  chat.on('error', (error) => void said.push(`error ${error.code}`));
  chat.on('change', (state) =>
    state.messages.filter((m) => m.failed).forEach((m) => failed.push(m.body)),
  );
  return { said, failed };
};

const asked = (path: string, method = 'POST') =>
  cnct.requests.filter((r) => r.method === method && r.path.split('?')[0] === path);
const sessions = () => asked('/api/chat/public/inbox-public-key/session');
/** Another of the visitor's devices starts the next conversation. */
const moveOn = async () => {
  cnct.endConversation({ silently: true });
  await fetch(`${cnct.baseUrl}/api/chat/public/inbox-public-key/session`, {
    method: 'POST',
    headers: { 'x-chat-token': 'visitor-token-abc' },
  });
};
const file = () => new File([new Uint8Array(20)], 'bill.png', { type: 'image/png' });

describe('handing over to the team', () => {
  it('asks with the reason and the number, and keeps where the customer stands', async () => {
    const chat = await started();
    const { said } = watch(chat);
    expect(chat.canHandOver).toBe(true);
    expect(chat.state.conversation?.withPerson).toBe(false);

    const conversation = await chat.handOver({ reason: ' Wants a refund ', phone: '3311 2233' });

    expect(asked('/api/chat/public/handover')[0]?.body).toEqual({
      reason: 'Wants a refund',
      phone: '3311 2233',
    });
    expect(conversation.handover).toEqual({ waiting: true, agentsOnline: true, position: 3 });
    expect(chat.state.conversation?.handover).toEqual(conversation.handover);
    expect(chat.state.conversation?.withPerson).toBe(true);
    // Merged over what was known rather than put in its place.
    expect(chat.state.conversation?.startedAt).toBe('2026-09-19T08:00:00.000Z');
    expect(said).toEqual(['conversation conv_1']);
  });

  it('needs neither a reason nor a number', async () => {
    const chat = await started();
    await chat.handOver();
    await chat.handOver({ reason: '  ', phone: '' });
    expect(asked('/api/chat/public/handover').map((r) => r.body)).toEqual([{}, {}]);
  });

  it('follows the line as it moves, and forgets it when the chat closes', async () => {
    const chat = await started();
    await chat.handOver();
    cnct.push({
      type: 'chat.conversation.updated',
      payload: {
        status: 'OPEN',
        withPerson: false,
        assignee: null,
        handover: { waiting: true, agentsOnline: false, position: 1 },
      },
    });
    await settle();
    expect(chat.state.conversation?.handover).toEqual({
      waiting: true,
      agentsOnline: false,
      position: 1,
    });

    const atClose = new Promise((resolve) =>
      chat.on('closed', () => resolve(chat.state.conversation?.handover)),
    );
    cnct.endConversation();
    expect(await atClose).toEqual({ waiting: false, agentsOnline: false, position: null });
  });

  /** Asks, and lets the answer through once `meanwhile` has been heard over the socket. */
  const answeredLate = async (meanwhile: () => void) => {
    const late = holding((url) => url.endsWith('/handover'));
    const chat = await started({ fetch: late.fetch });
    late.hold();
    const asking = chat.handOver();
    await until(() => asked('/api/chat/public/handover').length === 1);
    meanwhile();
    await settle();
    late.letGo();
    return { chat, conversation: await asking };
  };

  it('keeps what was announced while its own answer was on the way', async () => {
    const { chat, conversation } = await answeredLate(() => cnct.takeConversation());
    expect(conversation).toMatchObject({
      handover: { waiting: false },
      assignee: { name: 'Sara' },
    });
    expect(chat.state.conversation).toEqual(conversation);
  });

  it('but not what was announced before the team had it', async () => {
    const { chat, conversation } = await answeredLate(() =>
      cnct.push({
        type: 'chat.conversation.updated',
        payload: {
          withPerson: false,
          handover: { waiting: false, agentsOnline: false, position: null },
        },
      }),
    );
    expect(conversation.handover?.position).toBe(3);
    expect(chat.state.conversation?.withPerson).toBe(true);
  });

  it('does not reopen a chat that closed while its answer was on the way', async () => {
    const { chat, conversation } = await answeredLate(() => cnct.endConversation());
    expect(conversation.status).toBe('CLOSED');
    expect(chat.state.conversation).toMatchObject({
      status: 'CLOSED',
      handover: { waiting: false },
    });
  });

  it('is over for the team too once it closes, whatever the server goes on saying', async () => {
    const chat = await started();
    await chat.handOver();
    expect(chat.state.conversation?.withPerson, 'from the hand-over, whatever the wait').toBe(true);
    cnct.takeConversation();
    await until(() => chat.state.conversation?.assignee?.name === 'Sara');
    const closed: unknown[] = [];
    chat.on('change', ({ conversation }) => {
      if (conversation?.status === 'CLOSED') closed.push(conversation.withPerson);
    });
    cnct.endConversation({ silently: true });
    // Found out by a refusal, so no frame said so first.
    await chat.upload(file()).catch(() => {});
    await settle();
    expect(asked('/api/chat/public/conversations/conv_1', 'GET')).toHaveLength(1);
    expect(new Set(closed)).toEqual(new Set([false]));
  });

  it('starts a conversation first where there is none', async () => {
    const chat = clientFor();
    await chat.handOver({ reason: 'Straight to a person' });
    expect(sessions()).toHaveLength(1);
    expect(chat.state.conversation?.handover?.waiting).toBe(true);
  });

  it('starts a new one where the last has closed', async () => {
    const chat = await started();
    const { said } = watch(chat);
    cnct.endConversation({ silently: true });
    const conversation = await chat.handOver();
    expect(conversation.id).toBe('conv_2');
    expect(conversation.handover?.waiting).toBe(true);
    expect(said).toEqual(['closed', 'conversation conv_2', 'conversation conv_2']);
  });

  it('is refused where the inbox does not take one, and the state says so beforehand', async () => {
    cnct.handover = null;
    const chat = await started();
    expect(chat.state.conversation).not.toHaveProperty('handover');
    expect(chat.canHandOver).toBe(false);
    await expect(chat.handOver()).rejects.toMatchObject({ code: 'handover_unavailable' });
    expect(sessions(), 'nothing was started over it').toHaveLength(1);
  });

  it('takes a number given as a number, from a page with no types to stop it', async () => {
    const chat = await started();
    await chat.handOver({ phone: 33112233 as unknown as string, reason: null as never });
    expect(asked('/api/chat/public/handover')[0]?.body).toEqual({ phone: '33112233' });
  });

  it('gives a server older than the call the same answer', async () => {
    const chat = await started();
    cnct.stub('POST /api/chat/public/handover', { status: 404, body: { error: 'Not Found' } });
    await expect(chat.handOver()).rejects.toMatchObject({ code: 'handover_unavailable' });
  });
});

describe('saying who is speaking', () => {
  it.each([
    ['the socket', true],
    ['HTTP', false],
  ])('marks the assistant’s lines over %s, and only those', async (_, socket) => {
    const chat = await started({ socket });
    const seen: unknown[] = [];
    cnct.sockets[0]?.on('message', (data) => {
      const frame = JSON.parse(String(data));
      if (frame.type === 'send') seen.push(frame);
    });

    const sending = chat.send('Your bill is due on Sunday.', { from: 'assistant' });
    expect(chat.state.messages.at(-1)).toMatchObject({ from: 'assistant', pending: true });
    expect(await sending).toMatchObject({ speaker: 'CALLER', from: 'assistant' });
    await chat.send('Thanks');
    await chat.send('Really', { from: 'visitor' });

    const wire = (socket ? seen : asked('/api/chat/public/messages').map((r) => r.body)) as Record<
      string,
      unknown
    >[];
    expect(wire.map((one) => one.from)).toEqual(['assistant', undefined, undefined]);
    expect(chat.state.messages.map((m) => m.from)).toEqual(['assistant', undefined, undefined]);
  });

  it('says it again on a retry', async () => {
    const chat = await started({ socket: false });
    cnct.stub('POST /api/chat/public/messages', { status: 500, body: { error: 'No.' } });
    await expect(
      chat.send('Let me check.', { from: 'assistant', clientKey: 'k1' }),
    ).rejects.toThrow();
    await chat.retry('k1');
    expect(asked('/api/chat/public/messages').map((r) => r.body)).toEqual([
      { body: 'Let me check.', clientKey: 'k1', from: 'assistant' },
      { body: 'Let me check.', clientKey: 'k1', from: 'assistant' },
    ]);
  });
});

describe('writing after the conversation has closed', () => {
  it.each([
    ['the socket', true],
    ['HTTP', false],
  ])('finds out over %s, says so, and sends it to a new one', async (_, socket) => {
    const chat = await started({ socket });
    await chat.send('The first conversation');
    const { said, failed } = watch(chat);
    cnct.endConversation({ silently: true });

    const sending = chat.send('Are you there?', { clientKey: 'k2' });
    const onScreen: boolean[] = [];
    const off = chat.on('change', (state) =>
      onScreen.push(state.messages.some((m) => m.clientKey === 'k2')),
    );
    const message = await sending;
    off();

    expect(message).toMatchObject({ body: 'Are you there?', clientKey: 'k2' });
    expect(chat.state.conversation).toMatchObject({ id: 'conv_2', status: 'OPEN' });
    expect(chat.state.messages.map((m) => m.body)).toEqual(['Are you there?']);
    expect(sessions()).toHaveLength(2);
    expect(said).toEqual(['closed', 'conversation conv_2']);
    expect(failed, 'it never looked like a failure').toEqual([]);
    expect(chat.state.error).toBeNull();
    expect(onScreen.every(Boolean), 'and never left the screen').toBe(true);

    await settle();
    expect(chat.state.status).toBe(socket ? 'live' : 'connecting');
    await chat.send('Still here');
    expect(sessions(), 'the next one goes where this one did').toHaveLength(2);
  });

  it('does not ask the old conversation once it is known to be over', async () => {
    const chat = await started();
    cnct.endConversation();
    await settle();
    expect(chat.state.status).toBe('ended');
    const { said } = watch(chat);
    const old: string[] = [];
    cnct.sockets[0]?.on('message', (data) => old.push(String(data)));
    await chat.send('One more thing');
    expect(chat.state.conversation?.id).toBe('conv_2');
    expect(said, 'closed was said when it closed').toEqual(['conversation conv_2']);
    expect(asked('/api/chat/public/messages')).toHaveLength(1);
    expect(old).toEqual([]);
  });

  it.each([
    ['known', false],
    ['found out', true],
  ])('starts one conversation for several messages at once: %s', async (_, silently) => {
    const chat = await started();
    const { said, failed } = watch(chat);
    cnct.endConversation({ silently });
    if (!silently) await settle();
    await Promise.all([
      chat.send('My bill is wrong'),
      chat.send('Let me look at that.', { from: 'assistant' }),
      chat.send('Hello?'),
    ]);
    expect(sessions()).toHaveLength(2);
    expect(chat.state.messages.map((m) => m.body).sort()).toEqual([
      'Hello?',
      'Let me look at that.',
      'My bill is wrong',
    ]);
    expect(said).toEqual(
      silently
        ? ['closed', 'conversation conv_2']
        : ['conversation conv_1', 'closed', 'conversation conv_2'],
    );
    expect(failed).toEqual([]);
  });

  it('joins the conversation another message has begun, when its own refusal comes late', async () => {
    const late = holding((_, init) => String(init?.body).includes('Slow'));
    const chat = await started({ socket: false, fetch: late.fetch });
    const { said } = watch(chat);
    cnct.endConversation({ silently: true });
    late.hold();
    const slow = chat.send('Slow');
    await chat.send('Quick');
    expect(chat.state.conversation?.id).toBe('conv_2');
    late.letGo();
    await slow;
    expect(sessions()).toHaveLength(2);
    expect(said).toEqual(['closed', 'conversation conv_2']);
    expect(chat.state.messages.map((m) => m.body).sort()).toEqual(['Quick', 'Slow']);
  });

  it('takes along a message the old connection never answered', async () => {
    const chat = await started();
    const { failed } = watch(chat);
    cnct.unanswered.push('Into the void');
    const unheard = chat.send('Into the void');
    await settle();
    cnct.unanswered.length = 0;
    cnct.endConversation({ silently: true });
    await chat.send('Hello?');
    expect(await unheard).toMatchObject({ body: 'Into the void' });
    expect(failed).toEqual([]);
    expect(chat.state.conversation?.id).toBe('conv_2');
    expect(chat.state.messages).toHaveLength(2);
  });

  it('is not undone by a reading of the old conversation that arrives after', async () => {
    const late = holding((url, init) => url.includes('/public/session') && !init?.method);
    const chat = await started({ socket: false, fetch: late.fetch });
    const { said } = watch(chat);
    cnct.endConversation({ silently: true });
    late.hold();
    const reading = chat.resume();
    await settle();
    await chat.send('Hello?');
    late.letGo();
    await reading;
    expect(chat.state.conversation).toMatchObject({ id: 'conv_2', status: 'OPEN' });
    expect(chat.state.messages.map((m) => m.body)).toEqual(['Hello?']);
    expect(said).toEqual(['closed', 'conversation conv_2']);
  });

  /** Reads the session back, with `meanwhile` heard after the server had already written its answer. */
  const readSlowly = async (
    before: (chat: CnctChatClient) => Promise<unknown>,
    meanwhile: () => void,
  ) => {
    const late = holding((url, init) => url.includes('/public/session') && !init?.method);
    const chat = await started({ fetch: late.fetch });
    await before(chat);
    const { said } = watch(chat);
    cnct.stub('GET /api/chat/public/session', {
      status: 200,
      body: {
        conversation: {
          id: 'conv_1',
          status: 'OPEN',
          withPerson: false,
          assignee: null,
          handover: { waiting: true, agentsOnline: true, position: 3 },
        },
        messages: [],
      },
    });
    late.hold();
    const reading = chat.resume();
    await settle();
    meanwhile();
    await settle();
    late.letGo();
    await reading;
    await settle();
    return { chat, said };
  };

  it('is not reopened by a reading from before it closed', async () => {
    const { chat, said } = await readSlowly(
      // The close alone, with no status before it to be laid over the reading.
      async () => cnct.endConversation({ silently: true }),
      () => cnct.push({ type: 'chat.closed', payload: {} }),
    );
    expect(chat.state).toMatchObject({ status: 'ended', conversation: { status: 'CLOSED' } });
    await chat.send('Hello?');
    expect(said).toEqual(['closed', 'conversation conv_2']);
  });

  it('keeps who took it, over a reading from before they did', async () => {
    const { chat } = await readSlowly(
      (one) => one.handOver(),
      () => cnct.takeConversation(),
    );
    expect(chat.state.conversation).toMatchObject({
      assignee: { name: 'Sara' },
      handover: { waiting: false, position: null },
    });
    // What was said before a reading is not news to it.
    cnct.stub('GET /api/chat/public/session', {
      status: 200,
      body: { conversation: { id: 'conv_1', status: 'OPEN', assignee: null }, messages: [] },
    });
    await chat.resume();
    expect(chat.state.conversation?.assignee).toBeNull();
  });

  it('has no session once another reading has forgotten it', async () => {
    const late = holding((url, init) => url.includes('/public/session') && !init?.method);
    const chat = await started({ socket: false, fetch: late.fetch });
    const expired = { status: 401, body: { error: 'Expired.' } };
    cnct.stub('GET /api/chat/public/session', expired);
    late.hold();
    const both = [chat.resume()];
    await settle();
    cnct.stub('GET /api/chat/public/session', expired);
    both.push(chat.resume());
    await settle();
    late.letGo();
    expect(await Promise.all(both)).toEqual([null, null]);
    expect(chat.hasSession).toBe(false);
  });

  it('goes to a new one when the message and the close cross', async () => {
    const chat = await started();
    const { said, failed } = watch(chat);
    cnct.unanswered.push('And one more thing');
    const crossed = chat.send('And one more thing');
    await settle();
    cnct.unanswered.length = 0;
    // The platform hangs up straight after saying so: no refusal ever comes back.
    cnct.endConversation();
    expect(await crossed).toMatchObject({ body: 'And one more thing' });
    expect(chat.state.conversation?.id).toBe('conv_2');
    expect(said).toEqual(['conversation conv_1', 'closed', 'conversation conv_2']);
    expect(failed).toEqual([]);
  });

  it('does not begin another for a visitor who ended it with something on its way', async () => {
    const chat = await started();
    cnct.unanswered.push('Never mind');
    const sending = chat.send('Never mind').catch((error: CnctError) => error.code);
    await settle();
    await chat.end();
    expect(await sending).toBe('offline');
    expect(chat.state.status).toBe('ended');
    expect(sessions()).toHaveLength(1);
  });

  it('nor where that is refused only after they have ended it', async () => {
    const late = holding((url) => url.endsWith('/messages'));
    const chat = await started({ socket: false, fetch: late.fetch });
    const ended = { status: 409, body: { error: 'This conversation has ended.' } };
    cnct.stub('POST /api/chat/public/messages', ended);
    late.hold();
    const sending = chat
      .send('Never mind', { clientKey: 'k5' })
      .catch((error: CnctError) => error.code);
    await until(() => asked('/api/chat/public/messages').length === 1);
    await chat.end();
    late.letGo();
    expect(await sending).toBe('offline');
    expect(sessions()).toHaveLength(1);
    expect(chat.state.status).toBe('ended');
    // Theirs to send after all, if they want to.
    await chat.retry('k5');
    expect(chat.state.conversation?.id).toBe('conv_2');
  });

  it("still moves a message on where the visitor's own end() did not get through", async () => {
    const chat = await started({ socket: false });
    cnct.stub('POST /api/chat/public/close', { status: 500, body: { error: 'No.' } });
    await expect(chat.end()).rejects.toThrow();
    cnct.endConversation({ silently: true });
    await chat.send('Hello?');
    expect(chat.state.conversation?.id).toBe('conv_2');
  });

  it("announces the visitor's own end() where the answer gets here before the frame", async () => {
    const chat = await started();
    const { said } = watch(chat);
    // Answered with no frame sent yet, which is the order a real network usually gives.
    cnct.endConversation({ silently: true });
    cnct.stub('POST /api/chat/public/close', { status: 200, body: { ok: true } });
    await chat.end();
    expect(said).toEqual(['closed']);
    cnct.endConversation();
    await settle();
    expect(said).toEqual(['closed']);
    expect(chat.state.status).toBe('ended');
  });

  it('and once where the frame gets here first', async () => {
    const late = holding((url) => url.endsWith('/public/close'));
    const chat = await started({ fetch: late.fetch });
    const { said } = watch(chat);
    late.hold();
    const ending = chat.end();
    await until(() => chat.state.status === 'ended');
    late.letGo();
    await ending;
    await settle();
    expect(said.filter((one) => one === 'closed')).toEqual(['closed']);
  });

  it('and what an app writes on hearing it goes to the next conversation', async () => {
    const chat = await started();
    cnct.endConversation({ silently: true });
    cnct.stub('POST /api/chat/public/close', { status: 200, body: { ok: true } });
    const next = new Promise((resolve, reject) => {
      chat.on('closed', () => chat.send('Something else').then(resolve, reject));
    });
    await chat.end();
    expect(await next).toMatchObject({ body: 'Something else' });
    await until(() => chat.state.status === 'live');
    expect(chat.state.conversation).toMatchObject({ id: 'conv_2', status: 'OPEN' });
  });

  it('is not closed by the answer to an end() that the next conversation overtook', async () => {
    const late = holding((url) => url.endsWith('/public/close'));
    const chat = await started({ fetch: late.fetch });
    late.hold();
    const next = new Promise<unknown>((resolve) => {
      chat.on('closed', () => resolve(chat.send('Something else')));
    });
    const ending = chat.end();
    await next;
    late.letGo();
    await ending;
    await settle();
    expect(chat.state).toMatchObject({
      status: 'live',
      conversation: { id: 'conv_2', status: 'OPEN' },
    });
  });

  it('starts yet another where the next one has closed as well by the time it is refused', async () => {
    const late = holding((_, init) => String(init?.body).includes('Slow'));
    const chat = await started({ socket: false, fetch: late.fetch });
    cnct.endConversation({ silently: true });
    late.hold();
    const slow = chat.send('Slow');
    await chat.send('Quick');
    cnct.endConversation({ silently: true });
    await chat.resume();
    expect(chat.state.status).toBe('ended');
    late.letGo();
    expect(await slow).toMatchObject({ body: 'Slow' });
    expect(chat.state.conversation?.id).toBe('conv_3');
  });

  it('follows the visitor when another of their devices has moved on', async () => {
    const chat = await started();
    await moveOn();
    await chat.send('From the first phone');
    expect(chat.state.conversation?.id).toBe('conv_2');
    expect(chat.state.messages.map((m) => m.body)).toEqual(['From the first phone']);
  });

  it('tries once: refused in the new one as well, it fails and can be retried', async () => {
    const chat = await started({ socket: false });
    const refusals: string[] = [];
    chat.on('change', () => {
      // Closed again the moment it opens.
      if (chat.state.conversation?.id === 'conv_2' && !refusals.length) {
        refusals.push('conv_2');
        cnct.endConversation({ silently: true });
      }
    });
    cnct.endConversation({ silently: true });
    await expect(chat.send('Hello', { clientKey: 'k3' })).rejects.toMatchObject({
      code: 'conversation_closed',
    });
    expect(sessions()).toHaveLength(2);
    expect(chat.state.messages.at(-1)).toMatchObject({ clientKey: 'k3', failed: true });
    await chat.retry('k3');
    expect(chat.state.conversation?.id).toBe('conv_3');
    expect(chat.state.messages.at(-1)).toMatchObject({ clientKey: 'k3', body: 'Hello' });
  });

  it('fails with why, where a new conversation cannot be started', async () => {
    const chat = await started();
    cnct.endConversation();
    await settle();
    cnct.stub('POST /api/chat/public/inbox-public-key/session', {
      status: 409,
      body: { error: 'This chat is not accepting messages right now.' },
    });
    await expect(chat.send('Hello', { clientKey: 'k4' })).rejects.toBeInstanceOf(CnctError);
    expect(chat.state.messages.at(-1)).toMatchObject({ clientKey: 'k4', failed: true });
    await chat.retry('k4');
    expect(chat.state.conversation?.id).toBe('conv_2');
  });

  it('brings along what never got there, with its way back', async () => {
    const chat = await started({ socket: false });
    cnct.stub('POST /api/chat/public/messages', { status: 500, body: { error: 'No.' } });
    await expect(chat.send('Lost')).rejects.toThrow();
    cnct.endConversation({ silently: true });
    await chat.send('New');
    expect(chat.state.messages.map((m) => m.body).sort()).toEqual(['Lost', 'New']);
    await chat.retry(chat.state.messages.find((m) => m.failed)!.clientKey!);
    expect(chat.state.messages.some((m) => m.failed)).toBe(false);
    expect(chat.state.conversation?.id).toBe('conv_2');
  });
});

describe('files and a conversation that has closed', () => {
  it('does not send them after the visitor ended it, and says why', async () => {
    const chat = await started();
    const bill = await chat.upload(file());
    await chat.end();
    await expect(chat.send('The bill', { attachments: [bill] })).rejects.toMatchObject({
      code: 'conversation_closed',
    });
    expect(sessions()).toHaveLength(1);
  });

  it.each([
    ['the socket', true],
    ['HTTP', false],
  ])('does not move them, wherever the conversation went: %s', async (_, socket) => {
    const chat = await started({ socket });
    const stale = await chat.upload(file());
    const { said } = watch(chat);
    cnct.endConversation({ silently: true });

    await expect(chat.send('The bill', { attachments: [stale] })).rejects.toMatchObject({
      code: 'conversation_closed',
    });
    expect(sessions(), 'and starts nothing over it').toHaveLength(1);
    expect(said, 'but the close is news').toEqual(['closed', 'error conversation_closed']);

    await chat.send('Hello?');
    expect(chat.state.conversation?.id).toBe('conv_2');
    const before = asked('/api/chat/public/messages').length;
    await expect(chat.send('The bill', { attachmentIds: [stale.id] })).rejects.toMatchObject({
      code: 'conversation_closed',
    });
    expect(asked('/api/chat/public/messages'), 'not even asked').toHaveLength(before);
    expect(chat.state.conversation?.status, 'and the new one is not over').toBe('OPEN');
  });

  it('says it has closed when an upload is how it finds out', async () => {
    const chat = await started();
    const { said } = watch(chat);
    cnct.endConversation({ silently: true });
    await expect(chat.upload(file())).rejects.toMatchObject({ code: 'conversation_closed' });
    expect(chat.state.status).toBe('ended');
    // The frame that crossed with the refusal is not a second close, and nothing signs in again.
    cnct.endConversation();
    await settle();
    expect(said).toEqual(['closed']);
    expect(chat.state.status).toBe('ended');
    await chat.upload(file());
    expect(chat.state.conversation?.id).toBe('conv_2');
  });

  it('counts a photo to the conversation it went to, not the one it was picked in', async () => {
    let ready = () => {};
    const converted = new Promise<null>((resolve) => (ready = () => resolve(null)));
    const chat = clientFor({ transcoder: () => converted });
    await chat.start({ displayName: 'Layla' });
    await settle();
    const uploading = chat.upload(new File([new Uint8Array(20)], 'a.jpg', { type: 'image/jpeg' }));
    cnct.endConversation({ silently: true });
    await chat.send('While it converts');
    expect(chat.state.conversation?.id).toBe('conv_2');
    ready();
    const message = await chat.send('The bill', { attachments: [await uploading] });
    expect(message.attachments).toHaveLength(1);
  });

  it('uploads into a new one, and the message goes with it', async () => {
    const chat = await started();
    cnct.endConversation();
    await settle();
    const attachment = await chat.upload(file());
    expect(chat.state.conversation?.id).toBe('conv_2');
    const message = await chat.send('The bill', { attachments: [attachment] });
    expect(message.attachments).toHaveLength(1);
    expect(sessions()).toHaveLength(2);
  });
});

describe('a close nobody was connected to hear', () => {
  it('is announced when the connection comes back and is refused, and the visitor is kept', async () => {
    const chat = await started();
    const { said } = watch(chat);
    const strangers: string[] = [];
    chat.on('unauthenticated', () => void strangers.push('unauthenticated'));
    cnct.endConversation({ silently: true });
    cnct.sockets.forEach((ws) => ws.terminate());
    await until(() => chat.state.status === 'ended');
    expect(said).toEqual(['closed']);
    expect(strangers).toEqual([]);
    await chat.send('Still me');
    expect(chat.state.conversation?.id).toBe('conv_2');
    expect(sessions().at(-1)?.headers['x-chat-token']).toBe('visitor-token-abc');
  });

  it('is announced once where the status is all that arrived', async () => {
    const chat = await started();
    const { said } = watch(chat);
    cnct.endConversation({ silently: true });
    cnct.push({ type: 'chat.conversation.updated', payload: { status: 'CLOSED' } });
    await settle();
    expect(said).toEqual(['conversation conv_1', 'closed']);
  });

  it('tries again after a pause when the refusal was about neither', async () => {
    const chat = await started();
    cnct.refuseSockets = true;
    const before = asked('/api/chat/public/session', 'GET').length;
    cnct.sockets.forEach((ws) => ws.terminate());
    await until(() => asked('/api/chat/public/session', 'GET').length > before);
    await settle();
    expect(chat.state.status).toBe('offline');
    expect(chat.hasSession).toBe(true);
    expect(asked('/api/chat/public/session', 'GET').length, 'not at once').toBe(before + 1);
    cnct.refuseSockets = false;
    await until(() => chat.state.status === 'live');
  });

  it('connects to the next one where a refused connection is how it comes out', async () => {
    const chat = await started();
    const { said } = watch(chat);
    cnct.refuseSockets = true;
    await moveOn();
    cnct.sockets.forEach((ws) => ws.terminate());
    await until(() => chat.state.conversation?.id === 'conv_2');
    cnct.refuseSockets = false;
    await until(() => chat.state.status === 'live');
    expect(said).toEqual(['closed', 'conversation conv_2']);
  });

  it('stays disconnected where the app let go while it was being read back', async () => {
    const late = holding((url, init) => url.includes('/public/session') && !init?.method);
    const chat = await started({ fetch: late.fetch });
    cnct.refuseSockets = true;
    await moveOn();
    late.hold();
    const before = asked('/api/chat/public/session', 'GET').length;
    cnct.sockets.forEach((ws) => ws.terminate());
    await until(() => asked('/api/chat/public/session', 'GET').length > before);
    chat.disconnect();
    cnct.refuseSockets = false;
    late.letGo();
    await until(() => chat.state.conversation?.id === 'conv_2');
    await new Promise((resolve) => setTimeout(resolve, 1000));
    expect(cnct.sockets).toHaveLength(0);
  });

  it('is announced when the session is read back, once', async () => {
    const chat = await started();
    const { said } = watch(chat);
    cnct.endConversation({ silently: true });
    await chat.resume();
    expect(chat.state.status).toBe('ended');
    await chat.resume();
    // Nor when the frame that was on its way turns up.
    cnct.endConversation();
    await settle();
    expect(said).toEqual(['closed']);
  });

  it('is announced when another of their devices has begun the next one', async () => {
    const chat = await started();
    const { said } = watch(chat);
    await moveOn();
    const old = cnct.sockets.slice();
    old.forEach((ws) => ws.terminate());
    await until(() => chat.state.conversation?.id === 'conv_2');
    const [opened] = cnct.sockets;
    await settle();
    expect(said).toEqual(['closed', 'conversation conv_2']);
    expect(chat.state.status).toBe('live');
    expect(cnct.sockets, 'the new connection is already the new conversation’s').toEqual([opened]);
    const before = sessions().length;
    await chat.send('Here now');
    expect(sessions()).toHaveLength(before);
    expect(chat.state.conversation?.id).toBe('conv_2');
  });

  it.each([
    ['reading the session back', (chat: CnctChatClient) => chat.resume()],
    ['starting', (chat: CnctChatClient) => chat.start()],
  ])('lets go of the old connection when %s turns up the next one', async (_, find) => {
    const chat = await started();
    const { said } = watch(chat);
    await moveOn();
    await find(chat);
    await until(() => chat.state.status === 'live');
    await settle();
    const before = sessions().length;
    await chat.send('Here now');
    expect(said).toEqual(['closed', 'conversation conv_2']);
    expect(sessions()).toHaveLength(before);
  });

  it('does not take a late refusal by the replaced one for a close of the next', async () => {
    const late = holding((url) => url.endsWith('/messages'));
    const chat = await started({ socket: false, fetch: late.fetch });
    const { said } = watch(chat);
    const ended = { status: 409, body: { error: 'This conversation has ended.' } };
    cnct.stub('POST /api/chat/public/messages', ended);
    late.hold();
    const sending = chat.send('Slow');
    await until(() => asked('/api/chat/public/messages').length === 1);
    await moveOn();
    await chat.resume();
    const before = sessions().length;
    late.letGo();
    expect(await sending).toMatchObject({ body: 'Slow' });
    expect(said).toEqual(['closed', 'conversation conv_2']);
    expect(sessions()).toHaveLength(before);
    expect(chat.state.conversation).toMatchObject({ id: 'conv_2', status: 'OPEN' });
  });

  it('comes back to life where the next one was begun elsewhere, with nothing said twice', async () => {
    const chat = await started();
    const { said } = watch(chat);
    cnct.endConversation();
    await until(() => chat.state.status === 'ended');
    await moveOn();
    await chat.resume();
    await until(() => chat.state.status === 'live');
    expect(said).toEqual(['conversation conv_1', 'closed', 'conversation conv_2']);
  });

  it('is announced when signing in is how it comes out', async () => {
    const chat = await started();
    const { said } = watch(chat);
    cnct.endConversation({ silently: true });
    await chat.identify({ userId: 'u1', userHash: signUser('u1') });
    await until(() => chat.state.status === 'ended');
    expect(said).toEqual(['closed']);
  });

  it.each([
    [200, { conversation: { id: 'conv_0', status: 'CLOSED' }, messages: [] }],
    [401, { error: 'Expired.' }],
  ])('lets go of an answer (%i) about a token no longer held', async (status, body) => {
    const late = holding((url, init) => url.includes('/public/session') && !init?.method);
    const chat = await started({ socket: false, fetch: late.fetch });
    const { said } = watch(chat);
    cnct.stub('GET /api/chat/public/session', { status, body });
    late.hold();
    const reading = chat.resume();
    await until(() => asked('/api/chat/public/session', 'GET').length === 1);
    await chat.identify({ userId: 'u1', userHash: signUser('u1') });
    late.letGo();
    await reading;
    expect(chat.hasSession).toBe(true);
    expect(chat.state.conversation).toMatchObject({ id: 'conv_1', status: 'OPEN' });
    expect(said).toEqual([]);
  });

  it('is not news about a conversation this client never knew', async () => {
    const tokenStore = memoryTokenStore();
    const first = clientFor({ tokenStore });
    await first.start({ displayName: 'Layla' });
    await settle();
    first.disconnect();
    cnct.endConversation({ silently: true });

    const chat = clientFor({ tokenStore });
    const { said } = watch(chat);
    await chat.resume();
    expect(chat.state.status).toBe('ended');
    expect(said).toEqual([]);
  });

  it('starts over from a stored session nobody has read back', async () => {
    const tokenStore = memoryTokenStore();
    const first = clientFor({ tokenStore });
    await first.start({ displayName: 'Layla' });
    await settle();
    first.disconnect();
    cnct.endConversation({ silently: true });

    const chat = clientFor({ tokenStore });
    const { said } = watch(chat);
    await Promise.all([chat.send('I am back'), chat.send('Hello?')]);
    expect(chat.state.conversation?.id).toBe('conv_2');
    expect(sessions()).toHaveLength(2);
    expect(said).toEqual(['conversation conv_2']);
  });
});
