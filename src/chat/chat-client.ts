import { CnctConfig, type CnctConfigInput } from '../config.js';
import { CnctChatPublicKey } from '../credentials.js';
import { CnctError, CnctErrorCode } from '../errors.js';
import { asTokenStore, type CnctTokenStore, type StorageLike } from '../token-store.js';
import {
  CnctAttachmentLimits,
  attachmentProblem,
  defaultImageTranscoder,
  defaultUploader,
  prepareAttachment,
  type CnctImageTranscoder,
} from './attachments.js';
import type {
  CnctChatAttachment,
  CnctChatAuthor,
  CnctChatConversation,
  CnctChatConversationSummary,
  CnctChatEventName,
  CnctChatEvents,
  CnctChatFlowChoice,
  CnctChatIdentity,
  CnctChatInbox,
  CnctChatMessage,
  CnctChatSession,
  CnctChatState,
  CnctChatTranscript,
  CnctChatVisitor,
} from './types.js';
import { isObject, normaliseInbox } from './widget.js';

/**
 * Live chat with a CNCT inbox, as a visitor.
 *
 * **It is headless on purpose.** There is no DOM in this file, not one element and not one style
 * rule. A widget that renders is a widget that has opinions about somebody else's site, and the
 * reason a client reaches for this rather than the hosted page at `/chat/<publicKey>` is precisely
 * that they have their own. So this ships state and events, and the interface is theirs.
 *
 * Three properties are load-bearing and a custom interface gets them without having to know:
 *
 * **The socket is the transport, and a reconnect reloads.** Server-side pub/sub replays nothing after
 * a drop — a deliberate property of the fan-out, not an oversight — so this client refetches the
 * whole transcript every time it reconnects rather than stitching a gap it cannot see. A UI that
 * renders `messages` is always rendering the truth, never a hopeful splice.
 *
 * **A send is idempotent.** Every message carries a `clientKey` that is unique per conversation on
 * the server, so a frame replayed across a reconnect returns the row it already wrote instead of
 * writing a second one. Retrying is always safe, which is what lets `send()` reject on a timeout
 * without the caller having to wonder whether it half-happened.
 *
 * **It degrades rather than breaks.** The server announces what it accepts on the handshake. Sends go
 * over the socket where that is offered and fall back to HTTP POST where it is not, so a newer client
 * and an older server still work and neither has to guess about the other.
 *
 * **Nothing typed after a close is lost.** The server refuses to write into a conversation that has
 * ended. A message sent then starts a new one for the same visitor and goes there.
 */
export class CnctChatClient {
  readonly config: CnctConfig;
  readonly publicKey: string;
  readonly storageKey: string;

  /**
   * Resolves once a stored session token has been loaded.
   *
   * A synchronous store — `localStorage`, the default — is already loaded by the time the constructor
   * returns, so this is only worth awaiting when you passed an async store of your own.
   */
  readonly ready: Promise<void>;

  private _state: CnctChatState = {
    status: 'idle',
    inbox: null,
    conversation: null,
    visitor: null,
    messages: [],
    theyAreTyping: false,
    error: null,
  };

  private readonly store: CnctTokenStore;
  private readonly listeners = new Map<string, Set<(detail: never) => void>>();
  private readonly awaiting = new Map<
    string,
    {
      resolve: (message: CnctChatMessage) => void;
      reject: (error: CnctError) => void;
      timer: ReturnType<typeof setTimeout>;
      frame: string;
    }
  >();

  private token: string | null = null;
  private socket: WebSocket | null = null;
  private reconnectAttempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private keepAliveTimer: ReturnType<typeof setInterval> | null = null;
  /** Runs while the server owes this socket an answer: to the handshake, or to a ping. */
  private answerTimer: ReturnType<typeof setTimeout> | null = null;
  /** When this socket last said anything, or was opened. */
  private heardAt = 0;
  /** From a socket that took sends going quiet to the next one signing in. What is sent waits for it. */
  private replacing = false;
  private reloadTimer: ReturnType<typeof setTimeout> | null = null;
  private typingClearTimer: ReturnType<typeof setTimeout> | null = null;
  private lastTypingSentAt = 0;
  private socketSendSupported = false;
  private closedByUs = false;
  /** The conversation the visitor ended themselves, by its `chapter`. */
  private left: number | null = null;
  private starting: Promise<CnctChatSession> | null = null;
  private readonly transcoder: CnctImageTranscoder | null;
  /** What a failed send carried beside its words, so `retry` sends the same files and choice. */
  private readonly outbox = new Map<string, { attachmentIds: string[]; replyId?: string }>();
  /** Counts conversations, so a send can tell whether another has already begun the next one. */
  private chapter = 0;
  /** The newest conversation announced as having begun because something was sent to it. */
  private announced = 0;
  /**
   * The conversation last known to be open, until its end has been announced. A session read back is
   * compared with it, so a close nobody here heard is still said, whatever happened to state since.
   */
  private open: string | null = null;
  /**
   * Counts the server's own announcements about the conversation, so an answer that took longer to
   * arrive can tell it has been overtaken.
   */
  private heard = 0;

  /** The newest value announced for each field of the conversation, and the count of `heard` it came with. */
  private readonly news = new Map<string, { heard: number; value: unknown }>();
  /** Which conversation each file was uploaded to. It can go with a message there and nowhere else. */
  private readonly uploadedTo = new Map<string, string>();
  /** Per conversation, the newest team reply already reported read — so each is reported once. */
  private readonly reported = new Map<string, string>();
  /** Each file's bytes, fetched once. A thread redrawn on every message must not refetch photos. */
  private readonly files = new Map<string, Promise<Blob>>();

  constructor(options: CnctChatClientOptions) {
    this.config =
      options.config instanceof CnctConfig ? options.config : new CnctConfig(options.config);
    const credentials =
      options.credentials instanceof CnctChatPublicKey
        ? options.credentials
        : new CnctChatPublicKey(options.credentials);
    this.publicKey = credentials.publicKey;
    this.storageKey = options.storageKey ?? `cnct_chat_${this.publicKey}`;
    this.store = asTokenStore(options.tokenStore ?? options.storage);
    this.transcoder =
      options.imageTranscoder === undefined ? defaultImageTranscoder() : options.imageTranscoder;

    const initial = this.store.read(this.storageKey);
    if (isThenable(initial)) {
      this.ready = initial.then((value) => {
        this.token = value ?? null;
      });
    } else {
      this.token = initial ?? null;
      this.ready = Promise.resolve();
    }
  }

  // ── What a UI reads ────────────────────────────────────────────────────────────────────────────

  /**
   * Everything a UI renders, in one object that is replaced rather than mutated — so a framework
   * comparing references sees a change, and a framework reading fields sees a consistent snapshot.
   */
  get state(): CnctChatState {
    return this._state;
  }

  get hasSession(): boolean {
    return Boolean(this.token);
  }

  /** True when there is a conversation to type into. */
  get canSend(): boolean {
    return (
      this.state.status !== 'idle' &&
      this.state.status !== 'ended' &&
      this.state.conversation?.status !== 'CLOSED'
    );
  }

  /** True when `handOver()` works here: the inbox is one where the app's own assistant answers. */
  get canHandOver(): boolean {
    return Boolean(this.state.conversation?.handover);
  }

  /** Subscribe. Returns the unsubscribe. */
  on<E extends CnctChatEventName>(
    event: E,
    handler: (detail: CnctChatEvents[E]) => void,
  ): () => void {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    set.add(handler as (detail: never) => void);
    return () => void this.listeners.get(event)?.delete(handler as (detail: never) => void);
  }

  // ── The public surface ─────────────────────────────────────────────────────────────────────────

