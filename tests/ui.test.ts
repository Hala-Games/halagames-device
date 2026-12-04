import { describe, expect, it } from 'vitest';
import { ADMIN_HTML, stateLabel } from '../lib/ui.js';

/** ADMIN_HTML is a TS template literal holding real JavaScript. A stray backtick or `${`
 *  would break the page at runtime without tsc or any handler test noticing, so compile it. */
describe('ADMIN_HTML', () => {
  const script = ADMIN_HTML.slice(
    ADMIN_HTML.lastIndexOf('<script>') + '<script>'.length,
    ADMIN_HTML.lastIndexOf('</script>'),
  );

  it('embeds a script that parses as JavaScript', () => {
    expect(script.length).toBeGreaterThan(1000);
    expect(() => new Function(script)).not.toThrow();
  });

  it('has both panels and both tab buttons', () => {
    for (const id of ['panel-devices', 'panel-logs', 'tab-devices', 'tab-logs']) {
      expect(ADMIN_HTML).toContain(`id="${id}"`);
    }
  });

  it('ships the real stateLabel into the page, not a second copy of it', () => {
    // Bound by assignment so a minifier renaming the function cannot break the call.
    expect(script).toContain('const stateLabel =');
    expect(script).toContain('client không trả lời');
    expect(script).toContain('stateLabel(row)');
  });
});

/** The label is the only place the admin learns that a client died before deciding,
 *  so it is tested as a function rather than asserted as a substring of the page. */
describe('stateLabel', () => {
  it('leaves an official log blank, so the common case adds no noise', () => {
    expect(stateLabel({ state: 'official' })).toBe('');
  });

  it('marks a draft nobody answered — usually the log worth reading', () => {
    expect(stateLabel({ state: 'unanswered' })).toContain('client không trả lời');
  });

  it('marks a draft the client kept', () => {
    expect(stateLabel({ state: 'confirmed' })).toContain('client xác nhận giữ');
  });

  it('rounds the pending countdown up to whole minutes', () => {
    expect(stateLabel({ state: 'pending', confirmMsLeft: 5 * 60_000 })).toContain('còn 5p');
    expect(stateLabel({ state: 'pending', confirmMsLeft: 61_000 })).toContain('còn 2p');
    expect(stateLabel({ state: 'pending', confirmMsLeft: 1 })).toContain('còn 1p');
  });

  it('does not claim 0p when the window has just run out mid-page', () => {
    expect(stateLabel({ state: 'pending', confirmMsLeft: 0 })).toContain('còn 1p');
  });
});
