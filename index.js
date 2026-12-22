import { isAbsolute, parse } from 'node:path';
import { LlmAdapter } from '@deepseek-ai/dsh-llm';
import Schema from '@deepseek-ai/schemastery';
import { createAdapter } from './adapter.js';

export const name = 'agy-cli-native';
export const inject = ['llm'];

const DEFAULT_BINARY = 'agy';
const DEFAULT_IDLE_TIMEOUT_MS = 600_000;

export const Config = Schema.object({
  binary: Schema.string().default(DEFAULT_BINARY).description('Use agy on PATH or provide an absolute executable path.'),
  idleTimeoutMs: Schema.number().min(1).max(2_147_483_647).step(1).default(DEFAULT_IDLE_TIMEOUT_MS)
    .description('Milliseconds without activity before ending a prompt.'),
});

export function apply(ctx, config = {}) {
  const binary = config.binary === undefined ? DEFAULT_BINARY : config.binary;
  if (binary !== DEFAULT_BINARY && (typeof binary !== 'string' || binary.includes('\0')
    || !isAbsolute(binary) || (process.platform === 'win32' && parse(binary).root.length === 1))) {
    throw new TypeError('Antigravity CLI binary must be agy or an absolute executable path.');
  }

  const idleTimeoutMs = config.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
  if (!Number.isSafeInteger(idleTimeoutMs) || idleTimeoutMs < 1 || idleTimeoutMs > 2_147_483_647) {
    throw new TypeError('Antigravity CLI idle timeout must be a positive timer duration in milliseconds.');
  }

  ctx.effect(() => {
    const adapter = createAdapter(LlmAdapter, ctx, { binary, idleTimeoutMs });
    let unregister;
    let commandScope;
    const dispose = async () => {
      await Promise.allSettled([
        Promise.resolve().then(() => commandScope?.dispose?.()),
        Promise.resolve().then(() => unregister?.()),
        Promise.resolve().then(() => adapter.dispose()),
      ]);
    };

    try {
      unregister = ctx.llm.registerAdapter([name], adapter);
      const command = {
        name: 'agy-cli-status',
        description: 'Refresh the Antigravity CLI model catalog and report its size.',
        recordInput: false,
        async handler({ signal }) {
          const models = await adapter.refreshCatalog(signal);
          signal?.throwIfAborted();
          ctx.emit?.('llm/models-updated', name);
          return { kind: 'success', text: `Antigravity CLI models available: ${models.length}.` };
        },
      };
      if (typeof ctx.inject === 'function') {
        commandScope = ctx.inject(['commands'], scope => {
          scope.effect(() => scope.commands.register(command), 'agy-cli-status command');
        });
      }
    } catch (error) {
      void dispose();
      throw error;
    }

    return dispose;
  }, 'native Antigravity CLI provider');
}