  /**
   * What this inbox says before anybody has typed. Readable without a session — it is the front door,
   * and it is what tells you whether to draw a composer at all.
   */
  async boot(): Promise<CnctChatInbox> {
    const inbox = normaliseInbox(
      await this.request(`/api/chat/public/${encodeURIComponent(this.publicKey)}`),
    );
    this.patch({ inbox, error: null });
    return inbox;
  }

  /**
   * Begin, or resume as the same person. Sending the stored token reuses that visitor rather than
   * minting a stranger, so somebody who chatted a week ago is still attached to their contact.
   */
  async start(
    input: { displayName?: string; phone?: string; timezone?: string } = {},
  ): Promise<CnctChatSession> {
    await this.ready;
    const timezone = input.timezone ?? deviceTimeZone();
    const data = (await this.request(
      `/api/chat/public/${encodeURIComponent(this.publicKey)}/session`,
      {
        method: 'POST',
        body: JSON.stringify({
          displayName: input.displayName,
          ...(input.phone ? { phone: input.phone } : {}),
          // The visitor's own clock, so "back tomorrow at 9" and every time the team sends are
          // theirs rather than the business's.
          ...(timezone ? { timezone } : {}),
        }),
      },
    )) as CnctChatSession;
    /**
     * After a closed conversation this is a new one, for the same visitor — so the old transcript
     * goes rather than being shown above a conversation it is not part of.
     */
    const fresh = this.hasEnded;
    const replaced = differ(this.open, data.conversation?.id);
    if (fresh || data.conversation?.id !== this.state.conversation?.id) this.chapter += 1;
    this.adoptSession(fresh ? { ...data, messages: data.messages ?? [] } : data);
    // The old socket was subscribed to the old conversation. Start the new one on a new socket.
    if (fresh || replaced) this.dropSocket(conversationOver());
    if (fresh) this.patch({ status: 'idle', theyAreTyping: false });
    if (replaced) this.announceTheNext(true);
    this.reported.clear();
    this.connect();
    return data;
  }

