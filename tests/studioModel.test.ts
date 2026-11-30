import assert from 'node:assert/strict';
import test from 'node:test';
import { designSummary, emptyDesign, exportDesign, isSafeStyle, validateDesign, type ElementInfo } from '../src/studio/model';

const target: ElementInfo = {
  id: 'goals/0.1.2', path: '0.1.2', page: 'goals', source: 'src/components/GoalsView.tsx',
  kind: 'text', tag: 'h1', label: 'Goals', originalText: 'Goals', textKind: 'text', className: 'text-[18px] font-semibold',
  baseline: { fontSize: '18px', fontWeight: '600', color: 'rgb(17, 24, 39)' },
};
function example() {
  const design = emptyDesign();
  design.name = '舒适阅读方案';
  design.globals.fontScale = 1.15;
  design.globals.background = '#f1f5f9';
  design.edits[target.id] = { target, text: '我的目标', styles: { fontSize: '24px', color: '#223344', borderRadius: '12px' } };
  return design;
}

test('exported designs round-trip with source, baseline, text and appearance intact', () => {
  const design = example();
  assert.deepEqual(validateDesign(JSON.parse(JSON.stringify(exportDesign(design)))), design);
  assert.equal(exportDesign(design).previewData, 'isolated-samples');
});

test('an empty text edit survives export/import and can be distinguished from no edit', () => {
  const design = example();
  design.edits[target.id].text = '';
  assert.equal(validateDesign(exportDesign(design)).edits[target.id].text, '');
});

test('unsupported versions, mismatched locators and unsupported CSS are rejected', () => {
  assert.throws(() => validateDesign({ ...example(), version: 2 }), /版本/);
  const mismatch = example();
  mismatch.edits[target.id].target = { ...target, path: '99' };
  assert.throws(() => validateDesign(mismatch), /元素位置/);
  const styles = example();
  (styles.edits[target.id].styles as Record<string, string>).position = 'fixed';
  assert.throws(() => validateDesign(styles), /不支持的样式/);
  assert.equal(isSafeStyle('backgroundColor', 'url(https://example.com/x)'), false);
  assert.equal(isSafeStyle('color', 'red; display:none'), false);
  assert.equal(isSafeStyle('boxShadow', '0 6px 24px rgba(15,23,42,0.12)'), true);
});

test('import normalizes global settings and never accepts arbitrary source paths', () => {
  const design = example();
  design.globals.fontScale = 100;
  design.globals.cardRadius = -30;
  design.edits[target.id].target = { ...target, source: 'somewhere-else.tsx' };
  const imported = validateDesign(design);
  assert.equal(imported.globals.fontScale, 1.6);
  assert.equal(imported.globals.cardRadius, 0);
  assert.equal(imported.edits[target.id].target.source, 'src/components/GoalsView.tsx');
});

test('readable export contains original and changed text, source component and CSS', () => {
  const text = designSummary(example());
  assert.match(text, /舒适阅读方案/);
  assert.match(text, /GoalsView\.tsx/);
  assert.match(text, /原文："Goals"/);
  assert.match(text, /新文案："我的目标"/);
  assert.match(text, /font-size: 24px/);
  assert.match(text, /fontScale: 1.15/);
});
