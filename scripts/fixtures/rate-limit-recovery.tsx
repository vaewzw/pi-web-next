import React from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { Conversation } from '../../web/components/Conversation';
import { createSessionState, reduceSessionEvent, type JsonObject } from '../../shared/session-state';

const root = createRoot(document.getElementById('root')!);
let state = createSessionState();
const render = () => flushSync(() => root.render(<Conversation state={state} sessionId="rate-limit-fixture" />));
Object.assign(window, {
  recoverySetup(messages: JsonObject[]) { state = createSessionState(messages); render(); },
  recoveryDispatch(event: JsonObject) { state = reduceSessionEvent(state, event); render(); },
  recoverySnapshot() { state = createSessionState(state.messages.map(entry => entry.message)); render(); },
});
