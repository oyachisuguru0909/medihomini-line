// 利用規約・プライバシーポリシー・特定商取引法に基づく表記のページ。
// 文章の元は docs/legal/*.md。ビルドのときに public/（terms.html など）へ書き出し、/terms などで開ける。
// 弁護士の確認で文章が変わったら、docs/legal/*.md を直して TERMS_VERSION を上げる
// （申し込み画面は、同意した版を契約のデータに残す）。
import { markdownToHtml, escapeHtml } from './markdown.js';

export const TERMS_VERSION = '2026-12-21-2-draft';
export const isDraftTerms = (version = TERMS_VERSION) => version.endsWith('-draft');

export const LEGAL_PAGES = [
  { slug: 'terms', file: 'terms.md', title: 'メディホー mini 利用規約', label: '利用規約' },
  { slug: 'privacy', file: 'privacy.md', title: 'メディホー mini プライバシーポリシー', label: 'プライバシーポリシー' },
  { slug: 'tokushoho', file: 'tokushoho.md', title: '特定商取引法に基づく表記', label: '特定商取引法に基づく表記' },
];

const STYLE = `body{margin:0;font-family:-apple-system,BlinkMacSystemFont,"Hiragino Sans","Noto Sans JP",sans-serif;background:#f5f6f7;color:#1f2328;line-height:1.8}
main{max-width:720px;margin:0 auto;padding:32px 20px 48px}h1{font-size:22px;margin:0 0 20px}
h2{font-size:17px;margin:28px 0 8px}h3{font-size:15px;margin:20px 0 6px}
.card{background:#fff;border-radius:14px;padding:20px 22px;box-shadow:0 1px 2px rgba(0,0,0,.06)}
ol,ul{padding-left:1.6em;margin:6px 0}li{margin:2px 0}
table{width:100%;border-collapse:collapse;font-size:15px}th,td{text-align:left;vertical-align:top;padding:8px 6px;border-bottom:1px solid #eaeef2}
th{white-space:nowrap;color:#57606a;font-weight:600}td:first-child{white-space:nowrap;color:#57606a;width:30%}
.draft{background:#fff8c5;border-radius:10px;padding:10px 14px;margin:0 0 16px;font-size:14px}
footer{margin-top:24px;font-size:13px;color:#57606a}footer a{color:#0969da}`;

/** 1ページ分のHTML */
export function legalPageHtml(page, markdown, { version = TERMS_VERSION } = {}) {
  const draft = isDraftTerms(version);
  const nav = LEGAL_PAGES.map((p) => (p.slug === page.slug ? escapeHtml(p.label) : `<a href="/${p.slug}">${escapeHtml(p.label)}</a>`)).join('　｜　');
  return `<!doctype html>
<html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
${draft ? '<meta name="robots" content="noindex">\n' : ''}<title>${escapeHtml(page.title)}</title>
<style>${STYLE}</style></head>
<body><main>
<h1>${escapeHtml(page.title)}</h1>
${draft ? '<p class="draft">公開前の案です（弁護士の確認前）。内容は変わることがあります。</p>\n' : ''}<div class="card">
${markdownToHtml(markdown)}
</div>
<footer><p>${nav}</p><p>株式会社OMINAS</p></footer>
</main></body></html>
`;
}

/**
 * docs/legal/*.md から public/*.html を書き出す（ビルド時）。
 * @param {URL} outDir 書き出し先（末尾に / が付いたURL）
 * @param {URL} srcDir 元の文章のフォルダ（末尾に / が付いたURL）
 * @returns {Promise<string[]>} 書き出したページ（slug）
 */
export async function buildLegalPages(outDir, srcDir) {
  const { readFile, writeFile, mkdir } = await import('node:fs/promises');
  await mkdir(outDir, { recursive: true });
  const done = [];
  for (const page of LEGAL_PAGES) {
    const markdown = await readFile(new URL(page.file, srcDir), 'utf8');
    await writeFile(new URL(`${page.slug}.html`, outDir), legalPageHtml(page, markdown));
    done.push(page.slug);
  }
  return done;
}
