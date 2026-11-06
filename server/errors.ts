/** An HTTP-facing failure: the status code reaches the browser verbatim. */
export class HttpError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}
