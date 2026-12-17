const assert = require('node:assert/strict');
const test = require('node:test');
const Attachment = require('../dist/cjs/parsers/mdlx/attachment').default;
const Model = require('../dist/cjs/parsers/mdlx/model').default;
const SanityTestData = require('../dist/cjs/utils/mdlx/sanitytest/data').default;
const { testAttachments } = require('../dist/cjs/utils/mdlx/sanitytest/testers');

function attachmentWarnings(model) {
  const data = new SanityTestData(model);

  testAttachments(data);

  return data.current.nodes.filter((node) => node.type === 'warning').map((node) => node.message);
}

test('attachment-free doodads do not report a missing Origin attachment', () => {
  assert.deepEqual(attachmentWarnings(new Model()), []);
});

test('models with attachment points still require an Origin attachment', () => {
  const model = new Model();
  const attachment = new Attachment();

  attachment.name = 'Weapon Ref';
  model.attachments.push(attachment);

  assert.deepEqual(attachmentWarnings(model), ['Missing the Origin attachment point']);
});

test('an Origin attachment satisfies the attachment check', () => {
  const model = new Model();
  const attachment = new Attachment();

  attachment.name = 'Origin Ref';
  model.attachments.push(attachment);

  assert.deepEqual(attachmentWarnings(model), []);
});
