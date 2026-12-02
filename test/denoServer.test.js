const test = require('node:test');
const assert = require('node:assert/strict');

const { configuredPort } = require('../src/denoServer');

test('Deno launcher prefers an explicit port argument', () => {
  assert.equal(configuredPort(['node', 'denoServer.js', '--port', '9123'], { PORT: '8000' }), 9123);
});

test('Deno launcher falls back to PORT then the Deno default', () => {
  assert.equal(configuredPort(['node', 'denoServer.js'], { PORT: '7456' }), 7456);
  assert.equal(configuredPort(['node', 'denoServer.js'], {}), 8000);
});
