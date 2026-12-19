// 規約などのページ（docs/legal/*.md → public/*.html）と、小さなMarkdown変換を確かめる。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { markdownToHtml, inline } from '../lib/markdown.js';
import { buildLegalPages, legalPageHtml, LEGAL_PAGES, TERMS_VERSION, isDraftTerms } from '../lib/legal.js';

test('Markdown：見出し・段落・太字・リンク', () => {
  const html = markdownToHtml('## 第1条（目的）\n\n本文の**大事な**ところ。\n[窓口](https://example.com/a?b=1&c=2) と [規約](/terms)');
  assert.equal(
    html,
    '<h2>第1条（目的）</h2>\n<p>本文の<strong>大事な</strong>ところ。<br><a href="https://example.com/a?b=1&amp;c=2">窓口</a> と <a href="/terms">規約</a></p>',
  );
});

test('Markdown：文字はエスケープし、危ないリンクはそのまま文字にする', () => {
  assert.equal(inline('<script>alert(1)</script>'), '&lt;script&gt;alert(1)&lt;/script&gt;');
  assert.equal(inline('[x](javascript:alert(1))'), '[x](javascript:alert(1))');
});

test('Markdown：番号付きの中に箇条書き・番号付きを入れ子にできる（規約の条文の形）', () => {
  const md = ['1. 次の業務を行います。', '    1. 打ち合わせ', '    2. 原稿', '2. 次の業務は含みません。', '    - 応募者対応', '3. 変えることがあります。'].join('\n');
  assert.equal(
    markdownToHtml(md),
    '<ol><li>次の業務を行います。<ol><li>打ち合わせ</li><li>原稿</li></ol></li><li>次の業務は含みません。<ul><li>応募者対応</li></ul></li><li>変えることがあります。</li></ol>',
  );
});

test('Markdown：表（1行目が見出し）', () => {
  const md = '| 項目 | 内容 |\n| --- | --- |\n| 販売事業者 | 株式会社OMINAS |\n| 支払方法 | クレジットカード |';
  assert.equal(
    markdownToHtml(md),
    '<table><thead><tr><th>項目</th><th>内容</th></tr></thead><tbody><tr><td>販売事業者</td><td>株式会社OMINAS</td></tr><tr><td>支払方法</td><td>クレジットカード</td></tr></tbody></table>',
  );
});

test('規約などのページを3つ書き出す（/terms /privacy /tokushoho）', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'legal-'));
  try {
    const out = pathToFileURL(`${dir}/`);
    const done = await buildLegalPages(out, new URL('../docs/legal/', import.meta.url));
    assert.deepEqual(done, ['terms', 'privacy', 'tokushoho']);
    const terms = await readFile(new URL('terms.html', out), 'utf8');
    assert.ok(terms.includes('<title>メディホー mini 利用規約</title>'));
    assert.ok(terms.includes('<h2>第1条（目的と適用）</h2>'));
    assert.ok(terms.includes('<h2>第22条（準拠法と管轄）</h2>'));
    assert.ok(terms.includes('途中で本契約を解約することはできません'));
    assert.ok(terms.includes('<a href="/privacy">プライバシーポリシー</a>'), 'ほかのページへのリンク');
    const privacy = await readFile(new URL('privacy.html', out), 'utf8');
    assert.ok(privacy.includes('<a href="https://www.ppc.go.jp/enforcement/infoprovision/laws/offshore_report_america/">'));
    assert.ok(privacy.includes('<th>委託先（サービス）</th>'));
    const tokushoho = await readFile(new URL('tokushoho.html', out), 'utf8');
    assert.ok(tokushoho.includes('<td>販売事業者</td><td>株式会社OMINAS</td>'));
    assert.ok(tokushoho.includes('10,780円（税込'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('案のあいだは検索に載せず、案であることを表示する。確定した版では出さない', () => {
  const page = LEGAL_PAGES[0];
  assert.equal(isDraftTerms(TERMS_VERSION), TERMS_VERSION.endsWith('-draft'));
  const draft = legalPageHtml(page, '本文', { version: '2026-12-19-draft' });
  assert.ok(draft.includes('<meta name="robots" content="noindex">'));
  assert.ok(draft.includes('公開前の案です'));
  const final = legalPageHtml(page, '本文', { version: '2027-01-05' });
  assert.equal(final.includes('noindex'), false);
  assert.equal(final.includes('公開前の案です'), false);
});
