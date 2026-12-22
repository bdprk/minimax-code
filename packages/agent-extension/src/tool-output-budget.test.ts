import type { AfterToolCallHandler, ExtensionAPI, TurnAssemblyCtx } from '@mavis/agent-runtime';
import { describe, expect, it, vi } from 'vitest';

import {
  toolOutputBudgetExtension,
  webSearchContentBudgetExtension,
} from './tool-output-budget.js';

function captureAfterToolCall(extension: ReturnType<typeof toolOutputBudgetExtension>): AfterToolCallHandler {
  let handler: AfterToolCallHandler | undefined;
  const api = {
    on(event: string, fn: AfterToolCallHandler) {
      if (event === 'after_tool_call') handler = fn;
    },
  } as unknown as ExtensionAPI;
  extension.init(api);
  if (!handler) throw new Error('after_tool_call handler was not registered');
  return handler;
}

const turnCtx = {
  sessionId: 'session-1',
  turnId: 'turn-1',
  agentName: 'main',
  workspaceDir: '/workspace',
} as unknown as TurnAssemblyCtx;

function makeToolContext(overrides: {
  toolName?: string;
  text?: string;
  tools?: readonly { name: string }[];
  parentToolCallId?: string;
}) {
  return {
    toolCall: { id: 'call-1', name: overrides.toolName ?? 'run_code' },
    args: { description: 'test' },
    result: {
      content: [{ type: 'text' as const, text: overrides.text ?? 'x'.repeat(256) }],
      details: undefined,
    },
    isError: false,
    ...(overrides.parentToolCallId ? { parentToolCallId: overrides.parentToolCallId } : {}),
    context: {
      tools: overrides.tools ?? [{ name: 'run_code' }],
    },
  } as unknown as Parameters<AfterToolCallHandler>[0];
}

describe('toolOutputBudgetExtension', () => {
  it('externalizes oversized output when read is in top-level tools', async () => {
    const writeArtifact = vi.fn().mockResolvedValue({ reference: '/tmp/artifact-1.txt' });
    const afterToolCall = captureAfterToolCall(
      toolOutputBudgetExtension({ maxInlineBytes: 64, writeArtifact }),
    );

    const patch = await afterToolCall(
      makeToolContext({ toolName: 'bash', tools: [{ name: 'read' }, { name: 'bash' }] }),
      undefined,
      turnCtx,
    );

    expect(writeArtifact).toHaveBeenCalledTimes(1);
    expect(patch).toBeDefined();
    expect(patch?.content?.[0]).toMatchObject({ type: 'text' });
    expect((patch?.content?.[0] as { text: string }).text).toContain('/tmp/artifact-1.txt');
  });

  it('skips externalization when read is absent from top-level tools and hasReadTool is omitted', async () => {
    const writeArtifact = vi.fn().mockResolvedValue({ reference: '/tmp/artifact-2.txt' });
    const afterToolCall = captureAfterToolCall(
      toolOutputBudgetExtension({ maxInlineBytes: 64, writeArtifact }),
    );

    const patch = await afterToolCall(
      makeToolContext({ toolName: 'run_code', tools: [{ name: 'run_code' }] }),
      undefined,
      turnCtx,
    );

    expect(writeArtifact).not.toHaveBeenCalled();
    expect(patch).toBeUndefined();
  });

  it('externalizes oversized run_code outer result on PTC turns when hasReadTool returns true', async () => {
    const writeArtifact = vi.fn().mockResolvedValue({ reference: '/tmp/ptc-outer.txt' });
    const hasReadTool = vi.fn().mockReturnValue(true);
    const afterToolCall = captureAfterToolCall(
      toolOutputBudgetExtension({ maxInlineBytes: 64, writeArtifact, hasReadTool }),
    );

    const patch = await afterToolCall(
      makeToolContext({ toolName: 'run_code', tools: [{ name: 'run_code' }] }),
      undefined,
      turnCtx,
    );

    expect(hasReadTool).toHaveBeenCalledWith(turnCtx);
    expect(writeArtifact).toHaveBeenCalledTimes(1);
    expect(patch).toBeDefined();
    expect((patch?.content?.[0] as { text: string }).text).toContain('/tmp/ptc-outer.txt');
  });

  it('skips PTC child tool calls even when hasReadTool returns true', async () => {
    const writeArtifact = vi.fn().mockResolvedValue({ reference: '/tmp/ptc-child.txt' });
    const hasReadTool = vi.fn().mockReturnValue(true);
    const afterToolCall = captureAfterToolCall(
      toolOutputBudgetExtension({ maxInlineBytes: 64, writeArtifact, hasReadTool }),
    );

    const patch = await afterToolCall(
      makeToolContext({
        toolName: 'bash',
        parentToolCallId: 'parent-run-code-1',
        tools: [{ name: 'run_code' }],
      }),
      undefined,
      turnCtx,
    );

    expect(hasReadTool).not.toHaveBeenCalled();
    expect(writeArtifact).not.toHaveBeenCalled();
    expect(patch).toBeUndefined();
  });

  it('skips externalization on PTC turns when hasReadTool returns false', async () => {
    const writeArtifact = vi.fn().mockResolvedValue({ reference: '/tmp/ptc-no-read.txt' });
    const hasReadTool = vi.fn().mockReturnValue(false);
    const afterToolCall = captureAfterToolCall(
      toolOutputBudgetExtension({ maxInlineBytes: 64, writeArtifact, hasReadTool }),
    );

    const patch = await afterToolCall(
      makeToolContext({ toolName: 'run_code', tools: [{ name: 'run_code' }] }),
      undefined,
      turnCtx,
    );

    expect(hasReadTool).toHaveBeenCalledWith(turnCtx);
    expect(writeArtifact).not.toHaveBeenCalled();
    expect(patch).toBeUndefined();
  });
});

describe('webSearchContentBudgetExtension', () => {
  it('externalizes web_search page content when read is reachable via hasReadTool', async () => {
    const writeArtifact = vi.fn().mockResolvedValue({ reference: '/tmp/search-01.txt' });
    const afterToolCall = captureAfterToolCall(
      webSearchContentBudgetExtension({
        maxContentBytes: 32,
        writeArtifact,
        hasReadTool: () => true,
      }),
    );

    const payload = JSON.stringify({
      results: [{ title: 'Result', content: 'a'.repeat(128) }],
    });
    const patch = await afterToolCall(
      makeToolContext({
        toolName: 'web_search',
        text: payload,
        tools: [{ name: 'run_code' }, { name: 'web_search' }],
      }),
      undefined,
      turnCtx,
    );

    expect(writeArtifact).toHaveBeenCalledTimes(1);
    expect(patch).toBeDefined();
    expect((patch?.content?.[0] as { text: string }).text).toContain('/tmp/search-01.txt');
  });
});
