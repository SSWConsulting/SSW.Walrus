const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

// processor.js looks for scripts/rebuild-warehouse.js at run time and skips the history step
// when it is missing, so a Dockerfile without scripts/ fails silently in Azure.
test('the job image ships the scripts the processor calls', () => {
  const dockerfile = fs.readFileSync(path.join(__dirname, '..', 'Dockerfile'), 'utf8');
  assert.match(dockerfile, /^COPY .*scripts\/ \.\/scripts\/$/m);
  for (const file of ['rebuild-warehouse.js', 'rerender-dashboards.js']) {
    assert.ok(fs.existsSync(path.join(__dirname, '..', 'scripts', file)), file);
  }
});
