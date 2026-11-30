// 美術專案管理 MCP：修改用的工具（只給「可修改」的金鑰）。
// 範圍：專案與工項的增刪查改、行事曆與休假的增刪查改；其他設定維持唯讀。
// 每個工具都可以 dry_run：在交易裡實際試做（或在記憶體試算），回傳結果與對排程的影響後放棄，不存檔。

const STATUSES = ['未開始', '進行中', '待驗收', '完成', '暫停', '取消'];
const MODES = ['排隊', '平行'];
const LEAVE_TYPES = ['排休', '病假', '公司活動', '教育訓練', '其他'];
const LEVEL = { 1: '主要', 2: '次要', 3: '可支援' };
const isDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || ''));

const W = { readOnlyHint: false, openWorldHint: false };
const s = (d) => ({ type: 'string', description: d });
const n = (d) => ({ type: 'number', description: d });
const DRY = { type: 'boolean', description: '只預覽：試做並回傳結果與排程影響，不存檔。重大修改請先預覽、給使用者確認後再正式執行。' };

const TASK_FIELDS = {
  title: s('工項名稱'), category: s('分類（工項分類裡的名稱；不在清單裡的會當成自訂分類）'), category_custom: s('自訂分類（零碎工作用，不自動指派）'),
  owner: s('負責人姓名；填 "auto" 依工項分類的人員設定自動指派；填空字串＝未指派'), helper: s('協力，多人用逗號分開（可填外包廠商）'),
  days: n('負責人要花的工作天，可有小數'), vendor_days: n('外包天數：外包先做這麼多天，交件後負責人再花 days'),
  preds: s('前置工項編號，多個用逗號分開'), lag: n('前置完成後要隔幾個工作天才開始'), earliest: s('最早開始日 YYYY-MM-DD'),
  release: s('出版日／期限 YYYY-MM-DD'), group: s('群組'), mode: s('排程方式：排隊（預設，佔用負責人時間）或 平行（不佔時間）'),
  tag: s('標籤，多個用逗號分開'), detail: s('說明'), note: s('備註'), code: s('編號'), qty: n('數量（分批完成時）')
};
const UPDATE_FIELDS = {
  ...TASK_FIELDS,
  status: s('狀態：未開始、進行中、待驗收、完成、暫停、取消（改狀態時實際日期會自動填）'), done_qty: n('完成數量'), pct: n('完成度 0–100'),
  actual_start: s('實際開始 YYYY-MM-DD'), actual_end: s('實際完成 YYYY-MM-DD'), baseline: s('基準完成日 YYYY-MM-DD'), project: s('移到另一個專案（編號或名稱）')
};
const PROJECT_FIELDS = { name: s('專案名稱'), code: s('代號'), status: s('進行中、暫停、封存'), pm: s('負責的 PM 姓名，逗號分開（只有管理員能改）'), start: s('開始日 YYYY-MM-DD'), target: s('目標日 YYYY-MM-DD'), color: s('顏色，例如 #4f46e5'), note: s('備註') };
const LEAVE_FIELDS = { person: s('人員姓名'), start: s('開始日 YYYY-MM-DD'), end: s('結束日 YYYY-MM-DD（同一天可省略）'), days: n('請假天數（半天填 0.5；不填＝期間內每個工作天全天）'), type: s('類型：' + LEAVE_TYPES.join('、')), note: s('備註') };

