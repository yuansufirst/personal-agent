import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildA2UIInlineShowcaseMessage,
  buildA2UIReadingShowcase,
  extractA2UISurfacesFromText,
  parseA2UISurfaces,
  resolveBoundString,
  sanitizeA2UIImageUrl,
  splitAssistantMessageSegments,
  stripInlineCardSlots,
} from '../src/services/a2uiProtocol';
import { buildFiveCardsShowcase, extractRelayCards } from '../src/services/cardProtocol';
import { messageActionText } from '../src/services/messagePresentation';

test('parses Google A2UI v0.8 JSONL envelopes with dataModelUpdate path bindings', () => {
  const jsonl = [
    JSON.stringify({
      surfaceUpdate: {
        surfaceId: 'cmp-1',
        title: '方案对比',
        components: [
          {
            id: 'root',
            component: {
              Tabs: {
                tabItems: [
                  { title: '方案 A', child: 'a' },
                  { title: '方案 B', child: 'b' },
                ],
              },
            },
          },
          { id: 'a', component: { Text: { text: { path: '/a/desc' } } } },
          { id: 'b', component: { Text: { text: { path: '/b/desc' } } } },
        ],
      },
    }),
    JSON.stringify({
      dataModelUpdate: {
        surfaceId: 'cmp-1',
        contents: [
          { key: 'a', valueMap: [{ key: 'desc', valueString: '复用 DeepSeek Key' }] },
          { key: 'b', valueMap: [{ key: 'desc', valueString: '独立便宜小模型' }] },
        ],
      },
    }),
    JSON.stringify({ beginRendering: { surfaceId: 'cmp-1', root: 'root' } }),
  ].join('\n');

  const surfaces = parseA2UISurfaces(jsonl);
  assert.equal(surfaces.length, 1);
  assert.equal(surfaces[0].title, '方案对比');
  assert.equal(surfaces[0].rootId, 'root');
  assert.equal(surfaces[0].components.root.type, 'Tabs');
  assert.equal(
    resolveBoundString(surfaces[0].components.a.props.text, surfaces[0].dataModel),
    '复用 DeepSeek Key',
  );
  assert.equal(
    resolveBoundString(surfaces[0].components.b.props.text, surfaces[0].dataModel),
    '独立便宜小模型',
  );
});

test('parses Google A2UI v0.9 createSurface / updateComponents / updateDataModel envelopes', () => {
  const surfaces = parseA2UISurfaces([
    { createSurface: { surfaceId: 's9', title: '实验进度', root: 'col' } },
    {
      updateComponents: {
        surfaceId: 's9',
        components: [
          { id: 'col', component: 'Column', children: ['prog'] },
          { id: 'prog', component: 'Progress', label: '完成度', value: '@path:/stats/pct', max: 100 },
        ],
      },
    },
    { updateDataModel: { surfaceId: 's9', path: '/stats', value: { pct: 75 } } },
  ]);

  assert.equal(surfaces.length, 1);
  assert.equal(surfaces[0].title, '实验进度');
  assert.equal(resolveBoundString(surfaces[0].components.prog.props.value, surfaces[0].dataModel), '75');
});

test('extractRelayCards parses ```a2ui blocks, hides streaming unclosed fences, and drops disallowed controls', () => {
  const streaming = '先给你总结核心结论：\n\n```a2ui\n{"surfaceId":"partial","components":[{"id":"r"';
  const mid = extractA2UISurfacesFromText(streaming);
  assert.equal(mid.hasPendingStreamBlock, true);
  assert.equal(mid.surfaces.length, 0);
  assert.equal(mid.cleanText, '先给你总结核心结论：');

  const complete = [
    '下面是整理好的阅读卡片：',
    '```a2ui',
    JSON.stringify({
      surfaceId: 'clean-1',
      title: '每日简报',
      root: 'root',
      components: [
        { id: 'root', type: 'Column', children: ['t1', 'blocked-slider', 'blocked-btn'] },
        { id: 't1', type: 'Text', text: '今天无阻塞项' },
        { id: 'blocked-slider', type: 'Slider', min: 0, max: 100 },
        { id: 'blocked-btn', type: 'Button', label: '点击' },
      ],
    }),
    '```',
  ].join('\n');

  const extracted = extractRelayCards(complete);
  assert.equal(extracted.cleanText, '下面是整理好的阅读卡片：');
  assert.equal(extracted.cards.length, 1);
  assert.equal(extracted.cards[0].type, 'a2ui');
  if (extracted.cards[0].type === 'a2ui') {
    assert.ok(extracted.cards[0].data.components.t1);
    assert.equal('blocked-slider' in extracted.cards[0].data.components, false);
    assert.equal('blocked-btn' in extracted.cards[0].data.components, false);
  }
});

