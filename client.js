window.__ModuleLoader__.load({
  id: 'dsh-agy-cli-native',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const namespace = 'agyCliNative';
    const maxTimerMs = 2_147_483_647;
    const cliFields = [
      { key: 'binary' },
      { key: 'idleTimeoutMs', min: 1, max: maxTimerMs },
      { key: 'catalogTtlMs', min: 0, max: maxTimerMs },
      { key: 'maxProcesses', min: 1, max: 8 },
    ];
    const busyFields = [{ key: 'busyEnter', choices: ['queue', 'steer'] }];
    const dictionaries = {
      zh: {
        title: 'Antigravity CLI 设置',
        behavior: '确认保存后对后续调用生效，无需重启。清空字段并保存可恢复继承值。模型和推理请在 DSH 对话的模型选择器中调整。沿用本地 CLI 的运行方式，插件不额外授权 CLI 工具。',
        loading: '正在读取设置…',
        unavailable: '当前无法读取此处的设置。',
        readonly: '当前设置为只读，无法在此保存。',
        binary: 'CLI 可执行文件',
        binaryHint: '默认 agy（在宿主 PATH 中查找），也可填写宿主上的绝对文件路径，不带命令参数。保存路径变更后会刷新模型目录。',
        idleTimeoutMs: '空闲超时（毫秒）',
        idleTimeoutMsHint: '1–2,147,483,647，默认 600,000（10 分钟）。限制请求无活动的时长，也用于回收闲置 CLI 进程。',
        catalogTtlMs: '模型目录缓存（毫秒）',
        catalogTtlMsHint: '0–2,147,483,647，默认 300,000（5 分钟）；0 关闭目录缓存。',
        maxProcesses: 'CLI 进程上限',
        maxProcessesHint: '1–8 个，默认 8。限制插件管理的 CLI 进程数。',
        busyEnter: '繁忙时的发送行为（DSH 全局）',
        busyEnterHint: '影响所有对话。忙时 Enter 按此设置发送，Cmd/Ctrl+Enter 临时取反。排队等待下一轮；插话由宿主保留到下一步，当前 CLI 请求正常完成后在同一 DSH 对话接续，不会向运行中的 ACP 请求即时注入或并发发送。',
        busyPath: '也可前往 设置 → 通用设置 → 交互与快捷键 → 繁忙时的发送行为。',
        queue: '排队发送',
        steer: '插话发送（下一步）',
        invalidBinary: '请输入 agy 或宿主上的绝对文件路径。',
        invalidNumber: '请输入提示范围内的整数。',
        saveCli: '保存 CLI 设置',
        saveBusy: '保存全局发送行为',
        discard: '放弃修改',
        saving: '正在保存…',
        saved: '已保存。',
        rejected: '未能确认保存。请检查当前值和编辑权限后重试。',
        changed: '设置已在别处更新。请放弃此处修改，确认最新值后再编辑。',
      },
      en: {
        title: 'Antigravity CLI settings',
        behavior: 'Changes apply to subsequent calls after saving, without a restart. Clear a field and save to inherit its value. Use the DSH conversation model picker for model and reasoning. The plugin follows the local CLI and grants it no extra tool permissions.',
        loading: 'Loading settings…',
        unavailable: 'Settings are unavailable here.',
        readonly: 'These settings are read-only.',
        binary: 'CLI executable',
        binaryHint: 'Defaults to agy on the host PATH. An absolute path on the host is also accepted, without command arguments. Saving a new path refreshes the model catalog.',
        idleTimeoutMs: 'Idle timeout (ms)',
        idleTimeoutMsHint: '1–2,147,483,647; default 600,000 (10 minutes). Limits request inactivity and releases idle CLI processes.',
        catalogTtlMs: 'Model catalog cache (ms)',
        catalogTtlMsHint: '0–2,147,483,647; default 300,000 (5 minutes). Use 0 to disable catalog caching.',
        maxProcesses: 'CLI process limit',
        maxProcessesHint: '1–8 processes; default 8. Caps the number of CLI processes managed by this plugin.',
        busyEnter: 'Send while busy (DSH global)',
        busyEnterHint: 'Applies to all conversations. While busy, Enter uses this setting and Cmd/Ctrl+Enter does the opposite. Queue waits for the next turn. Steer is kept by the host for its next step, after the current CLI request finishes normally in the same DSH conversation. It does not inject into or send a concurrent ACP prompt.',
        busyPath: 'Also available under Settings → General → Interaction & Shortcuts → Send while busy.',
        queue: 'Queue',
        steer: 'Steer (next step)',
        invalidBinary: 'Enter agy or an absolute executable path on the host.',
        invalidNumber: 'Enter an integer in the stated range.',
        saveCli: 'Save CLI settings',
        saveBusy: 'Save global send behavior',
        discard: 'Discard changes',
        saving: 'Saving…',
        saved: 'Saved.',
        rejected: 'Save could not be confirmed. Check the current value and your edit permissions, then try again.',
        changed: 'Settings changed elsewhere. Discard this draft and review the latest values before editing again.',
      },
    };
    const css = `.agy-cli-config,.agy-cli-config section{display:grid;gap:12px;max-width:540px;font-size:14px;color:var(--dsw-alias-label-primary)}
.agy-cli-config section+section{border-top:1px solid var(--dsw-alias-border-l3);padding-top:16px;margin-top:4px}
.agy-cli-config h4,.agy-cli-config p{margin:0;line-height:1.5}
.agy-cli-config p{color:var(--dsw-alias-label-secondary)}
.agy-cli-config label{font-weight:500}
.agy-cli-config .agy-field{display:grid;gap:6px}
.agy-cli-config .agy-hint,.agy-cli-config .agy-status{font-size:12px}
.agy-cli-config .agy-invalid{color:var(--dsw-alias-state-error-primary)}
.agy-cli-config .agy-actions{display:flex;flex-wrap:wrap;gap:8px}
.agy-cli-config :is(input,select,button){font:inherit;box-sizing:border-box;border-radius:8px;border:1px solid var(--dsw-alias-border-l3);padding:8px 12px;color:inherit;background:var(--dsw-alias-bg-layer-3)}
.agy-cli-config :is(input,select){min-width:0;width:100%}
.agy-cli-config .agy-save,.agy-cli-config :focus-visible{border-color:var(--dsw-alias-state-business-primary)}
.agy-cli-config :disabled{opacity:.6;cursor:not-allowed}`;
    const missing = { status: 'unavailable', writable: false };
    const invalid = Symbol('invalid');

    function useSnapshot(source) {
      // ConfigForms and its describe face return stable references until publication.
      const subscribe = React.useCallback(fn => source?.subscribe(fn) ?? (() => {}), [source]);
      const read = React.useCallback(() => source?.getSnapshot() ?? missing, [source]);
      return React.useSyncExternalStore(subscribe, read, read);
    }

    function parse({ key, choices, min, max }, raw) {
      if (choices) return choices.includes(raw) ? raw : invalid;
      const text = raw.trim();
      if (!text) return undefined;
      if (key === 'binary') {
        // Client and host OS can differ; the host validates the final path.
        return !text.includes('\0') && (text === 'agy' || text.startsWith('/')
          || /^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/]+[\\/]+[^\\/]+)/u.test(text)) ? text : invalid;
      }
      const number = Number(text);
      return /^\d+$/.test(text) && Number.isSafeInteger(number) && number >= min && number <= max ? number : invalid;
    }

    function served(snap, { key, choices }) {
      return snap.status === 'ready' && Object.hasOwn(snap.value ?? {}, key)
        && (!choices || choices.includes(snap.value[key]));
    }

    function editable(form, snap, fields) {
      return snap.writable === true && Number.isInteger(snap.revision) && typeof form?.mutate === 'function'
        && fields.some(field => served(snap, field));
    }

    function fieldState(snap, key) {
      const user = snap.user ?? {};
      return { value: snap.value?.[key], override: Object.hasOwn(user, key), user: user[key] };
    }

    function conflict(snap, draft) {
      return draft.revision !== snap.revision || Object.keys(draft.edits).some(key => {
        const old = draft.before[key];
        const current = fieldState(snap, key);
        return current.value !== old.value || current.override !== old.override || current.user !== old.user;
      });
    }

    function SettingsGroup({ form, snap, parentForm, parentSnap, fields, describeFailed, t }) {
      const global = parentForm !== undefined;
      const id = React.useId();
      const [draft, setDraft] = React.useState(null);
      const [message, setMessage] = React.useState(null);
      const pending = React.useRef(false);
      const offered = fields.filter(field => served(snap, field));
      const canEdit = state => editable(form, state, fields);
      const writable = canEdit(snap) && (!global || editable(parentForm, parentSnap, cliFields));
      const changed = draft !== null && snap.status === 'ready' && conflict(snap, draft);
      const ops = [];
      const errors = new Map();
      if (draft) for (const field of offered) {
        const { key } = field;
        if (!Object.hasOwn(draft.edits, key)) continue;
        const value = parse(field, draft.edits[key]);
        const previous = draft.before[key];
        if (value === invalid) errors.set(key, key === 'binary' ? 'invalidBinary' : 'invalidNumber');
        else if (value === undefined && previous.override) ops.push({ op: 'unset', path: [key] });
        else if (value !== undefined && value !== previous.value) ops.push({ op: 'set', path: [key], value });
      }
      const saving = message === 'saving';
      const canSave = writable && !changed && !saving && !errors.size && ops.length > 0;

      function edit(key, text) {
        if (!writable || pending.current) return;
        setDraft(previous => {
          const start = previous ?? { revision: snap.revision, before: {}, edits: {} };
          const before = start.before[key] ?? fieldState(snap, key);
          const edits = { ...start.edits, [key]: text };
          if (text === String(before.value ?? '')) delete edits[key];
          return Object.keys(edits).length ? { ...start, before: { ...start.before, [key]: before }, edits } : null;
        });
        setMessage(null);
      }

      async function save() {
        if (!canSave || pending.current) return;
        const latest = form.getSnapshot();
        if (!canEdit(latest) || (global && !editable(parentForm, parentForm.getSnapshot(), cliFields))) return;
        if (conflict(latest, draft)) { setMessage('changed'); return; }
        pending.current = true;
        setMessage('saving');
        let accepted = false;
        try {
          accepted = await form.mutate(ops, draft.revision);
        } catch {
          // Transport errors can contain host-local settings; keep the message generic.
        } finally {
          pending.current = false;
          if (accepted) setDraft(null);
          setMessage(accepted ? 'saved' : 'rejected');
        }
      }

      return h('section', { 'aria-labelledby': `${id}-title` },
        h('h4', { id: `${id}-title` }, t(global ? 'busyEnter' : 'title')),
        h('p', { id: `${id}-hint` }, t(global ? 'busyEnterHint' : 'behavior')),
        !offered.length ? h('p', { role: 'status' }, t(snap.status === 'loading' && !describeFailed ? 'loading' : 'unavailable')) : null,
        offered.length && !writable ? h('p', { role: 'status' }, t('readonly')) : null,
        global && !writable ? h('p', { className: 'agy-hint' }, t('busyPath')) : null,
        ...offered.map(({ key, choices }) => {
          const fieldId = `${id}-${key}`;
          const error = errors.get(key);
          const props = {
            id: fieldId,
            value: (writable ? draft?.edits[key] : undefined) ?? String(snap.value[key] ?? ''),
            disabled: !writable || saving || changed,
            'aria-describedby': global ? `${id}-hint` : `${fieldId}-hint${error ? ` ${fieldId}-error` : ''}`,
            'aria-invalid': Boolean(error),
            onChange: event => edit(key, event.currentTarget.value),
          };
          return h('div', { key, className: 'agy-field' },
            h('label', { htmlFor: fieldId, hidden: global }, t(key)),
            choices ? h('select', { ...props, 'aria-labelledby': `${id}-title` }, choices.map(choice => h('option', { key: choice, value: choice }, t(choice))))
              : h('input', { ...props, type: 'text', inputMode: key === 'binary' ? undefined : 'numeric', autoComplete: 'off', spellCheck: false }),
            choices ? null : h('p', { id: `${fieldId}-hint`, className: 'agy-hint' }, t(`${key}Hint`)),
            error ? h('p', { id: `${fieldId}-error`, className: 'agy-hint agy-invalid', role: 'status' }, t(error)) : null,
          );
        }),
        offered.length > 0 ? h('div', { className: 'agy-actions' },
          h('button', { className: 'agy-save', type: 'button', onClick: save, disabled: !canSave }, t(global ? 'saveBusy' : 'saveCli')),
          draft ? h('button', { type: 'button', disabled: saving, onClick: () => { setDraft(null); setMessage(null); } }, t('discard')) : null,
        ) : null,
        changed || message ? h('p', { className: 'agy-status', role: 'status' }, t(changed ? 'changed' : message)) : null,
      );
    }

    function ConfigPage({ configForms, t }) {
      const form = configForms.get('agy-cli-native');
      const busyForm = configForms.get('ui-conversation');
      const snap = useSnapshot(form);
      const busySnap = useSnapshot(busyForm);
      const describe = useSnapshot(configForms.describe?.());
      const describeFailed = describe.view === undefined && describe.error != null;
      return h('div', { className: 'agy-cli-config' },
        h('style', null, css),
        h(SettingsGroup, { form, snap, fields: cliFields, describeFailed, t }),
        h(SettingsGroup, { form: busyForm, snap: busySnap, parentForm: form ?? null, parentSnap: snap, fields: busyFields, describeFailed, t }),
      );
    }

    return {
      inject: ['slots', 'locale', 'configForms'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(namespace, dictionaries), 'agy-cli-native: locale');
        ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
          name: 'plugins.bundle.config',
          key: 'dsh-agy-cli-native',
          locale: namespace,
        }, props => props?.view === 'page' ? h(ConfigPage, { t: props.t, configForms: ctx.configForms }) : null));
      },
    };
  },
});
