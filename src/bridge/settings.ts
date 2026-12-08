// Whether the Agent Bridge listens at all, and on which port (P2A-087).
//
// By default every local server opens a listener on 127.0.0.1, key or no key: without a key it is
// what lets the extension's popup say «the server has no key» and the agent's result say that the
// browser tried to connect. That costs one port of 3025-3032 per running server (each Claude Code
// session, Claude Desktop, Cursor, a `claude -p` job), and the range has eight: a ninth server gets
// no bridge, even one with a key. A client that will never use the bridge sets PAGE2AI_BRIDGE=off
// and its server opens no port at all.
//
// Like keys.ts, nothing here repeats a value in the log: the log goes to the MCP client's files, and
// the value most often pasted into the wrong variable is the bridge key itself.

export const BRIDGE_SWITCH_ENV = 'PAGE2AI_BRIDGE';
export const BRIDGE_PORT_ENV = 'PAGE2AI_BRIDGE_PORT';

/** Why a server with the switch off has no bridge, as the agent's results say it after «Agent Bridge is not
 *  available to this server: ». */
export const BRIDGE_OFF_REASON = `it is turned off in this server's settings (${BRIDGE_SWITCH_ENV}=off)`;

const OFF = new Set(['off', '0', 'false', 'no']);
const ON = new Set(['on', '1', 'true', 'yes']);
// A key from the extension's popup: 32 bytes in base64url (keys.ts KEY_PATTERN).
const LOOKS_LIKE_KEY = /^[A-Za-z0-9_-]{43}=?$/;

export interface BridgeSettings {
  /** PAGE2AI_BRIDGE=off: no listener on any port; PAGE2AI_BRIDGE_PORT is not used. */
  off: boolean;
  /** A valid PAGE2AI_BRIDGE_PORT, or null: the first free port of 3025-3032. */
  port: number | null;
  /** One line per value that was set but not understood, for the log; never the value itself. */
  problems: string[];
}

// An MCPB or plugin field left empty may arrive unexpanded (`${user_config.x}`): the same as unset.
const valueOf = (raw: string | undefined): string => {
  const s = (raw ?? '').trim();
  return s.includes('${') ? '' : s;
};

export const parseBridgeSettings = (env: Record<string, string | undefined>): BridgeSettings => {
  const problems: string[] = [];

  const sw = valueOf(env[BRIDGE_SWITCH_ENV]);
  const off = OFF.has(sw.toLowerCase());
  if (sw && !off && !ON.has(sw.toLowerCase())) {
    problems.push(LOOKS_LIKE_KEY.test(sw)
      ? `${BRIDGE_SWITCH_ENV} holds what looks like an Agent Bridge key; a key goes in PAGE2AI_BRIDGE_KEY. ` +
        'The bridge stays on'
      : `${BRIDGE_SWITCH_ENV} is set to something other than on or off (off, 0, false or no turn it off); ` +
        'the bridge stays on');
  }

  const rawPort = valueOf(env[BRIDGE_PORT_ENV]);
  let port: number | null = null;
  if (rawPort) {
    const n = /^\d{1,5}$/.test(rawPort) ? Number(rawPort) : NaN;
    if (n >= 1 && n <= 65535) {
      port = n;
    } else if (!off) {
      problems.push(`${BRIDGE_PORT_ENV} is not a port number (1-65535); ignored, the server takes the first free ` +
        `port of 3025-3032. To open no port at all, set ${BRIDGE_SWITCH_ENV}=off`);
    }
  }

  return { off, port, problems };
};
