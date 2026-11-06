let chimeContext: AudioContext | null = null;
let pendingChime = false;
/** Peak gain of each note. 50% stays at the original 0.05 so the familiar level
 *  keeps its place on the slider. */
const BASE_PEAK_GAIN = 0.05;
/** Headroom above the familiar level. Two notes overlap briefly, so the summed
 *  peak stays under 1.0 and cannot clip. */
const MAX_PEAK_GAIN = 0.4;
let chimePeakGain = BASE_PEAK_GAIN;

/** Sound presets offered in the settings panel. Each is a small note pattern;
 *  frequencies are in Hz, offsets and durations in seconds. */
export const CHIME_STYLES = [
  { id: 'chime', label: '清脆（默认）', notes: [
    { frequency: 880, offset: 0, duration: 0.26, type: 'sine' as OscillatorType },
    { frequency: 1318.5, offset: 0.09, duration: 0.26, type: 'sine' as OscillatorType },
  ] },
  { id: 'bell', label: '铃铛', notes: [
    { frequency: 987.77, offset: 0, duration: 0.55, type: 'triangle' as OscillatorType },
    { frequency: 1318.5, offset: 0.12, duration: 0.55, type: 'triangle' as OscillatorType },
  ] },
  { id: 'soft', label: '柔和', notes: [
    { frequency: 523.25, offset: 0, duration: 0.45, type: 'sine' as OscillatorType },
    { frequency: 659.25, offset: 0.14, duration: 0.45, type: 'sine' as OscillatorType },
  ] },
  { id: 'blip', label: '短促', notes: [
    { frequency: 1174.66, offset: 0, duration: 0.1, type: 'sine' as OscillatorType },
    { frequency: 1567.98, offset: 0.07, duration: 0.1, type: 'sine' as OscillatorType },
  ] },
  { id: 'drop', label: '下行', notes: [
    { frequency: 1046.5, offset: 0, duration: 0.2, type: 'sine' as OscillatorType },
    { frequency: 783.99, offset: 0.11, duration: 0.35, type: 'sine' as OscillatorType },
  ] },
] as const;
export type ChimeStyle = typeof CHIME_STYLES[number]['id'];
export const DEFAULT_CHIME_STYLE: ChimeStyle = 'chime';
let chimeStyle: ChimeStyle = DEFAULT_CHIME_STYLE;

export function setChimeStyle(style: string): void {
  chimeStyle = CHIME_STYLES.some(item => item.id === style) ? style as ChimeStyle : DEFAULT_CHIME_STYLE;
}

/** Richer waveforms carry more energy at the same gain; scale them down so every
 *  preset reads at a comparable loudness on the same slider. */
const WAVE_GAIN_SCALE: Partial<Record<OscillatorType, number>> = { triangle: 0.6, square: 0.35, sawtooth: 0.4 };

/** volume is 0..1 from the UI slider; 0 keeps the cue silent without unmounting
 *  the audio context, so raising it again needs no new user gesture.
 *  Below the midpoint the mapping is linear down to silence. Above it the gain
 *  grows exponentially, because loudness is perceived roughly logarithmically
 *  and a linear top half barely sounds louder. */
export function setChimeVolume(volume: number): void {
  const safe = Number.isFinite(volume) ? Math.min(Math.max(volume, 0), 1) : 0.5;
  chimePeakGain = safe <= 0.5
    ? safe * 2 * BASE_PEAK_GAIN
    : BASE_PEAK_GAIN * Math.pow(MAX_PEAK_GAIN / BASE_PEAK_GAIN, (safe - 0.5) * 2);
}

/** A short two-note chime, about a fifth apart, quiet enough to read as a cue
 *  rather than an alert. The context is created lazily on the first call so a
 *  browser that blocks audio can only ever drop the sound, never the response.
 */
