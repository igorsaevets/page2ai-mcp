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