  /**
   * A conversation to write in, started now if there is none — the first message of a visitor who
   * was let type before giving a name, or a file dropped before anything was said. A message and a
   * file in the same moment share one start rather than racing to make two conversations.
   */
  ensureSession(input: { displayName?: string; phone?: string } = {}): Promise<CnctChatSession> {
    if (this.token && this.canSend)
      return Promise.resolve({ conversation: this.state.conversation ?? undefined });
    this.starting ??= this.start(input).finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  /** Pick up where a reload left off. Resolves to null when there is no session to pick up. */
  async resume(): Promise<CnctChatSession | null> {
    // First, because the read may go over a connection that died with the socket, and wait on it.
    this.doubtTheLine();
    const data = await this.readBack();
    if (data && !this.hasEnded) this.connect();
    return data;
  }

  /**
   * The session as the server has it, into the state. Null when the token is dead, and forgotten.
   * `connected` is a socket that has just signed in, and so belongs to whatever this reads; any other
   * belongs to the conversation that was here before.
   */
  private async readBack({
    connected = false,
    withinMs = this.config.connectTimeoutMs,
  } = {}): Promise<CnctChatSession | null> {
    await this.ready;
    if (!this.token) return null;
    const { chapter, token, heard, hasEnded: over } = this;
    try {
      const timezone = deviceTimeZone();
      const data = (await this.request(
        '/api/chat/public/session',
        {},
        {
          query: timezone ? { timezone } : {},
          withinMs,
        },
      )) as CnctChatSession;
      // A new conversation began while this was being read, or the visitor signed in. What it read is
      // about before.
      if (chapter !== this.chapter || token !== this.token) return this.token ? data : null;
      const known = this.open;
      const last = known ?? this.state.conversation?.id;
      // They wrote from another of their devices or tabs, and that began the next one.
      const replaced = differ(last, data.conversation?.id);
      // It closed while this was being read, so an answer that still calls it open is the older word.
      if (this.hasEnded && !over && !replaced) return data;
      this.adoptSession(replaced ? data : this.withNews(data, heard));
      const closed = this.state.conversation?.status === 'CLOSED';
      if (replaced) this.chapter += 1;
      if (closed || (replaced && !connected)) {
        const { closedByUs } = this;
        this.dropSocket(conversationOver());
        // Only the old connection is finished with. The next conversation still wants one.
        if (!closed) this.closedByUs = closedByUs;
      }
      if (closed) {
        this.open = null;
        this.patch({ status: 'ended', theyAreTyping: false });
      } else if (this.state.status === 'ended') {
        this.patch({ status: 'offline' });
      }
      // It closed while nobody was connected to hear so. Said now, or an app that acts on `closed`
      // would leave the customer talking to somebody who has gone.
      if (replaced && !closed) this.announceTheNext(known !== null);
      else if (closed && known !== null) this.emit('closed', undefined);
      return data;
    } catch (error) {
      if (error instanceof CnctError && error.code === CnctErrorCode.unauthenticated) {
        // It is the token that went out with the request that is dead, maybe not the one held now.
        if (token !== this.token) return this.token ? {} : null;
        this.forgetSession();
        this.patch({ status: 'idle', messages: [], conversation: null, visitor: null });
        return null;
      }
      throw error;
    }
  }

  /** A session read back, with what was announced of its conversation while it was being read. */
  private withNews(data: CnctChatSession, since: number): CnctChatSession {
    if (!data.conversation) return data;
    const newer = [...this.news].filter(([, { heard }]) => heard > since);
    const announced = Object.fromEntries(newer.map(([field, { value }]) => [field, value]));
    return { ...data, conversation: { ...data.conversation, ...announced } };
  }

  /**
   * Say something — words, files, or both. Resolves to the stored message once the server has it.
   *
   * The optimistic bubble goes in immediately and is replaced in place when the real row arrives —
   * matched on `clientKey`, which is also the frame id and also the server's idempotency key, so the
   * three can never disagree about which message this is.
   *
   * Files are uploaded first, each on its own, with {@link upload}; pass what it resolved to as
   * `attachments` (the bubble can then draw them at once) or just their ids as `attachmentIds`.
   * `replyId` is the id of a flow choice the visitor tapped — {@link choose} does that for you.
   *
   * `from: 'assistant'` marks a line of the app's own assistant, copied in so that the team can read
   * the whole exchange. It counts only on an inbox set up for one.
   *
   * **After the conversation has closed, a new one is started and the message goes there**, under the
   * same `clientKey`. Where the refusal is how this client learns of the close, `closed` is announced
   * first. A message with files is the exception: they belong to the conversation they were uploaded
   * to, so it fails with `conversation_closed` and they have to be uploaded again.
   */
  async send(
    body: string,
    options: {
      clientKey?: string;
      attachments?: CnctChatAttachment[];
      attachmentIds?: string[];
      replyId?: string;
      from?: CnctChatAuthor;
    } = {},
  ): Promise<CnctChatMessage> {
    /**
     * Awaited only when there is nothing loaded yet, and that is load-bearing rather than a
     * micro-optimisation. An async function runs synchronously up to its first `await`, so skipping
     * this one is what puts the optimistic bubble on screen in the same tick the person pressed
     * send. Await it unconditionally and every UI gains a frame of blank composer.
     */
    if (!this.token) await this.ready;
    const clientKey = options.clientKey ?? uid();
    if (!this.token) throw new CnctError('Start a conversation first.', CnctErrorCode.noSession);
    const text = String(body ?? '').trim();
    const attachmentIds = [
      ...new Set([
        ...(options.attachments ?? []).map((a) => a.id),
        ...(options.attachmentIds ?? []),
      ]),
    ];
    // Words, files, or both — never neither. The server refuses an empty body with no files.
    if (!text && !attachmentIds.length)
      throw new CnctError('Nothing to send.', CnctErrorCode.empty);
    if (text.length > 4000) {
      throw new CnctError('A message can be up to 4,000 characters.', CnctErrorCode.tooLarge);
    }
    if (attachmentIds.length > CnctAttachmentLimits.maxFiles) {
      throw new CnctError(
        `Up to ${CnctAttachmentLimits.maxFiles} files at a time.`,
        CnctErrorCode.tooMany,
      );
    }
    const extras = { attachmentIds, ...(options.replyId ? { replyId: options.replyId } : {}) };
    // Said only when it is not the customer: that is what a message without it already means.
    const from = options.from === 'assistant' ? { from: options.from } : {};
    this.outbox.set(clientKey, extras);

    const already = this.state.messages.find((m) => m.clientKey === clientKey);
    this.patch({
      messages: already
        ? this.state.messages.map((m) =>
            m.clientKey === clientKey ? { ...m, failed: false, pending: true } : m,
          )
        : [
            ...this.state.messages,
            {
              id: `pending_${clientKey}`,
              speaker: 'CALLER',
              sender: null,
              // Stamped even on the optimistic copy, so a UI may switch on `type` without ever
              // meeting an undefined — the server sends it on every message it returns.
              type: 'TEXT',
              body: text,
              createdAt: new Date().toISOString(),
              clientKey,
              ...from,
              ...(options.attachments?.length ? { attachments: options.attachments } : {}),
              pending: true,
            } satisfies CnctChatMessage,
          ],
    });

    const wire = {
      body: text,
      clientKey,
      ...(attachmentIds.length ? { attachmentIds } : {}),
      ...(extras.replyId ? { replyId: extras.replyId } : {}),
      ...from,
    };
    const post = () => this.post(wire);
    try {
      // Files stay with the conversation they were uploaded to, so what carries them cannot move.
      // Said here where it is known: the server would keep the words and drop the files in silence.
      const here = this.state.conversation?.id;
      const elsewhere =
        here && attachmentIds.some((id) => (this.uploadedTo.get(id) ?? here) !== here);
      if (attachmentIds.length && (this.hasEnded || elsewhere)) {
        throw new CnctError(
          'These files were uploaded to a conversation that has ended.',
          CnctErrorCode.conversationClosed,
        );
      }
      const message = await (attachmentIds.length
        ? this.noticingTheEnd(post)
        : this.inAnOpenConversation(post));
      this.outbox.delete(clientKey);
      return message;
    } catch (error) {
      this.markFailed(clientKey);
      this.setError(error);
      if (isOver(error)) this.emit('error', error);
      throw error;
    }
  }

  private async post(wire: CnctWireMessage): Promise<CnctChatMessage> {
    if (this.replacing || (this.socket?.readyState === 1 && this.socketSendSupported)) {
      return this.sendOverSocket({ type: 'send', id: wire.clientKey, ...wire });
    }
    /**
     * The fallback, and it is a real path rather than a formality: it runs against a server that
     * predates socket sends, and it runs whenever the socket happens to be between connections. Same
     * endpoint the hosted page uses, same idempotency key.
     */
    const message = (await this.request(
      '/api/chat/public/messages',
      { method: 'POST', body: JSON.stringify(wire) },
      { codes: { 409: CnctErrorCode.conversationClosed } },
    )) as CnctChatMessage;
    this.absorb(message);
    return message;
  }

  /**
   * Do something to the conversation, in a new one if this one is over — whether that is known
   * already or the server's refusal is how it comes out. Once: refused again, it fails.
   */
  private async inAnOpenConversation<T>(act: () => Promise<T>): Promise<T> {
    if (!this.hasEnded) {
      try {
        return await this.noticingTheEnd(act);
      } catch (error) {
        if (!isOver(error)) throw error;
      }
    }
    await this.nextConversation();
    return this.noticingTheEnd(act);
  }

  /**
   * Do something to the conversation. Where it is refused because the conversation is over, and that is
   * the first anybody here has heard of it, `closed` is announced before the refusal is passed on.
   *
   * Where it was the visitor who ended it, what was on its way fails as undelivered instead: that is
   * not a reason to begin another.
   */
  private async noticingTheEnd<T>(act: () => Promise<T>): Promise<T> {
    const chapter = this.chapter;
    try {
      return await act();
    } catch (error) {
      if (isOver(error) && chapter === this.chapter && this.state.conversation && !this.hasEnded) {
        this.heardItClosed();
      }
      if (isOver(error) && chapter === this.left) {
        throw new CnctError(
          'The conversation was ended before that was sent.',
          CnctErrorCode.offline,
        );
      }
      throw error;
    }
  }

  /**
   * The conversation after the one that has ended. Several messages refused together share one: the
   * first to get here starts it, and the rest wait for that or find it begun.
   */
  private async nextConversation(): Promise<void> {
    await this.ensureSession();
    if (this.announced !== this.chapter) {
      this.announced = this.chapter;
      this.emit('conversation', this.state.conversation ?? undefined);
    }
  }

  /**
   * Another conversation has taken the place of the one that was here. `closed` is for one this client
   * had not yet said was over.
   */
  private announceTheNext(closed: boolean): void {
    this.announced = this.chapter;
    if (closed) this.emit('closed', undefined);
    this.emit('conversation', this.state.conversation ?? undefined);
  }

  /** True once this client knows the conversation is over. */
  private get hasEnded(): boolean {
    return this.state.status === 'ended' || this.state.conversation?.status === 'CLOSED';
  }

  /**
   * **Ask for a person from the team**, where the app's own assistant answers. The chat goes to the
   * front of the line, and `state.conversation.handover` says whether anybody is online and where the
   * customer is in it, kept up to date until somebody takes the chat.
   *
   * Both fields are optional. `reason` is a line for whoever takes it. `phone` is shown to them as
   * given and unchecked, and is not matched to anybody's history. CNCT says nothing to the customer:
   * what they read while they wait is yours.
   *
   * Safe to repeat. Starts a conversation where there is none, or where the last one has closed.
   * `handover_unavailable` where this inbox does not take one, or the server is older than the call.
   */
  async handOver(input: { reason?: string; phone?: string } = {}): Promise<CnctChatConversation> {
    await this.ready;
    if (!this.token || !this.state.conversation) await this.ensureSession();
    // A page with no type checking may well give the number as a number.
    const reason = String(input.reason ?? '').trim();
    const phone = String(input.phone ?? '').trim();
    let asked = { chapter: this.chapter, heard: this.heard };
    const { conversation: answered } = (await this.inAnOpenConversation(() => {
      asked = { chapter: this.chapter, heard: this.heard };
      return this.request(
        '/api/chat/public/handover',
        {
          method: 'POST',
          body: JSON.stringify({ ...(reason ? { reason } : {}), ...(phone ? { phone } : {}) }),
        },
        {
          codes: {
            404: CnctErrorCode.handoverUnavailable,
            409: CnctErrorCode.conversationClosed,
          },
        },
      );
    })) as { conversation?: CnctChatConversation };
    const conversation = { ...this.state.conversation, ...answered } as CnctChatConversation;
    // The socket is often quicker than this answer. Somebody may have taken the chat by now, or closed
    // it, and what was announced since is the newer word.
    const overtaken = asked.heard !== this.heard && this.state.conversation?.withPerson;
    if (asked.chapter !== this.chapter || this.hasEnded || overtaken) {
      return this.state.conversation ?? conversation;
    }
    this.patch({ conversation });
    const now = this.state.conversation ?? conversation;
    this.emit('conversation', now);
    return now;
  }

  /**
   * Retry a message that failed. The same `clientKey`, so the server cannot write it twice — and the
   * same files and choice it was first sent with.
   */
  retry(clientKey: string): Promise<CnctChatMessage> {
    const message = this.state.messages.find((m) => m.clientKey === clientKey);
    if (!message) throw new CnctError('No such message.', CnctErrorCode.notFound);
    const extras = this.outbox.get(clientKey);
    return this.send(message.body, {
      clientKey,
      ...(message.attachments?.length ? { attachments: message.attachments } : {}),
      ...(extras?.attachmentIds.length ? { attachmentIds: extras.attachmentIds } : {}),
      ...(extras?.replyId ? { replyId: extras.replyId } : {}),
      ...(message.from ? { from: message.from } : {}),
    });
  }

  /**
   * The visitor tapped one of a flow's choices. Sent as their words — the title they tapped — with
   * the choice's id as `replyId`, so the flow follows the button exactly rather than reading the
   * title as typing.
   */
  choose(
    choice: CnctChatFlowChoice,
    options: { clientKey?: string } = {},
  ): Promise<CnctChatMessage> {
    return this.send(choice.title, { ...options, replyId: choice.id });
  }

  // ── Files ──────────────────────────────────────────────────────────────────────────────────────

  /**
   * Why this file cannot be sent, before a byte of it is uploaded — or null when it can.
   * `alreadyPicked` is how many are already waiting to go with the same message. See
   * {@link attachmentProblem}.
   */
  checkAttachment(
    file: { size: number; type: string; name?: string },
    alreadyPicked = 0,
  ): CnctError | null {
    return attachmentProblem(file, { alreadyPicked, canConvertHeic: this.transcoder !== null });
  }

  /**
   * Upload one file, for {@link send} to carry. Resolves to the stored attachment.
   *
   * Checked first (a refusal throws before anything is sent), then prepared — a HEIC photo becomes a
   * JPEG and a large photo is downscaled; see {@link prepareAttachment} — then sent as one
   * multipart part named `file`. `onProgress` is called with 0 to 1 as it goes up.
   *
   * Needs a session: call {@link ensureSession} first on a conversation nobody has started yet. After
   * one that has closed, a new one is started for it.
   */
  async upload(
    file: Blob & { name?: string },
    options: {
      filename?: string;
      onProgress?: (fraction: number) => void;
      signal?: AbortSignal;
    } = {},
  ): Promise<CnctChatAttachment> {
    await this.ready;
    if (!this.token) throw new CnctError('Start a conversation first.', CnctErrorCode.noSession);
    const filename = options.filename ?? file.name ?? 'file';
    const problem = this.checkAttachment({ size: file.size, type: file.type, name: filename });
    if (problem) throw problem;
    if (this.hasEnded) await this.nextConversation();
    const prepared = await prepareAttachment(file, { filename, transcoder: this.transcoder });
    if (prepared.blob.size > CnctAttachmentLimits.maxBytes) {
      throw new CnctError(`${prepared.filename} is over 50 MB.`, CnctErrorCode.tooLarge);
    }

    // Read only now: preparing a photo takes long enough for another conversation to have begun.
    const conversationId = this.state.conversation?.id;
    return this.noticingTheEnd(() => this.sendUp(prepared, conversationId, options));
  }

  private async sendUp(
    prepared: Awaited<ReturnType<typeof prepareAttachment>>,
    conversationId: string | undefined,
    options: { onProgress?: (fraction: number) => void; signal?: AbortSignal },
  ): Promise<CnctChatAttachment> {
    const uploader = this.config.uploader ?? defaultUploader(this.config.fetch);
    const { status, body } = await uploader({
      url: this.config.resolve('/api/chat/public/attachments'),
      headers: { ...this.config.headers, 'x-chat-token': this.token ?? '' },
      file: prepared.blob,
      filename: prepared.filename,
      ...(options.onProgress ? { onProgress: options.onProgress } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    });
    const data = isObject(body) ? body : {};
    if (status >= 200 && status < 300 && isObject(data.attachment) && data.attachment.id) {
      if (conversationId) this.uploadedTo.set(String(data.attachment.id), conversationId);
      return data.attachment as unknown as CnctChatAttachment;
    }
    throw chatFailure(status, data, {
      // The inbox takes no files. Not `unauthenticated`, which is what a bare 403 would read as:
      // the session is fine, and clearing it would throw the conversation away.
      403: CnctErrorCode.attachmentsDisabled,
      409: CnctErrorCode.conversationClosed,
      413: CnctErrorCode.tooLarge,
      415: CnctErrorCode.unsupportedType,
      422: CnctErrorCode.unsupportedType,
      // The deployment keeps no files at all.
      503: CnctErrorCode.attachmentsDisabled,
    });
  }

  /** Tell the other side somebody is typing. Throttled here as well as on the server. */
  typing(): void {
    const now = Date.now();
    if (now - this.lastTypingSentAt < 3000) return;
    if (this.socket?.readyState !== 1) return;
    this.lastTypingSentAt = now;
    this.socket.send(JSON.stringify({ type: 'typing' }));
  }

  /** The visitor ends it. Their own conversation, so there is no id to pass. */
  async end(): Promise<void> {
    await this.ready;
    if (!this.token) return;
    const chapter = this.chapter;
    this.left = chapter;
    try {
      await this.request('/api/chat/public/close', { method: 'POST' });
    } catch (error) {
      if (this.left === chapter) this.left = null;
      throw error;
    }
    // `chat.closed` can get here before the answer does, and the next conversation may have begun on it.
    if (chapter !== this.chapter) return;
    const unsaid = this.state.status !== 'ended';
    if (unsaid) this.markClosed();
    this.disconnect();
    // Or after it, when nobody is listening to that socket any more, so it is said here. Last, because
    // an app may begin the next conversation on hearing it.
    if (unsaid) this.emit('closed', undefined);
  }

  /**
   * The conversation is over and this is how the client heard, whichever way that was: a frame, or a
   * refusal. Announced once. The platform hangs up on a conversation that has closed, so the socket goes
   * now, and what was waiting on it learns why, which is what moves it to a new conversation.
   */
  private heardItClosed(): void {
    this.markClosed();
    this.dropSocket(conversationOver());
    this.emit('closed', undefined);
  }

  /**
   * The conversation is over, by either side. Marked closed at once, so a UI swaps the composer for
   * "start a new one" without waiting; then read back, because only the server knows whether it can
   * still be rated — which is what decides whether to ask how it went.
   */
  private markClosed(): void {
    const conversation = this.state.conversation;
    this.open = null;
    this.patch({
      status: 'ended',
      theyAreTyping: false,
      conversation: {
        ...(conversation ?? ({} as CnctChatConversation)),
        status: 'CLOSED',
        closedAt: conversation?.closedAt ?? new Date().toISOString(),
      },
    });
    const id = conversation?.id;
    if (!id || !this.token) return;
    void this.getConversation(id)
      .then(({ conversation: fresh }) => {
        // Closed stays closed: a read that races the close must not reopen it on screen.
        if (fresh && this.state.conversation?.id === id) {
          this.patch({ conversation: { ...this.state.conversation, ...fresh, status: 'CLOSED' } });
        }
      })
      // The thread is already right; whether to ask for a rating waits for the next load.
      .catch(() => {});
  }

  // ── Who the visitor is ─────────────────────────────────────────────────────────────────────────

  /**
   * Sign the visitor in as one of the business's own users, so their conversations follow them
   * between devices and land on their contact record.
   *
   * `userHash` is `HMAC-SHA256(userId, the inbox's identity secret)` in lowercase hex, **computed on
   * the business's own server** — the secret never goes in a page or an app. The current session
   * token travels with the call, so a conversation the visitor started anonymously moves across, and
   * the token the server answers with replaces it.
   *
   * Refusals: `409` (`conflict`) when identity is not set up for this inbox, `401`
   * (`unauthenticated`) when the hash did not verify. **Neither forgets the anonymous session** — a
   * visitor whose sign-in failed still has a working chat.
   */
  async identify(identity: CnctChatIdentity): Promise<CnctChatVisitor> {
    await this.ready;
    if (!identity?.userId || !identity?.userHash) {
      throw new CnctError('identify() needs a userId and a userHash.', CnctErrorCode.invalid);
    }
    const data = (await this.request(
      `/api/chat/public/${encodeURIComponent(this.publicKey)}/identify`,
      {
        method: 'POST',
        body: JSON.stringify({
          userId: identity.userId,
          userHash: identity.userHash,
          ...(identity.name ? { name: identity.name } : {}),
          ...(identity.email ? { email: identity.email } : {}),
          ...(identity.phone ? { phone: identity.phone } : {}),
        }),
      },
      { codes: { 409: CnctErrorCode.conflict } },
    )) as { token?: string; visitor?: CnctChatVisitor };
    const changed = Boolean(data.token && data.token !== this.token);
    if (data.token) {
      this.token = data.token;
      this.persist(data.token);
    }
    const visitor = data.visitor ?? this.state.visitor ?? { displayName: '' };
    this.patch({ visitor, error: null });
    // A socket authenticated as the stranger is the stranger's. Reopen it as the person.
    if (changed && this.socket) {
      this.disconnect();
      this.connect();
    }
    return visitor;
  }

  /**
   * The visitor gives their name — the card a UI shows once an anonymous visitor has said something.
   */
  async updateProfile(input: { displayName: string; phone?: string }): Promise<CnctChatVisitor> {
    await this.ready;
    if (!this.token) throw new CnctError('Start a conversation first.', CnctErrorCode.noSession);
    const displayName = String(input?.displayName ?? '').trim();
    if (!displayName) throw new CnctError('A name is needed.', CnctErrorCode.invalid);
    const data = (await this.request('/api/chat/public/profile', {
      method: 'POST',
      body: JSON.stringify({ displayName, ...(input.phone ? { phone: input.phone.trim() } : {}) }),
    })) as { visitor?: CnctChatVisitor };
    const visitor = data.visitor ?? {
      ...(this.state.visitor ?? {}),
      displayName,
      anonymous: false,
    };
    this.patch({ visitor });
    return visitor;
  }

  // ── Conversations ──────────────────────────────────────────────────────────────────────────────

  /** Up to fifty of this visitor's conversations, newest first, each with its last message. */
  async listConversations(): Promise<CnctChatConversationSummary[]> {
    await this.ready;
    if (!this.token) return [];
    const data = (await this.request('/api/chat/public/conversations')) as {
      visitor?: CnctChatVisitor;
      conversations?: CnctChatConversationSummary[];
    };
    if (data.visitor) this.patch({ visitor: data.visitor });
    return Array.isArray(data.conversations) ? data.conversations : [];
  }

  /**
   * One of this visitor's conversations and its whole transcript — a past one, say. Read-only: the
   * state, which is the live conversation, is left as it is.
   */
  async getConversation(id: string): Promise<CnctChatTranscript> {
    await this.ready;
    if (!this.token) throw new CnctError('Start a conversation first.', CnctErrorCode.noSession);
    const data = (await this.request(
      `/api/chat/public/conversations/${encodeURIComponent(id)}`,
    )) as {
      visitor?: CnctChatVisitor;
      conversation: CnctChatConversation;
      messages?: CnctChatMessage[];
    };
    if (data.visitor) this.patch({ visitor: data.visitor });
    return { conversation: data.conversation, messages: data.messages ?? [] };
  }

  /**
   * Tell the team the visitor has their replies on screen — the ticks in the console.
   *
   * Call it whenever a reply from the team is visible and the page is in the foreground; **it posts
   * once per reply**: the newest reply reported is remembered, and nothing is sent again until a
   * newer one arrives. A failed report is forgotten, so the next call tries again. Resolves to true
   * when it posted.
   */
  async read(): Promise<boolean> {
    const id = this.state.conversation?.id;
    if (!this.token || !id) return false;
    const reply = [...this.state.messages]
      .reverse()
      .find((m) => (m.speaker === 'OPERATOR' || m.speaker === 'AI') && m.id && !m.pending);
    if (!reply || this.reported.get(id) === reply.id) return false;
    this.reported.set(id, reply.id);
    try {
      await this.request(`/api/chat/public/conversations/${encodeURIComponent(id)}/read`, {
        method: 'POST',
      });
      return true;
    } catch (error) {
      if (this.reported.get(id) === reply.id) this.reported.delete(id);
      throw error;
    }
  }

  /**
   * Rate a closed conversation, 1 (terrible) to 5 (great), with an optional comment. Rating again
   * replaces the score, which is how a comment added after the face is sent. Defaults to the
   * current conversation.
   *
   * `409` (`conflict`) once it can no longer be rated.
   */
  async rate(
    score: number,
    options: { comment?: string; conversationId?: string } = {},
  ): Promise<CnctChatConversation> {
    await this.ready;
    const id = options.conversationId ?? this.state.conversation?.id;
    if (!this.token || !id) {
      throw new CnctError('There is no conversation to rate.', CnctErrorCode.noSession);
    }
    if (!Number.isInteger(score) || score < 1 || score > 5) {
      throw new CnctError('A rating is a whole number from 1 to 5.', CnctErrorCode.invalid);
    }
    const data = (await this.request(
      `/api/chat/public/conversations/${encodeURIComponent(id)}/rating`,
      {
        method: 'POST',
        body: JSON.stringify({
          score,
          ...(options.comment !== undefined ? { comment: options.comment } : {}),
        }),
      },
      { codes: { 409: CnctErrorCode.conflict } },
    )) as { conversation?: CnctChatConversation };
    const conversation = data.conversation ?? (this.state.conversation as CnctChatConversation);
    if (this.state.conversation?.id === id) {
      this.patch({ conversation: { ...this.state.conversation, ...conversation } });
    }
    return conversation;
  }

  /**
   * The URL of a file an operator sent.
   *
   * **A browser cannot use this in an `<img src>` or an `<a href>`.** The route is authenticated by
   * the `x-chat-token` header, which a plain navigation does not send — deliberately, because a
   * credential in a query string ends up in referrers, logs and the address bar. Use
   * {@link fetchAttachment} in a page; this is for a server holding the token itself.
   */
  attachmentUrl(attachment: CnctChatAttachment | string): string {
    const id = typeof attachment === 'string' ? attachment : attachment.id;
    return this.config.resolve(`/api/chat/public/attachments/${encodeURIComponent(id)}`);
  }

  /**
   * The bytes of a file an operator sent, as a `Blob` — which is what a page actually needs:
   *
   * ```js
   * const blob = await chat.fetchAttachment(attachment);
   * img.src = URL.createObjectURL(blob);   // revoke it when the bubble unmounts
   * ```
   */
  async fetchAttachment(attachment: CnctChatAttachment | string): Promise<Blob> {
    await this.ready;
    if (!this.token) throw new CnctError('Start a conversation first.', CnctErrorCode.noSession);
    const id = typeof attachment === 'string' ? attachment : attachment.id;
    const cached = this.files.get(id);
    if (cached) return cached;
    const token = this.token;
    const fetching = (async () => {
      const response = await this.config.fetch(this.attachmentUrl(id), {
        headers: { ...this.config.headers, 'x-chat-token': token },
      });
      if (!response.ok) {
        throw new CnctError(
          response.status === 404 ? 'No such file.' : 'That file could not be fetched.',
          response.status === 401 ? CnctErrorCode.unauthenticated : CnctErrorCode.requestFailed,
          response.status,
        );
      }
      return response.blob();
    })();
    /**
     * Cached by id — any conversation of this visitor's, so a past chat's photos are the same
     * entries. A failure is not remembered: the next look asks again.
     */
    this.files.set(id, fetching);
    fetching.catch(() => this.files.delete(id));
    return fetching;
  }

  // ── The socket ─────────────────────────────────────────────────────────────────────────────────

  connect(): void {
    if (!this.token) return;
    if (this.socket && (this.socket.readyState === 0 || this.socket.readyState === 1)) return;
    this.closedByUs = false;
    this.patch({ status: this.state.status === 'live' ? 'live' : 'connecting' });

    let opened: WebSocket;
    try {
      opened = this.openSocket();
    } catch (error) {
      this.rejectAllAwaiting(notSent());
      if (error instanceof CnctError && error.code === CnctErrorCode.missingCredential) throw error;
      this.scheduleReconnect();
      return;
    }
    this.socket = opened;
    this.stopKeepAlive();
    this.heardAt = Date.now();
    this.expectAnswer(this.config.connectTimeoutMs);

    opened.addEventListener('open', () => {
      /**
       * A socket we have since disconnected from or replaced. Close it now rather than
       * authenticating and starting a keep-alive on a connection nobody is reading — and note that
       * closing it *here* is the only safe moment: `ws` raises on a close during the handshake,
       * where a browser simply aborts it.
       */
      if (this.socket !== opened) return void opened.close(1000, 'Client closed');
      opened.send(JSON.stringify({ type: 'auth', token: this.token }));
      // Quiet connections get closed by proxies long before they get closed by anybody's intent.
      this.keepAliveTimer = setInterval(() => this.ping(), PING_EVERY_MS);
    });

    opened.addEventListener('message', (event: MessageEvent) => {
      if (this.socket !== opened) return;
      this.heardFromTheServer();
      let frame: Record<string, any>;
      try {
        frame = JSON.parse(String(event.data));
      } catch {
        return;
      }
      this.handleFrame(frame);
    });

    /**
     * **A browser fires this and expects nothing of you; `ws` treats an unhandled 'error' as a
     * throw.** So on Node — which is exactly where this SDK tells you to pass `ws`, because there
     * is no global WebSocket before 22 — an abandoned handshake or a refused connection became an
     * uncaught exception in somebody else's process.
     *
     * Nothing to do here but say so quietly. `close` always follows, and that is what moves the
     * status and schedules the reconnect; raising it twice would only put a failure in front of a
     * customer that the client is already recovering from.
     */
    opened.addEventListener('error', () => {
      this.config.logger?.('debug', 'the chat socket errored; a close and a retry follow');
    });

    opened.addEventListener('close', (event: CloseEvent) => {
      // Abandoned by `disconnect` or replaced by a later connect: it has already done this work.
      if (this.socket !== opened) return;
      this.stopKeepAlive();
      this.socket = null;
      this.socketSendSupported = false;
      this.rejectAllAwaiting(notSent());
      if (event.code === 1008) return void this.afterRefusal();
      this.lineLost();
    });
  }

  private lineLost(): void {
    if (this.state.status !== 'ended') this.patch({ status: 'offline' });
    this.emit('disconnected', undefined);
    this.scheduleReconnect();
  }

  /**
   * **A connection can die without either end being told**: a phone changes networks, or sleeps past
   * what the carrier keeps open. The socket goes on calling itself open, whatever is sent on it is
   * lost, and nothing arrives. So the server owes an answer to the handshake and to every ping, and a
   * socket that does not give one in time is let go of and replaced.
   */
  private expectAnswer(withinMs: number): void {
    this.answerTimer = setTimeout(() => this.lineWentQuiet(), withinMs);
  }

  private heardFromTheServer(): void {
    this.heardAt = Date.now();
    if (this.answerTimer) clearTimeout(this.answerTimer);
    this.answerTimer = null;
  }

  /** Asks for a sign of life, unless one is owed already: the earlier question keeps its deadline. */
  private ping(): void {
    if (this.socket?.readyState !== 1 || this.answerTimer) return;
    this.socket.send(JSON.stringify({ type: 'ping' }));
    this.expectAnswer(ANSWER_WITHIN_MS);
  }

  /**
   * What was being sent on it is sent again on the next one, under the same `clientKey`, rather than
   * failed: a retry would go over HTTP, on a connection that may well have died with this one. Not where
   * it never signed in. Some networks swallow every socket, and HTTP is what works there.
   */
  private lineWentQuiet(): void {
    const quiet = this.socket;
    if (!quiet) return;
    this.config.logger?.('warning', 'the chat socket stopped answering; opening another');
    this.stopKeepAlive();
    this.socket = null;
    if (this.socketSendSupported) this.replacing = true;
    else this.rejectAllAwaiting(notSent());
    this.socketSendSupported = false;
    // One still in its handshake is closed by its own `open`, as in `dropSocket`.
    if (quiet.readyState === 1) quiet.close(1000, 'Stopped answering');
    this.lineLost();
  }

  /**
   * **Back from the background**, where no timer runs. A socket not heard from for longer than a ping
   * and its answer take is replaced at once; one that spoke more recently is asked.
   */
  private doubtTheLine(): void {
    const quietFor = Date.now() - this.heardAt;
    if (quietFor > PING_EVERY_MS + ANSWER_WITHIN_MS) this.lineWentQuiet();
    else this.ping();
  }

  /**
   * **1008 is the server refusing the handshake, and it does that for two reasons**: the token is dead,
   * or the conversation closed while nobody was connected. Only reading the session back tells them
   * apart. A dead token is forgotten, a close is announced, and anything else is tried again after a
   * pause rather than at once, because whatever refused this one may refuse the next.
   */
  private async afterRefusal(): Promise<void> {
    if (this.state.status !== 'ended') this.patch({ status: 'offline' });
    try {
      if (!(await this.readBack())) return this.emit('unauthenticated', undefined);
    } catch {
      // Could not ask. The next attempt will.
    }
    if (!this.socket && !this.hasEnded) this.scheduleReconnect();
  }

  disconnect(): void {
    this.dropSocket(new CnctError('Disconnected.', CnctErrorCode.offline));
  }

  /** `reason` is what a send still waiting on this socket fails with. */
  private dropSocket(reason: CnctError): void {
    this.closedByUs = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.stopKeepAlive();
    this.rejectAllAwaiting(reason);
    const socket = this.socket;
    // Cleared first: it is what the handlers above read to tell a live socket from an abandoned one.
    this.socket = null;
    // The next one has to offer it again: until it has signed in, it takes nothing.
    this.socketSendSupported = false;
    // `readyState` 0 is a handshake still in flight, and closing one raises under `ws`. The `open`
    // handler closes it instead, on the tick where doing so is legal everywhere.
    if (socket && socket.readyState === 1) socket.close(1000, 'Client closed');
  }

  private openSocket(): WebSocket {
    const url = this.config.resolveSocket('/ws/chat');
    if (this.config.webSocketFactory) return this.config.webSocketFactory(url);
    const Native = (globalThis as { WebSocket?: new (url: string) => WebSocket }).WebSocket;
    if (!Native) {
      throw new CnctError(
        'This runtime has no WebSocket. Node gained one in 22; on 18 and 20 pass one in the config: ' +
          "new Cnct({ baseUrl, WebSocket: (url) => new (require('ws'))(url) }).",
        CnctErrorCode.missingCredential,
      );
    }
    return new Native(url);
  }

  private handleFrame(frame: Record<string, any>): void {
    switch (frame.type) {
      case 'authenticated': {
        this.reconnectAttempt = 0;
        this.socketSendSupported = Array.isArray(frame.accepts) && frame.accepts.includes('send');
        this.patch({ status: 'live', error: null });
        /**
         * **The reload that makes this client safe to render directly.** Pub/sub replays nothing, so
         * anything said while this socket was down is missing — and there is no way to know how much.
         * Refetching the transcript is the only answer that cannot be subtly wrong.
         */
        this.reload(this.replacing);
        this.sendWhatWaited();
        this.emit('connected', undefined);
        return;
      }
      case 'pong':
        return;
      case 'ack': {
        const pending = frame.id ? this.awaiting.get(frame.id) : undefined;
        if (pending) {
          clearTimeout(pending.timer);
          this.awaiting.delete(frame.id);
          pending.resolve(frame.message);
        }
        if (frame.message) this.absorb(frame.message);
        return;
      }
      case 'error': {
        const error = new CnctError(frame.error ?? 'That did not work.', frame.code);
        const pending = frame.id ? this.awaiting.get(frame.id) : undefined;
        if (pending) {
          clearTimeout(pending.timer);
          this.awaiting.delete(frame.id);
          if (isOver(error)) {
            // Not a failure yet: the send that is waiting takes it to a new conversation, or says why
            // it cannot.
            pending.reject(error);
            return;
          }
          // Leave the optimistic bubble in place but mark it, so a UI can offer a retry rather than
          // making the words the person typed disappear.
          this.markFailed(frame.id);
          pending.reject(error);
        }
        this.setError(error);
        this.emit('error', error);
        return;
      }
      case 'chat.message':
        if (frame.payload?.message) this.absorb(frame.payload.message);
        this.emit('message', frame.payload?.message);
        return;
      case 'chat.message.updated': {
        /**
         * A message changed after it was sent — edited, deleted, or a file on it finished storing.
         * Replaced where it stands, by id: it keeps its place in the thread, and a message this
         * client never had is not invented from an update.
         */
        const message = (frame.payload?.message ?? frame.payload) as CnctChatMessage | undefined;
        if (!message?.id) return;
        const at = this.state.messages.findIndex((m) => m.id === message.id);
        if (at < 0) return;
        const messages = this.state.messages.slice();
        messages[at] = { ...messages[at], ...message, pending: false, failed: false };
        delete messages[at].pending;
        delete messages[at].failed;
        this.patch({ messages });
        this.emit('messageUpdated', messages[at]);
        return;
      }
      case 'chat.read': {
        const at = typeof frame.payload?.at === 'string' ? frame.payload.at : null;
        if (!at) return;
        if (this.state.conversation) {
          this.patch({ conversation: { ...this.state.conversation, seenAt: at } });
        }
        this.emit('read', at);
        return;
      }
      case 'chat.typing': {
        this.patch({ theyAreTyping: true });
        if (this.typingClearTimer) clearTimeout(this.typingClearTimer);
        this.typingClearTimer = setTimeout(() => this.patch({ theyAreTyping: false }), 4000);
        this.emit('typing', true);
        return;
      }
      case 'chat.conversation.updated': {
        /**
         * Older servers send the whole conversation under `conversation`; newer ones send just what
         * changed — `status`, `withPerson`, `assignee`. Either way it is merged, so a partial frame
         * never wipes out what the client already knew.
         */
        const payload = isObject(frame.payload) ? frame.payload : {};
        const changes = (isObject(payload.conversation) ? payload.conversation : payload) as
          Partial<CnctChatConversation> | undefined;
        if (!changes || !Object.keys(changes).length) return;
        const conversation = {
          ...(this.state.conversation ?? ({} as CnctChatConversation)),
          ...changes,
        } as CnctChatConversation;
        this.patch({ conversation });
        this.heard += 1;
        for (const [field, value] of Object.entries(changes)) {
          this.news.set(field, { heard: this.heard, value });
        }
        this.emit('conversation', this.state.conversation ?? undefined);
        // The platform says it this way first, and `chat.closed` straight after.
        if (conversation.status === 'CLOSED') this.heardItClosed();
        return;
      }
      case 'chat.closed':
        this.heardItClosed();
        return;
      default:
        // An unknown frame is a newer server talking, not an error. Ignored on purpose.
        return;
    }
  }

  private sendOverSocket(
    frame: { type: string; id: string } & CnctWireMessage,
  ): Promise<CnctChatMessage> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.awaiting.delete(frame.id);
        this.markFailed(frame.id);
        // Safe to say "retry": the clientKey means a second attempt cannot double-post.
        reject(new CnctError('That message has not been acknowledged yet.', CnctErrorCode.timeout));
      }, this.config.sendTimeoutMs);
      const wire = JSON.stringify(frame);
      this.awaiting.set(frame.id, { resolve, reject, timer, frame: wire });
      if (this.replacing) return;
      this.socket?.send(wire);
      // Answered at once by a server that is only slow to store it, so a dead line is told from that.
      this.ping();
    });
  }

  /** What a socket that went quiet never answered, and what was sent until this one signed in. */
  private sendWhatWaited(): void {
    this.replacing = false;
    if (!this.awaiting.size) return;
    for (const { frame } of this.awaiting.values()) this.socket?.send(frame);
    this.ping();
  }

  /**
   * Until it works, for as long as this socket is the one in use.
   *
   * `afterQuiet`: what killed the last socket may have killed the connections `fetch` keeps as well, and
   * the first request on one of those only times out. A page has no way to be rid of them, so the first
   * attempts are given less time.
   */
  private reload(afterQuiet: boolean, attempt = 0): void {
    const line = this.socket;
    const limit = this.config.connectTimeoutMs;
    const withinMs = afterQuiet ? Math.min(limit, 5000 * 2 ** attempt) : limit;
    this.readBack({ connected: true, withinMs }).catch(() => {
      if (this.socket !== line || !line) return;
      this.reloadTimer = setTimeout(() => this.reload(afterQuiet, attempt + 1), pause(attempt));
    });
  }

  private scheduleReconnect(): void {
    if (this.closedByUs || this.reconnectTimer) return;
    const wait = pause(this.reconnectAttempt);
    this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, wait);
  }

  private stopKeepAlive(): void {
    if (this.keepAliveTimer) clearInterval(this.keepAliveTimer);
    this.keepAliveTimer = null;
    if (this.answerTimer) clearTimeout(this.answerTimer);
    this.answerTimer = null;
    if (this.reloadTimer) clearTimeout(this.reloadTimer);
    this.reloadTimer = null;
  }

  private rejectAllAwaiting(error: CnctError): void {
    this.replacing = false;
    for (const [, pending] of this.awaiting) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.awaiting.clear();
  }

  // ── HTTP ───────────────────────────────────────────────────────────────────────────────────────

  private async request(
    path: string,
    init: RequestInit = {},
    options: {
      query?: Record<string, unknown>;
      codes?: Record<number, string>;
      withinMs?: number;
    } = {},
  ): Promise<unknown> {
    let response: Response;
    const controller = new AbortController();
    const withinMs = options.withinMs ?? this.config.connectTimeoutMs;
    const timer = setTimeout(() => controller.abort(), withinMs);
    try {
      response = await this.config.fetch(this.config.resolve(path, options.query), {
        ...init,
        signal: controller.signal,
        headers: {
          ...(init.body ? { 'content-type': 'application/json' } : {}),
          ...(this.token ? { 'x-chat-token': this.token } : {}),
          ...this.config.headers,
          ...((init.headers as Record<string, string>) ?? {}),
        },
      });
    } catch {
      // A network failure, not an answer. Distinguished from a 4xx because a UI should retry one and
      // not the other.
      if (controller.signal.aborted) {
        throw new CnctError('That request timed out.', CnctErrorCode.timeout);
      }
      throw new CnctError('Could not reach the chat service.', CnctErrorCode.offline);
    } finally {
      clearTimeout(timer);
    }

    const data = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    if (!response.ok) throw chatFailure(response.status, data, options.codes);
    return data;
  }

  // ── State ──────────────────────────────────────────────────────────────────────────────────────

  /** Merge a server message in, replacing the optimistic one it answers. */
  private absorb(message: CnctChatMessage): void {
    const messages = this.state.messages.slice();
    const at = message.clientKey
      ? messages.findIndex((m) => m.clientKey === message.clientKey)
      : messages.findIndex((m) => m.id === message.id);
    if (at >= 0) messages[at] = message;
    else if (!messages.some((m) => m.id === message.id)) messages.push(message);
    messages.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
    this.patch({ messages });
  }

  private adoptSession(data: CnctChatSession): void {
    if (data.token) {
      this.token = data.token;
      this.persist(data.token);
    }
    this.patch({
      visitor: data.visitor ?? this.state.visitor,
      conversation: data.conversation ?? this.state.conversation,
      messages: data.messages ? this.withUnsent(data.messages) : this.state.messages,
      error: null,
    });
  }

  /**
   * The server's transcript, with the visitor's own messages it does not have yet put back on the
   * end — the one in flight and the one that failed.
   *
   * A refetched transcript is the truth about what was *stored*, and a message that never arrived
   * is, rightly, not in it. Replacing the list wholesale made a failed message, and its retry
   * button, vanish the moment the socket reconnected — which is exactly when a visitor whose message
   * failed for want of a network would reach for it. The same goes for a new conversation: the old
   * transcript stays behind, and what the server never got comes along.
   */
  private withUnsent(stored: CnctChatMessage[]): CnctChatMessage[] {
    const keys = new Set(stored.map((m) => m.clientKey).filter(Boolean));
    const unsent = this.state.messages.filter(
      (m) => (m.pending || m.failed) && m.clientKey && !keys.has(m.clientKey),
    );
    if (!unsent.length) return stored;
    return [...stored, ...unsent].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
  }

  private forgetSession(): void {
    this.token = null;
    this.open = null;
    // A store that fails to forget is not a reason to fail the call it happened during.
    void Promise.resolve(this.store.clear(this.storageKey)).catch(() => {});
  }

  private persist(token: string): void {
    void Promise.resolve(this.store.write(this.storageKey, token)).catch(() => {});
  }

  private markFailed(clientKey: string): void {
    this.patch({
      messages: this.state.messages.map((m) =>
        m.clientKey === clientKey ? { ...m, pending: false, failed: true } : m,
      ),
    });
  }

  private setError(error: unknown): void {
    const cnct = error instanceof CnctError ? error : null;
    this.patch({
      error: cnct
        ? { code: cnct.code, message: cnct.message }
        : error
          ? { code: 'error', message: String((error as Error).message ?? error) }
          : null,
    });
  }

  private patch(next: Partial<CnctChatState>): void {
    this._state = { ...this._state, ...next };
    if (this._state.conversation) {
      this._state.conversation = settled(this._state.conversation);
      if (!this.hasEnded) this.open = this._state.conversation.id ?? '';
    }
    this.emit('change', this._state);
  }

  private emit<E extends CnctChatEventName>(event: E, detail: CnctChatEvents[E]): void {
    for (const handler of this.listeners.get(event) ?? []) {
      try {
        (handler as (value: CnctChatEvents[E]) => void)(detail);
      } catch (error) {
        // A subscriber that throws is that subscriber's problem, never the socket's.
        this.config.logger?.('error', 'a chat listener threw', error);
      }
    }
  }
}