export const WRITE_TOOLS = [
  { name: 'create_project', description: '新增專案。', inputSchema: { type: 'object', properties: { ...PROJECT_FIELDS, dry_run: DRY }, required: ['name'] } },
  { name: 'update_project', description: '修改專案的名稱、狀態、日期等。', inputSchema: { type: 'object', properties: { id: s('專案編號，例如 P01'), ...PROJECT_FIELDS, dry_run: DRY }, required: ['id'] } },
  {
    name: 'delete_project', description: '刪除專案，連同它所有的工項（含已封存的）。無法復原！一定要先告訴使用者會刪掉幾個工項並取得同意。confirm_name 必須和專案名稱完全一樣。',
    inputSchema: { type: 'object', properties: { id: s('專案編號'), confirm_name: s('專案名稱（確認用）'), dry_run: { type: 'boolean', description: '只查會刪掉幾個工項，不刪除' } }, required: ['id', 'confirm_name'] }, destructive: true
  },
  {
    name: 'create_tasks', description: '在專案裡新增一個或多個工項（最多 200 個）。有分類而沒指定負責人時自動指派；基準完成日自動設為新增後算出的完成日。preds 可用 "#2" 指這一批的第 2 個工項。',
    inputSchema: { type: 'object', properties: { project: s('專案編號或名稱'), tasks: { type: 'array', items: { type: 'object', properties: TASK_FIELDS, required: ['title'] } }, dry_run: DRY }, required: ['project', 'tasks'] }
  },
  {
    name: 'apply_template', description: '套用工項範本，一次建立一組工項（照範本的步驟、天數、前置、分類），預設全部自動指派。',
    inputSchema: {
      type: 'object', properties: {
        project: s('專案編號或名稱'), template: s('範本名稱（list_templates 查）'), prefix: s('加在每個工項名稱前面，例如角色名「cr092-啦啦隊-黑澤 詩音」'),
        group: s('群組（預設用範本步驟的群組；通常填角色名）'), release: s('出版日／期限 YYYY-MM-DD'), earliest: s('第一步的最早開始日 YYYY-MM-DD'),
        after: s('第一步要接在哪些既有工項之後（工項編號，逗號分開）'), tag: s('標籤'),
        owners: { type: 'object', description: '指定某些步驟的負責人，例如 {"1":"小朱","3":"auto"}；沒指定的步驟自動指派', additionalProperties: { type: 'string' } },
        days: { type: 'object', description: '覆寫某些步驟的天數，例如 {"2":1.5}', additionalProperties: { type: 'number' } },
        dry_run: DRY
      }, required: ['project', 'template']
    }
  },
  {
    name: 'update_tasks', description: '修改一個或多個工項（最多 200 個）：負責人、天數、前置、期限、狀態、進度等。只需要給要改的欄位。owner 填 "auto" 會重新自動指派；換負責人而沒給 days 時，會改用他在這個分類的預設天數。',
    inputSchema: { type: 'object', properties: { updates: { type: 'array', items: { type: 'object', properties: { id: s('工項編號'), ...UPDATE_FIELDS }, required: ['id'] } }, dry_run: DRY }, required: ['updates'] }
  },
  {
    name: 'delete_tasks', description: '刪除工項。被其他（不在這次刪除名單裡的）工項當成前置的會略過，不刪；不想刪可改狀態為「取消」。刪除前請先取得使用者同意。',
    inputSchema: { type: 'object', properties: { ids: { type: 'array', items: { type: 'string' }, description: '工項編號' }, dry_run: DRY }, required: ['ids'] }, destructive: true
  },
  {
    name: 'auto_assign', description: '重新自動指派負責人：只處理未開始／暫停、有分類、排隊的工項，依工項分類的人員設定挑人（手動改過的天數保留）。給 project 或 ids 其中之一。',
    inputSchema: { type: 'object', properties: { project: s('專案編號或名稱：整個專案'), ids: { type: 'array', items: { type: 'string' }, description: '只處理這些工項' }, dry_run: DRY } }
  },
  {
    name: 'reset_baseline', description: '重設基準：把工項的基準完成日改成目前的預計完成日（完成、取消的不動），負責人不變。給 project 或 ids 其中之一。',
    inputSchema: { type: 'object', properties: { project: s('專案編號或名稱'), ids: { type: 'array', items: { type: 'string' } }, dry_run: DRY } }
  },
  {
    name: 'set_calendar_days', description: '新增或修改行事曆的日子（假日或補班），同一天已存在會覆寫。只有管理員能改。',
    inputSchema: { type: 'object', properties: { days: { type: 'array', items: { type: 'object', properties: { day: s('YYYY-MM-DD'), type: s('假日 或 補班'), name: s('名稱，例如 元旦') }, required: ['day'] } }, dry_run: DRY }, required: ['days'] }
  },
  {
    name: 'delete_calendar_days', description: '從行事曆刪除日子（恢復成一般的平日／週末）。只有管理員能改。',
    inputSchema: { type: 'object', properties: { days: { type: 'array', items: { type: 'string' }, description: 'YYYY-MM-DD' }, dry_run: DRY }, required: ['days'] }, destructive: true
  },
  { name: 'create_leave', description: '登記請假。請假期間不會排工作，後面的工作自動往後推。', inputSchema: { type: 'object', properties: { ...LEAVE_FIELDS, dry_run: DRY }, required: ['person', 'start'] } },
  { name: 'update_leave', description: '修改請假紀錄（id 用 list_leaves 查）。', inputSchema: { type: 'object', properties: { id: { type: 'integer', description: '請假紀錄 id' }, ...LEAVE_FIELDS, dry_run: DRY }, required: ['id'] } },
  { name: 'delete_leave', description: '刪除請假紀錄（id 用 list_leaves 查）。', inputSchema: { type: 'object', properties: { id: { type: 'integer', description: '請假紀錄 id' }, dry_run: DRY }, required: ['id'] }, destructive: true }
].map(({ destructive, ...t }) => ({ ...t, annotations: { ...W, destructiveHint: !!destructive, title: t.description.split(/[，：。（]/)[0] } }));

export const WRITE_INSTRUCTIONS = `
這把金鑰可以修改資料（專案、工項、行事曆、休假；其他設定只能查）。修改的規則：
- 權限跟使用者在網站上一樣（例如行事曆只有管理員能改、PM 只能改自己負責的專案）。
- 每次修改都記在網站的修改紀錄，標示〔AI〕。網站上的 Ctrl+Z 不能復原 AI 做的修改。
- 一次改很多筆、換負責人、改期限等重大修改：先用 dry_run 預覽，把結果和排程影響（哪些工項會延後）告訴使用者，確認後再正式執行。
- 刪除（工項、專案、行事曆、請假）一定要先取得使用者明確同意。
- 不確定使用者指的是哪個專案、工項或人時，先查詢再問，不要猜。`;

export class UserError extends Error {}
class DryRun { constructor(v) { this.value = v; } }

