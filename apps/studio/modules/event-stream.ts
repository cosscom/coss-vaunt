/**
 * Headers for a server-sent events response. `no-transform` keeps Next's gzip off the stream: compressed, the
 * events sit in zlib's buffer instead of reaching the page, so a generation looks like it stopped mid-way.
 */
export const EVENT_STREAM_HEADERS = {
  "Content-Type": "text/event-stream",
  "Cache-Control": "no-store, no-transform",
  Connection: "keep-alive",
};
