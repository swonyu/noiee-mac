import { cancelModelBody } from './model-response-cleanup.mjs';
import { open, lstat, realpath, readdir, rename } from 'node:fs/promises';
import { constants } from 'node:fs';
import { join, isAbsolute, normalize } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { readCompletion } from './completion-stream.mjs';
import { outputPolicy } from './local-models.mjs';
import './attachments.js';
const attachments = globalThis.NoieeAttachments;

const RECORD = 16 * 1024 * 1024,
  TOTAL = 128 * 1024 * 1024,
  UNFINISHED = 128,
  INVENTORY = 128,
  TEXT = 2 * 1024 * 1024;
// New compaction results must fit the next round's carried-summary budget.
// Historical v5 receipts retain their original 32,000-byte validation bound.
export const COMPACTION_SUMMARY_BYTES = 12000;
export const COMPACTION_CARRY_JSON_BYTES = 16000;
const fields = [
  'version',
  'runId',
  'chatId',
  'userMessageId',
  'assistantMessageId',
  'inputDigest',
  'userMessage',
  'requestedModel',
  'resolvedModel',
  'thinking',
  'createdAt',
  'updatedAt',
  'endedAt',
  'revision',
  'status',
  'content',
  'reasoning',
  'finishReason',
  'stopRequested',
  'error',
];
const pending = new Set(['intent', 'running']);
const exact = (v, keys) =>
  v &&
  typeof v === 'object' &&
  !Array.isArray(v) &&
  Object.keys(v).length === keys.length &&
  keys.every((k) => Object.hasOwn(v, k));
const uuid = (v) => typeof v === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(v);
const bytes = (v) => Buffer.byteLength(v, 'utf8');
const text = (v, max) => typeof v === 'string' && v.isWellFormed() && bytes(v) <= max;
const id = (v) => text(v, 160) && v.length > 0 && !/[^\x20-\x7e\x80-\uffff]/.test(v);
const model = (v) => text(v, 800) && v.length <= 200 && v.trim().length > 0 && !/[^\x20-\x7e\x80-\uffff]/.test(v);
const hash = (v) => createHash('sha256').update(v).digest('hex');
const integer = (v) => Number.isSafeInteger(v) && v >= 0;
const errorText = (value) => [...String(value)].slice(0, 450).join('');
const stamp = (s) =>
  ['dev', 'ino', 'mode', 'uid', 'gid', 'nlink', 'size', 'mtimeNs', 'ctimeNs']
    .map((k) => String(s[k]))
    .join(':');
const moved = (s) =>
  ['dev', 'ino', 'mode', 'uid', 'gid', 'nlink', 'size', 'mtimeNs'].map((k) => String(s[k])).join(':');
const directoryStamp = (s) => ['dev', 'ino', 'mode', 'uid', 'gid'].map((k) => String(s[k])).join(':');

function normalizeSubmission(value) {
  const keys = [
    'version',
    'attemptId',
    'path',
    'eventType',
    'isTrusted',
    'observedAt',
    'documentFocused',
    'visibility',
    'activeControl',
    'submitter',
    'retryOfUserMessageId',
  ];
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).length !== keys.length ||
    !keys.every((key) => Object.hasOwn(value, key)) ||
    value.version !== 1 ||
    !uuid(value.attemptId) ||
    !['composer-enter', 'send-button', 'form-submit', 'retry'].includes(value.path) ||
    !['keydown', 'click', 'submit', 'none'].includes(value.eventType) ||
    !(value.eventType === 'none' ? value.isTrusted === null : typeof value.isTrusted === 'boolean') ||
    !Number.isSafeInteger(value.observedAt) ||
    value.observedAt < 0 ||
    typeof value.documentFocused !== 'boolean' ||
    !['visible', 'hidden', 'unknown'].includes(value.visibility) ||
    !['prompt', 'send', 'retry', 'other', 'none'].includes(value.activeControl) ||
    !['send', 'other', 'none', 'not-applicable'].includes(value.submitter)
  )
    throw Error('Invalid submission observation.');
  const retry = value.path === 'retry',
    eventType = {
      'composer-enter': 'keydown',
      'send-button': 'click',
      'form-submit': 'submit',
      retry: 'click',
    }[value.path];
  if (
    (value.eventType !== eventType && value.eventType !== 'none') ||
    (retry &&
      value.retryOfUserMessageId !== null &&
      (typeof value.retryOfUserMessageId !== 'string' ||
        !value.retryOfUserMessageId.isWellFormed() ||
        !value.retryOfUserMessageId.length ||
        new TextEncoder().encode(value.retryOfUserMessageId).length > 160 ||
        /[^\x20-\x7e\x80-\uffff]/.test(value.retryOfUserMessageId))) ||
    (!retry && value.retryOfUserMessageId !== null) ||
    (retry && value.submitter !== 'not-applicable') ||
    (!retry && value.submitter === 'not-applicable') ||
    (['composer-enter', 'send-button'].includes(value.path) && value.submitter !== 'send')
  )
    throw Error('Invalid submission observation path.');
  // Canonical order binds the page-reported observation to the exact admitted input.
  // This does not establish physical input, human identity, intent or tool authority.
  return Object.fromEntries(keys.map((key) => [key, value[key]]));
}

