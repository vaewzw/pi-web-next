/** Supported by older Android WebViews as well as current browsers and Node. */
export function hasOwn(value: object, key: PropertyKey): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

/** Session projections contain JSON data. Keep native cloning where available;
 * the fallback preserves undefined fields, aliases and literal __proto__ keys.
 * This is deliberately not a global structuredClone polyfill. */
export function cloneSessionValue<T>(value: T): T {
  if (typeof globalThis.structuredClone === 'function') return globalThis.structuredClone(value);
  const seen = new Map<object, unknown>();
  const copy = (item: unknown): unknown => {
    if (item === null || typeof item !== 'object') return item;
    if (seen.has(item)) return seen.get(item);
    const result: Record<string, unknown> | unknown[] = Array.isArray(item) ? [] : {};
    seen.set(item, result);
    for (const key of Object.keys(item)) {
      Object.defineProperty(result, key, { value: copy((item as Record<string, unknown>)[key]),
        writable: true, enumerable: true, configurable: true });
    }
    return result;
  };
  return copy(value) as T;
}
