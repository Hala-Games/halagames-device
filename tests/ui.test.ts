import { describe, expect, it } from 'vitest';
import { ADMIN_HTML } from '../lib/ui.js';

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
});
