// 運営のやること（カルテのページのいちばん上に出す）。実行システム（VPS）ができるまで、運営が手で行うことを1か所にまとめる。
// - 反映待ちの改善案：貼る文をコピーして管理画面に貼り、［反映しました］（LINEのボタンと同じ。依頼した人と選んだ人に知らせる）
// - 新着表示のお願い：どの求人のどの欄の文末を変えるか。［新着にしました］（LINEのボタンと同じ）
// - 担当へ回した相談（7日以内）：会員の相談と自動の返事（返事は、LINE公式アカウントの管理画面のチャットで）
// - 先週の数字がまだ入っていない求人
import { jobLabel, fieldLabel, SCOUT_KEY } from './revisions.js';
import { lastCompleteWeek, addDays } from './weeks.js';

export async function adminTasks(db, now = new Date()) {
  const applies = await db.query(
    `SELECT r.id, r.field_key, r.origin, r.chosen_text, r.chosen_at, o.id AS organization_id, o.name AS organization_name,
            j.job_type, j.employment_type, f.name AS facility_name, u.display_name AS chooser_name
       FROM revision_requests r
       JOIN organizations o ON o.id = r.organization_id
       JOIN job_postings j ON j.id = r.job_posting_id
       JOIN facilities f ON f.id = j.facility_id
       LEFT JOIN line_users u ON u.line_user_id = r.chosen_by
      WHERE r.status = 'queued'
      ORDER BY r.chosen_at, r.id`,
  );
  const runs = await db.query(
    `SELECT m.id, m.organization_id, m.refresh_job_ids, m.refresh_answered_at, o.name AS organization_name, o.refresh_field
       FROM monthly_runs m JOIN organizations o ON o.id = m.organization_id
      WHERE m.refresh_answer = 'ok' AND m.refresh_done_at IS NULL
      ORDER BY m.refresh_answered_at, m.id`,
  );
  const refreshes = [];
  for (const run of runs) {
    const ids = (run.refresh_job_ids ?? []).map(Number);
    const jobs = await db.query(
      `SELECT j.id, j.job_type, j.employment_type, j.refresh_remove, f.name AS facility_name
         FROM job_postings j JOIN facilities f ON f.id = j.facility_id WHERE j.id = ANY($1::int[]) ORDER BY f.id, j.id`,
      [ids],
    );
    refreshes.push({
      id: run.id,
      org: `#${run.organization_id} ${run.organization_name}`,
      field: fieldLabel(run.refresh_field || 'duties'),
      answeredAt: run.refresh_answered_at,
      jobs: jobs.map((j) => ({ label: jobLabel(j), change: j.refresh_remove ? '全角スペースを消す' : '全角スペースを足す' })),
    });
  }
  const escalations = await db.query(
    `SELECT c.id, c.created_at, c.content AS reply, o.id AS organization_id, o.name AS organization_name, u.display_name,
            (SELECT p.content FROM consult_messages p
              WHERE p.line_user_id = c.line_user_id AND p.role = 'user' AND p.id < c.id ORDER BY p.id DESC LIMIT 1) AS question
       FROM consult_messages c
       JOIN organizations o ON o.id = c.organization_id
       LEFT JOIN line_users u ON u.line_user_id = c.line_user_id
      WHERE c.escalated AND c.created_at > now() - interval '7 days'
      ORDER BY c.id DESC LIMIT 20`,
  );
  const week = lastCompleteWeek(now);
  const missing = await db.query(
    `SELECT j.id, j.job_type, j.employment_type, f.name AS facility_name, o.id AS organization_id, o.name AS organization_name
       FROM job_postings j
       JOIN facilities f ON f.id = j.facility_id
       JOIN organizations o ON o.id = f.organization_id
      WHERE j.status = 'active' AND o.status IN ('active', 'paused')
        AND EXISTS (SELECT 1 FROM manuscripts ms WHERE ms.job_posting_id = j.id AND ms.created_at < $2::date)
        AND NOT EXISTS (SELECT 1 FROM job_metrics m WHERE m.job_posting_id = j.id AND m.media = 'jobmedley' AND m.week_start = $1::date)
      ORDER BY o.id, f.id, j.id`,
    [week, addDays(week, 7)],
  );
  return {
    applies: applies.map((r) => ({
      id: r.id,
      org: `#${r.organization_id} ${r.organization_name}`,
      organizationId: r.organization_id,
      job: jobLabel(r),
      field: fieldLabel(r.field_key),
      scout: r.field_key === SCOUT_KEY,
      html: r.field_key === 'appeal',
      text: r.chosen_text ?? '',
      chosenAt: r.chosen_at,
      chooser: r.chooser_name,
      fromReport: r.origin === 'weekly' || r.origin === 'monthly',
    })),
    refreshes,
    escalations: escalations.map((c) => ({
      id: c.id,
      org: `#${c.organization_id} ${c.organization_name}`,
      member: c.display_name,
      question: c.question ?? '',
      reply: c.reply,
      at: c.created_at,
    })),
    metricsWeek: week,
    metricsMissing: missing.map((j) => ({ id: j.id, organizationId: j.organization_id, org: `#${j.organization_id} ${j.organization_name}`, job: jobLabel(j) })),
  };
}