/** Two conversations, as far as their ids say. A server from before they had ids says nothing. */
const differ = (one?: string | null, other?: string | null): boolean =>
  Boolean(one && other && one !== other);

const notSent = () =>
  new CnctError('The connection dropped before that was sent.', CnctErrorCode.offline);

const PING_EVERY_MS = 25000;
/** How long the server has to answer a ping before the connection is taken for dead. */
const ANSWER_WITHIN_MS = 10000;

/**
 * Before another attempt: exponential with a ceiling and jitter. A hundred tabs recovering from the same
 * blip should not arrive in the same millisecond.
 */
const pause = (attempt: number) =>
  Math.min(30000, 500 * 2 ** attempt) * (0.7 + Math.random() * 0.6);

/**
 * Where the app's own assistant answers, the team has the conversation from the hand-over until it
 * closes. The server says so only once somebody has taken it, and goes on naming them after.
 */
const settled = (conversation: CnctChatConversation): CnctChatConversation => {
  const { handover, status } = conversation;
  if (!handover) return conversation;
  if (status !== 'CLOSED')
    return handover.waiting ? { ...conversation, withPerson: true } : conversation;
  return {
    ...conversation,
    withPerson: false,
    handover: { ...handover, waiting: false, position: null },
  };
};

/** What `POST /messages` and the socket's `send` frame both take. */
interface CnctWireMessage {
  body: string;
  clientKey: string;
  attachmentIds?: string[];
  replyId?: string;
  from?: CnctChatAuthor;
}

