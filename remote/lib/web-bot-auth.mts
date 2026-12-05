// Web Bot Auth for the hosted server (core 0.4.34+): core signs the page and robots.txt requests it sends over https,
// and this server serves the signed key directory that lets a site check those signatures. Two variables, both or
// neither:
//   PAGE2AI_WBA_KEY    the Ed25519 private key as a JWK: its JSON text, or that text in base64url (no quotes or braces
//                      for an env-file parser to touch). Never printed or logged, not even in part: an error names its
//                      kind only, because JSON.parse quotes the text it could not read.
//   PAGE2AI_WBA_AGENT  the https origin whose /.well-known/http-message-signatures-directory serves this key: the
//                      bot's name. A verifier must not follow redirects (draft-ietf-webbotauth-httpsig-protocol-01,
//                      5.5), so this origin never moves; another origin is another bot.
// Without them, or with a key that cannot be read, the server runs unsigned (as before 0.4.34) and says why on its
// 'listening' line; the directory path answers 404.
import { WEB_BOT_AUTH_DIRECTORY_PATH, createWebBotAuthSigner, type WebBotAuthSigner } from '@page2ai/core';

export interface SignerState {
  signer?: WebBotAuthSigner;
  /** Lowercase host[:port] of PAGE2AI_WBA_AGENT, default port omitted. */
  agentHost?: string;
  /** 'on', 'off', or 'off: <why>'. Never carries the key or any part of it. */
  state: string;
}

export const loadSigner = (env: Record<string, string | undefined>): SignerState => {
  const raw = env.PAGE2AI_WBA_KEY?.trim();
  const agent = env.PAGE2AI_WBA_AGENT?.trim();
  if (!raw && !agent) return { state: 'off' };
  if (!raw) return { state: 'off: PAGE2AI_WBA_AGENT is set, PAGE2AI_WBA_KEY is not' };
  if (!agent) return { state: 'off: PAGE2AI_WBA_KEY is set, PAGE2AI_WBA_AGENT is not' };
  let origin: URL;
  try {
    origin = new URL(agent);
  } catch {
    return { state: 'off: PAGE2AI_WBA_AGENT is not a URL' };
  }
  if (origin.protocol !== 'https:' || origin.origin !== agent.replace(/\/$/, '')) {
    return { state: 'off: PAGE2AI_WBA_AGENT must be an https origin without a path, in lower case' };
  }
  let jwk: JsonWebKey;
  try {
    jwk = JSON.parse(raw.startsWith('{') ? raw : Buffer.from(raw, 'base64url').toString('utf8')) as JsonWebKey;
  } catch {
    return { state: 'off: PAGE2AI_WBA_KEY is not a JWK (JSON, or JSON in base64url)' };
  }
  try {
    const signer = createWebBotAuthSigner({ privateKey: jwk, signatureAgent: origin.origin, signatureAgentForm: 'string' });
    return { signer, agentHost: origin.host, state: 'on' };
  } catch (e) {
    return { state: `off: PAGE2AI_WBA_KEY was not accepted (${e instanceof Error ? e.name : 'error'})` };
  }
};

export interface DirectoryAnswer {
  status: number;
  headers: Record<string, string>;
  body: string;
}

/** The answer for the key directory, or undefined when this request is not for it:
 *  - the well-known path on the agent's own host: the signed directory, bytes and headers exactly as core built them
 *    (one possession proof over "@authority";req and content-digest);
 *  - '/' on the agent's host when that host is a dedicated identity host (not `siteHost`, which keeps its pages):
 *    the same, because a verifier built on Cloudflare's npm web-bot-auth 0.2.0 reads a bare-string Signature-Agent's
 *    key set from the origin root (measured in T342);
 *  - the well-known path on any other host, or with no key: 404.
 * No rate limit applies here: a site's verifier must always reach it. */
export const directoryFor = (s: SignerState, host: string | undefined, path: string, method: string, siteHost: string)
  : DirectoryAnswer | undefined => {
  const h = (host ?? '').trim().toLowerCase();
  const atRoot = path === '/' && s.agentHost !== undefined && s.agentHost !== siteHost && h === s.agentHost;
  if (path !== WEB_BOT_AUTH_DIRECTORY_PATH && !atRoot) return undefined;
  const text = { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' };
  if (method !== 'GET' && method !== 'HEAD') {
    return { status: 405, headers: { ...text, allow: 'GET, HEAD' }, body: 'Method not allowed\n' };
  }
  const r = s.signer?.directoryResponse(h);
  if (!r) return { status: 404, headers: text, body: 'Not found\n' };
  // no-transform: Cloudflare sits in front; a proxy that compressed the body would leave Content-Digest describing
  // other bytes than the ones a verifier receives (RFC 9530 digests the content as sent).
  const cache = r.headers['cache-control'] ?? 'max-age=3600';
  return {
    status: 200,
    headers: {
      ...r.headers,
      'cache-control': /no-transform/.test(cache) ? cache : `${cache}, no-transform`,
      'content-length': String(Buffer.byteLength(r.body, 'utf8')),
    },
    body: r.body,
  };
};
