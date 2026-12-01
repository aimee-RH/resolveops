// Replays two recorded investigations. Everything is synthetic and local.
const cases = {
  subscription: {
    id: 'CASE-2048', title: 'Paid but still on trial', customer: 'Acme Cloud', resource: 'SUB-8042', plan: 'Team · annual', scope: 'tenant=acme-cloud',
    run: 'R-7731',
    message: {
      from: 'Dana Ruiz <dana@acme.example>', at: 'Mon 09:28',
      text: 'Hi — we paid for the annual Team plan yesterday (receipt attached) but the workspace still says "Trial, 2 days left". Can you check before it locks us out?'
    },
    log: [
      ['09:41:02', 'run', 'created · scope tenant=acme-cloud case=CASE-2048', ''],
      ['09:41:02', 'tool', 'get_case_context(CASE-2048)', 'ok · 14 ms'],
      ['09:41:03', 'tool', 'get_subscription_status(SUB-8042)', 'ok → EV-101'],
      ['09:41:03', 'tool', 'list_subscription_events(SUB-8042, 72h)', '2 rows → EV-102'],
      ['09:41:04', 'tool', 'search_runbooks("payment succeeded, status pending")', '1 match → EV-103'],
      ['09:41:05', 'final', 'tool-free pass · cites EV-101 EV-102 EV-103', 'citations ok'],
      ['09:41:05', 'policy', 'status=pending ∧ payment.succeeded ∧ runbook hash registered', 'PROPOSE_REPAIR']
    ],
    outcome: 'PROPOSE_REPAIR',
    diagnosis: [
      'The subscription is still ', ['pending', 'EV-101'], ' even though a ', ['payment.succeeded event was recorded at 17:04 yesterday', 'EV-102'],
      '. The activation webhook never followed. The registered ', ['activation reconciliation runbook', 'EV-103'], ' covers exactly this state.'
    ],
    policy: 'Outcome chosen by backend rules from the cited facts, not by the model.',
    change: 'subscription SUB-8042\n  status   pending → active\n  version  7 → 8\nrunbook   activation-reconcile @ sha256:4be1…9a07',
    evidence: [
      { id: 'EV-101', kind: 'subscription snapshot', rows: [['id', 'SUB-8042'], ['status', 'pending'], ['plan', 'team_annual'], ['version', '7']] },
      { id: 'EV-102', kind: 'billing events · 72h', rows: [['17:03', 'invoice.created'], ['17:04', 'payment.succeeded'], ['—', 'no activation event']] },
      { id: 'EV-103', kind: 'runbook', rows: [['name', 'activation-reconcile'], ['applies', 'paid ∧ pending'], ['sha256', '4be1…9a07']] }
    ]
  },
  api: {
    id: 'CASE-2106', title: 'Sync job getting 403s', customer: 'Northstar', resource: 'INT-1907', plan: 'Business · monthly', scope: 'tenant=northstar',
    run: 'R-7740',
    message: {
      from: 'Ola Berg <ola@northstar.example>', at: 'Mon 09:02',
      text: 'Our nightly sync started failing with 403 Forbidden around 2am. Nothing changed on our side. Did you revoke something?'
    },
    log: [
      ['09:44:11', 'run', 'created · scope tenant=northstar case=CASE-2106', ''],
      ['09:44:11', 'tool', 'get_case_context(CASE-2106)', 'ok · 11 ms'],
      ['09:44:12', 'tool', 'get_integration_status(INT-1907)', 'ok → EV-201'],
      ['09:44:12', 'tool', 'list_api_denials(INT-1907, 24h)', '38 rows → EV-202'],
      ['09:44:13', 'final', 'tool-free pass · cites EV-201 EV-202', 'citations ok'],
      ['09:44:13', 'policy', 'denials present ∧ no repair runbook for auth scopes', 'HANDOFF']
    ],
    outcome: 'HANDOFF',
    diagnosis: [
      'The integration is ', ['still connected', 'EV-201'], ', but ', ['38 requests were denied with 403 since 02:00, all on scope reports:write', 'EV-202'],
      '. The records show the denials, not why the scope stopped being granted.'
    ],
    policy: 'Changing integration permissions is outside what ResolveOps may propose, so the case goes to a person.',
    handoff: 'Assigned to the integrations owner with both snapshots attached. Suggested question for the customer: did an admin edit the app\'s scopes around 02:00?',
    evidence: [
      { id: 'EV-201', kind: 'integration status', rows: [['id', 'INT-1907'], ['state', 'connected'], ['scopes', 'reports:read']] },
      { id: 'EV-202', kind: 'api denials · 24h', rows: [['count', '38'], ['status', '403'], ['first', '02:00:14'], ['scope', 'reports:write']] }
    ]
  }
};

const $ = (id) => document.getElementById(id);
const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
let active = 'subscription';
let timers = [];
let countdown = null;

function clearTimers() { timers.forEach(clearTimeout); timers = []; clearInterval(countdown); countdown = null; }
function el(tag, cls, text) { const n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; }
function setStatus(text, kind) { const s = $('case-status'); s.textContent = text; s.className = 'pill ' + (kind || ''); }

function renderMessage(m) {
  const q = $('message'); q.replaceChildren();
  const head = el('div', 'msg-head'); head.append(el('b', null, m.from), el('span', 'muted', m.at));
  q.append(head, el('p', null, m.text));
}

function renderEvidence(items, upto) {
  const list = $('ev-list'); list.replaceChildren();
  const shown = items.slice(0, upto);
  $('ev-count').textContent = String(shown.length);
  if (!shown.length) { list.append(el('p', 'empty', 'Snapshots stored by the run show up here. The diagnosis can only cite these IDs.')); return; }
  shown.forEach((item) => {
    const card = el('article', 'ev'); card.id = 'ev-' + item.id;
    const head = el('div', 'ev-head'); head.append(el('span', 'mono', item.id), el('small', null, item.kind));
    const dl = el('dl', 'kv mono');
    item.rows.forEach(([k, v]) => { dl.append(el('dt', null, k), el('dd', null, v)); });
    card.append(head, dl); list.append(card);
  });
}

