// 美術專案管理 MCP 伺服器（唯讀版）的核心邏輯。
// 跟執行環境無關：index.ts（Supabase Edge Function / Deno）和本機測試（Node）都用這個檔案。
//
// 驗證：Authorization: Bearer <API 金鑰>。金鑰在網站「設定 → API 金鑰」建立，資料庫只存 SHA-256 雜湊。
// 權限：每個請求都在唯讀交易裡，以金鑰主人的身分（role=authenticated + email）查詢，
//       資料庫的 RLS 權限規則跟他在網站上完全一樣；金鑰主人不再是管理員或 PM 時，金鑰自動失效。

import { makeWriters, WRITE_TOOLS, WRITE_INSTRUCTIONS, UserError } from './write.js';

const SERVER = { name: 'art-pm', title: '美術專案管理', version: '2.0.0' };
const PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const INSTRUCTIONS = `這是公司「美術專案管理」網站（https://game-art543.github.io/art-pm/）的資料。
名詞：
- 專案 → 工項（task，編號 T00001）。工項有負責人（owner）、協力（helper）、分類、天數、前置工項（preds，前置完成後才能開始）。
- 狀態：未開始、進行中、待驗收、完成、暫停、取消。
- 排程方式：「排隊」佔用負責人的時間，同一人的工作依序一個接一個做；「平行」不佔時間（例如監修外包）。
- 外包天數：外包先做這麼多天，交件後負責人再花「天數」的工時（通常是監修）。
- 時間單位是工作天（可有小數），週末和行事曆假日不算、補班算；請假和每人每月保留天數會扣掉可用時間。
- 預計開始／完成（start / end）是系統依相依與每人工作量即時推算的，不是人工填的；出版日（release）是期限；基準（baseline）是建立時的預計完成日，用來看延遲。
- 工作順序由系統決定：趕期限 → 下游有其他人在等 → 期限先後；同一人同專案同群組照建立順序，做完一步時同一組的下一步能接著開始就接著做（趕期限的仍優先）。
回答時請用繁體中文，日期用 YYYY-MM-DD 或 M/D。`;
const READONLY_NOTE = '\n這把金鑰是唯讀的，不能修改資料；要修改請使用者到網站操作，或建立「可修改」的金鑰。';

