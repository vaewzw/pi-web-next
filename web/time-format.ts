/** Message times stay compact for today, but an older session must still say
 *  which day a message belongs to: "14:05", "10/23 14:05", "2025/10/23 14:05". */
export function messageTime(timestamp: number, now = new Date()): { label: string; title: string; iso: string } {
  const date = new Date(timestamp);
  const pad = (value: number) => String(value).padStart(2, '0');
  const time = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  const day = `${date.getMonth() + 1}/${date.getDate()}`;
  const sameDay = date.getFullYear() === now.getFullYear() && date.getMonth() === now.getMonth() && date.getDate() === now.getDate();
  const label = sameDay ? time : date.getFullYear() === now.getFullYear() ? `${day} ${time}` : `${date.getFullYear()}/${day} ${time}`;
  return { label, title: `${date.getFullYear()}/${day} ${time}:${pad(date.getSeconds())}`, iso: date.toISOString() };
}