export function chatRunDigest(input) {
  const extra = Object.hasOwn(input, 'longOutput') ? { longOutput: input.longOutput } : {};
  const compact = Object.hasOwn(input, 'purpose'),
    submission = Object.hasOwn(input, 'submission')
      ? { submission: normalizeSubmission(input.submission) }
      : {};
  if (compact && Object.hasOwn(input, 'submission'))
    throw Error('Context compaction cannot carry ordinary submission metadata.');
  if (
    compact &&
    (input.purpose !== 'compact' ||
      input.kind !== undefined ||
      input.thinking !== 'standard' ||
      Object.hasOwn(input, 'longOutput') ||
      !/^[a-f0-9]{64}$/.test(input.sourceDigest))
  )
    throw Error('Invalid context compaction purpose.');
  outputPolicy({ mode: 'chat', effort: input.thinking === 'standard' ? 'none' : 'high', ...extra });
  return hash(
    JSON.stringify({
      chatId: input.chatId,
      userMessageId: input.userMessageId,
      assistantMessageId: input.assistantMessageId,
      messages: input.messages,
      model: input.model,
      thinking: input.thinking,
      ...extra,
      ...(compact ? { purpose: 'compact', sourceDigest: input.sourceDigest } : {}),
      ...submission,
    }),
  );
}

