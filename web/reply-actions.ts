import { createContext } from 'react';

/** Recovery actions for the newest failed reply. Supplied through context so the
 *  per-turn memoized conversation tree does not re-render when App re-renders.
 *  pi drops errored assistant messages when it builds the next request, so a
 *  "continue" prompt re-asks the last question without duplicating it. */
export interface ReplyActions {
  retry(): void;
  chooseModel(): void;
  /** False while the agent runs, the stream is reconnecting, or a send is in flight. */
  available: boolean;
}

export const ReplyActionsContext = createContext<ReplyActions | null>(null);

/** Prompt sent by the retry action; visible in history like any other message. */
export const RETRY_PROMPT = '继续';
