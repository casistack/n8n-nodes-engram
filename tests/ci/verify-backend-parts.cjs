const assert = require('node:assert/strict');
const fs = require('node:fs');
const { verify } = require('./assert-backend-results.cjs');

function combine(expected, parts) {
  assert.equal(parts.length, 2);
  const testResults = [];
  for (const [index, part] of parts.entries()) {
    assert.equal(part.success, true);
    assert.equal(part.numFailedTests, 0);
    assert.equal(part.numFailedTestSuites, 0);
    assert.ok(part.testResults.length > 0);
    for (const suite of part.testResults) {
      assert.equal(suite.name.endsWith('.neo4j.test.ts'), index === 0, suite.name);
      assert.ok(suite.assertionResults.length > 0, suite.name);
      testResults.push(suite);
    }
  }
  assert.equal(new Set(expected).size, expected.length);
  assert.deepEqual(testResults.map((suite) => suite.name).sort(), [...expected].sort());
  return { success: true, numFailedTests: 0, testResults };
}

module.exports = { combine };
if (require.main === module) {
  const read = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
  verify(combine(read('inventory.json'), ['dedicated.json', 'remaining.json'].map(read)));
}