export function makeWriters({ sql, Engine, loadAll, fromDb, checkPerson, taskOut, findProject }) {
  // 以金鑰主人身分、可寫入的交易；dry_run 時丟出 DryRun 讓整個交易放棄
  function asWriter(tok, fn) {
    if (tok.scope !== 'write') return Promise.reject(new UserError('這把金鑰是唯讀的。要讓 AI 修改資料，請到網站「設定 → API 金鑰」建立「可修改」的金鑰。'));
    return sql.begin(async (tx) => {
      await tx`select set_config('request.jwt.claims', ${JSON.stringify({ email: tok.email, role: 'authenticated', aud: 'authenticated' })}, true), set_config('app.via', 'mcp', true)`;
      await tx`set local role authenticated`;
      const [me] = await tx`select public.my_role() as role, public.my_name() as name`;
      if (!me || !['管理員', 'PM'].includes(me.role)) throw new UserError('這把金鑰的主人目前不是管理員或 PM，金鑰已失效。');
      return fn(tx, { ...me, email: tok.email });
    }).catch((e) => { if (e instanceof DryRun) return e.value; throw e; });
  }
  const finish = (dry, result) => { if (dry) throw new DryRun({ dry_run: true, note: '這是預覽，沒有存檔。確認後把 dry_run 拿掉再執行一次。', ...result }); return { saved: true, ...result }; };

  function withList(D, list) {
    return { ...D, list, byId: Object.fromEntries(list.map((t) => [t.id, t])), out: Engine.schedule(D.input(list)) };
  }
  function projectId(D, q) {
    const set = findProject(D, q);
    if (set.size > 1) throw new UserError(`「${q}」符合多個專案（${[...set].join('、')}），請用專案編號。`);
    return [...set][0];
  }
  function skillMap(D) {
    const act = new Set(D.people.filter((p) => p.active).map((p) => p.name)), m = {};
    D.ptypes.forEach((x) => { if (act.has(x.person)) (m[x.category] = m[x.category] || []).push({ person: x.person, level: x.level, days: x.days === null || x.days === undefined ? null : Number(x.days) }); });
    Object.values(m).forEach((a) => a.sort((x, y) => x.level - y.level || x.person.localeCompare(y.person)));
    return m;
  }
  const earlyDays = (D) => { const v = parseInt(D.S['自動指派提早天數'], 10); return v >= 0 ? v : 5; };
  const skillDays = (D, cat, person) => { const k = (skillMap(D)[cat] || []).find((x) => x.person === person); return k && k.days !== null ? k.days : null; };

  // 跟網站相同的自動指派：主要人員中最快完成；次要／可支援要能趕上主要趕不上的期限，或提早「自動指派提早天數」以上
  function planAssign(D, drafts, base) {
    const skills = skillMap(D), N = earlyDays(D), list = base.slice(), out = [];
    drafts.forEach((d) => {
      const cands = d.category ? (skills[d.category] || []) : [];
      if (!cands.length) {
        list.push({ ...d, owner: '' });
        out.push({ owner: '', days: d.days, reason: d.category ? `沒有人員支援「${d.category}」，先不指派` : d.categoryCustom ? '自訂分類不使用自動指派' : '沒有設定分類，無法自動指派' });
        return;
      }
      const tried = cands.map((c) => {
        const t = { ...d, owner: c.person };
        if (!d.keepDays && c.days !== null) t.days = c.days;
        t.helper = Engine.splitNames(t.helper).filter((x) => x !== c.person).join(', ');
        const res = Engine.schedule(D.input(list.concat([t]))), r = res.result[t.id];
        return { c, t, end: r.end || '9999-12-31', endN: Engine.dn(r.end) || 9e9, late: r.warn.some((w) => w.startsWith('超過出版日')), cal: res.cal };
      });
      const best = {};
      tried.forEach((x) => { const b = best[x.c.level]; if (!b || x.endN < b.endN || (x.endN === b.endN && x.t.days < b.t.days)) best[x.c.level] = x; });
      const levels = Object.keys(best).map(Number).sort();
      let pick = best[levels[0]], why = LEVEL[pick.c.level] + '人員中最快完成';
      levels.slice(1).forEach((L) => {
        const x = best[L], gain = x.cal.workdaysBetween(x.endN, pick.endN);
        if (pick.late && !x.late && x.endN < pick.endN) { why = `${LEVEL[pick.c.level]}人員趕不上期限，改派${LEVEL[L]}人員`; pick = x; }
        else if (gain >= N && gain > 0) { why = `比${LEVEL[pick.c.level]}人員提早 ${gain} 個工作天完成，改派${LEVEL[L]}人員`; pick = x; }
      });
      list.push(pick.t);
      out.push({ owner: pick.c.person, days: pick.t.days, reason: why });
    });
    return out;
  }

  // 修改前後的排程差異：哪些工項的完成日變了、多了哪些警示
  function impact(B, A, skip = new Set()) {
    const moved = [], warns = [];
    const key = (w) => w.replace(/[\d.]+\s*個工作天/g, '').replace(/\d{4}-\d{2}-\d{2}|\d+\/\d+/g, '');
    A.list.forEach((t) => {
      const x = B.out.result[t.id], y = A.out.result[t.id];
      if (!y) return;
      if (x && !skip.has(t.id) && x.end !== y.end) moved.push({ id: t.id, title: t.title, owner: t.owner, end_before: x.end || '', end_after: y.end || '', shift: (Engine.dn(y.end) || 0) - (Engine.dn(x.end) || 0) });
      const old = new Set((x ? x.warn : []).map(key));
      const add = (y.warn || []).filter((w) => !old.has(key(w)));
      if (add.length) warns.push({ id: t.id, title: t.title, owner: t.owner, warnings: add });
    });
    moved.sort((a, b) => Math.abs(b.shift) - Math.abs(a.shift));
    return {
      tasks_rescheduled: moved.length, later: moved.filter((m) => m.shift > 0).length, earlier: moved.filter((m) => m.shift < 0).length,
      moved: moved.slice(0, 30).map(({ shift, ...m }) => m), new_warnings: warns.slice(0, 30)
    };
  }

  function chkNum(v, label, { nullable = false, min = 0, max = Infinity } = {}) {
    if (v === null || v === '' || v === undefined) { if (nullable) return null; throw new UserError(`${label}不能空白。`); }
    const x = Number(v);
    if (!isFinite(x) || x < min || x > max) throw new UserError(`${label}要是 ${min}${max < Infinity ? '–' + max : ' 以上'} 的數字。`);
    return x;
  }
  function chkDate(v, label) {
    if (v === null || v === '' || v === undefined) return null;
    if (!isDate(v)) throw new UserError(`${label}要是 YYYY-MM-DD 格式。`);
    return v;
  }
  const catNames = (D) => new Set(D.categories.map((c) => c.name));

  function toRow(t) {
    const d = (v) => v || null;
    return {
      id: t.id, project: t.project, grp: t.group || '', code: t.code || '', tag: t.tag || '', title: t.title, detail: t.detail || '', owner: t.owner || '', helper: t.helper || '',
      mode: t.mode, days: t.days, preds: t.preds || '', lag: t.lag || 0, earliest: d(t.earliest), release: d(t.release), status: t.status, done_qty: t.doneQty || 0, qty: t.qty || 1,
      baseline: d(t.baseline), note: t.note || '', category: t.category || null, category_custom: t.category ? '' : (t.categoryCustom || ''),
      vendor_days: t.vendorDays === '' || t.vendorDays === null || t.vendorDays === undefined ? null : t.vendorDays, src: 'AI'
    };
  }

  /* ---------------- 新增工項（create_tasks、apply_template 共用） ---------------- */
  async function createTasks(tx, D, pid, items, dry) {
    if (!Array.isArray(items) || !items.length) throw new UserError('tasks 不能是空的。');
    if (items.length > 200) throw new UserError('一次最多新增 200 個工項。');
    const [{ ok }] = await tx`select public.can_edit_project(${pid}) as ok`;
    if (!ok) throw new UserError(`你沒有在專案 ${pid}（${D.pname[pid]}）新增工項的權限。`);
    const ids = dry ? items.map((_, i) => `（新${i + 1}）`) : (await tx`select public.reserve_task_ids(${items.length}) as ids`)[0].ids;
    const cats = catNames(D), notes = [];
    const full = items.map((o, i) => {
      const L = `第 ${i + 1} 個工項`;
      const title = String(o.title || '').trim();
      if (!title) throw new UserError(`${L}沒有名稱。`);
      const mode = o.mode || '排隊';
      if (!MODES.includes(mode)) throw new UserError(`${L}的排程方式只能是 排隊 或 平行。`);
      const t = {
        id: ids[i], project: pid, group: o.group || '', code: o.code || '', tag: o.tag || '', title, detail: o.detail || '', owner: '', helper: o.helper || '', mode, prio: '',
        days: o.days === undefined ? 1 : chkNum(o.days, L + '的天數'), preds: '', lag: o.lag === undefined ? 0 : chkNum(o.lag, L + '的前置後間隔'),
        earliest: chkDate(o.earliest, L + '的最早開始') || '', release: chkDate(o.release, L + '的出版日') || '', status: '未開始', doneQty: 0, qty: o.qty === undefined ? 1 : chkNum(o.qty, L + '的數量', { min: 1 }),
        pct: '', astart: '', aend: '', baseline: '', note: o.note || '', category: '', categoryCustom: '', vendorDays: o.vendor_days === undefined ? '' : chkNum(o.vendor_days, L + '的外包天數', { nullable: true }) ?? ''
      };
      const cat = String(o.category || '').trim(), cc = String(o.category_custom || '').trim();
      if (cat && cats.has(cat)) t.category = cat;
      else if (cat || cc) { t.categoryCustom = cc || cat; if (cat) notes.push(`${L}：「${cat}」不在工項分類清單，當成自訂分類`); }
      t._owner = o.owner === undefined ? (t.category ? 'auto' : '') : String(o.owner).trim();
      if (t._owner && t._owner !== 'auto') t._owner = checkPerson(D, t._owner);
      t._keep = o.keep_days !== undefined ? !!o.keep_days : o.days !== undefined;
      if (t._owner && t._owner !== 'auto' && !t._keep && t.category) { const sd = skillDays(D, t.category, t._owner); if (sd !== null) t.days = sd; }
      t.helper = Engine.splitNames(t.helper).join(', ');
      t._preds = o.preds || '';
      return t;
    });
    full.forEach((t, i) => {
      t.preds = Engine.splitIds(t._preds).map((p) => {
        const m = /^#(\d+)$/.exec(p);
        if (m) { const k = Number(m[1]) - 1; if (!(k >= 0 && k < i)) throw new UserError(`第 ${i + 1} 個工項的前置 ${p} 必須指前面的工項。`); return full[k].id; }
        const id = p.toUpperCase();
        if (!D.byId[id]) throw new UserError(`第 ${i + 1} 個工項的前置 ${p} 不存在。`);
        return id;
      }).join(', ');
    });
    // 自動指派（依序，同一批前面的工項先占用人員時間）
    const auto = full.filter((t) => t._owner === 'auto');
    const fixed = full.filter((t) => t._owner !== 'auto').map((t) => ({ ...t, owner: t._owner }));
    full.forEach((t) => { if (t._owner !== 'auto') t.owner = t._owner; });
    if (auto.length) {
      const plan = planAssign(D, auto.map((t) => ({ ...t, keepDays: t._keep })), D.list.concat(fixed));
      auto.forEach((t, k) => { t.owner = plan[k].owner; t.days = plan[k].days; t._reason = plan[k].reason; });
    }
    const all = D.list.concat(full);
    full.forEach((t) => { const cyc = Engine.wouldCycle(all, t.id, Engine.splitIds(t.preds)); if (cyc) throw new UserError('會形成循環相依：' + cyc.join(' → ')); });
    const pre = Engine.schedule(D.input(all));
    full.forEach((t) => { t.baseline = pre.result[t.id].end || ''; });
    let A;
    if (dry) A = withList(D, all);
    else {
      await tx`insert into public.tasks ${tx(full.map(toRow))}`;
      A = await loadAll(tx);
    }
    return {
      project: { id: pid, name: D.pname[pid] },
      created: full.map((t) => ({ ...taskOut(A, A.byId[t.id] || t), auto_assign: t._reason || undefined })),
      notes: notes.length ? notes : undefined,
      impact: impact(D, A, new Set(full.map((t) => t.id)))
    };
  }

  async function updateProjectRow(tx, D, a, isNew) {
    const row = {};
    if (a.name !== undefined) { if (!String(a.name).trim()) throw new UserError('專案名稱不能空白。'); row.name = String(a.name).trim(); }
    ['code', 'pm', 'color', 'note'].forEach((k) => { if (a[k] !== undefined) row[k] = String(a[k] ?? ''); });
    if (a.status !== undefined) { if (!['進行中', '暫停', '封存'].includes(a.status)) throw new UserError('專案狀態只能是 進行中、暫停、封存。'); row.status = a.status; }
    if (a.start !== undefined) row.start = chkDate(a.start, '開始日');
    if (a.target !== undefined) row.target = chkDate(a.target, '目標日');
    if (isNew) {
      const r = await tx`insert into public.projects ${tx({ id: '', status: '進行中', ...row })} returning id, name`;
      return r[0];
    }
    if (!Object.keys(row).length) throw new UserError('沒有要修改的欄位。');
    const r = await tx`update public.projects set ${tx(row)} where id = ${a.id} returning id, name`;
    if (!r.length) throw new UserError(`找不到專案 ${a.id}，或你沒有修改它的權限。`);
    return r[0];
  }

  const LEAVE_COLS = (a, D) => {
    const row = {};
    if (a.person !== undefined) row.person = checkPerson(D, a.person);
    if (a.start !== undefined) row.start_date = chkDate(a.start, '開始日');
    if (a.end !== undefined) row.end_date = chkDate(a.end, '結束日');
    if (a.days !== undefined) row.days = chkNum(a.days, '請假天數', { nullable: true, max: 366 });
    if (a.type !== undefined) row.type = String(a.type || '排休');
    if (a.note !== undefined) row.note = String(a.note ?? '');
    return row;
  };

  /* ---------------- 工具 ---------------- */
  const WH = {
    async create_project(tx, me, a) {
      const D = await loadAll(tx);
      const p = await updateProjectRow(tx, D, a, true);
      return finish(a.dry_run, { project: p });
    },

    async update_project(tx, me, a) {
      const D = await loadAll(tx);
      a = { ...a, id: projectId(D, a.id) };
      const before = D.projects.find((p) => p.id === a.id);
      const p = await updateProjectRow(tx, D, a, false);
      const [after] = await tx`select * from public.projects where id = ${a.id}`;
      const PL = { name: '名稱', code: '代號', status: '狀態', pm: 'PM', start: '開始日', target: '目標日', color: '顏色', note: '備註' };
      const ch = Object.keys(PL).filter((k) => fmt(before[k]) !== fmt(after[k])).map((k) => `${PL[k]}：${fmt(before[k])} → ${fmt(after[k])}`);
      return finish(a.dry_run, { project: p, changes: ch });
    },

    async delete_project(tx, me, a) {
      const [p] = await tx`select id, name from public.projects where id = ${String(a.id || '').trim().toUpperCase()}`;
      if (!p) throw new UserError(`找不到專案 ${a.id}。`);
      const [{ c }] = await tx`select count(*)::int as c from public.tasks where project = ${p.id}`;
      if (a.dry_run) return { dry_run: true, project: p, tasks_to_delete: c, note: `確認後用 confirm_name「${p.name}」、不帶 dry_run 再執行一次就會刪除，無法復原。` };
      if (String(a.confirm_name || '') !== p.name) throw new UserError(`confirm_name 必須和專案名稱「${p.name}」完全一樣。`);
      const [{ n }] = await tx`select public.delete_project(${p.id}, ${a.confirm_name}) as n`;
      return { saved: true, deleted_project: p, deleted_tasks: n };
    },

    async create_tasks(tx, me, a) {
      const D = await loadAll(tx);
      return finish(a.dry_run, await createTasks(tx, D, projectId(D, a.project), a.tasks, !!a.dry_run));
    },

    async apply_template(tx, me, a) {
      const D = await loadAll(tx);
      const pid = projectId(D, a.project);
      const steps = await tx`select * from public.templates where tpl = ${a.template || ''} order by step`;
      if (!steps.length) throw new UserError(`找不到範本「${a.template}」。可用 list_templates 查看。`);
      const index = {};
      steps.forEach((st, i) => { index[String(st.step)] = i + 1; });
      const owners = a.owners || {}, days = a.days || {};
      const items = steps.map((st) => {
        const key = String(st.step);
        let preds = Engine.splitIds(st.preds).map((k) => (index[k] ? '#' + index[k] : '')).filter(Boolean);
        if (!preds.length && a.after) preds = Engine.splitIds(a.after);
        const o = {
          title: ((a.prefix ? a.prefix + ' ' : '') + st.title).trim(), group: a.group || st.grp || '', category: st.category || '', mode: st.mode || '排隊',
          preds: preds.join(', '), release: a.release || undefined, earliest: preds.length ? undefined : (a.earliest || undefined), tag: a.tag || undefined,
          vendor_days: st.vendor_days === null || st.vendor_days === undefined ? undefined : Number(st.vendor_days)
        };
        // 範本天數只是預設：負責人有這個分類的預設天數時改用他的（跟網站一樣）；有覆寫天數時保留
        o.days = days[key] !== undefined ? days[key] : Number(st.days);
        o.keep_days = days[key] !== undefined;
        o.owner = owners[key] !== undefined ? owners[key] : (st.category ? 'auto' : '');
        return o;
      });
      const res = await createTasks(tx, D, pid, items, !!a.dry_run);
      return finish(a.dry_run, { template: a.template, ...res });
    },

    async update_tasks(tx, me, a) {
      const D = await loadAll(tx);
      const ups = a.updates;
      if (!Array.isArray(ups) || !ups.length) throw new UserError('updates 不能是空的。');
      if (ups.length > 200) throw new UserError('一次最多修改 200 個工項。');
      const cats = catNames(D), results = [], touched = new Set();
      let cur = D.list.slice();
      for (const u of ups) {
        const id = String(u.id || '').trim().toUpperCase();
        const t = D.byId[id];
        if (!t) throw new UserError(`找不到工項 ${u.id}（可能已刪除、已封存，或你沒有權限看）。`);
        const L = id, patch = {};
        const txt = (k, col) => { if (u[k] !== undefined) patch[col] = String(u[k] ?? ''); };
        if (u.title !== undefined) { if (!String(u.title).trim()) throw new UserError(`${L} 的名稱不能空白。`); patch.title = String(u.title).trim(); }
        txt('detail', 'detail'); txt('note', 'note'); txt('tag', 'tag'); txt('group', 'grp'); txt('code', 'code');
        if (u.helper !== undefined) patch.helper = Engine.splitNames(u.helper).join(', ');
        if (u.preds !== undefined) {
          const ps = Engine.splitIds(u.preds).map((p) => p.toUpperCase());
          ps.forEach((p) => { if (!D.byId[p]) throw new UserError(`${L} 的前置 ${p} 不存在。`); });
          const cyc = Engine.wouldCycle(cur, id, ps); if (cyc) throw new UserError('會形成循環相依：' + cyc.join(' → '));
          patch.preds = ps.join(', ');
        }
        if (u.days !== undefined) patch.days = chkNum(u.days, `${L} 的天數`);
        if (u.vendor_days !== undefined) patch.vendor_days = chkNum(u.vendor_days, `${L} 的外包天數`, { nullable: true });
        if (u.lag !== undefined) patch.lag = chkNum(u.lag, `${L} 的前置後間隔`);
        if (u.qty !== undefined) patch.qty = chkNum(u.qty, `${L} 的數量`, { min: 1 });
        if (u.done_qty !== undefined) patch.done_qty = chkNum(u.done_qty, `${L} 的完成數量`);
        if (u.pct !== undefined) patch.pct = chkNum(u.pct, `${L} 的完成度`, { nullable: true, max: 100 });
        [['earliest', 'earliest', '最早開始'], ['release', 'release', '出版日'], ['actual_start', 'astart', '實際開始'], ['actual_end', 'aend', '實際完成'], ['baseline', 'baseline', '基準']]
          .forEach(([k, col, lb]) => { if (u[k] !== undefined) patch[col] = chkDate(u[k], `${L} 的${lb}`); });
        if (u.status !== undefined) { if (!STATUSES.includes(u.status)) throw new UserError(`狀態只能是 ${STATUSES.join('、')}。`); patch.status = u.status; }
        if (u.mode !== undefined) { if (!MODES.includes(u.mode)) throw new UserError('排程方式只能是 排隊 或 平行。'); patch.mode = u.mode; }
        if (u.project !== undefined) patch.project = projectId(D, u.project);
        let cat = t.category;
        if (u.category !== undefined || u.category_custom !== undefined) {
          const c = String(u.category ?? '').trim(), cc = String(u.category_custom ?? '').trim();
          if (c && cats.has(c)) { patch.category = c; patch.category_custom = ''; cat = c; }
          else if (c || cc) { patch.category = null; patch.category_custom = cc || c; cat = ''; }
          else { patch.category = null; patch.category_custom = ''; cat = ''; }
        }
        let reason;
        if (u.owner !== undefined) {
          const o = String(u.owner ?? '').trim();
          if (o === 'auto') {
            const draft = { ...t, category: cat, categoryCustom: patch.category_custom ?? t.categoryCustom, days: patch.days ?? t.days, keepDays: u.days !== undefined, owner: '' };
            const p = planAssign(D, [draft], cur.filter((x) => x.id !== id))[0];
            reason = p.reason;
            if (p.owner) { patch.owner = p.owner; if (u.days === undefined) patch.days = p.days; }
          } else {
            patch.owner = o ? checkPerson(D, o) : '';
            if (patch.owner && patch.owner !== t.owner && u.days === undefined && cat) { const sd = skillDays(D, cat, patch.owner); if (sd !== null) patch.days = sd; }
          }
        }
        if (!Object.keys(patch).length) { results.push({ id, title: t.title, changes: [], note: '沒有要修改的欄位' }); continue; }
        const r = await tx`update public.tasks set ${tx(patch)} where id = ${id} returning *`;
        if (!r.length) throw new UserError(`你沒有修改工項 ${id} 的權限。`);
        const nt = fromDb(r[0]);
        cur = cur.map((x) => (x.id === id ? nt : x));
        touched.add(id);
        results.push({ id, title: nt.title, changes: diffTask(t, nt), auto_assign: reason });
      }
      const A = await loadAll(tx);
      results.forEach((x) => { if (A.byId[x.id]) { const o = taskOut(A, A.byId[x.id]); x.start = o.start; x.end = o.end; x.warnings = o.warnings; } });
      return finish(a.dry_run, { updated: results, impact: impact(D, A, touched) });
    },

    async delete_tasks(tx, me, a) {
      const D = await loadAll(tx);
      const ids = [...new Set((a.ids || []).map((x) => String(x).trim().toUpperCase()).filter(Boolean))];
      if (!ids.length) throw new UserError('ids 不能是空的。');
      const missing = ids.filter((id) => !D.byId[id]);
      let del = new Set(ids.filter((id) => D.byId[id]));
      const blocked = {};
      for (let changed = true; changed;) {
        changed = false;
        for (const id of [...del]) {
          const users = D.list.filter((x) => !del.has(x.id) && Engine.splitIds(x.preds).includes(id));
          if (users.length) { blocked[id] = users.map((x) => x.id); del.delete(id); changed = true; }
        }
      }
      const delList = [...del];
      const rows = delList.length ? await tx`delete from public.tasks where id in ${tx(delList)} returning id` : [];
      const done = new Set(rows.map((r) => r.id));
      const A = await loadAll(tx);
      return finish(a.dry_run, {
        deleted: delList.filter((id) => done.has(id)).map((id) => ({ id, title: D.byId[id].title, owner: D.byId[id].owner })),
        skipped_has_dependents: Object.keys(blocked).length ? Object.entries(blocked).map(([id, us]) => ({ id, title: D.byId[id].title, used_as_pred_by: us })) : undefined,
        no_permission: delList.filter((id) => !done.has(id)).length ? delList.filter((id) => !done.has(id)) : undefined,
        not_found: missing.length ? missing : undefined,
        impact: impact(D, A)
      });
    },

    async auto_assign(tx, me, a) {
      const D = await loadAll(tx);
      let ids;
      if (a.ids && a.ids.length) ids = a.ids.map((x) => String(x).trim().toUpperCase());
      else if (a.project) { const pid = projectId(D, a.project); ids = D.list.filter((t) => t.project === pid).map((t) => t.id); }
      else throw new UserError('請給 project 或 ids。');
      const list = ids.map((id) => D.byId[id]).filter((t) => t && (t.status === '未開始' || t.status === '暫停') && t.mode !== '平行' && t.category);
      list.sort((x, y) => (x.release || '9999').localeCompare(y.release || '9999') || (x.id < y.id ? -1 : 1));
      const sm = skillMap(D), skip = new Set(list.map((t) => t.id));
      const plan = planAssign(D, list.map((t) => {
        const k = (sm[t.category] || []).find((x) => x.person === t.owner);
        return { ...t, owner: '', keepDays: !!t.owner && !(k && k.days !== null && Number(k.days) === Number(t.days)) };
      }), D.list.filter((t) => !skip.has(t.id)));
      const results = [];
      for (let i = 0; i < list.length; i++) {
        const t = list[i], p = plan[i];
        const changed = p.owner && (p.owner !== t.owner || Number(p.days) !== Number(t.days));
        results.push({ id: t.id, title: t.title, from: t.owner || '（未指派）', to: p.owner || t.owner || '（未指派）', days: changed ? p.days : t.days, changed: !!changed, reason: p.reason });
        if (changed) {
          const r = await tx`update public.tasks set ${tx({ owner: p.owner, days: p.days })} where id = ${t.id} returning id`;
          if (!r.length) throw new UserError(`你沒有修改工項 ${t.id} 的權限。`);
        }
      }
      const A = await loadAll(tx);
      results.forEach((x) => { const r = A.out.result[x.id]; if (r) { x.start = r.start; x.end = r.end; } });
      return finish(a.dry_run, { considered: list.length, skipped: ids.length - list.length, changed: results.filter((x) => x.changed).length, results, impact: impact(D, A) });
    },

    async reset_baseline(tx, me, a) {
      const D = await loadAll(tx);
      let ids;
      if (a.ids && a.ids.length) ids = new Set(a.ids.map((x) => String(x).trim().toUpperCase()));
      else if (a.project) { const pid = projectId(D, a.project); ids = new Set(D.list.filter((t) => t.project === pid).map((t) => t.id)); }
      else throw new UserError('請給 project 或 ids。');
      const items = D.list.filter((t) => ids.has(t.id) && t.status !== '完成' && t.status !== '取消')
        .map((t) => ({ id: t.id, title: t.title, before: t.baseline || '', after: D.out.result[t.id].end || '' })).filter((x) => x.after && x.after !== x.before);
      if (items.length) {
        const r = await tx`update public.tasks t set baseline = x.b::date from jsonb_to_recordset(${tx.json(items.map((x) => ({ id: x.id, b: x.after })))}) as x(id text, b text) where t.id = x.id returning t.id`;
        if (r.length < items.length) throw new UserError('有些工項你沒有修改權限，沒有重設任何基準。');
      }
      return finish(a.dry_run, { count: items.length, changes: items.slice(0, 100) });
    },

    async set_calendar_days(tx, me, a) {
      const D = await loadAll(tx);
      const rows = (a.days || []).map((d) => {
        if (!isDate(d.day)) throw new UserError('day 要是 YYYY-MM-DD 格式。');
        const type = d.type || '假日';
        if (!['假日', '補班'].includes(type)) throw new UserError('type 只能是 假日 或 補班。');
        return { day: d.day, type, name: String(d.name || '') };
      });
      if (!rows.length) throw new UserError('days 不能是空的。');
      if (me.role !== '管理員') throw new UserError('只有管理員能修改行事曆。');
      const r = await tx`insert into public.calendar ${tx(rows)} on conflict (day) do update set type = excluded.type, name = excluded.name returning day::text as day`;
      const A = await loadAll(tx);
      return finish(a.dry_run, { saved_days: r.map((x) => x.day), impact: impact(D, A) });
    },

    async delete_calendar_days(tx, me, a) {
      const D = await loadAll(tx);
      const days = (a.days || []).filter(isDate);
      if (!days.length) throw new UserError('days 要是 YYYY-MM-DD 的清單。');
      if (me.role !== '管理員') throw new UserError('只有管理員能修改行事曆。');
      const r = await tx`delete from public.calendar where day in ${tx(days)} returning day::text as day, type, name`;
      const A = await loadAll(tx);
      return finish(a.dry_run, { deleted: r, not_found: days.filter((d) => !r.some((x) => x.day === d)), impact: impact(D, A) });
    },

    async create_leave(tx, me, a) {
      const D = await loadAll(tx);
      const row = LEAVE_COLS(a, D);
      if (!row.start_date) throw new UserError('請填開始日。');
      row.end_date = row.end_date || row.start_date;
      if (row.end_date < row.start_date) throw new UserError('結束日不能早於開始日。');
      row.type = row.type || '排休';
      const [l] = await tx`insert into public.leaves ${tx(row)} returning id, person, start_date::text as start, end_date::text as end, days, type, note`;
      const A = await loadAll(tx);
      return finish(a.dry_run, { leave: leaveOut(l), impact: impact(D, A) });
    },

    async update_leave(tx, me, a) {
      const D = await loadAll(tx);
      const old = D.leaves.find((l) => Number(l.id) === Number(a.id));
      if (!old) throw new UserError(`找不到請假紀錄 ${a.id}。`);
      const row = LEAVE_COLS(a, D);
      if (!Object.keys(row).length) throw new UserError('沒有要修改的欄位。');
      if ((row.end_date || old.end_date) < (row.start_date || old.start_date)) throw new UserError('結束日不能早於開始日。');
      const r = await tx`update public.leaves set ${tx(row)} where id = ${a.id} returning id, person, start_date::text as start, end_date::text as end, days, type, note`;
      if (!r.length) throw new UserError('你沒有修改請假的權限。');
      const A = await loadAll(tx);
      return finish(a.dry_run, { before: { person: old.person, start: old.start_date, end: old.end_date, days: old.days === null ? undefined : Number(old.days), type: old.type }, leave: leaveOut(r[0]), impact: impact(D, A) });
    },

    async delete_leave(tx, me, a) {
      const D = await loadAll(tx);
      const r = await tx`delete from public.leaves where id = ${a.id} returning id, person, start_date::text as start, end_date::text as end, days, type`;
      if (!r.length) throw new UserError(`找不到請假紀錄 ${a.id}，或你沒有刪除的權限。`);
      const A = await loadAll(tx);
      return finish(a.dry_run, { deleted: leaveOut(r[0]), impact: impact(D, A) });
    }
  };

  const LABEL = { project: '專案', group: '群組', code: '編號', tag: '標籤', title: '名稱', detail: '說明', owner: '負責', helper: '協力', mode: '排程方式', days: '天數', preds: '前置', lag: '前置後間隔', earliest: '最早開始', release: '出版日', status: '狀態', doneQty: '完成數量', qty: '數量', pct: '完成度', astart: '實際開始', aend: '實際完成', baseline: '基準', note: '備註', category: '分類', categoryCustom: '自訂分類', vendorDays: '外包天數' };
  function leaveOut(l) { return { ...l, id: Number(l.id), days: l.days === null || l.days === undefined ? undefined : Number(l.days), note: l.note || undefined }; }
  function fmt(v) { if (v instanceof Date) return v.toISOString().slice(0, 10); return v === null || v === undefined || v === '' ? '（空）' : String(v); }
  function diffTask(a, b) {
    return Object.keys(LABEL).filter((k) => String(a[k] ?? '') !== String(b[k] ?? '')).map((k) => `${LABEL[k]}：${fmt(a[k])} → ${fmt(b[k])}`);
  }

  return { WH, asWriter };
}
