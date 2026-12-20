// 会員ページの動き。lib/liff-mypage.js が読み込む。
// 契約の状態、求人と最新の原稿（見るだけ）、改善案の依頼の状況、規約のリンク、（代表者は）カードの変更。
(() => {
  'use strict';
  const C = window.MYPAGE_CONFIG;
  const $ = (id) => document.getElementById(id);
  let idToken = null;

  function h(tag, attrs, ...children) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v === null || v === undefined || v === false) continue;
      if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else if (k === 'class') el.className = v;
      else el.setAttribute(k, v === true ? '' : v);
    }
    for (const c of children.flat(Infinity)) {
      if (c === null || c === undefined || c === false) continue;
      el.append(c instanceof Node ? c : document.createTextNode(String(c)));
    }
    return el;
  }

  const date = (v) => (v ? new Date(v).toLocaleDateString('ja-JP', { timeZone: 'Asia/Tokyo' }) : '');

  async function api(action, payload = {}) {
    const res = await fetch('/api/app/member', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ idToken, action, ...payload }),
    });
    const r = await res.json().catch(() => ({ ok: false }));
    if (!r.ok) throw new Error(r.message || 'うまくいきませんでした');
    return r;
  }

  function render(d) {
    const app = $('app');
    const o = d.organization;
    app.replaceChildren(
      h('div', { class: 'card' },
        h('h2', {}, o.name),
        h('dl', {},
          h('dt', {}, 'ご契約の状態'), h('dd', {}, o.statusLabel),
          h('dt', {}, 'あなた'), h('dd', {}, `${d.me.name ? `${d.me.name}さん・` : ''}${d.me.roleLabel}`),
          h('dt', {}, 'ご契約日'), h('dd', {}, date(o.startedAt)),
          h('dt', {}, '最低契約期間の満了日（12か月）'), h('dd', {}, date(o.minTermEnd)),
        ),
      ),
      h('div', { class: 'card' },
        h('h2', {}, '求人と原稿'),
        d.jobs.length
          ? d.jobs.map((j) => h('div', { class: 'item' },
              h('div', { class: 'row' },
                h('strong', { class: 'grow' }, j.label, h('span', { class: 'badge' }, j.statusLabel)),
                j.manuscriptId ? h('button', { class: 'btn small', type: 'button', onclick: () => openManuscript(j) }, '原稿を見る') : null,
              ),
              h('div', { class: 'muted' }, j.manuscriptId ? `原稿：${date(j.manuscriptAt)} 更新` : '原稿は準備中です'),
            ))
          : h('p', { class: 'muted' }, '初期設計の打ち合わせのあと、ここに求人と原稿が出ます。'),
        h('div', { id: 'manuscript' }),
      ),
      h('div', { class: 'card' },
        h('h2', {}, '改善案の依頼'),
        d.revisions.length
          ? d.revisions.map((r) => h('div', { class: 'item' },
              h('div', { class: 'row' }, h('span', { class: 'grow' }, r.label), h('span', { class: 'badge' }, r.statusLabel)),
              h('div', { class: 'muted' }, `依頼：${date(r.createdAt)}${r.appliedAt ? `　反映：${date(r.appliedAt)}` : ''}`),
            ))
          : h('p', { class: 'muted' }, 'まだありません。トークの［ジョブメドレー管理］から頼めます。'),
      ),
      h('div', { class: 'card' },
        h('h2', {}, 'ご契約について'),
        d.me.role === 'owner' ? h('button', { class: 'btn primary', type: 'button', onclick: openCard }, 'カードの変更・請求書の確認') : null,
        h('p', {}, h('a', { href: '/terms' }, '利用規約'), '　', h('a', { href: '/privacy' }, 'プライバシーポリシー'), '　', h('a', { href: '/tokushoho' }, '特定商取引法に基づく表記')),
        h('button', { class: 'btn', type: 'button', onclick: () => (liff.isInClient() ? liff.closeWindow() : history.back()) }, 'LINEに戻る'),
      ),
    );
    app.hidden = false;
  }

  async function openManuscript(job) {
    const box = $('manuscript');
    box.replaceChildren(h('p', { class: 'muted' }, '読み込み中です…'));
    try {
      const { manuscript: m } = await api('manuscript', { id: job.manuscriptId });
      box.replaceChildren(
        h('div', { class: 'item' },
          h('div', { class: 'row' }, h('strong', { class: 'grow' }, `原稿：${job.label}`), h('button', { class: 'btn small', type: 'button', onclick: () => box.replaceChildren() }, '閉じる')),
          C.fields.map((f) => {
            const text = (m.fields || {})[f.key] || '';
            if (!text) return null;
            return h('div', { class: 'field' },
              h('div', { class: 'muted' }, f.label),
              f.key === 'appeal'
                ? h('iframe', { sandbox: '', title: '訴求文', srcdoc: `<meta charset="utf-8"><body style="margin:12px;font-family:sans-serif">${text}</body>` })
                : h('div', { class: 'text' }, text),
            );
          }),
        ),
      );
      box.scrollIntoView({ behavior: 'smooth' });
    } catch (err) {
      box.replaceChildren(h('p', { class: 'muted' }, err.message));
    }
  }

  async function openCard(e) {
    e.target.disabled = true;
    try {
      const { url } = await api('card');
      location.href = url;
    } catch (err) {
      $('status').textContent = err.message;
      e.target.disabled = false;
    }
  }

  async function main() {
    await liff.init({ liffId: C.liffId });
    if (!liff.isLoggedIn()) { liff.login({ redirectUri: location.href }); return; }
    idToken = liff.getIDToken();
    const d = await api('home');
    $('status').textContent = '';
    render(d);
  }
  main().catch((err) => { $('status').textContent = `読み込めませんでした：${err.message || err}（ページを開き直してください）`; });
})();
