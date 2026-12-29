import { appendFileSync } from 'node:fs';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai';
import { getKeybindings, matchesKey } from '@earendil-works/pi-tui';
import { BandEditor } from '../../src/composer/native-editor.ts';
import { AttachmentStore, type PreparedAttachment } from '../../src/attachments/store.ts';

export default function (pi: ExtensionAPI) {
  const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
  let providerCalls = 0;
  const log = (event: string, data: object = {}) => appendFileSync(process.env.MEDIA_PREINPUT_LOG!, JSON.stringify({ event, ...data }) + '\n');
  pi.registerProvider('media-preinput-local', { api: 'media-preinput-local', baseUrl: 'http://127.0.0.1:1', apiKey: 'local-only', models: [{ id: 'local', name: 'local', input: ['text'], reasoning: false, cost, contextWindow: 8192, maxTokens: 64 }], streamSimple(model, context) {
    providerCalls++;
    log('provider-request', { call: providerCalls, users: context.messages.filter(message => message.role === 'user').map(message => ({
      text: typeof message.content === 'string' ? message.content : message.content.filter(part => part.type === 'text').map(part => part.text).join(''),
      imageCount: typeof message.content === 'string' ? 0 : message.content.filter(part => part.type === 'image').length,
    })) });
    const stream = createAssistantMessageEventStream();
    const message = { role: 'assistant' as const, content: [{ type: 'text' as const, text: 'LOCAL_DONE' }], api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(), stopReason: 'stop' as const, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost } };
    stream.push({ type: 'done', reason: 'stop', message }); stream.end(); return stream;
  } });
  for (const name of ['h0-side-effect', 'h0-side-other']) pi.registerCommand(name, {
    description: 'H0 isolated slash completion side effect probe',
    handler: async () => { log('slash-command', { name, attachments: store.list().map(item => ({ id: item.id, status: item.status })) }); },
  });
  let editor: BandEditor | undefined;
  const store = new AttachmentStore({ maxCount: 8, prepare: (_path, signal) => {
    if (_path.endsWith('/ready.png')) return Promise.resolve({ mimeType: 'image/png', imageData: 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFElEQVR4nGP4z8DAAMIM////ZwAAHu8E/KPItPcAAAAASUVORK5CYII=', width: 2, height: 2 });
    if (process.env.MEDIA_PREINPUT_FAILED === '1') return Promise.reject(new Error('synthetic failure'));
    const { promise, reject } = Promise.withResolvers<PreparedAttachment>();
    signal.addEventListener('abort', () => reject(new Error('probe cancelled')), { once: true });
    return promise;
  } });
  const decideBatch = (route: 'text' | 'inline') => {
    const attachments = store.list().map(item => ({ id: item.id, status: item.status }));
    const reason = attachments.some(item => item.status === 'failed') ? 'failed'
      : attachments.some(item => item.status !== 'ready') ? 'not-ready'
      : attachments.length ? 'ready' : 'empty';
    const allow = reason === 'ready' || reason === 'empty';
    log('candidate-decision', { route, allow, reason, attachments });
    return allow;
  };
  pi.on('session_start', (_event, ctx: ExtensionContext) => {
    ctx.ui.onTerminalInput(data => {
      if (process.env.MEDIA_PREINPUT_ATTACHMENT === '1' && store.list().length === 0) {
        store.add('/synthetic/preparing.png');
        if (process.env.MEDIA_PREINPUT_MIXED === '1') store.add('/synthetic/ready.png');
        editor?.syncAttachments();
        if (process.env.MEDIA_PREINPUT_MARKER_MISSING === '1') editor?.setText('');
      }
      const before = { text: editor?.getText() ?? ctx.ui.getEditorText(), expanded: editor?.getExpandedText() ?? ctx.ui.getEditorText(), cursor: editor?.getCursor() };
      const blockedKeys: string[] = process.env.MEDIA_PREINPUT_KEYS ? JSON.parse(process.env.MEDIA_PREINPUT_KEYS) : ['\r', '\x1b\r'];
      const blocked = blockedKeys.includes(data);
      const consume = process.env.MEDIA_PREINPUT_CANDIDATE !== '1' && process.env.MEDIA_PREINPUT_BLOCK === '1' && blocked &&
        !(process.env.MEDIA_PREINPUT_COMPLETION_PASS === '1' && editor?.isShowingAutocomplete());
      log('terminal-input', { data: JSON.stringify(data), before, blocked, consume, providerCalls, pending: ctx.hasPendingMessages(), autocomplete: editor?.isShowingAutocomplete(), focused: editor?.focused, attachments: store.list().map(item => ({ id: item.id, status: item.status })) });
      return consume ? { consume: true } : undefined;
    });
  });
  pi.on('session_start', (_event, ctx) => {
    if (process.env.MEDIA_PREINPUT_COMPLETION === '1') ctx.ui.addAutocompleteProvider(current => ({
      getSuggestions: async (lines, line, col, options) => lines[line]?.slice(0, col).endsWith('H0_PREINPUT')
        ? { prefix: 'H0_PREINPUT', items: [{ value: 'H0_COMPLETED', label: 'H0_COMPLETED' }, { value: 'H0_ALTERNATE', label: 'H0_ALTERNATE' }] }
        : current.getSuggestions(lines, line, col, options),
      applyCompletion: (lines, line, col, item, prefix) => prefix === 'H0_PREINPUT'
        ? { lines: lines.map((text, index) => index === line ? text.slice(0, col - prefix.length) + item.value + text.slice(col) : text), cursorLine: line, cursorCol: col - prefix.length + item.value.length }
        : current.applyCompletion(lines, line, col, item, prefix),
    }));
    log('ready');
    if (process.env.MEDIA_PREINPUT_CUSTOM !== '1') return;
    ctx.ui.setEditorComponent((tui, theme, keys) => {
      class CandidateEditor extends BandEditor {
        override handleInput(data: string): void {
          if (process.env.MEDIA_PREINPUT_CANDIDATE !== '1') { super.handleInput(data); return; }
          const original = this.onExtensionShortcut;
          if (original?.(data)) return;
          this.onExtensionShortcut = input => {
            const bindings = getKeybindings();
            const cursor = this.getCursor();
            const line = this.getText().split('\n')[cursor.line] ?? '';
            const backslash = cursor.col > 0 && line[cursor.col - 1] === '\\';
            const submitKeys = bindings.getKeys('tui.input.submit');
            const rebound = submitKeys.includes('shift+enter') || submitKeys.includes('shift+return');
            const backslashSubmit = matchesKey(input, 'enter') && rebound && backslash;
            const normalSubmit = bindings.matches(input, 'tui.input.submit') && !backslash;
            const followUp = keys.matches(input, 'app.message.followUp');
            if (this.disableSubmit || !(normalSubmit || backslashSubmit || followUp)) return false;
            log('candidate-intent', { normalSubmit, backslashSubmit, followUp });
            if (this.getExpandedText().trimStart().startsWith('/')) {
              log('candidate-command-pass');
              return false;
            }
            if (this.isShowingAutocomplete()) {
              const result = this.confirmAutocomplete();
              log('candidate-autocomplete-result', { result, text: this.getText(), expanded: this.getExpandedText() });
              if (result === 'applied') {
                log('candidate-completion');
                return true;
              }
            }
            if (decideBatch('text')) return false;
            log('candidate-block', { attachments: store.list().map(item => ({ id: item.id, status: item.status })) });
            return true;
          };
          try { super.handleInput(data); }
          finally {
            if (original) this.onExtensionShortcut = original;
            else delete this.onExtensionShortcut;
          }
        }
      }
      editor = new CandidateEditor(tui, theme, keys, { renderTitle: () => '', renderBands: () => ({ status: '' }), prefix: () => '> ', ascii: () => true,
        ...(process.env.MEDIA_PREINPUT_ATTACHMENT === '1' ? { attachmentDraft: { list: () => store.list(), remove: id => store.remove(id) },
          submitAttachments: () => {
            if (process.env.MEDIA_PREINPUT_CANDIDATE !== '1') return false;
            if (!decideBatch('inline')) {
              log('candidate-block', { route: 'inline', attachments: store.list().map(item => ({ id: item.id, status: item.status })) });
              return false;
            }
            throw new Error('此拒发能力夹具不支持就绪纯图派发，请使用生产媒体提交驱动');
          },
        } : {}),
      });
      editor.syncAttachments();
      if (process.env.MEDIA_PREINPUT_ORIGINAL_SHORTCUT === '1') editor.onExtensionShortcut = input => {
        const blockedKeys: string[] = JSON.parse(process.env.MEDIA_PREINPUT_KEYS!);
        if (!blockedKeys.includes(input)) return false;
        log('original-shortcut');
        return true;
      };
      return editor;
    });
  });
  pi.on('message_end', (event, ctx) => log('message-end', { role: event.message.role, entry: ctx.sessionManager.getLeafId() }));
  pi.on('agent_settled', (_event, ctx) => log('settled', { providerCalls, pending: ctx.hasPendingMessages() }));
  pi.on('session_shutdown', () => store.dispose());
}
