import { useSyncExternalStore } from 'react';
import { DEFAULT_PROMPTS, parsePromptShortcuts, PROMPT_STORAGE_KEY, validatePromptShortcuts, type PromptShortcut } from './prompt-shortcuts';

const listeners = new Set<() => void>();
let current: { prompts: readonly PromptShortcut[]; persistent: boolean } = { prompts: DEFAULT_PROMPTS, persistent: true };
let initialized = false;
function publish(prompts: readonly PromptShortcut[], persistent: boolean) {
  current = { prompts, persistent };
  listeners.forEach(listener => listener());
}
function read() {
  try { publish(parsePromptShortcuts(localStorage.getItem(PROMPT_STORAGE_KEY)), true); }
  catch { publish(DEFAULT_PROMPTS, false); }
}

/** Initialize before React mounts; same-origin tabs receive saved updates. */
export function initializePromptShortcuts() {
  if (initialized) return;
  initialized = true;
  read();
  window.addEventListener('storage', event => {
    if (event.key === PROMPT_STORAGE_KEY || event.key === null) read();
  });
}

/** A blocked browser store still permits in-memory use for the current page. */
export function setPromptShortcuts(prompts: readonly PromptShortcut[]): boolean {
  const error = validatePromptShortcuts(prompts);
  if (error) throw new Error(error);
  const next = prompts.map(prompt => ({ ...prompt, title: prompt.title.trim() }));
  let persistent = true;
  try { localStorage.setItem(PROMPT_STORAGE_KEY, JSON.stringify(next)); }
  catch { persistent = false; }
  publish(next, persistent);
  return persistent;
}
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
export function usePromptShortcuts() {
  return useSyncExternalStore(subscribe, () => current);
}