const RO = { readOnlyHint: true, openWorldHint: false };
const str = (d) => ({ type: 'string', description: d });
const TOOLS = [
  { name: 'whoami', description: '目前金鑰代表的使用者（Email、姓名、角色）和今天日期。', inputSchema: { type: 'object', properties: {} } },
  { name: 'list_projects', description: '列出專案，含各狀態工項數、預計完工日、有警示的工項數。', inputSchema: { type: 'object', properties: { status: str('只列這個狀態的專案（例如 進行中、封存）；不填＝全部') } } },
  {
    name: 'list_tasks', description: '查詢工項（含系統推算的預計開始／完成與警示）。預設不含已完成、已取消的工項。',
    inputSchema: {
      type: 'object', properties: {
        project: str('專案編號或名稱（名稱可只打一部分）'), owner: str('負責人或協力的姓名'), status: str('狀態，可用逗號列多個，例如「未開始,進行中」'),
        category: str('分類（含自訂分類）'), group: str('群組'), query: str('工項名稱、說明、標籤或編號的關鍵字'),
        from: str('只列預計期間跟這段時間有重疊的工項：開始日 YYYY-MM-DD'), to: str('結束日 YYYY-MM-DD'),
        warnings_only: { type: 'boolean', description: '只列有警示（超過出版日、比基準晚、逾期未回報等）的工項' },
        include_done: { type: 'boolean', description: '包含已完成、已取消的工項' },
        limit: { type: 'integer', description: '最多幾筆，預設 200，上限 1000' }
      }
    }
  },
  { name: 'get_task', description: '單一工項的完整資料：欄位、預計時間、排序依據、前置與後續工項、最近的修改紀錄。', inputSchema: { type: 'object', properties: { id: str('工項編號，例如 T00012') }, required: ['id'] } },
  {
    name: 'person_schedule', description: '某人的工作清單（負責與協力），依預計開始排序，含系統建議的工作順序與原因、近期請假、未來幾個月的負載。',
    inputSchema: { type: 'object', properties: { person: str('姓名'), include_done: { type: 'boolean', description: '包含已完成的工項' } }, required: ['person'] }
  },
  {
    name: 'workload', description: '每人每月的可用工作天、已排工作天與剩餘（已扣請假、假日與每月保留天數）。',
    inputSchema: { type: 'object', properties: { from: str('起始月份 YYYY-MM，預設本月'), months: { type: 'integer', description: '幾個月，預設 3，上限 12' }, person: str('只看這個人') } }
  },
  {
    name: 'find_available', description: '找有空的人。給 task_id 時，模擬把這個工項改給每個人，列出各自何時完成、會讓他手上幾項工作延後；不給 task_id 時，依每人的空檔估算一件 N 天的新工作最早何時能做完。',
    inputSchema: {
      type: 'object', properties: {
        task_id: str('要換負責人的工項編號'), days: { type: 'number', description: '新工作的天數（沒有 task_id 時使用，預設 1）' },
        category: str('分類：會標出每個人做這類工作的等級（主要／次要／可支援），並優先列出'), from: str('最早可開始日 YYYY-MM-DD，預設今天'),
        limit: { type: 'integer', description: '列出幾個人，預設 10' }
      }
    }
  },
  { name: 'list_warnings', description: '列出所有有警示的工項：逾期未回報、可能已開始未回報、超過出版日、比基準晚、循環相依、找不到前置等。', inputSchema: { type: 'object', properties: { project: str('專案編號或名稱'), owner: str('負責人姓名') } } },
  { name: 'list_people', description: '人員清單：角色、在職、每月保留天數、可以做的工項分類與等級。', inputSchema: { type: 'object', properties: { include_inactive: { type: 'boolean', description: '包含離職人員' } } } },
  { name: 'list_vendors', description: '外包廠商清單。', inputSchema: { type: 'object', properties: {} } },
  { name: 'list_categories', description: '工項分類，以及每個分類由誰做（等級主要／次要／可支援、預設天數）。', inputSchema: { type: 'object', properties: {} } },
  { name: 'list_templates', description: '工項範本（套用時一次建立一組工項）的步驟、天數、前置、分類。', inputSchema: { type: 'object', properties: { name: str('只看這個範本') } } },
  { name: 'list_calendar', description: '行事曆：國定假日、公司假日與補班日。', inputSchema: { type: 'object', properties: { from: str('YYYY-MM-DD，預設今年 1/1'), to: str('YYYY-MM-DD，預設今年 12/31') } } },
  { name: 'list_leaves', description: '人員請假紀錄。', inputSchema: { type: 'object', properties: { person: str('姓名'), from: str('YYYY-MM-DD，預設今天'), to: str('YYYY-MM-DD') } } },
  { name: 'get_settings', description: '網站的一般設定（趕期限天數、自動指派提早天數、提醒信模式等）。', inputSchema: { type: 'object', properties: {} } },
  {
    name: 'recent_changes', description: '修改紀錄：誰在什麼時候改了什麼。',
    inputSchema: { type: 'object', properties: { ref: str('對象，例如工項編號 T00012 或專案編號'), kind: str('種類：工項、專案、休假、人員、分類…'), email: str('修改人的 Email'), since: str('從這天起 YYYY-MM-DD'), limit: { type: 'integer', description: '預設 50，上限 300' } } }
  }
].map((t) => ({ ...t, annotations: { ...RO, title: t.description.split(/[：。]/)[0] } }));

const tw = (d) => new Date(new Date(d).getTime() + 8 * 3600000).toISOString();
const todayTW = () => tw(Date.now()).slice(0, 10);
const num = (v, d) => (v === null || v === undefined || v === '' ? d : Number(v));
const LEVEL = { 1: '主要', 2: '次要', 3: '可支援' };
const dstr = (v) => (v ? String(v instanceof Date ? v.toISOString() : v).slice(0, 10) : undefined);
const isDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || ''));
const splitList = (s) => String(s || '').split(/\s*[,，、;；]\s*/).map((x) => x.trim()).filter(Boolean);


