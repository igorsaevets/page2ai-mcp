import { describe, expect, it } from 'vitest';
import { BRIDGE_OFF_REASON, parseBridgeSettings } from '../src/bridge/settings.js';

// P2A-087 (0.12.0): every local server opened a bridge listener on 3025-3032, key or no key, and nothing turned it
// off: PAGE2AI_BRIDGE_PORT only moved it. PAGE2AI_BRIDGE=off now opens no port at all. The built server is checked
// end to end by scripts/bridge-off.mjs (CI); these tests pin how the two variables are read.

// A key as the extension's popup makes one: 32 bytes, base64url (src/bridge/keys.ts). Made up for the test.
const KEY_SHAPED = 'q3Zt7mK1x9Vb2Lp0Ws4Rf8Jd6Hn5Yc3Ea1Uo7Ig9Tk2';

describe('PAGE2AI_BRIDGE', () => {
  it('leaves the bridge on when unset or empty', () => {
    expect(parseBridgeSettings({})).toEqual({ off: false, port: null, problems: [] });
    expect(parseBridgeSettings({ PAGE2AI_BRIDGE: '  ' })).toEqual({ off: false, port: null, problems: [] });
  });

  it.each(['off', 'OFF', ' off ', 'Off', '0', 'false', 'FALSE', 'no', 'No'])('turns it off with %j', (v) => {
    expect(parseBridgeSettings({ PAGE2AI_BRIDGE: v })).toEqual({ off: true, port: null, problems: [] });
  });

  it.each(['on', 'ON', '1', 'true', 'yes'])('keeps it on with %j, saying nothing', (v) => {
    expect(parseBridgeSettings({ PAGE2AI_BRIDGE: v })).toEqual({ off: false, port: null, problems: [] });
  });

  it('keeps it on for a value it does not know, and says so without repeating the value', () => {
    const s = parseBridgeSettings({ PAGE2AI_BRIDGE: 'disabled-please' });
    expect(s.off).toBe(false);
    expect(s.problems).toHaveLength(1);
    expect(s.problems[0]).toContain('PAGE2AI_BRIDGE is set to something other than on or off');
    expect(s.problems[0]).toContain('off, 0, false or no');
    expect(s.problems[0]).not.toContain('disabled-please');
  });

  it('names a key pasted into the switch without writing the key to the log', () => {
    const s = parseBridgeSettings({ PAGE2AI_BRIDGE: KEY_SHAPED });
    expect(s.off).toBe(false);
    expect(s.problems).toEqual([expect.stringContaining('looks like an Agent Bridge key; a key goes in PAGE2AI_BRIDGE_KEY')]);
    expect(s.problems.join('\n')).not.toContain(KEY_SHAPED);
  });

  it('reads an unexpanded plugin field as unset', () => {
    expect(parseBridgeSettings({ PAGE2AI_BRIDGE: '${user_config.bridge}' })).toEqual({ off: false, port: null, problems: [] });
  });
});

describe('PAGE2AI_BRIDGE_PORT', () => {
  it.each([['3040', 3040], [' 3040 ', 3040], ['1', 1], ['65535', 65535]])('takes %j as port %d', (v, port) => {
    expect(parseBridgeSettings({ PAGE2AI_BRIDGE_PORT: v })).toEqual({ off: false, port, problems: [] });
  });

  it.each(['0', '65536', '-1', '3040abc', 'abc', 'off', '30 40'])('ignores %j and says how to turn the bridge off', (v) => {
    const s = parseBridgeSettings({ PAGE2AI_BRIDGE_PORT: v });
    expect(s.port).toBeNull();
    expect(s.off).toBe(false);
    expect(s.problems).toHaveLength(1);
    expect(s.problems[0]).toContain('PAGE2AI_BRIDGE_PORT is not a port number (1-65535); ignored');
    expect(s.problems[0]).toContain('set PAGE2AI_BRIDGE=off');
  });

  it('never writes a key pasted into the port variable to the log', () => {
    const s = parseBridgeSettings({ PAGE2AI_BRIDGE_PORT: KEY_SHAPED });
    expect(s.port).toBeNull();
    expect(s.problems.join('\n')).not.toContain(KEY_SHAPED);
  });

  it('says nothing about a port when the switch is off: no port is opened', () => {
    expect(parseBridgeSettings({ PAGE2AI_BRIDGE: 'off', PAGE2AI_BRIDGE_PORT: 'abc' }).problems).toEqual([]);
    expect(parseBridgeSettings({ PAGE2AI_BRIDGE: 'off', PAGE2AI_BRIDGE_PORT: '3040' }).off).toBe(true);
  });
});

describe('what the agent is told', () => {
  it('names the switch as the reason, in the words results use', () => {
    expect(BRIDGE_OFF_REASON).toBe("it is turned off in this server's settings (PAGE2AI_BRIDGE=off)");
  });
});