test('interleaved ```a2ui blocks preserve inline slot positions and stay hidden from copy/quote text', () => {
  const interleaved = [
    '## 01. 核心指标',
    '```a2ui',
    JSON.stringify({
      surfaceId: 'kpi',
      root: 'grid',
      components: [
        { id: 'grid', type: 'Row', columns: 2, children: ['m1', 'm2'] },
        { id: 'm1', type: 'Metric', label: '完成度', value: '76%', progress: 76 },
        { id: 'm2', type: 'Metric', label: '支出', value: '¥28.60' },
      ],
    }),
    '```',
    '这段说明紧跟在指标卡片下方。',
    '```a2ui',
    JSON.stringify({
      surfaceId: 'tasks',
      title: '行动清单',
      root: 'chk',
      components: [
        { id: 'chk', type: 'Checklist', items: [{ title: '准备组会', checked: true }] },
      ],
    }),
    '```',
    '最后一段总结。',
  ].join('\n\n');

  const extracted = extractRelayCards(interleaved);
  assert.equal(extracted.cards.length, 2);
  assert.equal(extracted.cards[0].type, 'a2ui');
  if (extracted.cards[0].type === 'a2ui') {
    assert.equal(extracted.cards[0].data.frameless, true);
  }

  const { segments, remainingCards } = splitAssistantMessageSegments(
    extracted.cleanText,
    extracted.cards,
  );
  assert.equal(remainingCards.length, 0);
  assert.deepEqual(
    segments.map((s) => s.kind),
    ['markdown', 'card', 'markdown', 'card', 'markdown'],
  );

  // Copy/quote text must never expose internal @@RELAY_CARD_SLOT:...@@ markers
  const actionText = messageActionText({
    id: 'msg-inline',
    role: 'assistant',
    content: extracted.cleanText,
    cards: extracted.cards,
    timestamp: '18:30',
  });
  assert.equal(actionText.includes('RELAY_CARD_SLOT'), false);
  assert.equal(
    stripInlineCardSlots(extracted.cleanText),
    '## 01. 核心指标\n\n这段说明紧跟在指标卡片下方。\n\n最后一段总结。',
  );
});

test('supports Table, Checklist, Carousel, Chart catalog components and inline showcase message', () => {
  const surfaces = parseA2UISurfaces({
    surfaceId: 'rich-kit',
    title: '综合卡片',
    root: 'col',
    components: [
      { id: 'col', type: 'Column', children: ['tbl', 'chk', 'car', 'cht'] },
      { id: 'tbl', type: 'Table', columns: ['项目', '进度'], rows: [['后端', { text: '85%', progress: 85 }]] },
      { id: 'chk', type: 'Checklist', items: [{ title: '检查服务器', checked: false }] },
      { id: 'car', type: 'Carousel', items: [{ title: '节点 1', metric: '在线' }] },
      { id: 'cht', type: 'Chart', kind: 'donut', data: [{ label: '静默', value: 80 }, { label: '提醒', value: 20 }] },
    ],
  });

  assert.equal(surfaces.length, 1);
  assert.equal(surfaces[0].components.tbl.type, 'Table');
  assert.equal(surfaces[0].components.chk.type, 'Checklist');
  assert.equal(surfaces[0].components.car.type, 'Carousel');
  assert.equal(surfaces[0].components.cht.type, 'Chart');

  const inlineShowcase = buildA2UIInlineShowcaseMessage();
  assert.equal(inlineShowcase.surfaces.length, 6);
  const split = splitAssistantMessageSegments(
    inlineShowcase.content,
    inlineShowcase.surfaces.map((s) => ({ type: 'a2ui', data: s })),
  );
  assert.equal(split.remainingCards.length, 0);
  assert.equal(split.segments.filter((s) => s.kind === 'card').length, 6);
});

test('image URL sanitizer blocks unsafe schemes and showcase cards build cleanly', () => {
  assert.equal(sanitizeA2UIImageUrl('javascript:alert(1)'), '');
  assert.equal(sanitizeA2UIImageUrl('data:text/html;base64,PHNjcmlwdD4='), '');
  assert.equal(sanitizeA2UIImageUrl('https://example.com/screen.png'), 'https://example.com/screen.png');
  assert.equal(sanitizeA2UIImageUrl('/api/files/screen.png'), '/api/files/screen.png');

  const readingDemo = buildA2UIReadingShowcase();
  assert.equal(readingDemo.length, 2);
  assert.equal(readingDemo[0].components.root.type, 'Tabs');

  const showcase = buildFiveCardsShowcase();
  assert.equal(showcase[0].type, 'a2ui');
  assert.equal(showcase[1].type, 'a2ui');
});
