import { cp, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { closeLocalRuntimeDb } from '../../src/persistence/db.js';
import { SqliteLocalTurnDiffStore } from '../../src/persistence/sqlite-persistence.js';
import type { LocalSessionRecord } from '../../src/sessions/controller.js';
import { mutateLocalTurnDiff } from '../../src/turns/diff-api.js';
import { LocalTurnDiffCapability } from '../../src/turns/diff-capability.js';
import { LocalTurnDiffRewindCapability } from '../../src/turns/diff-rewind.js';
import { LocalTurnFileChangeCaptureService } from '../../src/turns/file-changes.js';

let root: string;
let workspaceDir: string;
let forkWorkspaceDir: string;
let dataDir: string;
let diffStore: SqliteLocalTurnDiffStore;
let captureService: LocalTurnFileChangeCaptureService;
let rewindCapability: LocalTurnDiffRewindCapability;
let diffCapability: LocalTurnDiffCapability;
let idCounter: number;

function makeSession(sessionId: string): LocalSessionRecord {
  const now = 1_700_000_000_000;
  return {
    sessionId,
    agentName: 'test-agent',
    workspaceDir,
    createdAtMs: now,
    updatedAtMs: now,
  } as LocalSessionRecord;
}

async function writeWorkspaceFile(relativePath: string, content: string): Promise<void> {
  const fullPath = path.join(workspaceDir, relativePath);
  await mkdir(path.dirname(fullPath), { recursive: true });
  await writeFile(fullPath, content, 'utf8');
}

async function readWorkspaceFile(dir: string, relativePath: string): Promise<string> {
  return readFile(path.join(dir, relativePath), 'utf8');
}

async function runToolEdit(input: {
  sessionId: string;
  turnId: string;
  toolName: 'Edit' | 'Write';
  toolCallId: string;
  file: string;
  nextContent: string;
}): Promise<void> {
  const toolArgs = { file_path: path.join(workspaceDir, input.file) };
  await captureService.captureToolUseStart({
    sessionId: input.sessionId,
    turnId: input.turnId,
    toolName: input.toolName,
    toolCallId: input.toolCallId,
    toolArgs,
  });
  await writeWorkspaceFile(input.file, input.nextContent);
  await captureService.captureToolUseFinish({
    sessionId: input.sessionId,
    turnId: input.turnId,
    toolName: input.toolName,
    toolCallId: input.toolCallId,
    toolArgs,
  });
}

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'turn-diff-interleaved-'));
  workspaceDir = path.join(root, 'workspace');
  forkWorkspaceDir = path.join(root, 'fork-workspace');
  dataDir = path.join(root, 'data');
  await mkdir(workspaceDir, { recursive: true });
  diffStore = new SqliteLocalTurnDiffStore(dataDir);
  idCounter = 0;
  captureService = new LocalTurnFileChangeCaptureService(diffStore, {
    nowMs: () => 1_700_000_000_000 + idCounter,
    makeId: (prefix) => `${prefix}_${++idCounter}`,
  });
  rewindCapability = new LocalTurnDiffRewindCapability(diffStore);
  diffCapability = new LocalTurnDiffCapability(diffStore, () => 1_700_000_001_000);
});

afterEach(async () => {
  closeLocalRuntimeDb(dataDir);
  await rm(root, { recursive: true, force: true });
}, process.platform === 'win32' ? 30_000 : 10_000);

