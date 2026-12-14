// Text the server writes to stderr (an error's stack, an unhandled rejection, a failed start-up check) sits in
// the same Docker log as the request lines, so it follows their rule: a web address is cut to its scheme and
// host, never its path, query or fragment (public/privacy.html, "Never in the application's lines"; P2A-108,
// T388). An error raised while a page is fetched can quote the page's URL; its host is all a debugging session
// needs. Only http(s) and ws(s) addresses are cut: the stack's own frames are file: URLs of this server's code
// and stay as they are.
const WEB_ADDRESS = /\b(?:https?|wss?):\/\/[^\s"'<>(){}]+/gi;

export const withoutUrls = (text: string): string => text.replace(WEB_ADDRESS, (raw) => {
  try {
    const url = new URL(raw);
    return url.host ? `${url.protocol}//${url.host}/...` : '[address]';
  } catch {
    return '[address]';
  }
});

// Lines about pages not read (server.mts, event "not-read"). Core writes them for a page a site refused or that
// failed to arrive; handleHosted (api/mcp.ts) adds the two outcomes core does not see, both answered as a result
// without the page's text: `no-text` (the conversion came out empty: a page built by scripts in the browser, or a
// sign-in core did not recognise) and `unexpected` (a failure of this server's own code). T392: before these, the
// log held neither, so such pages could not be found. One call gets at most one of these two, and none after core
// has written a line for it: a sign-in wall or a failed fetch is already logged by core, under its own reason.
export const HANDLER_NOT_READ_REASONS: ReadonlySet<string> = new Set(['no-text', 'unexpected']);

/** The tool call a line belongs to: its AI platform, and whether a line was written for it. */
export interface CallScope { pf?: string; logged: boolean }

/** Whether a fetch-log entry becomes a "not-read" line; marks the call as logged when it does. */
export const keepNotRead = (e: { reason: string }, scope: CallScope | undefined): boolean => {
  // Our own address policy (the SSRF guard, the port rule) is no site's refusal, and its targets are internal.
  if (e.reason === 'blocked-address') return false;
  if (scope) {
    if (HANDLER_NOT_READ_REASONS.has(e.reason) && scope.logged) return false;
    scope.logged = true;
  }
  return true;
};
