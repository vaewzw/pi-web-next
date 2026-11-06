import React from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { marked } from 'marked';
import DOMPurify from 'dompurify';
import { Conversation, Markdown } from '../../web/components/Conversation';
import { SidebarProjects } from '../../web/components/SidebarProjects';
import { createSessionState, reduceSessionEvent, type JsonObject } from '../../shared/session-state';

let root = createRoot(document.getElementById('root')!);
let state = createSessionState();
let timestamp = 100000;
const sessionId = 'synthetic';
const render = () => flushSync(() => root.render(<Conversation state={state} sessionId={sessionId} />));
const reset = () => { flushSync(() => root.unmount()); root = createRoot(document.getElementById('root')!); };
const dispatch = (event: JsonObject) => { state = reduceSessionEvent(state, event); render(); };
const sidebarEvents: string[] = [];
const onOpen = () => { sidebarEvents.push('open'); };
const onNew = () => { sidebarEvents.push('new'); };
const onDeleted = () => {};
const sessions = Array.from({ length: 120 }, (_, index) => ({
  id: String(index), name: 'Synthetic session ' + index, cwd: '/fixture/project-' + (index % 10),
  updatedAt: '2026-10-09T00:00:00Z', createdAt: '2026-10-09T00:00:00Z', busy: false, messageCount: 4,
}));
const sidebar = (props = {}) => flushSync(() => root.render(<SidebarProjects sessions={sessions} selectedId="0"
  loading={false} query="" onOpen={onOpen} onNew={onNew} onDeleted={onDeleted} {...props} />));

Object.assign(window, {
  auditReset: reset,
  auditDispatch: dispatch,
  auditSetup(count: number, chars: number, loadAll: boolean) {
    reset();
    state = createSessionState(Array.from({ length: count }, (_, index) => ({
      role: index % 2 ? 'assistant' : 'user', timestamp: index + 1,
      content: index % 2 ? [{ type: 'text', text: 'A **synthetic** paragraph. '.repeat(Math.ceil(chars / 27)).slice(0, chars) }] : 'Synthetic user prompt',
    })));
    state = reduceSessionEvent(state, { type: 'agent_start' });
    state = reduceSessionEvent(state, { type: 'message_start', message: { role: 'assistant', timestamp: count + 1, content: [{ type: 'text', text: 'Live start' }] } });
    render();
    if (loadAll) {
      const button = [...document.querySelectorAll('button')].find(item => item.textContent === '加载全部');
      if (button) flushSync(() => button.click());
    }
    return { mounted: document.querySelectorAll('.message').length, turns: document.querySelectorAll('.turn').length };
  },
  auditDelta() {
    const started = performance.now();
    state = reduceSessionEvent(state, { type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: ' token' } });
    const reduced = performance.now() - started;
    const begin = performance.now(); render();
    return { reduced, renderMs: performance.now() - begin };
  },
  auditLongReply(count: number) {
    reset();
    state = createSessionState([
      { role: 'user', timestamp: 1, content: 'A long tool-assisted task' },
      ...Array.from({ length: count }, (_, index) => ({ role: 'assistant', timestamp: index + 2, content: [
        { type: 'thinking', thinking: `Reasoning step ${index}` },
        { type: 'toolCall', id: `call-${index}`, name: 'read', arguments: { path: `/fixture/file-${index}` } },
        { type: 'text', text: `Progress ${index}` },
      ] })),
    ]);
    state = reduceSessionEvent(state, { type: 'agent_start' });
    state = reduceSessionEvent(state, { type: 'message_start', message: { role: 'assistant', timestamp: count + 2,
      content: [{ type: 'text', text: 'Final answer' }] } });
    render();
  },
  auditAppendTurns(count: number) {
    for (let index = 0; index < count; index++) {
      dispatch({ type: 'message_end', message: { role: 'user', timestamp: timestamp++, content: 'New synthetic prompt' } });
      dispatch({ type: 'message_end', message: { role: 'assistant', timestamp: timestamp++, content: [{ type: 'text', text: 'New synthetic answer' }] } });
    }
  },
  auditMarkdown(text: string, streaming = true) { flushSync(() => root.render(<Markdown text={text} streaming={streaming} />)); },
  auditCanonical(text: string) {
    const html = marked.parse(text, { async: false, breaks: false }) as string;
    const div = document.createElement('div');
    div.innerHTML = DOMPurify.sanitize(html, { FORBID_TAGS: ['img', 'style', 'iframe', 'form', 'input'], FORBID_ATTR: ['style'] });
    div.querySelectorAll('a').forEach(anchor => { anchor.target = '_blank'; anchor.rel = 'noopener noreferrer'; });
    return div.innerHTML;
  },
  auditTools() {
    reset();
    state = createSessionState([
      { role: 'user', timestamp: 1, content: 'Tool fixture A' },
      { role: 'assistant', timestamp: 2, content: [{ type: 'toolCall', id: 'tool-a', name: 'bash', arguments: { command: 'fixture-a' } }] },
      { role: 'user', timestamp: 3, content: 'Tool fixture B' },
      { role: 'assistant', timestamp: 4, content: [{ type: 'toolCall', id: 'tool-b', name: 'read', arguments: { path: '/fixture/b' } }] },
    ]);
    dispatch({ type: 'tool_execution_start', toolCallId: 'tool-a', toolName: 'bash' });
    dispatch({ type: 'tool_execution_start', toolCallId: 'tool-b', toolName: 'read' });
  },
  auditSidebar() { reset(); sidebar(); },
  auditSidebarRender: sidebar,
  auditSidebarEvents: sidebarEvents,
});
