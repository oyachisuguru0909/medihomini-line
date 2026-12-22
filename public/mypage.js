// 会員ページの動き。lib/liff-mypage.js が読み込む。
// 契約の状態、求人と最新の原稿（見るだけ）と先週の数字、月報、改善案の依頼の状況、規約のリンク、（代表者は）カードの変更。
// LINEの月報のボタン（?report=番号）から開いたときは、その月報を先に出す。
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
  const num = (v) => (Number.isInteger(v) ? String(v) : '－');
  const addDays = (d, n) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
  const md = (d) => `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}`;
  const range = (w) => `${md(w)}〜${md(addDays(w, 6))}`;
  function diff(cur, prev) {
    if (!Number.isInteger(cur) || !Number.isInteger(prev) || prev === 0) return null;
    const p = Math.round(((cur - prev) / prev) * 100);
    return h('span', { class: p > 0 ? 'up' : p < 0 ? 'down' : '' }, p > 0 ? `+${p}%` : `${p}%`);
  }
  function latestText(l) {
    if (!l) return null;
    const parts = [
      Number.isInteger(l.views) ? `閲覧 ${l.views}` : null,
      Number.isInteger(l.applications) ? `応募 ${l.applications}` : null,
      Number.isInteger(l.scoutsSent) ? `スカウト 送信${l.scoutsSent}${Number.isInteger(l.scoutReplies) ? `・返信${l.scoutReplies}` : ''}` : null,
    ].filter(Boolean);
    return parts.length ? `${l.range}：${parts.join('・')}` : null;
  }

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
          h('dt', {}, 'お支払い'), h('dd', {}, o.plan === 'annual' && o.paidThrough
            ? `1年分まとめて払い（${date(o.paidThrough)}までお支払い済み）。その翌日から毎月10,780円（税込）を自動でお支払い`
            : '毎月払い（毎月10,780円・税込）。13か月目からは1か月ごとの自動更新'),
          o.cancelAt ? [h('dt', {}, '解約'), h('dd', {}, `受け付けました。${date(new Date(new Date(o.cancelAt).getTime() - 1000))}まで、ご利用いただけます`)] : null,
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
              latestText(j.latest) ? h('div', { class: 'muted' }, `数字 ${latestText(j.latest)}`) : null,
            ))
          : h('p', { class: 'muted' }, '初期設計の打ち合わせのあと、ここに求人と原稿が出ます。'),
        h('div', { id: 'manuscript' }),
      ),
      strategyCard(d),
      h('div', { class: 'card' },
        h('h2', {}, '月報'),
        d.reports.length
          ? d.reports.map((r) => h('div', { class: 'item' },
              h('div', { class: 'row' }, h('span', { class: 'grow' }, `${r.label}の月報`), h('button', { class: 'btn small', type: 'button', onclick: () => openReport(r.id) }, '見る'))))
          : h('p', { class: 'muted' }, '毎月はじめに、先月の月報をLINEでお送りします。'),
      ),
      h('div', { class: 'card' },
        h('h2', {}, '見直しの依頼と改善案'),
        d.revisionLimit ? h('p', {}, h('b', {}, `今月の見直し：あと${Math.max(0, d.revisionLimit.limit - d.revisionLimit.used)}回`), `（毎月${d.revisionLimit.limit}回まで）`) : null,
        h('p', { class: 'muted' }, '直したいことは、1回の依頼にまとめるのがおすすめです。1つの求人の原稿・スカウトで推すこと・スカウトを送る相手を、まとめて1回として受け付けます。毎週・毎月の改善案を選んで反映したときも、1回と数えます。'),
        (d.requests || []).length
          ? h('div', {},
              h('h3', {}, 'ご依頼'),
              d.requests.map((r) => h('div', { class: 'item' },
                h('div', { class: 'row' }, h('span', { class: 'grow' }, r.label), h('span', { class: 'badge' }, r.statusLabel)),
                h('div', { class: 'muted' }, `${date(r.createdAt)}　${r.text}`),
              )),
              h('h3', {}, '改善案'),
            )
          : null,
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

  // スカウトの作戦：いま使っているもの（選んだもの）と、毎月の案。［この作戦で送る］は見直しの回数に数えない
  function strategyLines(st) {
    return [
      h('div', {}, h('b', {}, '推すポイント')),
      h('ol', {}, (st.points || []).map((p) => h('li', {}, p))),
      (st.angles || []).length ? [h('div', {}, h('b', {}, '切り口')), h('ul', {}, st.angles.map((a) => h('li', {}, `${a.layer}：${a.text}`)))] : null,
      st.aim ? h('div', { class: 'muted' }, `ねらい：${st.aim}`) : null,
    ];
  }
  function strategyCard(d) {
    const jobs = d.jobs.filter((j) => j.strategy && (j.strategy.current || j.strategy.pending));
    return h('div', { class: 'card', id: 'strategy' },
      h('h2', {}, 'スカウトの作戦'),
      h('p', { id: 'strategy-msg', class: 'ok' }),
      jobs.length
        ? jobs.map((j) => h('div', { class: 'item' },
            h('strong', {}, j.label),
            j.strategy.pending
              ? h('div', {},
                  h('div', { class: 'row' }, h('span', { class: 'grow' }, '今月の作戦の案'), h('span', { class: 'badge' }, '返事待ち')),
                  strategyLines(j.strategy.pending),
                  h('button', { class: 'btn primary', type: 'button', onclick: (e) => adopt(j.strategy.pending.id, e.currentTarget) }, 'この作戦で送る'),
                  h('p', { class: 'muted' }, '押すまでは、いまの作戦のまま送ります。直したいときは、トークの［ジョブメドレー管理］から、原稿の直しとまとめて頼めます（見直しの1回に数えます）。'),
                )
              : null,
            j.strategy.current
              ? h('div', {}, h('div', { class: 'muted' }, `いま使っている作戦（${date(j.strategy.current.adoptedAt)}に選択）`), strategyLines(j.strategy.current))
              : null,
          ))
        : h('p', { class: 'muted' }, '毎月はじめに、求人ごとのスカウトの作戦をLINEでお送りします。'),
    );
  }
  async function adopt(id, btn) {
    btn.disabled = true;
    let message;
    try {
      message = (await api('strategy', { id })).message;
    } catch (err) {
      message = err.message || String(err);
    }
    try {
      render(await api('home'));
    } catch {
      btn.disabled = false;
    }
    const box = $('strategy-msg');
    if (box) {
      box.textContent = message || '';
      $('strategy').scrollIntoView({ behavior: 'smooth' });
    }
  }

  async function openReport(id) {
    const box = $('report');
    box.replaceChildren(h('div', { class: 'card' }, h('p', { class: 'muted' }, '月報を読み込んでいます…')));
    box.scrollIntoView({ behavior: 'smooth' });
    try {
      const { report: r } = await api('report', { id });
      const t = r.totals || {};
      const p = r.prevTotals || null;
      const row = (label, key) => h('tr', {}, h('td', {}, label), h('td', {}, num(t[key])), h('td', {}, p ? num(p[key]) : '－'), h('td', {}, p ? diff(t[key], p[key]) || '－' : '－'));
      const ins = r.insights;
      const points = (title, list) => [h('h3', {}, title), list.map((x, i) => h('div', { class: 'point' }, h('b', {}, `${i + 1}. ${x.title}`), h('p', {}, x.body)))];
      box.replaceChildren(h('div', { class: 'card' },
        h('div', { class: 'row' }, h('h2', { class: 'grow' }, `${r.label}の月報`), h('button', { class: 'btn small', type: 'button', onclick: () => box.replaceChildren() }, '閉じる')),
        h('p', { class: 'muted' }, `${r.range}（${r.weeks.length}週）${p ? `／前期 ${r.prevRange}` : '／前期の数字はありません'}`),
        h('div', { class: 'scroll' }, h('table', {},
          h('tr', {}, h('th', {}, 'ジョブメドレー'), h('th', {}, '今期'), h('th', {}, '前期'), h('th', {}, '増減')),
          row('応募', 'applications'), row('閲覧', 'views'), row('スカウト送信', 'scouts_sent'), row('スカウト返信', 'scout_replies'))),
        ins ? [h('h3', {}, '総括'), h('p', {}, ins.summary), points('課題', ins.issues), points('目標', ins.goals)] : h('p', { class: 'muted' }, '総括・課題・目標は準備中です。'),
        h('h3', {}, '求人別の実績'),
        r.jobs.map((j) => h('div', { class: 'item' },
          h('strong', {}, j.label),
          h('div', { class: 'scroll' }, h('table', {},
            h('tr', {}, h('th', {}, '週'), h('th', {}, '閲覧'), h('th', {}, '応募'), h('th', {}, 'スカウト送信'), h('th', {}, '返信')),
            j.weeks.map((w) => h('tr', {}, h('td', {}, range(w.week)), h('td', {}, num(w.views)), h('td', {}, num(w.applications)), h('td', {}, num(w.scouts_sent)), h('td', {}, num(w.scout_replies)))),
            h('tr', {}, h('td', {}, h('b', {}, '合計')), h('td', {}, num(j.totals.views)), h('td', {}, num(j.totals.applications)), h('td', {}, num(j.totals.scouts_sent)), h('td', {}, num(j.totals.scout_replies))),
            j.prevTotals ? h('tr', {}, h('td', {}, '前期'), h('td', {}, num(j.prevTotals.views)), h('td', {}, num(j.prevTotals.applications)), h('td', {}, num(j.prevTotals.scouts_sent)), h('td', {}, num(j.prevTotals.scout_replies))) : null,
          )),
        )),
        r.events.length ? [h('h3', {}, 'この期間にしたこと'), r.events.map((e) => h('div', { class: 'muted' }, `${md(e.date)} ${e.text}`))] : null,
      ));
    } catch (err) {
      box.replaceChildren(h('div', { class: 'card' }, h('p', { class: 'muted' }, err.message)));
    }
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

  // パソコンのブラウザでは、LINEログインの期限（IDトークン）が切れたまま残ることがある。切れていたらログインし直す
  function needsLogin() {
    const exp = liff.isLoggedIn() ? (liff.getDecodedIDToken() || {}).exp : null;
    if (exp && exp * 1000 > Date.now() + 60000) return false;
    if (liff.isInClient()) return false;
    if (liff.isLoggedIn()) liff.logout();
    liff.login({ redirectUri: location.href });
    return true;
  }

  async function main() {
    await liff.init({ liffId: C.liffId });
    if (needsLogin()) return;
    idToken = liff.getIDToken();
    const d = await api('home');
    $('status').textContent = '';
    render(d);
    const reportId = Number(new URLSearchParams(location.search).get('report'));
    if (Number.isInteger(reportId) && reportId > 0) await openReport(reportId);
  }
  main().catch((err) => { $('status').textContent = `読み込めませんでした：${err.message || err}（ページを開き直してください）`; });
})();
