// カルテのページ（管理者用）の動き。lib/liff-admin-page.js が読み込む。
// いちばん上に「運営のやること」（反映待ちの改善案・新着表示のお願い・担当へ回した相談・先週の数字の入力待ち）。
// 事業所・スタッフの声・求人を入れ、［原稿をつくる］で頭脳に原稿をつくらせ、できた12項目を確認・コピーする。
(() => {
  'use strict';
  const C = window.KARTE_CONFIG;
  const $ = (id) => document.getElementById(id);
  const state = { orgs: [], options: { serviceTypes: [], employmentTypes: [], onboarding: [], refreshFields: [], metrics: [], lastWeek: null }, orgId: null, brainReady: false, tasks: null, scouts: { counts: [], limit: 300 } };
  let idToken = null;

  const AGE_BANDS = ['20代前半', '20代後半', '30代前半', '30代後半', '40代前半', '40代後半', '50代前半', '50代後半', '60代以上'];
  const STATUS = [['draft', '準備中'], ['active', '掲載中'], ['stopped', '停止中']];
  const WEEKLY_STATUS = { sending: '送っています', sent: '送りました', failed: '送れませんでした' };
  const MONTHLY_STATUS = { preparing: '準備中（頭脳の仕事待ち）', sending: '送っています', sent: '送りました', failed: '送れませんでした' };

  // 週（日曜日の 'YYYY-MM-DD'）の計算
  const addDays = (d, n) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
  const md = (d) => `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}`;
  const range = (w) => `${md(w)}〜${md(addDays(w, 6))}`;

  /** 要素をつくる。h('div', {class: 'card'}, '文字', 子要素, [子要素の配列]) */
  function h(tag, attrs, ...children) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v === null || v === undefined || v === false) continue;
      if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else if (k === 'class') el.className = v;
      else if (k === 'value') el.value = v;
      else if (k === 'checked') el.checked = Boolean(v);
      else el.setAttribute(k, v === true ? '' : v);
    }
    for (const c of children.flat(Infinity)) {
      if (c === null || c === undefined || c === false) continue;
      el.append(c instanceof Node ? c : document.createTextNode(String(c)));
    }
    return el;
  }

  let toastTimer = null;
  function toast(message, bad = false) {
    const t = $('toast');
    t.textContent = message;
    t.className = bad ? 'bad' : '';
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { t.hidden = true; }, 4000);
  }

  /** 押しまちがいを防ぐ2回押しのボタン（ブラウザの確認ダイアログは使わない） */
  function twoStep(label, confirmLabel, action, cls) {
    let armed = false;
    let timer = null;
    const btn = h('button', { type: 'button', class: cls }, label);
    btn.addEventListener('click', async () => {
      if (!armed) {
        armed = true;
        btn.textContent = confirmLabel;
        timer = setTimeout(() => { armed = false; btn.textContent = label; }, 5000);
        return;
      }
      clearTimeout(timer);
      armed = false;
      btn.textContent = label;
      btn.disabled = true;
      try { await action(); } finally { btn.disabled = false; }
    });
    return btn;
  }

  async function api(action, payload = {}) {
    const res = await fetch('/api/app/admin', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ idToken, action, ...payload }),
    });
    const r = await res.json().catch(() => ({ ok: false }));
    if (!r.ok) throw new Error(r.message || 'うまくいきませんでした');
    return r;
  }

  // ───── 入力欄 ─────
  const facilityFields = () => [
    { k: 'name', label: '事業所名（必須）' },
    { k: 'serviceType', label: 'サービス種別', type: 'select', options: state.options.serviceTypes },
    { k: 'prefecture', label: '都道府県' },
    { k: 'city', label: '市区町村' },
    { k: 'preOpening', label: '新規オープン前（スタッフの声は入れず、オープニングスタッフとして見せます）', type: 'checkbox' },
    { k: 'openingMonth', label: 'オープン予定の月', type: 'month' },
    { k: 'features', label: '事業所の特徴・強み', type: 'textarea' },
    { k: 'notes', label: 'メモ', type: 'textarea' },
  ];
  const jobFields = () => [
    { k: 'jobType', label: '職種（必須）' },
    { k: 'employmentType', label: '雇用形態', type: 'select', options: state.options.employmentTypes },
    { k: 'salary', label: '給与', type: 'textarea' },
    { k: 'workHours', label: '勤務時間・休憩', type: 'textarea' },
    { k: 'holidays', label: '休日', type: 'textarea' },
    { k: 'duties', label: '業務内容', type: 'textarea' },
    { k: 'requirements', label: '応募資格', type: 'textarea' },
    { k: 'welcomed', label: '歓迎要件', type: 'textarea' },
    { k: 'benefits', label: '福利厚生', type: 'textarea' },
    { k: 'training', label: '教育体制・研修', type: 'textarea' },
    { k: 'targetPersona', label: 'ターゲット人材', type: 'textarea' },
    { k: 'scoutPlan', label: 'スカウトの作戦と送る相手の条件（打ち合わせで決めたもの。会員の依頼で変えると、ここに入ります）', type: 'textarea' },
    { k: 'notes', label: 'メモ', type: 'textarea' },
    { k: 'status', label: '状態', type: 'select', options: STATUS },
    { k: 'lastEditedAt', label: '媒体で原稿を最後に直した日（新着表示の判断に使う。新着のための1文字の変更は入れない）', type: 'date' },
  ];

  function input(f, value) {
    const name = f.k;
    if (f.type === 'checkbox') return h('label', { class: 'check' }, h('input', { type: 'checkbox', name, checked: value }), f.label);
    let control;
    if (f.type === 'select') {
      const opts = (f.options || []).map((o) => (Array.isArray(o) ? o : [o, o]));
      control = h('select', { name }, h('option', { value: '' }, '選ぶ'), opts.map(([v, l]) => h('option', { value: v }, l)));
      control.value = value ?? '';
    } else if (f.type === 'textarea') {
      control = h('textarea', { name }, value ?? '');
    } else {
      control = h('input', { type: f.type || 'text', name, value: value ?? '' });
    }
    return [h('label', {}, f.label), control];
  }

  function form(fields, values, submitLabel, onSubmit) {
    const el = h('form', {}, fields.map((f) => input(f, values[f.k])), h('div', { class: 'row', style: 'margin-top:12px' }, h('button', { class: 'primary', type: 'submit' }, submitLabel)));
    el.addEventListener('submit', async (e) => {
      e.preventDefault();
      const data = {};
      for (const f of fields) {
        const c = el.elements[f.k];
        data[f.k] = f.type === 'checkbox' ? c.checked : c.value;
      }
      const btn = el.querySelector('button[type=submit]');
      btn.disabled = true;
      try {
        await onSubmit(data);
      } catch (err) {
        toast(err.message, true);
      } finally {
        btn.disabled = false;
      }
    });
    return el;
  }

  // ───── 画面 ─────
  async function load() {
    const r = await api('karte');
    state.orgs = r.orgs;
    state.options = r.options;
    state.brainReady = r.brainReady;
    state.tasks = r.tasks || null;
    state.scouts = r.scouts || state.scouts;
    state.released = Boolean(r.released);
    if (!state.orgs.some((o) => o.id === state.orgId)) state.orgId = state.orgs[0]?.id ?? null;
    render();
  }

  // ───── 運営のやること（実行システムができるまで、手で行うこと） ─────
  const when = (v) => (v ? new Date(v).toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '');

  async function finishTask(action, id) {
    try {
      const r = await api(action, { id });
      state.tasks = r.tasks;
      toast(action === 'applied' ? '反映済みにして、会員にお知らせしました' : '新着にした日を残して、会員にお知らせしました');
      render();
    } catch (err) {
      toast(err.message, true);
      await load();
    }
  }

  function tasksCard() {
    const t = state.tasks;
    if (!t) return null;
    const n = t.applies.length + t.refreshes.length + t.escalations.length + t.metricsMissing.length;
    return h('div', { class: 'card' },
      h('h2', {}, n ? `運営のやること（${n}件）` : '運営のやること'),
      n ? null : h('p', { class: 'muted' }, 'いまはありません。'),
      t.applies.length
        ? [
            h('h3', {}, `反映待ちの改善案（${t.applies.length}件）`),
            h('p', { class: 'muted' }, 'ジョブメドレーの管理画面で、その求人の欄に貼って保存してから［反映しました］を押してください。会員にお知らせします。'),
            t.applies.map((a) => h('div', { class: 'item' },
              h('div', { class: 'row' }, h('strong', { class: 'grow' }, `${a.org}／${a.job}`), h('span', { class: 'badge' }, a.field)),
              h('div', { class: 'muted' }, `${when(a.chosenAt)} ${a.chooser ? `${a.chooser}さんが選択` : ''}${a.fromReport ? '（レポートの改善案）' : ''}`),
              a.scout ? h('p', { class: 'muted' }, 'スカウトの作戦と送る相手を、この内容に変えます（［反映しました］を押すと、カルテのスカウトの欄に入ります）。') : null,
              h('div', { class: 'row' }, h('span', { class: 'grow' }), copyButton(a.text)),
              h('textarea', { readonly: true }, a.text),
              a.html ? h('iframe', { sandbox: '', title: '訴求文の見た目', srcdoc: `<meta charset="utf-8"><body style="margin:12px;font-family:sans-serif">${a.text}</body>` }) : null,
              twoStep('反映しました', 'もう一度押すと、会員に知らせます', () => finishTask('applied', a.id)),
            )),
          ]
        : null,
      t.refreshes.length
        ? [
            h('h3', {}, `新着表示のお願い（${t.refreshes.length}件）`),
            h('p', { class: 'muted' }, 'ジョブメドレーの管理画面で、次の欄の文末を1文字だけ変えて保存してください（条件の欄には触れません）。保存して新着になったら［新着にしました］を押してください。'),
            t.refreshes.map((r) => h('div', { class: 'item' },
              h('div', { class: 'row' }, h('strong', { class: 'grow' }, r.org), h('span', { class: 'badge' }, `「${r.field}」の文末`)),
              h('div', { class: 'muted' }, `${when(r.answeredAt)} 会員が［新着にする］`),
              h('ul', {}, r.jobs.map((j) => h('li', {}, `${j.label}：${j.change}`))),
              twoStep('新着にしました', 'もう一度押すと、会員に知らせます', () => finishTask('refreshed', r.id)),
            )),
          ]
        : null,
      t.escalations.length
        ? [
            h('h3', {}, `担当へ回した相談（7日以内・${t.escalations.length}件）`),
            h('p', { class: 'muted' }, '返事は、LINE公式アカウントの管理画面のチャットから送ってください（自動では答えていません）。'),
            t.escalations.map((c) => h('div', { class: 'item' },
              h('div', { class: 'row' }, h('strong', { class: 'grow' }, `${c.org}${c.member ? `／${c.member}さん` : ''}`), h('span', { class: 'muted' }, when(c.at))),
              c.question ? h('div', {}, `相談：${c.question}`) : null,
              h('div', { class: 'muted' }, `自動の返事：${c.reply}`),
            )),
            h('p', {}, h('a', { href: 'https://chat.line.biz/', target: '_blank', rel: 'noopener' }, 'LINE公式アカウントのチャットを開く')),
          ]
        : null,
      t.metricsMissing.length
        ? [
            h('h3', {}, `先週（${range(t.metricsWeek)}）の数字がまだの求人（${t.metricsMissing.length}件）`),
            h('ul', {}, t.metricsMissing.map((j) => h('li', {}, h('a', { href: '#', onclick: (e) => { e.preventDefault(); state.orgId = j.organizationId; render(); } }, `${j.org}／${j.job}`)))),
            h('p', { class: 'muted' }, '契約を選ぶと、求人ごとの「毎週の数字」から入れられます。そろうと週次レポートが送られます。'),
          ]
        : null,
    );
  }

  // ───── リリースの準備（RELEASED=true になるまで出す。読むだけ） ─────
  function releaseCard() {
    const out = h('div', {});
    const btn = h('button', { type: 'button' }, 'リリースの準備を確かめる');
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      try {
        const { items } = await api('release');
        const left = items.filter((i) => !i.ok).length;
        out.replaceChildren(
          h('p', {}, h('strong', {}, left ? `残り${left}つ` : 'すべてそろっています')),
          h('ul', {}, items.map((i) => h('li', {}, `${i.ok ? '✅' : '⬜'} ${i.label}`, i.hint ? h('div', { class: 'muted' }, i.hint) : null))),
        );
      } catch (err) {
        toast(err.message, true);
      } finally {
        btn.disabled = false;
      }
    });
    return h('div', { class: 'card' }, h('details', {}, h('summary', {}, 'リリースの準備'),
      h('p', { class: 'muted' }, 'Stripeの本番のキーとWebhook・規約の確定版・テスト用の契約・RELEASED などを確かめます（何も変えません）。'),
      h('div', { class: 'row' }, btn), out));
  }

  function render() {
    const app = $('app');
    app.replaceChildren();
    if (!state.released) app.append(releaseCard());
    $('status').textContent = state.brainReady ? '' : '頭脳のキー（ANTHROPIC_API_KEY）がまだ設定されていないため、原稿はつくれません。カルテの入力はできます。';
    if (!state.orgs.length) {
      app.append(h('p', {}, 'まだ契約がありません。申し込みが入ると、ここに出ます。'));
      app.hidden = false;
      return;
    }
    const tasks = tasksCard();
    if (tasks) app.append(tasks);
    const select = h('select', { onchange: (e) => { state.orgId = Number(e.target.value); render(); } }, state.orgs.map((o) => h('option', { value: o.id }, `#${o.id} ${o.name}`)));
    select.value = state.orgId;
    const org = state.orgs.find((o) => o.id === state.orgId);
    app.append(
      h('label', {}, '契約'),
      select,
      orgCard(org),
      ...org.facilities.map((f) => facilityCard(f, org)),
      h('div', { class: 'card' }, h('details', {}, h('summary', {}, '＋ 事業所を足す'), form(facilityFields(), {}, '事業所を足す', async (data) => {
        await api('saveFacility', { facility: { ...data, organizationId: org.id } });
        toast('事業所を足しました');
        await load();
      }))),
    );
    app.hidden = false;
  }

  // ───── 契約の設定と配信 ─────
  function orgCard(org) {
    const ob = org.onboarding || {};
    const items = state.options.onboarding;
    const checks = items.map((item) => h('label', { class: 'check' },
      h('input', { type: 'checkbox', name: item.key, checked: Boolean(ob[item.key]) }), item.label,
      ob[item.key] ? h('span', { class: 'muted' }, `（${ob[item.key]}）`) : null));
    const fieldSel = h('select', { name: 'refreshField' }, state.options.refreshFields.map((f) => h('option', { value: f.key }, f.label)));
    fieldSel.value = org.refresh_field || 'duties';
    const btn = h('button', { class: 'primary', type: 'submit' }, '保存');
    const settings = h('form', {}, checks, h('label', {}, '新着表示で、文末の1文字（全角スペース）を変える欄（初回のテストで決めて固定）'), fieldSel, h('div', { class: 'row', style: 'margin-top:12px' }, btn));
    settings.addEventListener('submit', async (e) => {
      e.preventDefault();
      btn.disabled = true;
      try {
        const onboarding = Object.fromEntries(items.map((i) => [i.key, settings.elements[i.key].checked]));
        await api('saveOrgSettings', { settings: { organizationId: org.id, onboarding, refreshField: fieldSel.value } });
        toast('保存しました');
        await load();
      } catch (err) {
        toast(err.message, true);
      } finally {
        btn.disabled = false;
      }
    });
    const done = items.filter((i) => ob[i.key]).length;
    const weekly = (org.weekly || []).map((w) => h('div', { class: 'muted' }, `週次 ${range(w.week_start)}：${WEEKLY_STATUS[w.status] || w.status}${w.error ? `（${w.error}）` : ''}`));
    const monthly = (org.monthly || []).map((m) => {
      const refresh = m.refresh_answer === 'ok' ? (m.refresh_done_at ? '・新着表示：済み' : '・新着表示：受付済み（反映待ち）') : m.refresh_answer === 'skip' ? '・新着表示：今月はしない' : '';
      const insight = m.has_insights ? '' : m.insights_error ? `・総括なし（${m.insights_error}）` : '';
      return h('div', { class: 'muted' }, `月次 ${m.month}：${MONTHLY_STATUS[m.status] || m.status}${insight}${refresh}${m.error ? `（${m.error}）` : ''}`);
    });
    return h('div', { class: 'card' },
      h('h2', {}, '契約の設定と配信', h('span', { class: 'badge' }, `打ち合わせ ${done}/${items.length}`)),
      h('details', {}, h('summary', {}, '初期設計の打ち合わせのチェックリスト・新着表示の欄'), settings),
      h('h3', {}, '配信'),
      weekly.length || monthly.length ? [weekly, monthly] : h('p', { class: 'muted' }, 'まだ配信はありません。'),
      h('div', { class: 'row', style: 'margin-top:8px' },
        twoStep('週次レポートを送る（先週分）', '会員に送る（もう一度押す）', () => deliver('sendWeekly', org)),
        twoStep('月次の配信をつくる（先月分）', 'つくって送る（もう一度押す）', () => deliver('startMonthly', org)),
      ),
      h('p', { class: 'muted' }, 'ふだんは自動です（週次は月曜から、月次は月はじめ）。テストや送り直しのときだけ使ってください。'),
    );
  }

  async function deliver(action, org) {
    try {
      const r = await api(action, { organizationId: org.id });
      if (action === 'sendWeekly') toast(r.sent ? '週次レポートを送りました' : '先週の数字がないため、送れませんでした');
      else toast(!r.started ? 'つくれませんでした（掲載中の求人がありません）' : r.sent ? '月次の配信を送りました' : '月次の配信をつくり始めました。頭脳の仕事が終わりしだい送ります');
      await load();
    } catch (err) {
      toast(err.message, true);
    }
  }

  // ───── 毎週の数字（実行システムができるまでは、ここで入れる） ─────
  function metricsSection(j, org) {
    const cols = state.options.metrics;
    const media = org.airwork_option ? [['jobmedley', 'ジョブメドレー'], ['airwork', 'Airワーク']] : [['jobmedley', 'ジョブメドレー']];
    const rows = j.metrics || [];
    const find = (m, w) => rows.find((r) => r.media === m && r.week_start === w);
    const weeks = state.options.lastWeek ? Array.from({ length: 8 }, (_, i) => addDays(state.options.lastWeek, -7 * i)) : [];
    const table = h('div', { class: 'scroll' }, h('table', { class: 'metrics' },
      h('tr', {}, h('th', {}, '週'), media.length > 1 ? h('th', {}, '媒体') : null, cols.map((c) => h('th', {}, c.label))),
      rows.slice(0, 10).map((r) => h('tr', {},
        h('td', {}, range(r.week_start)),
        media.length > 1 ? h('td', {}, r.media === 'airwork' ? 'Air' : 'JM') : null,
        cols.map((c) => h('td', {}, r[c.key] ?? '－'))))));
    const weekSel = h('select', {}, weeks.map((w) => h('option', { value: w }, range(w))));
    const mediaSel = h('select', {}, media.map(([v, l]) => h('option', { value: v }, l)));
    const inputs = Object.fromEntries(cols.map((c) => [c.key, h('input', { type: 'number', min: '0', step: '1', inputmode: 'numeric' })]));
    const fill = () => { const r = find(mediaSel.value, weekSel.value); for (const c of cols) inputs[c.key].value = r?.[c.key] ?? ''; };
    weekSel.addEventListener('change', fill);
    mediaSel.addEventListener('change', fill);
    fill();
    const btn = h('button', { class: 'primary', type: 'submit' }, '数字を保存');
    const el = h('form', {},
      h('label', {}, '週（日〜土）'), weekSel,
      media.length > 1 ? [h('label', {}, '媒体'), mediaSel] : null,
      h('div', { class: 'grid' }, cols.map((c) => h('div', {}, h('label', {}, c.label), inputs[c.key]))),
      h('p', { class: 'muted' }, '管理画面で取れない数字は空のままにしてください（レポートに書きません）。'),
      h('div', { class: 'row' }, btn));
    el.addEventListener('submit', async (e) => {
      e.preventDefault();
      btn.disabled = true;
      try {
        const values = Object.fromEntries(cols.map((c) => [c.key, inputs[c.key].value]));
        const r = await api('saveMetrics', { metrics: { jobPostingId: j.id, media: mediaSel.value, weekStart: weekSel.value, values } });
        toast(r.weeklySent ? '保存しました。先週の数字がそろったので、週次レポートを送りました' : '保存しました');
        await load();
      } catch (err) {
        toast(err.message, true);
      } finally {
        btn.disabled = false;
      }
    });
    return h('details', {}, h('summary', {}, rows.length ? `数字（週ごと）・最新 ${range(rows[0].week_start)}` : '数字（週ごと）・まだありません'), rows.length ? table : null, el);
  }

  function facilityCard(f, org) {
    const values = { name: f.name, serviceType: f.service_type, prefecture: f.prefecture, city: f.city, preOpening: f.pre_opening, openingMonth: f.opening_month, features: f.features, notes: f.notes };
    return h('div', { class: 'card' },
      h('h2', {}, f.name, f.service_type ? h('span', { class: 'badge' }, f.service_type) : null, f.pre_opening ? h('span', { class: 'badge' }, `${f.opening_month || ''} OPEN前`) : null),
      h('details', {}, h('summary', {}, '事業所の情報を直す'), form(facilityFields(), values, '保存', async (data) => {
        await api('saveFacility', { facility: { ...data, id: f.id } });
        toast('保存しました');
        await load();
      })),
      voicesSection(f),
      jobsSection(f, org),
    );
  }

  function voicesSection(f) {
    const list = f.voices.map((v) => h('div', { class: 'item' },
      h('div', { class: 'row' }, h('strong', { class: 'grow' }, `${v.initials}さん（${[v.age_band, v.job_type, v.years ? `勤続${v.years}` : null].filter(Boolean).join('／')}）`),
        twoStep('消す', `${v.initials}さんの声を消す（もう一度押す）`, async () => {
          try { await api('deleteVoice', { id: v.id }); toast('消しました'); await load(); } catch (err) { toast(err.message, true); }
        })),
      (v.qa || []).map((x) => h('div', { class: 'muted' }, `── ${x.q}　${x.a}`)),
    ));
    const fields = [
      { k: 'initials', label: 'イニシャル（例：M.T）' },
      { k: 'ageBand', label: '年代', type: 'select', options: AGE_BANDS },
      { k: 'jobType', label: '職種' },
      { k: 'years', label: '勤続（例：3年）' },
      { k: 'q1', label: '質問1' }, { k: 'a1', label: '答え1', type: 'textarea' },
      { k: 'q2', label: '質問2' }, { k: 'a2', label: '答え2', type: 'textarea' },
      { k: 'q3', label: '質問3' }, { k: 'a3', label: '答え3', type: 'textarea' },
    ];
    return h('div', {},
      h('h3', {}, 'スタッフの声', h('span', { class: 'muted' }, '　打ち合わせで聞いた実際の声だけ（ないと原稿に入りません）')),
      f.pre_opening ? h('p', { class: 'muted' }, 'オープン前の事業所なので、声は原稿に入れません。') : null,
      list.length ? list : h('p', { class: 'muted' }, 'まだありません。'),
      h('details', {}, h('summary', {}, '＋ 声を足す'), form(fields, { q1: '入社の決め手は？', q2: '働いてみてどうですか？', q3: 'どんな方に来てほしいですか？' }, '声を足す', async (d) => {
        await api('addVoice', { voice: { facilityId: f.id, initials: d.initials, ageBand: d.ageBand, jobType: d.jobType, years: d.years, qa: [{ q: d.q1, a: d.a1 }, { q: d.q2, a: d.a2 }, { q: d.q3, a: d.a3 }] } });
        toast('声を足しました');
        await load();
      })),
    );
  }

  function jobsSection(f, org) {
    const items = f.jobs.map((j) => {
      const values = { jobType: j.job_type, employmentType: j.employment_type, salary: j.salary, workHours: j.work_hours, holidays: j.holidays, duties: j.duties, requirements: j.requirements, welcomed: j.welcomed, benefits: j.benefits, training: j.training, targetPersona: j.target_persona, notes: j.notes, status: j.status, lastEditedAt: j.last_edited_at, scoutPlan: j.scout_plan };
      const statusLabel = (STATUS.find(([v]) => v === j.status) || [, j.status])[1];
      return h('div', { class: 'item' },
        h('div', { class: 'row' },
          h('strong', { class: 'grow' }, `${j.job_type}${j.employment_type ? `（${j.employment_type}）` : ''}`, h('span', { class: 'badge' }, statusLabel)),
          state.brainReady ? twoStep('原稿をつくる', 'つくり始める（数分・もう一度押す）', () => generate(j, f), 'primary') : h('button', { type: 'button', class: 'primary', disabled: true }, '原稿をつくる'),
          j.latest_manuscript_id ? h('button', { type: 'button', onclick: () => openManuscript(j.latest_manuscript_id, `${f.name}・${j.job_type}`) }, '最新の原稿') : null,
        ),
        h('details', {}, h('summary', {}, '求人の情報を直す'), form(jobFields(), values, '保存', async (data) => {
          await api('saveJob', { job: { ...data, id: j.id } });
          toast('保存しました');
          await load();
        })),
        metricsSection(j, org),
        scoutSection(j, org),
      );
    });
    return h('div', {},
      h('h3', {}, '求人'),
      items.length ? items : h('p', { class: 'muted' }, 'まだありません。'),
      h('details', {}, h('summary', {}, '＋ 求人を足す'), form(jobFields().filter((x) => x.k !== 'lastEditedAt'), { status: 'draft' }, '求人を足す', async (data) => {
        await api('saveJob', { job: { ...data, facilityId: f.id } });
        toast('求人を足しました');
        await load();
      })),
    );
  }

  // ───── スカウト文づくり（相手のプロフィールを貼る → 件名と本文。プロフィールと文はサーバーに残さない） ─────
  function scoutSection(j, org) {
    const used = (state.scouts.counts.find((c) => c.organization_id === org.id) || {}).n || 0;
    const note = h('p', { class: 'muted' }, `この契約の今月のスカウト文づくり：${used}回／${state.scouts.limit}回まで`);
    const profile = h('textarea', { rows: 6, placeholder: 'ジョブメドレーのスカウト画面から、相手のプロフィール（資格・経験・希望の条件・自己PRなど）を貼ってください。名前や連絡先は貼らなくて大丈夫です。' });
    const out = h('div', {});
    const btn = h('button', { type: 'button', class: 'primary' }, 'スカウト文をつくる');
    btn.addEventListener('click', async () => {
      if (!state.brainReady) { toast('頭脳のキーがまだ設定されていません', true); return; }
      btn.disabled = true;
      const started = Date.now();
      const tick = setInterval(() => { btn.textContent = `つくっています…${Math.round((Date.now() - started) / 1000)}秒`; }, 1000);
      try {
        const { scout } = await api('scout', { jobPostingId: j.id, profile: profile.value });
        out.replaceChildren(
          h('div', { class: 'item' },
            h('div', { class: 'row' }, h('strong', { class: 'grow' }, `切り口：${scout.angle}`), h('span', { class: 'muted' }, `約${Math.round(scout.yen * 10) / 10}円・今月あと${scout.left}回`)),
            scout.warnings.length ? h('div', { class: 'card bad' }, '送る前に直してください：', h('ul', {}, scout.warnings.map((w) => h('li', {}, w)))) : null,
            h('div', { class: 'row' }, h('strong', { class: 'grow' }, '件名'), copyButton(scout.title)),
            h('pre', {}, scout.title),
            h('div', { class: 'row' }, h('strong', { class: 'grow' }, '本文'), copyButton(scout.body)),
            h('pre', {}, scout.body),
          ),
        );
        note.textContent = `この契約の今月のスカウト文づくり：${state.scouts.limit - scout.left}回／${state.scouts.limit}回まで`;
      } catch (err) {
        toast(err.message, true);
      } finally {
        clearInterval(tick);
        btn.textContent = 'スカウト文をつくる';
        btn.disabled = false;
      }
    });
    const lines = (st) => [
      `推すポイント：\n${(st.points || []).map((p, i) => `${i + 1}. ${p}`).join('\n')}`,
      (st.angles || []).length ? `切り口：\n${st.angles.map((a) => `・${a.layer}：${a.text}`).join('\n')}` : '',
      st.aim ? `ねらい：${st.aim}` : '',
    ].filter(Boolean).join('\n');
    const cur = j.strategy && j.strategy.current;
    const pend = j.strategy && j.strategy.pending;
    const stView = cur || pend
      ? h('div', { class: 'item' },
        cur ? [h('strong', {}, `いま使っている作戦（会員が${cur.adopted_at ? new Date(cur.adopted_at).toLocaleDateString('ja-JP') : ''}に選択）`), h('pre', {}, lines(cur.strategy || {}))] : null,
        pend ? [h('strong', {}, '今月の作戦の案（会員の返事待ち。選ばれるまでは使いません）'), h('pre', {}, lines(pend.strategy || {}))] : null)
      : h('p', { class: 'muted' }, '今月の作戦：まだありません（毎月はじめの配信で、スカウトの欄がある求人ごとにつくり、会員が選んだら使います）');
    return h('details', {}, h('summary', {}, 'スカウト文をつくる（1通ずつ）'),
      h('p', { class: 'muted' }, 'カルテのスカウトの欄（作戦と送る相手）・会員が選んだ作戦・最新の原稿をもとに、相手に合わせて①キャッチコピー ②サブキャッチ ③✓条件 ④CTAで書きます。30秒〜1分ほどかかります。'),
      stView, note, profile, h('div', { class: 'row' }, btn), out);
  }

  // ───── 原稿 ─────
  async function generate(job, facility) {
    const title = `${facility.name}・${job.job_type}`;
    let jobId;
    try {
      jobId = (await api('generate', { jobPostingId: job.id })).jobId;
    } catch (err) {
      toast(err.message, true);
      return;
    }
    const started = Date.now();
    const box = h('div', { class: 'card' }, h('h2', {}, `原稿をつくっています：${title}`), h('p', { class: 'muted', id: 'elapsed' }, '0秒'));
    $('result').replaceChildren(box);
    box.scrollIntoView({ behavior: 'smooth' });
    const timer = setInterval(async () => {
      const el = $('elapsed');
      if (el) el.textContent = `${Math.round((Date.now() - started) / 1000)}秒（混み具合により数分〜1時間ほど。できたらLINEでも知らせます。このページは閉じても大丈夫です）`;
      try {
        const { job: j } = await api('job', { id: jobId });
        if (j.status === 'done' && j.manuscript) {
          clearInterval(timer);
          showManuscript(j.manuscript, title);
          await load();
        } else if (j.status === 'failed' || j.stale) {
          clearInterval(timer);
          $('result').replaceChildren(h('div', { class: 'card bad' }, j.stale ? '時間切れになりました。もう一度［原稿をつくる］を押してください。' : `つくれませんでした：${j.error || ''}`));
        }
      } catch (err) {
        clearInterval(timer);
        toast(err.message, true);
      }
    }, 15000);
  }

  async function openManuscript(id, title) {
    try {
      const { manuscript } = await api('manuscript', { id });
      showManuscript(manuscript, title);
    } catch (err) {
      toast(err.message, true);
    }
  }

  function copyButton(text) {
    return h('button', { type: 'button', onclick: async (e) => {
      try { await navigator.clipboard.writeText(text); e.target.textContent = 'コピーしました'; } catch { toast('コピーできませんでした。枠の中を選んでコピーしてください', true); }
    } }, 'コピー');
  }

  /** 使った量（Opus 5.5のバッチ料金＝入力2ドル・出力10ドル／100万トークン、1ドル155円で概算） */
  function usageText(u) {
    if (!u || !u.output_tokens) return '';
    const input = (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0) * 0.1;
    const yen = Math.round(((input * 2 + u.output_tokens * 10) / 1e6) * 155);
    return `　使った量：出力${u.output_tokens.toLocaleString()}トークン（約${yen}円）`;
  }

  function showManuscript(m, title) {
    const label = (key) => (C.fields.find((f) => f.key === key) || {}).label || key;
    const issues = m.issues || [];
    const confirmKeys = m.needs_confirmation || [];
    const box = h('div', { class: 'card' },
      h('div', { class: 'row' }, h('h2', { class: 'grow' }, `原稿：${title}`), h('button', { type: 'button', onclick: () => $('result').replaceChildren() }, '閉じる')),
      h('p', { class: 'muted' }, `つくった日時：${new Date(m.created_at).toLocaleString('ja-JP')}　モデル：${m.model || ''}${usageText(m.usage)}`),
      issues.length ? h('div', { class: 'bad' }, '直すところ：', h('ul', {}, issues.map((i) => h('li', {}, i.message)))) : null,
      confirmKeys.length ? h('div', { class: 'warn' }, `会員に確かめる項目（「（要確認）」が入っています）：${confirmKeys.map(label).join('、')}`) : null,
      C.fields.map((f) => {
        const text = (m.fields || {})[f.key] || '';
        return h('div', { class: 'field' },
          h('div', { class: 'row' }, h('strong', { class: 'grow' }, f.label), copyButton(text)),
          h('textarea', { readonly: true }, text),
          f.key === 'appeal' && text ? h('iframe', { sandbox: '', title: '訴求文の見た目', srcdoc: `<meta charset="utf-8"><body style="margin:12px;font-family:sans-serif">${text}</body>` }) : null,
        );
      }),
    );
    $('result').replaceChildren(box);
    box.scrollIntoView({ behavior: 'smooth' });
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
    $('status').textContent = '';
    await load();
  }
  main().catch((err) => { $('status').textContent = `読み込めませんでした：${err.message || err}（ページを開き直してください）`; });
})();
