/** Only a whole web address is a URL message. Text containing links continues
 * to use its rendered anchors, and non-web schemes are never navigated. */
export function messageUrl(text: string): string | null {
  let value = text.trim();
  if (value.startsWith('<') && value.endsWith('>')) value = value.slice(1, -1);
  if (!value || /[\s\u0000-\u001f\u007f]/u.test(value)) return null;
  if (/^www\./i.test(value)) value = `https://${value}`;
  if (!/^https?:\/\//i.test(value)) return null;
  try {
    const url = new URL(value);
    return url.hostname && ['http:', 'https:'].includes(url.protocol) ? url.href : null;
  } catch { return null; }
}