describe('turn diff interleaved external edit protection', () => {
  it('protects an existing file modified manually between two Edit tool calls', async () => {
    const session = makeSession('sess-edit-manual-edit');
    const turnId = 'turn-1';
    await writeWorkspaceFile('notes.txt', 'v0\n');

    await captureService.begin(session, turnId);
    await runToolEdit({
      sessionId: session.sessionId,
      turnId,
      toolName: 'Edit',
      toolCallId: 'call-1',
      file: 'notes.txt',
      nextContent: 'v0\nagent-1\n',
    });

    await writeWorkspaceFile('notes.txt', 'v0\nagent-1\nmanual-edit\n');

    await runToolEdit({
      sessionId: session.sessionId,
      turnId,
      toolName: 'Edit',
      toolCallId: 'call-2',
      file: 'notes.txt',
      nextContent: 'v0\nagent-1\nmanual-edit\nagent-2\n',
    });

    const finalized = await captureService.finalizeLatestPending(session.sessionId, {
      turnId,
      assistantMessageId: 'msg-1',
    });
    expect(finalized.captured).toBe(true);

    const preview = await rewindCapability.preview({
      sessionId: session.sessionId,
      turnIds: [turnId],
      partiallyRetainedTurnIds: [],
    });
    expect(preview.turns).toEqual([
      {
        turnId,
        files: [{ file: 'notes.txt', action: 'modified', status: 'skipped' }],
      },
    ]);

    await rewindCapability.preflight({
      operationId: 'op-rewind-1',
      sessionId: session.sessionId,
      fullyDeletedTurnIds: [turnId],
      partiallyRetainedTurnIds: [],
    });
    const receipt = await rewindCapability.apply({
      operationId: 'op-rewind-1',
      sessionId: session.sessionId,
    });
    expect(receipt).toEqual({ status: 'rewound', revertedTurnIds: [] });
    expect(await readWorkspaceFile(workspaceDir, 'notes.txt')).toBe(
      'v0\nagent-1\nmanual-edit\nagent-2\n',
    );

    const revertResult = await mutateLocalTurnDiff({
      diffStore,
      sessionId: session.sessionId,
      selector: { turnId },
      action: 'revert',
      nowMs: () => 1_700_000_002_000,
    });
    expect(revertResult.status).toBe(409);
    expect(revertResult.body.success).toBe(false);
    expect(await readWorkspaceFile(workspaceDir, 'notes.txt')).toBe(
      'v0\nagent-1\nmanual-edit\nagent-2\n',
    );

    await cp(workspaceDir, forkWorkspaceDir, { recursive: true });
    await diffCapability.forkPrefix({
      operationId: 'op-fork-1',
      sourceSessionId: session.sessionId,
      targetSessionId: 'sess-fork-1',
      targetWorkspaceDir: forkWorkspaceDir,
      retainedTurnIds: [],
      rewindTargetWorkspace: true,
    });
    expect(await readWorkspaceFile(forkWorkspaceDir, 'notes.txt')).toBe(
      'v0\nagent-1\nmanual-edit\nagent-2\n',
    );
  });

  it('protects a newly written file modified manually before a subsequent Edit tool call', async () => {
    const session = makeSession('sess-write-manual-edit');
    const turnId = 'turn-1';

    await captureService.begin(session, turnId);
    await runToolEdit({
      sessionId: session.sessionId,
      turnId,
      toolName: 'Write',
      toolCallId: 'call-1',
      file: 'created.txt',
      nextContent: 'initial-write\n',
    });

    await writeWorkspaceFile('created.txt', 'initial-write\nmanual-note\n');

    await runToolEdit({
      sessionId: session.sessionId,
      turnId,
      toolName: 'Edit',
      toolCallId: 'call-2',
      file: 'created.txt',
      nextContent: 'initial-write\nmanual-note\nagent-followup\n',
    });

    const finalized = await captureService.finalizeLatestPending(session.sessionId, {
      turnId,
      assistantMessageId: 'msg-1',
    });
    expect(finalized.captured).toBe(true);

    const preview = await rewindCapability.preview({
      sessionId: session.sessionId,
      turnIds: [turnId],
      partiallyRetainedTurnIds: [],
    });
    expect(preview.turns).toEqual([
      {
        turnId,
        files: [{ file: 'created.txt', action: 'created', status: 'skipped' }],
      },
    ]);

    await rewindCapability.preflight({
      operationId: 'op-rewind-2',
      sessionId: session.sessionId,
      fullyDeletedTurnIds: [turnId],
      partiallyRetainedTurnIds: [],
    });
    const receipt = await rewindCapability.apply({
      operationId: 'op-rewind-2',
      sessionId: session.sessionId,
    });
    expect(receipt).toEqual({ status: 'rewound', revertedTurnIds: [] });
    expect(await readWorkspaceFile(workspaceDir, 'created.txt')).toBe(
      'initial-write\nmanual-note\nagent-followup\n',
    );

    const revertResult = await mutateLocalTurnDiff({
      diffStore,
      sessionId: session.sessionId,
      selector: { turnId },
      action: 'revert',
      nowMs: () => 1_700_000_002_000,
    });
    expect(revertResult.status).toBe(409);
    expect(await readWorkspaceFile(workspaceDir, 'created.txt')).toBe(
      'initial-write\nmanual-note\nagent-followup\n',
    );

    await cp(workspaceDir, forkWorkspaceDir, { recursive: true });
    await diffCapability.forkPrefix({
      operationId: 'op-fork-2',
      sourceSessionId: session.sessionId,
      targetSessionId: 'sess-fork-2',
      targetWorkspaceDir: forkWorkspaceDir,
      retainedTurnIds: [],
      rewindTargetWorkspace: true,
    });
    expect(await readWorkspaceFile(forkWorkspaceDir, 'created.txt')).toBe(
      'initial-write\nmanual-note\nagent-followup\n',
    );
  });

  it('rewinds unaffected files in a multi-file turn while protecting the manually edited file', async () => {
    const session = makeSession('sess-multi-file');
    const turnId = 'turn-1';
    await writeWorkspaceFile('affected.txt', 'a0\n');
    await writeWorkspaceFile('clean.txt', 'c0\n');

    await captureService.begin(session, turnId);
    await runToolEdit({
      sessionId: session.sessionId,
      turnId,
      toolName: 'Edit',
      toolCallId: 'call-1',
      file: 'affected.txt',
      nextContent: 'a0\na1\n',
    });
    await runToolEdit({
      sessionId: session.sessionId,
      turnId,
      toolName: 'Edit',
      toolCallId: 'call-2',
      file: 'clean.txt',
      nextContent: 'c0\nc1\n',
    });

    await writeWorkspaceFile('affected.txt', 'a0\na1\nmanual\n');

    await runToolEdit({
      sessionId: session.sessionId,
      turnId,
      toolName: 'Edit',
      toolCallId: 'call-3',
      file: 'affected.txt',
      nextContent: 'a0\na1\nmanual\na2\n',
    });

    await captureService.finalizeLatestPending(session.sessionId, {
      turnId,
      assistantMessageId: 'msg-1',
    });

    const preview = await rewindCapability.preview({
      sessionId: session.sessionId,
      turnIds: [turnId],
      partiallyRetainedTurnIds: [],
    });
    expect(preview.turns).toEqual([
      {
        turnId,
        files: [
          { file: 'affected.txt', action: 'modified', status: 'skipped' },
          { file: 'clean.txt', action: 'modified', status: 'ready' },
        ],
      },
    ]);

    await cp(workspaceDir, forkWorkspaceDir, { recursive: true });
    await diffCapability.forkPrefix({
      operationId: 'op-fork-3',
      sourceSessionId: session.sessionId,
      targetSessionId: 'sess-fork-3',
      targetWorkspaceDir: forkWorkspaceDir,
      retainedTurnIds: [],
      rewindTargetWorkspace: true,
    });
    expect(await readWorkspaceFile(forkWorkspaceDir, 'affected.txt')).toBe('a0\na1\nmanual\na2\n');
    expect(await readWorkspaceFile(forkWorkspaceDir, 'clean.txt')).toBe('c0\n');

    await rewindCapability.preflight({
      operationId: 'op-rewind-3',
      sessionId: session.sessionId,
      fullyDeletedTurnIds: [turnId],
      partiallyRetainedTurnIds: [],
    });
    const receipt = await rewindCapability.apply({
      operationId: 'op-rewind-3',
      sessionId: session.sessionId,
    });
    expect(receipt).toEqual({ status: 'rewound', revertedTurnIds: [] });
    expect(await readWorkspaceFile(workspaceDir, 'affected.txt')).toBe('a0\na1\nmanual\na2\n');
    expect(await readWorkspaceFile(workspaceDir, 'clean.txt')).toBe('c0\n');
  });

  it('still rewinds consecutive tool edits when no external edit occurred between them', async () => {
    const session = makeSession('sess-clean-consecutive');
    const turnId = 'turn-1';
    await writeWorkspaceFile('clean.txt', 'v0\n');

    await captureService.begin(session, turnId);
    await runToolEdit({
      sessionId: session.sessionId,
      turnId,
      toolName: 'Edit',
      toolCallId: 'call-1',
      file: 'clean.txt',
      nextContent: 'v0\nv1\n',
    });
    await runToolEdit({
      sessionId: session.sessionId,
      turnId,
      toolName: 'Edit',
      toolCallId: 'call-2',
      file: 'clean.txt',
      nextContent: 'v0\nv1\nv2\n',
    });

    await captureService.finalizeLatestPending(session.sessionId, {
      turnId,
      assistantMessageId: 'msg-1',
    });

    const preview = await rewindCapability.preview({
      sessionId: session.sessionId,
      turnIds: [turnId],
      partiallyRetainedTurnIds: [],
    });
    expect(preview.turns).toEqual([
      {
        turnId,
        files: [{ file: 'clean.txt', action: 'modified', status: 'ready' }],
      },
    ]);

    await rewindCapability.preflight({
      operationId: 'op-rewind-4',
      sessionId: session.sessionId,
      fullyDeletedTurnIds: [turnId],
      partiallyRetainedTurnIds: [],
    });
    const receipt = await rewindCapability.apply({
      operationId: 'op-rewind-4',
      sessionId: session.sessionId,
    });
    expect(receipt).toEqual({ status: 'rewound', revertedTurnIds: [turnId] });
    expect(await readWorkspaceFile(workspaceDir, 'clean.txt')).toBe('v0\n');
  });
});