export function makeHandler({ sql, Engine, now }) {
  const today = now || todayTW;

  async function sha256(text) {
    const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
    return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, '0')).join('');
  }

  // 金鑰 → 使用者；以 postgres 身分查（金鑰表沒有開放給一般使用者讀雜湊）
  async function authenticate(req) {
    const m = /^Bearer\s+(\S+)\s*$/i.exec(req.headers.get('authorization') || '');
    if (!m || !/^artpm_[A-Za-z0-9_-]{20,}$/.test(m[1])) return null;
    const h = await sha256(m[1]);
    const rows = await sql`select id, email, label, scope, last_used_at from public.api_tokens where token_hash = ${h} and revoked_at is null`;
    if (!rows.length) return null;
    const tok = rows[0];
    if (!tok.last_used_at || Date.now() - new Date(tok.last_used_at).getTime() > 5 * 60000) {
      sql`update public.api_tokens set last_used_at = now() where id = ${tok.id}`.catch(() => {});
    }
    return tok;
  }

  // 以金鑰主人的身分、在唯讀交易裡執行；RLS 跟網站一樣
  function asUser(tok, fn) {
    return sql.begin('read only', async (tx) => {
      await tx`select set_config('request.jwt.claims', ${JSON.stringify({ email: tok.email, role: 'authenticated', aud: 'authenticated' })}, true)`;
      await tx`set local role authenticated`;
      const [me] = await tx`select public.my_role() as role, public.my_name() as name`;
      if (!me || !['管理員', 'PM'].includes(me.role)) throw new UserError('這把金鑰的主人目前不是管理員或 PM，金鑰已失效。');
      return fn(tx, { ...me, email: tok.email, label: tok.label, scope: tok.scope });
    });
  }

  /* ---------------- 讀資料、跑排程 ---------------- */
  async function loadAll(tx) {
    const [tasks, projects, people, calendar, leaves, settings, categories, ptypes] = await Promise.all([
      tx`select * from public.tasks where archived is null order by id`,
      tx`select * from public.projects order by id`,
      tx`select name, email, role, alias, active, note, reserve from public.people order by name`,
      tx`select day::text as day, type, name from public.calendar order by day`,
      tx`select id, person, start_date::text as start_date, end_date::text as end_date, days, type, note from public.leaves order by start_date`,
      tx`select key, value from public.settings`,
      tx`select * from public.categories order by sort, name`,
      tx`select * from public.person_types order by category, level, person`
    ]);
    const S = Object.fromEntries(settings.map((s) => [s.key, s.value]));
    const list = tasks.map(fromDb);
    const hol = {}, mk = {};
    calendar.forEach((c) => { if (c.type === '補班') mk[c.day] = 1; else hol[c.day] = c.name || '假日'; });
    const ud = parseInt(S['趕期限天數'], 10);
    const input = (ts) => ({
      tasks: ts, holidays: hol, makeup: mk, today: today(), lenientPreds: true, urgentDays: ud >= 0 ? ud : 10,
      staff: people.filter((p) => p.active).map((p) => p.name),
      reserve: Object.fromEntries(people.filter((p) => Number(p.reserve) > 0).map((p) => [p.name, Number(p.reserve)])),
      leaves: leaves.map((l) => ({ person: l.person, start: l.start_date, end: l.end_date, days: l.days }))
    });
    const out = Engine.schedule(input(list));
    const pname = Object.fromEntries(projects.map((p) => [p.id, p.name]));
    const byId = Object.fromEntries(list.map((t) => [t.id, t]));
    return { list, byId, projects, pname, people, calendar, leaves, S, categories, ptypes, out, input, urgentDays: ud >= 0 ? ud : 10 };
  }

  function fromDb(r) {
    const d = (v) => (v ? String(v instanceof Date ? v.toISOString() : v).slice(0, 10) : '');
    return {
      id: r.id, project: r.project, group: r.grp || '', code: r.code || '', tag: r.tag || '', title: r.title, detail: r.detail || '',
      owner: r.owner || '', helper: r.helper || '', mode: r.mode, prio: num(r.prio, ''), days: num(r.days, 0), preds: r.preds || '', lag: num(r.lag, 0),
      earliest: d(r.earliest), release: d(r.release), status: r.status, doneQty: num(r.done_qty, 0), qty: num(r.qty, 1), pct: r.pct === null || r.pct === undefined ? '' : Number(r.pct),
      astart: d(r.astart), aend: d(r.aend), baseline: d(r.baseline), note: r.note || '', category: r.category || '', categoryCustom: r.category_custom || '',
      vendorDays: r.vendor_days === null || r.vendor_days === undefined ? '' : Number(r.vendor_days),
      updatedBy: r.updated_by || '', updatedAt: r.updated_at ? tw(r.updated_at).slice(0, 16).replace('T', ' ') : ''
    };
  }

  function whyText(D, t, r) {
    const w = r && r.why; if (!w) return '';
    const a = [];
    if (w.tier === -1) a.push('外包交件後，負責人的工時排在最前面');
    if (w.tier === 0) a.push(`趕期限：要在 ${w.due} 前完成，${D.urgentDays} 個工作天內就得開始`);
    else if (w.due) a.push('期限 ' + w.due);
    if (w.due && w.src && w.src !== 'own') a.push(`期限是依下游 ${w.src}${D.byId[w.src] ? '「' + D.byId[w.src].title + '」' : ''} 往前推算`);
    if (w.down > 0) a.push(`完成後 ${(w.who || []).join('、')} 的 ${w.down} 項工作才能開始`);
    if (!a.length) a.push('沒有期限、也沒有其他人在等，排在後面');
    return a.join('；');
  }

  function taskOut(D, t, full) {
    const r = D.out.result[t.id] || {};
    const o = {
      id: t.id, project: t.project, project_name: D.pname[t.project] || '', group: t.group || undefined, title: t.title,
      owner: t.owner || '（未指派）', helper: t.helper || undefined, category: t.category || t.categoryCustom || undefined, status: t.status,
      mode: t.mode, days: t.days, vendor_days: t.vendorDays === '' ? undefined : t.vendorDays,
      preds: t.preds || undefined, start: r.start || undefined, end: r.end || undefined,
      vendor_period: r.vstart ? `${r.vstart} ~ ${r.vend}` : undefined, owner_start: r.ownStart || undefined,
      release: t.release || undefined, baseline: t.baseline || undefined, slip_days: r.slip > 0 ? r.slip : undefined,
      actual_start: t.astart || undefined, actual_end: t.aend || undefined,
      progress: t.qty > 1 ? `${t.doneQty}/${t.qty}` : (t.pct !== '' ? t.pct + '%' : undefined),
      warnings: r.warn && r.warn.length ? r.warn : undefined, tag: t.tag || undefined
    };
    if (full) {
      Object.assign(o, {
        code: t.code || undefined, detail: t.detail || undefined, note: t.note || undefined, earliest: t.earliest || undefined,
        lag: t.lag || undefined, info: r.info || undefined, stale: r.stale ? r.stale.text : undefined,
        queue_reason: (t.status === '未開始' || t.status === '暫停') ? whyText(D, t, r) : undefined,
        updated: t.updatedAt ? `${t.updatedAt}（${t.updatedBy}）` : undefined
      });
    }
    return o;
  }

  function findProject(D, q) {
    if (!q) return null;
    const s = String(q).trim().toLowerCase();
    const hit = D.projects.filter((p) => p.id.toLowerCase() === s || String(p.name).toLowerCase() === s);
    const list = hit.length ? hit : D.projects.filter((p) => String(p.name).toLowerCase().includes(s) || String(p.code || '').toLowerCase() === s);
    if (!list.length) throw new UserError(`找不到專案「${q}」。可用 list_projects 查看所有專案。`);
    return new Set(list.map((p) => p.id));
  }
  const mineOf = (t, who) => t.owner === who || Engine.splitNames(t.helper).includes(who);
  function checkPerson(D, name) {
    if (!name) return name;
    const p = D.people.find((x) => x.name === name || splitList(x.alias).includes(name));
    if (!p) throw new UserError(`找不到人員「${name}」。可用 list_people 查看所有人員。`);
    return p.name;
  }

  /* ---------------- 工具 ---------------- */
  const H = {
    async whoami(tx, me) {
      return { email: me.email, name: me.name || '（人員表沒有這個 Email）', role: me.role, token: me.label || '（未命名）', today: today(), access: me.scope === 'write' ? '可修改（專案、工項、行事曆、休假）' : '唯讀' };
    },

    async list_projects(tx, me, a) {
      const D = await loadAll(tx);
      return D.projects.filter((p) => !a.status || p.status === a.status).map((p) => {
        const ts = D.list.filter((t) => t.project === p.id), cnt = {};
        let end = '', warn = 0;
        ts.forEach((t) => {
          cnt[t.status] = (cnt[t.status] || 0) + 1;
          const r = D.out.result[t.id];
          if (r && r.end && t.status !== '取消' && r.end > end) end = r.end;
          if (r && r.warn && r.warn.length) warn++;
        });
        return { id: p.id, name: p.name, code: p.code || undefined, status: p.status, pm: p.pm || undefined, start: dstr(p.start), target: dstr(p.target), tasks: ts.length, by_status: cnt, planned_end: end || undefined, tasks_with_warnings: warn, note: p.note || undefined };
      });
    },

    async list_tasks(tx, me, a) {
      const D = await loadAll(tx);
      const pj = findProject(D, a.project), who = a.owner ? checkPerson(D, a.owner) : '';
      const st = a.status ? splitList(a.status) : null, q = String(a.query || '').toLowerCase();
      const limit = Math.min(1000, Math.max(1, parseInt(a.limit, 10) || 200));
      let rows = D.list.filter((t) => {
        const r = D.out.result[t.id] || {};
        if (pj && !pj.has(t.project)) return false;
        if (who && !mineOf(t, who)) return false;
        if (st) { if (!st.includes(t.status)) return false; } else if (!a.include_done && (t.status === '完成' || t.status === '取消')) return false;
        if (a.category && t.category !== a.category && t.categoryCustom !== a.category) return false;
        if (a.group && t.group !== a.group) return false;
        if (q && ![t.id, t.title, t.detail, t.tag, t.note, t.code].some((x) => String(x || '').toLowerCase().includes(q))) return false;
        if (a.warnings_only && !(r.warn && r.warn.length)) return false;
        if (isDate(a.from) && (!r.end || r.end < a.from)) return false;
        if (isDate(a.to) && (!r.start || r.start > a.to)) return false;
        return true;
      });
      const total = rows.length;
      rows = rows.slice(0, limit).map((t) => taskOut(D, t));
      return { total, shown: rows.length, tasks: rows };
    },

    async get_task(tx, me, a) {
      const D = await loadAll(tx);
      const id = String(a.id || '').trim().toUpperCase();
      let t = D.byId[id];
      if (!t) {
        const arc = await tx`select * from public.tasks where id = ${id}`;
        if (!arc.length) throw new UserError(`找不到工項 ${id}（可能已刪除，或你沒有權限看）。`);
        return { archived: arc[0].archived, ...taskOut(D, fromDb(arc[0]), true), note_: '這個工項已封存，不列入排程。' };
      }
      const o = taskOut(D, t, true);
      o.pred_tasks = Engine.splitIds(t.preds).map((p) => { const x = D.byId[p]; const r = D.out.result[p] || {}; return x ? { id: p, title: x.title, owner: x.owner, status: x.status, end: r.end } : { id: p, missing: true }; });
      o.next_tasks = D.list.filter((x) => Engine.splitIds(x.preds).includes(id)).map((x) => ({ id: x.id, title: x.title, owner: x.owner, status: x.status, start: (D.out.result[x.id] || {}).start }));
      const log = await tx`select at, email, action, content from public.audit_log where ref = ${id} order by at desc limit 30`;
      o.history = log.map((l) => ({ at: tw(l.at).slice(0, 16).replace('T', ' '), by: l.email, action: l.action, change: String(l.content).replace(/^【[^】]*】；?/, '') }));
      return o;
    },

    async person_schedule(tx, me, a) {
      const D = await loadAll(tx);
      const who = checkPerson(D, a.person);
      const td = today();
      const mine = D.list.filter((t) => mineOf(t, who) && (a.include_done || (t.status !== '完成' && t.status !== '取消')));
      const R = D.out.result;
      mine.sort((x, y) => String(R[x.id].start || '9999').localeCompare(String(R[y.id].start || '9999')) || (R[x.id].rank ?? 1e9) - (R[y.id].rank ?? 1e9));
      const waiting = mine.filter((t) => t.owner === who && (t.status === '未開始' || t.status === '暫停') && t.mode !== '平行')
        .sort((x, y) => (R[x.id].rank ?? 1e9) - (R[y.id].rank ?? 1e9));
      const from = td.slice(0, 7) + '-01', end = new Date(Date.UTC(+td.slice(0, 4), +td.slice(5, 7) + 2, 0)).toISOString().slice(0, 10);
      const load = Engine.monthlyLoad(D.out, D.input(D.list), [who], from, end)[who];
      return {
        person: who,
        in_progress: mine.filter((t) => t.status === '進行中' || t.status === '待驗收').map((t) => ({ ...taskOut(D, t), role: t.owner === who ? '負責' : '協力' })),
        suggested_order: waiting.map((t, i) => ({ order: i + 1, ...taskOut(D, t), reason: whyText(D, t, R[t.id]) })),
        all_by_start: mine.map((t) => ({ id: t.id, title: t.title, project_name: D.pname[t.project], status: t.status, role: t.owner === who ? '負責' : '協力', mode: t.mode, start: R[t.id].start, end: R[t.id].end })),
        leaves: D.leaves.filter((l) => l.person === who && l.end_date >= td).map((l) => ({ from: l.start_date, to: l.end_date, days: Number(l.days), type: l.type, note: l.note || undefined })),
        reserve_days_per_month: Number((D.people.find((p) => p.name === who) || {}).reserve) || 0,
        monthly_load: Object.entries(load).map(([m, v]) => ({ month: m, available: +v.cap.toFixed(1), scheduled: +v.used.toFixed(1), free: +(v.cap - v.used).toFixed(1) }))
      };
    },

    async workload(tx, me, a) {
      const D = await loadAll(tx);
      const td = today(), m0 = /^\d{4}-\d{2}$/.test(a.from || '') ? a.from : td.slice(0, 7);
      const n = Math.min(12, Math.max(1, parseInt(a.months, 10) || 3));
      const from = m0 + '-01', to = new Date(Date.UTC(+m0.slice(0, 4), +m0.slice(5, 7) - 1 + n, 0)).toISOString().slice(0, 10);
      const names = a.person ? [checkPerson(D, a.person)] : D.people.filter((p) => p.active).map((p) => p.name);
      const load = Engine.monthlyLoad(D.out, D.input(D.list), names, from, to);
      return {
        note: '單位：工作天。available＝可用（已扣假日、請假、每月保留天數），scheduled＝已排（負責與協力的排隊工項），free＝剩餘，負數表示超量。',
        people: names.map((nm) => ({ person: nm, months: Object.entries(load[nm]).map(([m, v]) => ({ month: m, available: +v.cap.toFixed(1), scheduled: +v.used.toFixed(1), free: +(v.cap - v.used).toFixed(1), pct: v.cap > 0 ? Math.round(v.used / v.cap * 100) : null })) }))
      };
    },

    async find_available(tx, me, a) {
      const D = await loadAll(tx);
      const limit = Math.min(50, Math.max(1, parseInt(a.limit, 10) || 10));
      const staff = D.people.filter((p) => p.active);
      const cal = D.out.cal, td = Engine.dn(today());
      let cat = a.category || '';
      let task = null;
      if (a.task_id) {
        task = D.byId[String(a.task_id).trim().toUpperCase()];
        if (!task) throw new UserError(`找不到工項 ${a.task_id}。`);
        cat = cat || task.category;
      }
      const skill = {};
      D.ptypes.filter((x) => x.category === cat).forEach((x) => { skill[x.person] = x; });
      const lvl = (n) => (skill[n] ? skill[n].level : 9);
      // 每人每天已排的量
      const used = {};
      D.list.forEach((t) => {
        if (t.mode === '平行' || !t.owner || (task && t.id === task.id)) return;
        const r = D.out.result[t.id]; if (!r || !r.alloc) return;
        [t.owner].concat(Engine.splitNames(t.helper).filter((n) => n !== t.owner)).forEach((n) => {
          const m = used[n] || (used[n] = {});
          r.alloc.forEach(([d, u]) => { m[d] = (m[d] || 0) + u; });
        });
      });
      const free4w = (n) => { let s = 0; for (let x = td; x < td + 28; x++) s += Math.max(0, cal.cap(n, x) - ((used[n] || {})[x] || 0)); return +s.toFixed(1); };

      if (task) {
        const before = D.out;
        const rows = staff.map((p) => {
          const t2 = { ...task, owner: p.name, helper: Engine.splitNames(task.helper).filter((n) => n !== p.name).join(', ') };
          if (skill[p.name] && skill[p.name].days !== null && skill[p.name].days !== undefined) t2.days = Number(skill[p.name].days);
          const after = Engine.schedule(D.input(D.list.map((t) => (t.id === task.id ? t2 : t))));
          const s = after.result[task.id] || {};
          let delayed = 0, maxD = 0;
          D.list.forEach((t) => {
            if (t.id === task.id || t.owner !== p.name) return;
            const x = before.result[t.id], y = after.result[t.id];
            if (!x || !y || !x.end || !y.end || x.end === y.end) return;
            const d = cal.workdaysBetween(Engine.dn(x.end), Engine.dn(y.end));
            if (d > 0) { delayed++; maxD = Math.max(maxD, d); }
          });
          return { person: p.name, level: LEVEL[lvl(p.name)] || '未設定', days: t2.days, start: s.start, end: s.end, late: (s.warn || []).some((w) => w.startsWith('超過出版日')), delays_his_tasks: delayed, max_delay_days: maxD || undefined, free_next_4_weeks: free4w(p.name), current: p.name === task.owner || undefined };
        });
        rows.sort((x, y) => (x.late - y.late) || String(x.end || '9999').localeCompare(String(y.end || '9999')) || x.delays_his_tasks - y.delays_his_tasks || lvl(x.person) - lvl(y.person));
        return { task: { id: task.id, title: task.title, owner: task.owner, category: cat || undefined, release: task.release || undefined }, note: '已模擬把工項改給每個人後重新排程（天數用他在這個分類的預設天數）。要真正換人請到網站操作。', candidates: rows.slice(0, limit) };
      }

      const need = Math.max(0.1, Number(a.days) || 1);
      const start = isDate(a.from) ? Math.max(td, Engine.dn(a.from)) : td;
      const rows = staff.map((p) => {
        let left = need, first = null, x = start;
        for (; x < start + 260 && left > 1e-6; x++) {
          const f = Math.max(0, cal.cap(p.name, x) - ((used[p.name] || {})[x] || 0));
          if (f > 0.05) { if (first === null) first = x; left -= f; }
        }
        return { person: p.name, level: LEVEL[lvl(p.name)] || '未設定', earliest_start: first === null ? undefined : Engine.ds(first), earliest_end: left > 1e-6 ? '一年內排不進' : Engine.ds(x - 1), free_next_4_weeks: free4w(p.name) };
      });
      rows.sort((x, y) => (cat ? lvl(x.person) - lvl(y.person) : 0) || String(x.earliest_end).localeCompare(String(y.earliest_end)) || y.free_next_4_weeks - x.free_next_4_weeks);
      return { days: need, category: cat || undefined, note: '依每個人目前排程的空檔估算（新工作只用空檔，不會讓既有工作延後）。要精確模擬換人請給 task_id。', candidates: (cat ? rows.filter((r) => r.level !== '未設定').concat(rows.filter((r) => r.level === '未設定')) : rows).slice(0, limit) };
    },

    async list_warnings(tx, me, a) {
      const D = await loadAll(tx);
      const pj = findProject(D, a.project), who = a.owner ? checkPerson(D, a.owner) : '';
      const rows = D.list.filter((t) => {
        const r = D.out.result[t.id];
        return r && r.warn && r.warn.length && (!pj || pj.has(t.project)) && (!who || mineOf(t, who));
      }).map((t) => taskOut(D, t));
      const sum = {};
      rows.forEach((t) => t.warnings.forEach((w) => { const k = w.replace(/[：\s].*$/, '').replace(/\d.*$/, ''); sum[k] = (sum[k] || 0) + 1; }));
      return { total: rows.length, summary: sum, tasks: rows };
    },

    async list_people(tx, me, a) {
      const D = await loadAll(tx);
      return D.people.filter((p) => a.include_inactive || p.active).map((p) => ({
        name: p.name, alias: p.alias || undefined, email: p.email || undefined, role: p.role, active: p.active, reserve_days_per_month: Number(p.reserve) || undefined, note: p.note || undefined,
        skills: D.ptypes.filter((x) => x.person === p.name).sort((x, y) => x.level - y.level).map((x) => `${x.category}（${LEVEL[x.level]}${x.days !== null ? '，' + Number(x.days) + ' 天' : ''}）`)
      }));
    },

    async list_vendors(tx) {
      const rows = await tx`select name, email, type, alias, active, note from public.vendors order by name`;
      return rows.map((v) => ({ name: v.name, type: v.type || undefined, email: v.email || undefined, alias: v.alias || undefined, active: v.active, note: v.note || undefined }));
    },

    async list_categories(tx) {
      const [cats, pt] = await Promise.all([tx`select * from public.categories order by sort, name`, tx`select * from public.person_types order by level, person`]);
      return cats.map((c) => ({ name: c.name, active: c.active, people: pt.filter((x) => x.category === c.name).map((x) => ({ person: x.person, level: LEVEL[x.level], days: x.days === null ? undefined : Number(x.days) })) }));
    },

    async list_templates(tx, me, a) {
      const rows = await tx`select * from public.templates order by tpl, step`;
      const by = {};
      rows.filter((r) => !a.name || r.tpl === a.name).forEach((r) => {
        (by[r.tpl] = by[r.tpl] || []).push({ step: r.step, title: r.title, group: r.grp || undefined, days: Number(r.days), preds: r.preds || undefined, mode: r.mode, category: r.category || undefined, vendor_days: r.vendor_days === null ? undefined : Number(r.vendor_days) });
      });
      if (a.name && !by[a.name]) throw new UserError(`找不到範本「${a.name}」。`);
      return Object.entries(by).map(([name, steps]) => ({ name, steps }));
    },

    async list_calendar(tx, me, a) {
      const y = today().slice(0, 4), from = isDate(a.from) ? a.from : y + '-01-01', to = isDate(a.to) ? a.to : y + '-12-31';
      const rows = await tx`select day::text as day, type, name from public.calendar where day between ${from}::date and ${to}::date order by day`;
      return { from, to, days: rows.map((r) => ({ day: r.day, type: r.type, name: r.name || undefined })) };
    },

    async list_leaves(tx, me, a) {
      const from = isDate(a.from) ? a.from : today(), to = isDate(a.to) ? a.to : '9999-12-31';
      const rows = await tx`select id, person, start_date::text as start_date, end_date::text as end_date, days, type, note from public.leaves
        where end_date >= ${from}::date and start_date <= ${to}::date and (${a.person || ''} = '' or person = ${a.person || ''}) order by start_date, person`;
      return rows.map((l) => ({ id: l.id, person: l.person, from: l.start_date, to: l.end_date, days: Number(l.days), type: l.type, note: l.note || undefined }));
    },

    async get_settings(tx) {
      const rows = await tx`select key, value, note from public.settings order by key`;
      return rows.filter((r) => r.key !== '封存紀錄').map((r) => ({ key: r.key, value: r.value, note: r.note || undefined }));
    },

    async recent_changes(tx, me, a) {
      const limit = Math.min(300, Math.max(1, parseInt(a.limit, 10) || 50));
      const since = isDate(a.since) ? a.since : '1900-01-01';
      const rows = await tx`select at, email, action, kind, ref, content from public.audit_log
        where at >= ${since}::date and (${a.ref || ''} = '' or ref = ${a.ref || ''}) and (${a.kind || ''} = '' or kind = ${a.kind || ''})
          and (${String(a.email || '').toLowerCase()} = '' or lower(email) = ${String(a.email || '').toLowerCase()})
        order by at desc limit ${limit}`;
      return rows.map((l) => ({ at: tw(l.at).slice(0, 16).replace('T', ' '), by: l.email, action: l.action, kind: l.kind, ref: l.ref, change: l.content }));
    }
  };

  const { WH, asWriter } = makeWriters({ sql, Engine, loadAll, fromDb, checkPerson, taskOut, findProject });

  /* ---------------- MCP（Streamable HTTP，只用 JSON 回應） ---------------- */
  const json = (body, status = 200, extra = {}) => new Response(body === null ? null : JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8', ...extra } });
  const rpcErr = (id, code, message) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });

  async function handleOne(msg, tok) {
    if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') return rpcErr(msg && msg.id, -32600, 'Invalid Request');
    const { id, method, params = {} } = msg;
    const isNote = id === undefined || id === null;
    try {
      let result;
      switch (method) {
        case 'initialize': {
          const v = PROTOCOLS.includes(params.protocolVersion) ? params.protocolVersion : PROTOCOLS[0];
          result = { protocolVersion: v, capabilities: { tools: { listChanged: false } }, serverInfo: SERVER, instructions: INSTRUCTIONS + (tok.scope === 'write' ? WRITE_INSTRUCTIONS : READONLY_NOTE) };
          break;
        }
        case 'ping': result = {}; break;
        case 'tools/list': result = { tools: tok.scope === 'write' ? TOOLS.concat(WRITE_TOOLS) : TOOLS }; break;
        case 'tools/call': {
          const fn = H[params.name], wf = WH[params.name];
          if (!fn && !wf) return rpcErr(id, -32602, '沒有這個工具：' + params.name);
          try {
            const data = fn ? await asUser(tok, (tx, me) => fn(tx, me, params.arguments || {})) : await asWriter(tok, (tx, me) => wf(tx, me, params.arguments || {}));
            result = { content: [{ type: 'text', text: JSON.stringify(data) }] };
          } catch (e) {
            const m = e instanceof UserError ? e.message : (wf ? '修改失敗，沒有存檔：' : '查詢失敗：') + (e && e.message ? e.message : String(e));
            if (!(e instanceof UserError)) console.error(params.name, e);
            result = { content: [{ type: 'text', text: m }], isError: true };
          }
          break;
        }
        default:
          if (method.startsWith('notifications/')) return null;
          return rpcErr(id, -32601, 'Method not found: ' + method);
      }
      return isNote ? null : { jsonrpc: '2.0', id, result };
    } catch (e) {
      console.error(e);
      return isNote ? null : rpcErr(id, -32603, String(e && e.message || e));
    }
  }

  return async function handler(req) {
    if (req.method === 'GET' || req.method === 'DELETE') return new Response(null, { status: 405, headers: { allow: 'POST' } });
    if (req.method !== 'POST') return new Response(null, { status: 405, headers: { allow: 'POST' } });
    let tok;
    try { tok = await authenticate(req); } catch (e) { console.error(e); return json(rpcErr(null, -32603, '伺服器暫時無法連線資料庫'), 500); }
    if (!tok) return json(rpcErr(null, -32001, '金鑰無效或已停用。請到網站「設定 → API 金鑰」建立新的金鑰。'), 401, { 'www-authenticate': 'Bearer realm="art-pm"' });
    let body;
    try { body = await req.json(); } catch { return json(rpcErr(null, -32700, 'Parse error'), 400); }
    if (Array.isArray(body)) {
      const out = (await Promise.all(body.map((m) => handleOne(m, tok)))).filter(Boolean);
      return out.length ? json(out) : new Response(null, { status: 202 });
    }
    const out = await handleOne(body, tok);
    return out ? json(out) : new Response(null, { status: 202 });
  };
}
