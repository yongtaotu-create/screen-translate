const assert = require('node:assert/strict');
const { collectRegions } = require('../ocr-regions');

const lines = Array.from({ length: 16 }, (_, i) => ({
  text: `Line ${i}`,
  bbox: { x0: 20, y0: i * 45, x1: 120, y1: i * 45 + 18 }
}));
const data = { blocks: [{ paragraphs: [{ lines }] }] };
const regions = collectRegions(data, 2);
assert.equal(regions.length, 12, 'a dense page should be divided into bounded regions');
assert.equal(regions[0].bbox.x0, 10, 'OCR coordinates should be returned in screenshot pixels');
assert.ok(regions.every(region => region.text.length && region.bbox.y1 > region.bbox.y0));
assert.equal(regions.flatMap(region => region.text.split('\n')).length, 16, 'no OCR line should disappear');

const paragraph = { blocks: [{ paragraphs: [{ lines: [
  { text: 'First', bbox: { x0: 10, y0: 10, x1: 60, y1: 30 } },
  { text: 'Second', bbox: { x0: 11, y0: 33, x1: 70, y1: 53 } },
  { text: 'Elsewhere', bbox: { x0: 220, y0: 35, x1: 310, y1: 55 } }
] }] }] };
const groups = collectRegions(paragraph);
assert.equal(groups.length, 2);
assert.equal(groups[0].text, 'First\nSecond');
console.log('OCR_REGIONS_SMOKE_OK');