export interface CnctChatClientOptions {
  config: CnctConfig | CnctConfigInput;
  credentials: CnctChatPublicKey | string;
  /**
   * How a photo is converted (HEIC to JPEG) and downscaled before upload. Defaults to the browser's
   * own decoder and a canvas; `null` sends every file exactly as picked, and refuses HEIC. Pass one
   * in Node, which has no canvas, to convert there with an image library of your choice.
   */
  imageTranscoder?: CnctImageTranscoder | null;
  /** Where the visitor's session token lives. Defaults to `localStorage`, or memory where blocked. */
  tokenStore?: CnctTokenStore | StorageLike;
  /** The name the first version of this SDK used for {@link tokenStore}. */
  storage?: CnctTokenStore | StorageLike;
  storageKey?: string;
}

/**
 * A refused chat call as a {@link CnctError}. The server's own `code` wins; then what this
 * particular endpoint's status means (`codes`); then a 401 is `unauthenticated`; and anything else
 * is `request_failed`, as it always was. The sentence is the server's, for a person.
 */
function chatFailure(
  status: number,
  data: Record<string, unknown>,
  codes: Record<number, string> = {},
): CnctError {
  const message = typeof data.error === 'string' ? data.error : 'Something went wrong.';
  const code =
    typeof data.code === 'string'
      ? data.code
      : (codes[status] ??
        (status === 401
          ? CnctErrorCode.unauthenticated
          : status === 429
            ? CnctErrorCode.rateLimited
            : CnctErrorCode.requestFailed));
  return new CnctError(message, code, status, data);
}

/**
 * The conversation being written to is not the visitor's any more: it closed, or a newer one has taken
 * its place on another of their devices.
 */
function isOver(error: unknown): error is CnctError {
  return (
    error instanceof CnctError &&
    (error.code === CnctErrorCode.conversationClosed ||
      error.code === CnctErrorCode.conversationChanged)
  );
}

const conversationOver = () =>
  new CnctError('This conversation has ended.', CnctErrorCode.conversationClosed);

/** The device's IANA time zone, or undefined where the runtime will not say. */
function deviceTimeZone(): string | undefined {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || undefined;
  } catch {
    return undefined;
  }
}

function isThenable<T>(value: unknown): value is Promise<T> {
  return (
    value !== null && typeof value === 'object' && typeof (value as Promise<T>).then === 'function'
  );
}

function uid(): string {
  return (
    globalThis.crypto?.randomUUID?.() ??
    `k${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`
  );
}
