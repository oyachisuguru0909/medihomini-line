// Vercelの関数のつくりを確かめる（Hobbyは1回のデプロイで関数12個まで。超えるとデプロイが失敗する）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { GET, routeLiffPage as liffPage, LIFF_PAGES } from '../api/liff/[page].js';
import { routeAppAction as appAction, APP_ACTIONS } from '../api/app/[action].js';

const files = (dir) => readdirSync(dir).flatMap((f) => (statSync(join(dir, f)).isDirectory() ? files(join(dir, f)) : [join(dir, f)]));

test('api/ の関数は12個まで（Vercel Hobbyの上限）', () => {
  const fns = files(new URL('../api', import.meta.url).pathname).filter((f) => f.endsWith('.js'));
  assert.ok(fns.length <= 12, `関数が${fns.length}個あります`);
});

test('LIFFのページとページの窓口は、URLの最後の部分で振り分ける（知らない名前は404）', async () => {
  assert.deepEqual(Object.keys(LIFF_PAGES), ['register', 'signup', 'admin', 'mypage']);
  assert.deepEqual(Object.keys(APP_ACTIONS), ['register', 'signup', 'admin', 'member']);
  // 設定がない環境なので、ページは「準備中」（503）を返す＝振り分け先までは届いている
  for (const page of Object.keys(LIFF_PAGES)) {
    const res = await liffPage(new Request(`https://x/api/liff/${page}`), {});
    assert.notEqual(res.status, 404, page);
  }
  assert.equal((await liffPage(new Request('https://x/api/liff/unknown'), {})).status, 404);
  const res = await appAction(new Request('https://x/api/app/member', { method: 'POST', body: '{}' }), {});
  assert.equal(res.status, 401, '会員ページの窓口に届き、ログインがないので断る');
  assert.equal((await appAction(new Request('https://x/api/app/unknown', { method: 'POST', body: '{}' }), {})).status, 404);
});

test('Vercelが2つ目の引数にcontextを渡しても、環境変数は process.env から読む', async () => {
  process.env.LIFF_MYPAGE_ID = '2013274470-Mypage01';
  try {
    const res = await GET(new Request('https://x/api/liff/mypage'), { waitUntil: () => {} });
    assert.equal(res.status, 200);
    assert.ok((await res.text()).includes('"liffId":"2013274470-Mypage01"'));
  } finally {
    delete process.env.LIFF_MYPAGE_ID;
  }
});