function select(key) {
  clearTimers();
  active = key;
  const c = cases[key];
  document.querySelectorAll('.ticket').forEach((b) => { const on = b.dataset.case === key; b.classList.toggle('active', on); b.setAttribute('aria-pressed', String(on)); });
  $('case-id').textContent = c.id; $('case-title').textContent = c.title;
  $('f-customer').textContent = c.customer; $('f-resource').textContent = c.resource; $('f-plan').textContent = c.plan; $('f-scope').textContent = c.scope;
  setStatus('open');
  renderMessage(c.message);
  ['log-block', 'diagnosis-block', 'repair-block', 'handoff-block'].forEach((id) => { $(id).hidden = true; });
  $('run-button').disabled = false; $('run-button').textContent = 'Run investigation';
  renderEvidence(c.evidence, 0);
}

function evidenceIndexFor(line, c) {
  const m = line[3].match(/EV-\d+/); return m ? c.evidence.findIndex((e) => e.id === m[0]) + 1 : 0;
}

function run() {
  clearTimers();
  const c = cases[active];
  $('run-button').disabled = true; $('run-button').textContent = 'Running…';
  ['diagnosis-block', 'repair-block', 'handoff-block'].forEach((id) => { $(id).hidden = true; });
  renderEvidence(c.evidence, 0);
  setStatus('investigating', 'busy');
  $('run-id').textContent = c.run; $('run-state').textContent = 'running…';
  const log = $('log'); log.replaceChildren(); $('log-block').hidden = false;
  const step = reduce ? 0 : 420;
  let shownEv = 0;
  c.log.forEach((line, i) => {
    timers.push(setTimeout(() => {
      const li = el('li', 'k-' + line[1]);
      li.append(el('time', null, line[0]), el('span', 'kind', line[1]), el('span', 'what', line[2]), el('span', 'res', line[3]));
      log.append(li);
      const n = evidenceIndexFor(line, c);
      if (n > shownEv) { shownEv = n; renderEvidence(c.evidence, n); }
    }, step * (i + 1)));
  });
  timers.push(setTimeout(() => finish(c), step * (c.log.length + 1)));
}

function finish(c) {
  $('run-state').textContent = 'completed · ' + c.log.filter((l) => l[1] === 'tool').length + ' tool calls';
  $('run-button').disabled = false; $('run-button').textContent = 'Run again';
  const out = $('outcome'); out.textContent = c.outcome; out.className = 'outcome ' + (c.outcome === 'HANDOFF' ? 'warn' : 'ok');
  const d = $('diagnosis'); d.replaceChildren();
  c.diagnosis.forEach((part) => {
    if (typeof part === 'string') { d.append(part); return; }
    const [text, ev] = part;
    const span = el('span', 'cited', text);
    const ref = el('button', 'cite mono', ev); ref.type = 'button'; ref.title = 'Show ' + ev;
    const hl = (on) => { const card = $('ev-' + ev); if (card) card.classList.toggle('lit', on); span.classList.toggle('lit', on); };
    [span, ref].forEach((n) => { n.addEventListener('mouseenter', () => hl(true)); n.addEventListener('mouseleave', () => hl(false)); });
    ref.addEventListener('click', () => { const card = $('ev-' + ev); if (card) { card.scrollIntoView({ behavior: reduce ? 'auto' : 'smooth', block: 'nearest' }); card.classList.remove('flash'); void card.offsetWidth; card.classList.add('flash'); } });
    d.append(span, ' ', ref);
  });
  $('policy').textContent = c.policy;
  $('diagnosis-block').hidden = false;
  if (c.outcome === 'PROPOSE_REPAIR') {
    setStatus('awaiting approval', 'busy');
    $('proposal-id').textContent = 'P-311';
    $('change').textContent = c.change;
    $('step-approve').className = ''; $('step-execute').className = '';
    $('approve').disabled = false; $('approve').textContent = 'Approve as j.lee';
    $('execute').disabled = true;
    $('receipt').hidden = true;
    $('repair-block').hidden = false;
    let left = 15 * 60;
    const tick = () => { const m = Math.floor(left / 60), s = String(left % 60).padStart(2, '0'); $('expiry').textContent = `expires in ${m}:${s}`; left -= 1; };
    tick(); countdown = setInterval(tick, 1000);
  } else {
    setStatus('handed off', 'warn');
    $('handoff').textContent = c.handoff;
    $('handoff-block').hidden = false;
  }
}

$('approve').addEventListener('click', () => {
  $('step-approve').className = 'done';
  $('approve').disabled = true; $('approve').textContent = 'Approved by j.lee';
  $('execute').disabled = false;
  setStatus('approved', 'busy');
});

$('execute').addEventListener('click', () => {
  clearInterval(countdown); countdown = null;
  $('step-execute').className = 'done';
  $('execute').disabled = true; $('execute').textContent = 'Executed';
  $('expiry').textContent = 'used';
  const r = $('receipt');
  r.textContent = 're-check  permission ok · version 7 = 7 · not expired\nUPDATE 1  subscription SUB-8042 → active (v8)\nreceipt   rcpt_9c2e41 · approved j.lee · executed m.chen\n(simulated — this page writes nothing)';
  r.hidden = false;
  setStatus('resolved', 'ok');
});

document.querySelectorAll('.ticket').forEach((b) => b.addEventListener('click', () => select(b.dataset.case)));
$('run-button').addEventListener('click', run);
select(active);
