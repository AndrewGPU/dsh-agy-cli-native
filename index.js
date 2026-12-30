import * as dshLlm from '@deepseek-ai/dsh-llm';
import Schema from '@deepseek-ai/schemastery';
import { createAdapter } from './adapter.js';
import metadata from './package.json' with { type: 'json' };

export const name = 'agy-cli-native';
export const inject = ['llm'];

const MAX_TIMER_MS = 2_147_483_647;
// On Windows, a leading slash alone is relative to the current drive.
const BINARY_PATTERN = process.platform === 'win32'
  ? /^(?![^\x00]*\x00)(?:agy$|[A-Za-z]:[\\/]|[\\/]{2}[^\\/]+[\\/]+[^\\/])/u
  : /^(?:agy|\/[^\x00]*)$/u;

const optionFields = {
  binary: Schema.string().pattern(BINARY_PATTERN).default('agy')
    .description('Use agy on PATH or provide an absolute executable path.'),
  idleTimeoutMs: Schema.number().min(1).max(MAX_TIMER_MS).step(1).default(600_000)
    .description('Milliseconds without activity before ending a prompt.'),
  catalogTtlMs: Schema.number().min(0).max(MAX_TIMER_MS).step(1).default(300_000)
    .description('Model catalog cache lifetime in milliseconds. Set to 0 to disable catalog caching.'),
  maxProcesses: Schema.number().min(1).max(8).step(1).default(8)
    .description('Maximum number of managed Antigravity CLI processes.'),
};
const Options = Schema.object(optionFields);
// The host's plugin detail form only accepts edits to volatile fields.
export const Config = Schema.object(Object.fromEntries(
  Object.entries(optionFields).map(([key, field]) => [key, field.volatile()]),
));

function snapshotOptions(config) {
  return Options(Object.fromEntries(Object.keys(optionFields).map(key => {
    const value = config[key];
    return [key, typeof value?.get === 'function' ? value.get() : value];
  })));
}

export function apply(ctx, config = {}) {
  const readOptions = () => snapshotOptions(config);
  readOptions(); // Reject invalid initial values before registering anything.
  const notifyModels = () => {
    try { ctx.emit?.('llm/models-updated', name); }
    catch { /* Advisory notification; do not log another listener's error. */ }
  };
  ctx.effect(() => {
    const adapter = createAdapter(dshLlm.LlmAdapter, ctx, readOptions, dshLlm);
    let unregister;
    let commandScope;
    const dispose = async () => {
      const invoke = async fn => fn();
      await Promise.allSettled([
        invoke(() => adapter.dispose()),
        invoke(() => unregister?.()),
        invoke(() => commandScope?.dispose?.()),
      ]);
    };

    try {
      unregister = ctx.llm.registerAdapter([name], adapter);
      const command = {
        name: 'agy-cli-status',
        description: 'Refresh the Antigravity CLI model catalog and report local component information.',
        recordInput: false,
        async handler({ signal } = {}) {
          const { models, agentInfo, acpDeclared, incomplete, incompleteDiagnostics } = await adapter.refreshCatalogStatus(signal);
          signal?.throwIfAborted?.();
          notifyModels();
          const lines = [
            `Antigravity CLI models available: ${models.length}.`,
            `本机插件：${metadata.name}/${metadata.version} (DSH 进程：os_type=${process.platform}; arch=${process.arch})`,
          ];
          // The adapter returns only the validated identity from this handshake.
          if (agentInfo) lines.push(`本机 ACP：${agentInfo.name}/${agentInfo.version}`);
          const stated = key => acpDeclared?.[key] === true ? '已声明' : '未声明';
          const confirmedEfforts = models.filter(model =>
            Array.isArray(model?.reasoning?.efforts) && model.reasoning.efforts.length > 0).length;
          lines.push(`ACP 握手声明：图片输入${stated('image')}，HTTP MCP ${stated('httpMcp')}，会话续接${stated('resume')}，会话加载${stated('load')}；已确认推理档位模型 ${confirmedEfforts} 个。能力声明不等于已连接或已授权。`);
          if (incomplete === true) {
            lines.push(`推理档位探测不完整：${incompleteDiagnostics?.effortProbeTimeouts ?? 0} 个模型探测超时，${incompleteDiagnostics?.unconfirmedModels ?? 0} 个模型的 CLI 回报未确认；可稍后再次执行 /agy-cli-status。`);
          }
          return { kind: 'success', text: lines.join('\n') };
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

  // The Loader notifies only this fiber and only after committing effective changes.
  ctx.on?.('loader/volatile-update', paths => {
    if (Array.isArray(paths) && paths.some(path => path?.length === 1 && path[0] === 'binary')) notifyModels();
  });
}
