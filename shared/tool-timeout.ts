/** Matches the native shell tool's maximum setTimeout duration. */
const MAX_SECONDS = 2_147_483_647 / 1000;
export const DEFAULT_SHELL_TIMEOUT_SECONDS = 300;

export function shellTimeoutDefault(value: string | undefined): number | undefined {
  const configured = value?.trim();
  if (!configured) return DEFAULT_SHELL_TIMEOUT_SECONDS;
  if (['off', 'false', '0'].includes(configured.toLowerCase())) return undefined;
  const seconds = Number(configured);
  if (!/^\d+(?:\.\d+)?$/.test(configured) || !Number.isFinite(seconds) || seconds <= 0 || seconds > MAX_SECONDS) {
    throw new Error(`PI_WEB_DEFAULT_SHELL_TIMEOUT_SECONDS must be a positive number up to ${MAX_SECONDS}, or off/0.`);
  }
  return seconds;
}