function getChimeContext(): AudioContext | null {
  try {
    const Ctor = globalThis.AudioContext ?? (globalThis as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (typeof Ctor !== 'function') return null;
    chimeContext ??= new Ctor();
    return chimeContext;
  } catch { return null; }
}

function scheduleChime(context: AudioContext): void {
  try {
    if (chimePeakGain <= 0) return;
    const preset = CHIME_STYLES.find(item => item.id === chimeStyle) ?? CHIME_STYLES[0];
    const start = context.currentTime + 0.01;
    for (const { frequency, offset, duration, type } of preset.notes) {
      const oscillator = context.createOscillator();
      const gain = context.createGain();
      oscillator.type = type;
      oscillator.frequency.value = frequency;
      const peak = chimePeakGain * (WAVE_GAIN_SCALE[type] ?? 1);
      gain.gain.setValueAtTime(0, start + offset);
      gain.gain.linearRampToValueAtTime(peak, start + offset + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, start + offset + duration);
      oscillator.connect(gain).connect(context.destination);
      oscillator.start(start + offset);
      oscillator.stop(start + offset + duration + 0.04);
    }
  } catch { /* Missing or blocked audio must never affect the session. */ }
}

function blocked(context: AudioContext): boolean {
  return context.state === 'suspended' || context.state === 'interrupted';
}

/** Browsers may refuse resume() outside a user gesture, and a background tab
 *  cannot receive one. Remember the cue for the next gesture or tab return so a
 *  completion is never dropped just because the tab was hidden. */
function playPendingChime(): void {
  if (!pendingChime) return;
  const context = getChimeContext();
  if (!context) { pendingChime = false; return; }
  if (blocked(context)) {
    // A denied resume may reject, or resolve while staying suspended.
    void context.resume().then(
      () => { if (pendingChime && !blocked(context)) { pendingChime = false; scheduleChime(context); } },
      () => { /* Still blocked; keep waiting for a gesture. */ },
    );
    return;
  }
  pendingChime = false;
  scheduleChime(context);
}

/** Warm the audio context during the user's send gesture. Browsers may reject
 * resume() later when the page is backgrounded, even though the same context
 * can play normally if it was resumed from a gesture first. */
export function primeChimeAudio(): void {
  const context = getChimeContext();
  if (context && blocked(context)) void context.resume().catch(() => { /* Playback stays unavailable. */ });
  playPendingChime();
}

export function chimeTone(): void {
  pendingChime = true;
  playPendingChime();
}

/** Any gesture can unblock audio, so prime on regular interaction too. Disarms
 *  once audio has actually started, leaving only the explicit send prime. */
export function armChimeAudio(): () => void {
  const gestures = ['pointerdown', 'keydown', 'touchstart'] as const;
  const handler = () => {
    primeChimeAudio();
    const context = getChimeContext();
    if (!context || !blocked(context)) disarm();
  };
  const disarm = () => { for (const type of gestures) window.removeEventListener(type, handler); };
  for (const type of gestures) window.addEventListener(type, handler, { passive: true });
  return disarm;
}

let attachmentSequence = 0;

/** Local UI identity only; never use the fallback as an authentication token. */
export function createAttachmentId(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') return globalThis.crypto.randomUUID();
  if (typeof globalThis.crypto?.getRandomValues === 'function') {
    return Array.from(globalThis.crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');
  }
  return `attachment-${Date.now().toString(36)}-${++attachmentSequence}-${Math.random().toString(36).slice(2)}`;
}

/** HTTP and denied clipboard permissions still get a user-initiated copy attempt. */
export async function copyToClipboard(text: string): Promise<boolean> {
  try {
    if (typeof navigator.clipboard?.writeText === 'function') {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch { /* Try the legacy user-gesture API next. */ }
  const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const input = active instanceof HTMLTextAreaElement || active instanceof HTMLInputElement ? active : null;
  const inputSelection = input ? { start: input.selectionStart, end: input.selectionEnd, direction: input.selectionDirection } : null;
  const selection = window.getSelection();
  const saved = selection ? { anchor: selection.anchorNode, anchorOffset: selection.anchorOffset, focus: selection.focusNode, focusOffset: selection.focusOffset,
    ranges: Array.from({ length: selection.rangeCount }, (_, i) => selection.getRangeAt(i).cloneRange()) } : null;
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.readOnly = true;
  textarea.setAttribute('aria-label', '复制回复临时文本');
  Object.assign(textarea.style, { position: 'fixed', top: '0', left: '-9999px', opacity: '0', fontSize: '16px' });
  try {
    document.body.append(textarea);
    textarea.focus({ preventScroll: true });
    textarea.select();
    return document.execCommand('copy');
  } catch { return false; }
  finally {
    textarea.remove();
    active?.focus({ preventScroll: true });
    if (selection && saved) {
      selection.removeAllRanges();
      if (saved.anchor?.isConnected && saved.focus?.isConnected) selection.setBaseAndExtent(saved.anchor, saved.anchorOffset, saved.focus, saved.focusOffset);
      else for (const range of saved.ranges) selection.addRange(range);
    }
    if (input && inputSelection?.start != null && inputSelection.end != null && (inputSelection.start !== inputSelection.end || !saved?.ranges.some(range => !range.collapsed))) input.setSelectionRange(inputSelection.start, inputSelection.end, inputSelection.direction ?? undefined);
  }
}