// Two simultaneous text chats or one image chat. Interrupted runs are never replayed.
// One local service writes the files. Identity checks detect changes between saves.
// These checks do not protect against a malicious process running as the same user.
// fault is a trusted fixture seam, never part of a page request.
export class ChatRuns {
  #directory;
  #begin;
  #generation;
  #tickets = new Map();
  #prepare;
  #fetch;
  #url;
  #fault;
  #ancestry = new Map();
  #rows = new Map();
  #disk = new Map();
  #temporary = new Map();
  #loaded = false;
  #queue = Promise.resolve();
  #active = new Map();
  #failed = null;
  #failedResults = new Map();
  #listeners = new Set();
  constructor({ directory, beginInference, admissionGeneration, prepare, fetchImpl, upstream, fault } = {}) {
    if (
      typeof directory !== 'string' ||
      !isAbsolute(directory) ||
      normalize(directory) !== directory ||
      directory === '/' ||
      typeof beginInference !== 'function' ||
      typeof admissionGeneration !== 'function' ||
      typeof prepare !== 'function' ||
      typeof fetchImpl !== 'function' ||
      (fault !== undefined && typeof fault !== 'function')
    )
      throw Error('Invalid trusted text-run assembly.');
    this.#directory = directory;
    this.#begin = beginInference;
    this.#generation = admissionGeneration;
    this.#prepare = prepare;
    this.#fetch = fetchImpl;
    this.#url = upstream + '/v1/chat/completions';
    this.#fault = fault;
  }
  #serial(work) {
    const task = this.#queue.then(work);
    this.#queue = task.catch(() => {});
    return task;
  }
  #blocked(error) {
    this.#failed ??= Error(
      'Chat receipt saving is unconfirmed. Existing files were preserved. ' +
        String(error?.message || error).slice(0, 500),
    );
    return this.#failed;
  }
  async #guard() {
    // The launcher creates this private leaf. Keep filesystem access scoped to it.
    const path = this.#directory;
    const before = await lstat(path, { bigint: true });
    if (
      !before.isDirectory() ||
      before.isSymbolicLink() ||
      before.uid !== BigInt(process.getuid()) ||
      (before.mode & 0o077n) !== 0n ||
      (await realpath(path)) !== path
    ) {
      throw Error('The run directory must be a private directory owned by this user.');
    }
    const file = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      const stamp = directoryStamp(await file.stat({ bigint: true }));
      if (
        stamp !== directoryStamp(before) ||
        (this.#ancestry.has(path) && this.#ancestry.get(path) !== stamp) ||
        stamp !== directoryStamp(await lstat(path, { bigint: true })) ||
        (await realpath(path)) !== path
      ) {
        throw Error('Chat directory identity changed.');
      }
      this.#ancestry.set(path, stamp);
      return true;
    } finally {
      await file.close();
    }
  }
  async #read(path) {
    let before;
    try {
      before = await lstat(path, { bigint: true });
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
    const valid = (s) =>
      s.isFile() &&
      !s.isSymbolicLink() &&
      s.uid === BigInt(process.getuid()) &&
      s.nlink === 1n &&
      (s.mode & 0o7777n) === 0o600n &&
      s.size >= 0n &&
      s.size <= BigInt(RECORD);
    if (!valid(before)) throw Error('Unsafe or oversized chat receipt.');
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const opened = await file.stat({ bigint: true });
      if (!valid(opened) || stamp(opened) !== stamp(before)) throw Error('Chat receipt changed while opening.');
      const data = Buffer.alloc(Number(opened.size) + 1);
      let size = 0;
      while (size < data.length) {
        const row = await file.read(data, size, data.length - size, size);
        if (!row.bytesRead) break;
        size += row.bytesRead;
      }
      const after = await file.stat({ bigint: true }),
        named = await lstat(path, { bigint: true });
      if (
        BigInt(size) !== opened.size ||
        !valid(after) ||
        !valid(named) ||
        stamp(opened) !== stamp(after) ||
        stamp(opened) !== stamp(named) ||
        (await realpath(path)) !== path
      )
        throw Error('Chat receipt changed during read.');
      return {
        bytes: data.subarray(0, size),
        stamp: stamp(after),
        moved: moved(after),
        hash: hash(data.subarray(0, size)),
      };
    } finally {
      await file.close();
    }
  }
  #validate(row) {
    const modern = row?.version === 3,
      compact = row?.version === 5,
      expected = [
        ...fields,
        ...(modern ? ['userContentDigest'] : []),
        ...(compact ? ['purpose', 'sourceDigest'] : []),
        ...(Object.hasOwn(row ?? {}, 'submission') ? ['submission'] : []),
      ];
    if (
      ![1, 3, 5].includes(row?.version) ||
      !exact(row, expected) ||
      (compact &&
        (row.purpose !== 'compact' ||
          !/^[a-f0-9]{64}$/.test(row.sourceDigest) ||
          row.thinking !== 'standard' ||
          bytes(row.content) + bytes(row.reasoning) > 32000)) ||
      (modern && !/^[a-f0-9]{64}$/.test(row.userContentDigest)) ||
      !uuid(row.runId) ||
      !id(row.chatId) ||
      !id(row.userMessageId) ||
      !id(row.assistantMessageId) ||
      row.userMessageId === row.assistantMessageId ||
      !/^[a-f0-9]{64}$/.test(row.inputDigest) ||
      !text(row.userMessage, 96000) ||
      !row.userMessage.trim() ||
      !model(row.requestedModel) ||
      !(row.resolvedModel === null || model(row.resolvedModel)) ||
      !['standard', 'deep'].includes(row.thinking) ||
      !integer(row.createdAt) ||
      !integer(row.updatedAt) ||
      row.updatedAt < row.createdAt ||
      !integer(row.revision) ||
      row.revision < 1 ||
      !['intent', 'running', 'complete', 'length', 'stopped', 'error', 'unconfirmed'].includes(row.status) ||
      !text(row.content, TEXT) ||
      !text(row.reasoning, TEXT) ||
      bytes(row.content) + bytes(row.reasoning) > TEXT ||
      typeof row.stopRequested !== 'boolean' ||
      !(row.error === null || text(row.error, 2000)) ||
      !(row.finishReason === null || ['stop', 'length'].includes(row.finishReason)) ||
      !(row.endedAt === null || (integer(row.endedAt) && row.endedAt >= row.createdAt)) ||
      bytes(JSON.stringify(row)) > RECORD
    )
      throw Error('Invalid chat receipt schema or bound.');
    if (Object.hasOwn(row, 'submission')) {
      if (compact) throw Error('Context compaction cannot carry ordinary submission metadata.');
      normalizeSubmission(row.submission);
    }
    if (pending.has(row.status) ? row.endedAt !== null : row.endedAt === null)
      throw Error('Invalid chat receipt terminal time.');
    if (
      ['complete', 'length'].includes(row.status) &&
      ((!row.content.trim() && !(row.status === 'length' && row.thinking === 'deep' && row.reasoning.trim())) ||
        row.finishReason !== (row.status === 'complete' ? 'stop' : 'length') ||
        row.error !== null)
    )
      throw Error('Invalid complete chat receipt.');
    return row;
  }
  async #load(create = false) {
    if (!(await this.#guard(create))) {
      if (this.#loaded && this.#rows.size) throw Error('Chat receipt directory disappeared.');
      this.#loaded = true;
      return;
    }
    const names = await readdir(this.#directory);
    const rows = new Map(),
      disk = new Map(),
      temporary = new Map();
    let total = 0;
    for (const name of names) {
      const parts = name.split('.'),
        unfinished =
          parts.length === 4 && parts[0] === '' && uuid(parts[1]) && uuid(parts[2]) && parts[3] === 'tmp';
      if (!unfinished && !(parts.length === 2 && uuid(parts[0]) && parts[1] === 'json'))
        throw Error('Unexpected chat receipt files; preserved for inspection.');
      const value = await this.#read(join(this.#directory, name));
      if (!value) throw Error('Chat receipt disappeared.');
      total += value.bytes.length;
      if (total > TOTAL) throw Error('Chat receipt store exceeds its bound.');
      // Interrupted bytes are evidence only. Never parse, publish or replay them.
      if (unfinished) {
        if (temporary.size >= UNFINISHED) throw Error('Retained unfinished chat receipts exceed their bound.');
        temporary.set(name, { ...value, runId: parts[1] });
        continue;
      }
      const row = this.#validate(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(value.bytes)));
      if (name !== row.runId + '.json' || rows.has(row.runId))
        throw Error('Chat receipt filename binding differs.');
      rows.set(row.runId, row);
      disk.set(row.runId, value);
    }
    const changed = (current, previous) =>
      current.size !== previous.size ||
      [...current].some(
        ([id, value]) => value.stamp !== previous.get(id)?.stamp || value.hash !== previous.get(id)?.hash,
      );
    if (this.#loaded && (changed(disk, this.#disk) || changed(temporary, this.#temporary)))
      throw Error('Chat receipts changed outside this backend.');
    await this.#guard();
    this.#rows = rows;
    this.#disk = disk;
    this.#temporary = temporary;
    this.#loaded = true;
  }
  #unfinished(runId) {
    return [...this.#temporary.values()].some((value) => value.runId === runId);
  }
  #storedBytes() {
    return [...this.#disk.values(), ...this.#temporary.values()].reduce(
      (sum, value) => sum + value.bytes.length,
      0,
    );
  }
  #reserve(runId) {
    const reserved = [...this.#active.keys()].filter((id) => id !== runId && !this.#rows.has(id)).length;
    if (this.#temporary.size >= UNFINISHED || this.#storedBytes() + (2 + reserved) * RECORD > TOTAL)
      throw Error('Chat receipt capacity reached. Existing receipts were kept.');
  }
  #save(row) {
    return this.#serial(async () => {
      if (this.#failed) throw this.#failed;
      try {
        this.#validate(row);
        await this.#load(true);
        const encoded = Buffer.from(JSON.stringify(row));
        if (this.#temporary.size >= UNFINISHED || this.#storedBytes() + encoded.length > TOTAL)
          throw Error('Chat receipt store is full. Existing receipts were kept.');
        // Node's permission model blocks fsync on file descriptors. Keep the
        // same filesystem limits and request synchronous writes at open time.
        const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;
        const temp = join(this.#directory, '.' + row.runId + '.' + randomUUID() + '.tmp'),
          file = await open(
            temp,
            process.permission ? flags | constants.O_SYNC : flags,
            0o600,
          );
        try {
          await file.writeFile(encoded);
          if (!process.permission) await file.sync();
        } finally {
          await file.close();
        }
        const written = await this.#read(temp);
        if (written.hash !== hash(encoded)) throw Error('Temporary chat receipt changed.');
        await this.#fault?.('before-commit', structuredClone(row));
        await this.#guard();
        const previous = await this.#read(join(this.#directory, row.runId + '.json')),
          known = this.#disk.get(row.runId);
        if (
          (previous?.stamp ?? null) !== (known?.stamp ?? null) ||
          (previous?.hash ?? null) !== (known?.hash ?? null)
        )
          throw Error('Chat receipt changed before commit.');
        await rename(temp, join(this.#directory, row.runId + '.json'));
        const directory = await open(
          this.#directory,
          constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
        );
        try {
          if (directoryStamp(await directory.stat({ bigint: true })) !== this.#ancestry.get(this.#directory))
            throw Error('Chat receipt directory changed before sync.');
          // With permissions enabled, the rename is verified by reopening the
          // file below. A directory flush after a power loss is not guaranteed.
          if (!process.permission) await directory.sync();
        } finally {
          await directory.close();
        }
        await this.#guard();
        const committed = await this.#read(join(this.#directory, row.runId + '.json'));
        if (committed?.hash !== written.hash || committed?.moved !== written.moved)
          throw Error('Committed chat receipt changed.');
        this.#rows.set(row.runId, structuredClone(row));
        this.#disk.set(row.runId, committed);
      } catch (error) {
        throw this.#blocked(error);
      }
    });
  }
  #view(row) {
    const active = this.#active.get(row.runId),
      failed = this.#failedResults.get(row.runId);
    if (failed) return structuredClone(failed);
    const run = structuredClone(this.#rows.get(row.runId) ?? row),
      durableRevision = this.#rows.get(row.runId)?.revision ?? 0;
    if (!active && pending.has(run.status)) {
      run.status = 'unconfirmed';
      run.error =
        'The backend exited before completion was confirmed. The last saved partial is retained; no replay was made.';
    }
    return {
      ...(active?.image ? { image: active.image } : {}),
      run,
      live: !!active,
      parallelText: active?.parallelText === true,
      durableRevision,
      persistence: active?.saveError
        ? 'failed'
        : !active || active.row.revision === durableRevision
          ? 'saved'
          : 'pending',
      saveError: active?.saveError ?? null,
    };
  }
  #publish(run) {
    const value = this.#view(run);
    for (const listener of Array.from(this.#listeners))
      if (listener.id === run.runId)
        try {
          listener.send(value);
        } catch {
          this.#listeners.delete(listener);
        }
  }
  async inspect(runId) {
    if (!uuid(runId)) throw Error('Invalid text-run ID.');
    const active = this.#active.get(runId);
    if (active) return this.#view(active.row);
    if (this.#failedResults.has(runId)) return structuredClone(this.#failedResults.get(runId));
    return this.#serial(async () => {
      await this.#load();
      const row = this.#rows.get(runId);
      if (!row && this.#unfinished(runId))
        throw Error('Uncommitted chat receipt evidence is retained. No request was replayed.');
      if (!row) return { run: null, live: false, durableRevision: 0, persistence: 'absent', saveError: null };
      return this.#view(row);
    });
  }
  async list() {
    return this.#serial(async () => {
      await this.#load();
      const rows = new Map(this.#rows);
      for (const entry of this.#active.values()) rows.set(entry.row.runId, entry.row);
      return {
        generation: this.#generation(),
        truncated: rows.size > INVENTORY,
        runs: [...rows.values()]
          .sort(
            (a, b) =>
              Number(this.#active.has(b.runId)) - Number(this.#active.has(a.runId)) ||
              b.updatedAt - a.updatedAt ||
              a.runId.localeCompare(b.runId),
          )
          .slice(0, INVENTORY)
          .map((row) => {
            const view = { ...this.#view(row) };
            delete view.image;
            return {
              ...view,
              run: { ...view.run, content: undefined, reasoning: undefined, userMessage: undefined },
            };
          }),
      };
    });
  }
  async subscribe(runId, send) {
    if (this.#listeners.size >= 4) throw Error('Too many text-run subscribers.');
    const initial = await this.inspect(runId);
    if (!initial.run) throw Error('Saved text run not found.');
    if (this.#listeners.size >= 4) throw Error('Too many text-run subscribers.');
    const listener = { id: runId, send };
    this.#listeners.add(listener);
    try {
      send(this.#view(this.#active.get(runId)?.row ?? this.#rows.get(runId) ?? initial.run));
    } catch (error) {
      this.#listeners.delete(listener);
      throw error;
    }
    return () => this.#listeners.delete(listener);
  }
  prepareAdmission(input) {
    if (
      !exact(input, ['runId', 'inputDigest', 'generation']) ||
      !uuid(input.runId) ||
      typeof input.inputDigest !== 'string' ||
      !/^[a-f0-9]{64}$/.test(input.inputDigest) ||
      !uuid(input.generation) ||
      input.generation !== this.#generation()
    )
      throw Error('Text admission expired or is invalid. The draft is kept; submit explicitly after refresh.');
    const active = this.#active.get(input.runId);
    if (active && active.row.inputDigest !== input.inputDigest)
      throw Error('Text-run ID already belongs to different input.');
    for (const [id, ticket] of this.#tickets)
      if (ticket.generation !== input.generation) this.#tickets.delete(id);
    if (this.#tickets.has(input.runId) && this.#tickets.get(input.runId).inputDigest !== input.inputDigest)
      throw Error('Text-run ID already belongs to different input.');
    // two unused tickets; a third explicit preparation evicts the oldest, so lost replies cannot lock admission.
    if (!this.#tickets.has(input.runId)) {
      if (this.#tickets.size >= 2) this.#tickets.delete(this.#tickets.keys().next().value);
      this.#tickets.set(input.runId, { ...input, ticket: randomUUID() });
    }
    return { ...this.#tickets.get(input.runId) };
  }
  async start(input, authorization) {
    const compact = Object.hasOwn(input, 'purpose'),
      keys = [
        'runId',
        'chatId',
        'userMessageId',
        'assistantMessageId',
        'messages',
        'model',
        'thinking',
        ...(compact ? ['purpose', 'sourceDigest'] : []),
        ...(Object.hasOwn(input, 'submission') ? ['submission'] : []),
      ];
    if (
      !(exact(input, keys) || exact(input, [...keys, 'longOutput'])) ||
      !uuid(input.runId) ||
      !id(input.chatId) ||
      !id(input.userMessageId) ||
      !id(input.assistantMessageId) ||
      input.userMessageId === input.assistantMessageId ||
      !model(input.model) ||
      !['standard', 'deep'].includes(input.thinking) ||
      !Array.isArray(input.messages) ||
      !input.messages.length
    )
      throw Error('Invalid text-run admission.');
    if (
      compact &&
      (input.messages.length !== 1 ||
        input.messages[0].role !== 'user' ||
        typeof input.messages[0].content !== 'string' ||
        bytes(input.messages[0].content) > 32000)
    )
      throw Error('Context compaction requires one bounded text request.');
    const digest = chatRunDigest(input);
    let active = this.#active.get(input.runId);
    if (active) {
      if (active.row.inputDigest !== digest) throw Error('Text-run ID already belongs to different input.');
      return active.admission;
    }
    // Existing evidence is read before reserving inference; stale unknown starts cannot create a store.
    await this.#serial(() => this.#load());
    active = this.#active.get(input.runId);
    if (active) {
      if (active.row.inputDigest !== digest) throw Error('Text-run ID already belongs to different input.');
      return active.admission;
    }
    const existing = this.#rows.get(input.runId);
    if (existing) {
      if (existing.inputDigest !== digest) throw Error('Text-run ID already belongs to different input.');
      return this.#view(existing);
    }
    if (this.#unfinished(input.runId))
      throw Error('Uncommitted chat receipt evidence is retained for this run ID. No request was replayed.');
    if (this.#failed) throw this.#failed;
    const ticket = this.#tickets.get(input.runId);
    if (
      !exact(authorization, ['ticket', 'generation']) ||
      !uuid(authorization.ticket) ||
      !uuid(authorization.generation) ||
      !ticket ||
      ticket.ticket !== authorization.ticket ||
      ticket.generation !== authorization.generation ||
      ticket.generation !== this.#generation() ||
      ticket.runId !== input.runId ||
      ticket.inputDigest !== digest
    )
      throw Error('Text admission expired or was stopped. The draft is kept; no request was started.');
    const parallelText = !input.messages.some(
      (message) => Array.isArray(message.content) && message.content.some((part) => part.type === 'image_url'),
    );
    const occupied = [...this.#active.values()];
    if (occupied.some((entry) => entry.row.chatId === input.chatId))
      throw Error('This chat already has a live run. Wait for it or stop it before sending again.');
    if (
      occupied.length >= 2 ||
      occupied.some((entry) => !entry.parallelText) ||
      (!parallelText && occupied.length)
    )
      throw Error(
        'Two text-only Chats can run at once; wait for other chats to finish before sending images. Your draft is kept.',
      );
    this.#tickets.delete(input.runId);
    const userContent = input.messages.at(-1).content,
      multimodal = Array.isArray(userContent);
    const now = Date.now(),
      row = {
        version: compact ? 5 : multimodal ? 3 : 1,
        runId: input.runId,
        chatId: input.chatId,
        userMessageId: input.userMessageId,
        assistantMessageId: input.assistantMessageId,
        inputDigest: digest,
        userMessage: attachments.text(userContent),
        ...(multimodal ? { userContentDigest: hash(JSON.stringify(userContent)) } : {}),
        requestedModel: input.model,
        resolvedModel: null,
        thinking: input.thinking,
        createdAt: now,
        updatedAt: now,
        endedAt: null,
        revision: 1,
        status: 'intent',
        content: '',
        reasoning: '',
        finishReason: null,
        stopRequested: false,
        error: null,
        ...(compact ? { purpose: 'compact', sourceDigest: input.sourceDigest } : {}),
        ...(Object.hasOwn(input, 'submission') ? { submission: normalizeSubmission(input.submission) } : {}),
      };
    this.#validate(row);
    this.#reserve(row.runId);
    const inference = this.#begin();
    let settle;
    const entry = {
      row,
      parallelText,
      inference,
      done: new Promise((resolve) => (settle = resolve)),
      settle,
      timer: null,
      checkpoint: null,
      saveError: null,
      admission: null,
    };
    this.#active.set(row.runId, entry);
    entry.admission = (async () => {
      try {
        await this.#serial(() => this.#load(true));
        const existing = this.#rows.get(row.runId);
        if (existing) {
          if (existing.inputDigest !== digest) throw Error('Text-run ID already belongs to different input.');
          this.#active.delete(row.runId);
          inference.finish();
          entry.settle();
          return this.#view(existing);
        }
        this.#reserve(row.runId);
        await this.#save(row);
        if (!inference.controller.signal.aborted) inference.accept();
        void this.#execute(entry, structuredClone(input));
        return this.#view(row);
      } catch (error) {
        this.#active.delete(row.runId);
        inference.finish();
        entry.settle();
        throw error;
      }
    })();
    return entry.admission;
  }
  #checkpoint(entry) {
    if (entry.timer || entry.checkpoint || entry.saveError) return;
    entry.timer = setTimeout(() => {
      entry.timer = null;
      const row = structuredClone(entry.row);
      entry.checkpoint = this.#save(row)
        .catch((error) => {
          entry.saveError = error.message;
          entry.inference.controller.abort(error);
        })
        .finally(() => {
          entry.checkpoint = null;
          if (this.#active.get(row.runId) === entry) {
            this.#publish(entry.row);
            if (!entry.saveError && entry.row.revision > (this.#rows.get(row.runId)?.revision ?? 0))
              this.#checkpoint(entry);
          }
        });
    }, 150);
  }
  async #execute(entry, input) {
    const { controller } = entry.inference,
      { signal } = controller;
    let final;
    const compact = input.purpose === 'compact',
      policy = compact
        ? { deadlineMs: 120000 }
        : outputPolicy({
            mode: 'chat',
            effort: input.thinking === 'deep' ? 'high' : 'none',
            ...(Object.hasOwn(input, 'longOutput') ? { longOutput: input.longOutput } : {}),
          });
    const timeout = setTimeout(
      () => controller.abort(Error('The local text run reached its time limit. Partial text is retained.')),
      policy.deadlineMs,
    );
    const changed = () => {
      entry.row.revision++;
      entry.row.updatedAt = Math.max(Date.now(), entry.row.createdAt);
      this.#publish(entry.row);
      this.#checkpoint(entry);
    };
    try {
      signal.throwIfAborted();
      let payload = await this.#prepare(input, signal);
      signal.throwIfAborted();
      if (compact) {
        if (payload.model !== input.model)
          throw Error('Context compaction resolved a different model. No substitute was used.');
        payload = { ...payload, max_tokens: 4096, tool_choice: 'none' };
        delete payload.tools;
      }
      entry.row.resolvedModel = payload.model;
      entry.row.status = 'running';
      changed();
      const response = await this.#fetch(this.#url, {
        method: 'POST',
        signal,
        redirect: 'error',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (signal.aborted) {
        cancelModelBody(response.body);
        signal.throwIfAborted();
      }
      if (response.redirected || (response.status >= 300 && response.status < 400) || !response.ok) {
        cancelModelBody(response.body);
        throw Error('Local model request failed or redirected (HTTP ' + response.status + ').');
      }
      const append = (key, chunk) => {
        if (
          compact &&
          (bytes(entry.row.content) + bytes(entry.row.reasoning) + bytes(chunk) > COMPACTION_SUMMARY_BYTES ||
            bytes(JSON.stringify(entry.row.content + (key === 'content' ? chunk : ''))) >
              COMPACTION_CARRY_JSON_BYTES)
        )
          throw Error(
            'Context summary exceeded its UTF-8 carry budget (12,000 raw bytes or 16,000 JSON-encoded bytes). Partial output is retained; original history and compaction progress are unchanged.',
          );
        entry.row[key] += chunk;
        changed();
      };
      const result = await readCompletion(response, {
        signal,
        onContent: (chunk) => append('content', chunk),
        onReasoning: (chunk) => append('reasoning', chunk),
      });
      signal.throwIfAborted();
      const choice = result.choices?.[0];
      if (
        compact &&
        (bytes(choice?.message?.content ?? '') + bytes(choice?.message?.reasoning_content ?? '') >
          COMPACTION_SUMMARY_BYTES ||
          bytes(JSON.stringify(choice?.message?.content ?? '')) > COMPACTION_CARRY_JSON_BYTES)
      )
        throw Error(
          'Context summary exceeded its UTF-8 carry budget. Original history and compaction progress are unchanged.',
        );
      if (
        !['stop', 'length'].includes(choice?.finish_reason) ||
        choice.message?.tool_calls?.length ||
        choice.message?.function_call ||
        (!choice.message?.content?.trim() &&
          !(
            choice.finish_reason === 'length' &&
            input.thinking === 'deep' &&
            choice.message?.reasoning_content?.trim()
          ))
      )
        throw Error('The text answer did not finish without tools. Partial text is retained.');
      final = {
        ...entry.row,
        content: choice.message.content ?? '',
        reasoning: choice.message.reasoning_content || '',
        status: choice.finish_reason === 'length' ? 'length' : 'complete',
        finishReason: choice.finish_reason,
        error: null,
      };
    } catch (error) {
      const stop = signal.aborted && signal.reason?.name === 'AbortError';
      final = {
        ...entry.row,
        status: stop ? 'stopped' : 'error',
        stopRequested: stop,
        error: errorText(stop ? 'Stopped. Any saved partial text is retained.' : error.message || error),
      };
    } finally {
      clearTimeout(timeout);
      await this.#finish(entry, final);
    }
  }

  async #finish(entry, final) {
    clearTimeout(entry.timer);
    entry.timer = null;
    await entry.checkpoint;
    clearTimeout(entry.timer);
    entry.timer = null;
    final = {
      ...final,
      revision: entry.row.revision + 1,
      updatedAt: Math.max(Date.now(), entry.row.createdAt),
      endedAt: Math.max(Date.now(), entry.row.createdAt),
    };
    try {
      await this.#save(final);
      entry.row = final;
    } catch (error) {
      entry.saveError = error.message;
      entry.row = {
        ...final,
        status: final.status === 'stopped' ? 'stopped' : 'unconfirmed',
        error:
          'Generation settled, but final receipt saving failed. Only the last durable revision can be recovered.',
      };
    }
    if (this.#active.get(final.runId) === entry) this.#active.delete(final.runId);
    if (entry.saveError)
      this.#failedResults.set(final.runId, {
        run: structuredClone(entry.row),
        live: false,
        durableRevision: this.#rows.get(final.runId)?.revision ?? 0,
        persistence: 'failed',
        saveError: entry.saveError,
      });
    this.#publish(entry.row);
    entry.inference.finish();
    entry.settle();
  }
  async stop(runId) {
    if (!uuid(runId)) throw Error('Invalid text-run ID.');
    this.#tickets.delete(runId);
    const entry = this.#active.get(runId);
    if (entry) {
      entry.inference.controller.abort();
      await entry.done;
    }
    return this.inspect(runId);
  }
}
