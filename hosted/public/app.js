import { icon, seal } from './icons.js';

const app = document.querySelector('#app');
const dialog = document.querySelector('#dialog');
const apiOrigin = document.querySelector('meta[name="hub-api-origin"]')?.content ?? '';
const media = matchMedia('(max-width: 820px)');
const officeIcons = { registrar: 'landmark', library: 'book', accounting: 'wallet', 'student-affairs': 'users' };
const officeNames = {
  registrar: 'Registrar’s Office', library: 'College Library',
  accounting: 'Accounting / Cashier', 'student-affairs': 'Student Affairs Office',
};
const navigation = {
  student: { dashboard: ['Dashboard', 'grid'], clearance: ['My Clearance', 'clipboard'], activity: ['Activity', 'history'] },
  staff: { queue: ['Review queue', 'clipboard'] },
  admin: { overview: ['Overview', 'grid'], accounts: ['Accounts', 'users'], imports: ['Import logs', 'clipboard'], audit: ['Audit trail', 'history'] },
};
const status = {
  CLEARED: { label: 'Cleared', color: 'cleared', icon: 'circleCheck' },
  HOLD: { label: 'On hold', color: 'action', icon: 'circleAlert' },
};
let config = {};
let user = null;
let payload = null;
let deadline = null;
let menuOpen = false;
let filter = 'all';
let query = '';
let currentPage = '';
let loadSequence = 0;
let toastTimer;
let dialogTrigger;
let studentSlip;
let installPrompt;
let verifiedToken = '';
let catalog;
let programQuery = '';
let busy = false;
let loadError = '';
let coursePasswords;

const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (character) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[character]));
const readDate = (value, dateOnly = false) => {
  if (!value) return '—';
  const date = new Date(dateOnly ? `${value}T00:00:00+08:00` : value);
  return new Intl.DateTimeFormat('en-PH', {
    timeZone: 'Asia/Manila', year: 'numeric', month: 'short', day: 'numeric',
    ...(dateOnly ? {} : { hour: 'numeric', minute: '2-digit' }),
  }).format(date);
};
const button = (text, action, glyph, type = 'primary') =>
  `<button type="button" class="button ${type}" data-action="${action}">${glyph ? icon(glyph, 17) : ''}${text}</button>`;

async function api(path, options = {}) {
  const { method = 'GET', data } = options;
  const isForm = data instanceof FormData;
  let response;
  try {
    response = await fetch(`${apiOrigin}/api${path}`, {
      method, headers: data === undefined || isForm ? {} : { 'Content-Type': 'application/json' },
      body: data === undefined || isForm ? data : JSON.stringify(data), cache: 'no-store', credentials: 'include',
    });
  } catch {
    throw new Error('The Hub is unreachable. Check your connection and try again.');
  }
  if (response.status === 204) return null;
  const body = await response.json().catch(() => null);
  if (body === null && response.status === 401) {
    throw new Error('The Hub service is unavailable. Try reloading this page.');
  }
  if (!response.ok) {
    const error = new Error(body?.error || 'The Hub could not complete the request.');
    error.status = response.status;
    throw error;
  }
  return body;
}

function brand() {
  return `<a href="#" class="brand" aria-label="DNSC Clearance Hub">${seal}<span><strong>Davao del Norte<br>State College</strong><small>E-CLEARANCE HUB</small></span></a>`;
}

function page() {
  const hash = location.hash.slice(1);
  if (hash === 'verify' || hash.startsWith('verify/')) return 'verify';
  if (hash === 'programs') return 'programs';
  if (!user && hash === 'setup' && config.setup_required) return 'setup';
  if (!user) return 'login';
  if (hash === 'help') return 'help';
  const available = navigation[user.role];
  return Object.hasOwn(available, hash) ? hash : Object.keys(available)[0];
}

function heading(title, subtitle, controls = '') {
  return `<div class="page-heading"><div><h1>${title}</h1><p>${subtitle}</p></div>${controls}</div>`;
}

function showToast(message) {
  const toast = document.querySelector('#toast');
  toast.replaceChildren();
  toast.insertAdjacentHTML('afterbegin', icon('circleCheck', 21));
  toast.append(document.createTextNode(message));
  toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toast.hidden = true; }, 4200);
}

function loginScreen() {
  return `<div class="auth-layout">
    <aside class="auth-side" aria-label="Davao del Norte State College">
      ${brand()}
      <div class="auth-intro"><span class="hero-label"><span></span> STUDENT SERVICES · PANABO CITY</span>
        <span class="auth-title">Semester<br>clearance</span>
        <p>Check your status, resolve office holds, and verify your clearance in one place.</p>
      </div>
      <span class="auth-caption">DNSC Main Campus · Panabo City</span>
    </aside>
    <main id="main" class="auth-main" tabindex="-1"><div class="auth-form">
      <div class="auth-mobile-brand">${brand()}</div>
      <p class="section-label">SEMESTER CLEARANCE PORTAL</p>
      <h1>Sign in to the Hub</h1>
      <p class="auth-description">View clearance, review office requests, or run Registrar reports.</p>
<form class="request-fields" id="login-form">
        <label>Email address<input name="email" type="email" autocomplete="username" placeholder="you@example.edu.ph" maxlength="154" required></label>
        <div class="password-field"><label for="hub-password">Password</label><div class="password-control"><input id="hub-password" name="password" type="password" autocomplete="current-password" maxlength="256" placeholder="Enter your password" required><button type="button" class="text-button password-toggle" data-action="password-visibility" aria-controls="hub-password" aria-pressed="false">Show</button></div></div>
        <button class="button primary auth-submit" type="submit">Sign in ${icon('arrow', 17)}</button>
        <p class="form-error" role="alert" hidden></p>
      </form>
      ${config.setup_required ? '<a href="#setup" class="text-link verify-link">Set up the Registrar account</a><br>' : ''}
      ${window.top !== window.self ? '<a class="text-link verify-link" href="./" target="_blank" rel="noopener">Open Hub in a new tab</a><br>' : ''}
      <a href="#verify" class="text-link verify-link">${icon('circleCheck', 16)} Verify a clearance slip ${icon('arrow', 16)}</a>
      <a href="#programs" class="text-link verify-link program-link">${icon('book', 16)} Program offerings</a>

    </div></main>
  </div>`;
}

function item(key, title, glyph) {
  return `<a class="nav-link ${currentPage === key ? 'active' : ''}" href="#${key}" ${currentPage === key ? 'aria-current="page"' : ''}>${icon(glyph, 19)}${title}</a>`;
}

function shell(content) {
  const label = navigation[user.role][currentPage]?.[0] ?? ({ verify: 'Verify slip', programs: 'Program Offerings', help: 'Help Center' }[currentPage]);
  const name = payload?.student?.name || payload?.name || { student: 'Student', staff: 'Office staff', admin: 'Registrar' }[user.role];
  const initials = name.split(/\s+/).filter(Boolean).map((part) => part[0]).slice(0, 2).join('');
  return `<button type="button" class="mobile-scrim" data-action="menu" aria-label="Close navigation" hidden></button>
    <aside class="sidebar" id="sidebar" aria-label="Sidebar">${brand()}
      <nav class="navigation" aria-label="Main navigation">
        <div class="nav-group"><div class="nav-label">WORKSPACE</div>
          ${Object.entries(navigation[user.role]).map(([key, [title, glyph]]) => item(key, title, glyph)).join('')}
          ${user.role !== 'student' ? item('verify', 'Verify slip', 'circleCheck') : ''}
        </div>
        <div class="nav-group"><div class="nav-label">SUPPORT</div>${item('programs', 'Program Offerings', 'book')}${item('help', 'Help Center', 'help')}</div>
      </nav>
      <button type="button" class="student-profile" data-action="profile">
        <span class="avatar">${escapeHtml(initials)}</span><span class="profile-text"><strong>${escapeHtml(name)}</strong>
        <small>${user.role === 'admin' ? 'Admin account' : user.role === 'staff' ? 'Staff account' : 'Student account'}</small></span>${icon('chevron', 15)}
      </button>
    </aside>
    <div class="workspace"><header class="topbar">
      <div class="breadcrumbs"><button type="button" class="icon-button menu-button" data-action="menu" aria-controls="sidebar" aria-expanded="false" aria-label="Toggle navigation">${icon('menu')}</button>
        <span class="breadcrumb-root">${{ student: 'Student Portal', staff: 'Staff Portal', admin: 'Registrar Portal' }[user.role]}</span>
        <span class="breadcrumb-divider">${icon('chevron', 13)}</span><span class="breadcrumb-page">${label}</span>
      </div>
      <div class="top-actions"><div class="term">${icon('calendar', 16)}<span class="term-full">${escapeHtml(config.term)}</span><span class="term-short">AY 2026–2027</span></div></div>
    </header>
    <main class="content" id="main" tabindex="-1">${content}</main>
    <footer class="footer"><span>Davao del Norte State College</span><span>IT312 coursework · Synthetic records</span></footer></div>`;
}

function pill(value, pending = false) {
  const { label, color } = pending ? { label: 'Review requested', color: 'pending' } : status[value];
  return `<span class="pill ${color}"><span></span>${label}</span>`;
}

function officeRows(offices) {
  return offices.length ? offices.map((office) => `<button type="button" class="office-row" data-action="office" data-id="${office.office}">
    <span class="office-icon">${icon(officeIcons[office.office], 18)}</span>
    <span class="office-copy"><strong>${escapeHtml(office.name)}</strong><small>${escapeHtml(office.reason)}</small></span>
    ${pill(office.status)}<span class="row-arrow">${icon('chevron', 15)}</span>
  </button>`).join('') : '<p class="empty-state">No offices match this filter.</p>';
}

function activityRows(items) {
  return items.length ? items.map((entry) => {
    const event = entry.action === 'CLEARED' ? 'Clearance approved' : entry.action === 'HOLD' ? 'Office placed a hold' : 'Review requested';
    return `<div class="activity-row"><span class="timeline-icon ${status[entry.action]?.color || 'pending'}">${icon(status[entry.action]?.icon || 'send', 15)}</span>
      <span class="activity-copy"><strong>${event} · ${escapeHtml(officeNames[entry.office] || 'Clearance Hub')}</strong>
      <span>${escapeHtml(entry.detail)}</span><time datetime="${escapeHtml(entry.occurred)}">${readDate(entry.occurred)}</time></span></div>`;
  }).join('') : '<p class="empty-state">No clearance activity yet.</p>';
}

function stat(value, title, description, color, glyph, action = '') {
  const content = `<span class="stat-icon ${color}">${icon(glyph, 23)}</span><span class="stat-content">
    <span class="stat-label">${title}</span><strong>${value}</strong><small>${description}</small></span>
    ${action ? `<span class="stat-arrow">${icon('arrow', 16)}</span>` : ''}`;
  return action ? `<button type="button" class="stat" data-action="office-filter" data-id="${action}">${content}</button>` : `<div class="stat">${content}</div>`;
}

function studentActions() {
  return payload.overall === 'CLEARED' ? button('Get clearance slip', 'slip', 'circleCheck') : button('Request a review', 'request', 'plus');
}

function dashboard() {
  const { student, offices, activity, overall } = payload;
  const cleared = offices.filter((office) => office.status === 'CLEARED').length;
  const pending = offices.filter((office) => office.review_pending).length;
  const percent = Math.round(100 * cleared / offices.length);
  const deadlineText = deadline ? `Deadline ${readDate(deadline.date, true)}${deadline.cached_fallback ? ' · Cached holiday calendar' : ''}` : 'Deadline unavailable';
  return `${heading('Clearance dashboard', 'Track your requirements and approvals for the current semester.', studentActions())}
    <section class="hero" aria-labelledby="hero-title"><div class="hero-content">
      <div class="hero-label"><span></span> SEMESTER CLEARANCE</div>
      <h2 id="hero-title">Welcome back, ${escapeHtml(student.name.split(' ')[0])}!</h2>
      <p>${icon('calendar', 14)} ${deadlineText}  ·  Overall ${status[overall].label.toLowerCase()}</p>
      <div class="progress-area"><div class="progress-label"><span>${cleared} of ${offices.length} offices cleared</span><strong>${percent}%</strong></div>
        <progress class="native-progress" value="${cleared}" max="${offices.length}" aria-label="Clearance progress"></progress></div>
    </div><span class="campus-credit">DNSC Main Campus · Panabo City</span></section>
    <section class="stats" aria-label="Clearance overview">
      ${stat(cleared, 'Cleared', 'Offices that approved your clearance', 'cleared', 'circleCheck', 'CLEARED')}
      ${stat(offices.length - cleared, 'On hold', 'Offices with an unresolved requirement', 'action', 'circleAlert', 'HOLD')}
      ${stat(pending, 'In review', 'Requests awaiting a staff decision', 'pending', 'clock', 'review')}
    </section>
    <div class="dashboard-grid"><section class="panel office-panel"><div class="panel-heading"><div><h2>Office clearances</h2><p>Check your status with each campus office.</p></div><a class="text-link" href="#clearance">View all ${icon('arrow', 16)}</a></div>
      <div class="office-list">${officeRows(offices)}</div></section>
    <div class="dashboard-aside"><section class="panel activity-panel"><div class="panel-heading"><div><h2>Recent activity</h2><p>Updates on your clearance.</p></div></div>
      <div class="activity-list">${activityRows(activity.slice(0, 3))}</div><a class="text-link activity-link" href="#activity">View activity history ${icon('arrow', 16)}</a></section>
    <aside class="help-card"><span class="help-icon">${icon('message', 20)}</span><div><h2>Need help?</h2><p>Find answers about your clearance.</p><a class="text-link" href="#help">Visit Help Center ${icon('arrow', 15)}</a></div></aside></div></div>`;
}

function matchesOffice(office) {
  return filter === 'all' || (filter === 'review' ? office.review_pending : office.status === filter);
}

function filters(items) {
  return `<div class="filters" aria-label="Filter by status">${items.map(([id, label]) =>
    `<button type="button" class="filter-button" data-action="filter" data-id="${id}" aria-pressed="${filter === id}">${label}</button>`).join('')}</div>`;
}

function studentClearance() {
  return `${heading('My clearance', 'See why an office put your clearance on hold and request a review.', studentActions())}
    <section class="panel clearance-panel" aria-label="Office clearances">
      <div class="clearance-tools">${filters([['all', 'All offices'], ['CLEARED', 'Cleared'], ['HOLD', 'On hold'], ['review', 'In review']])}</div>
      <div class="office-list">${officeRows(payload.offices.filter(matchesOffice))}</div>
    </section>`;
}

function activity() {
  return `${heading('Activity history', 'Review your office decisions and requests.')}<section class="panel activity-page" aria-label="Clearance activity">
    <div class="panel-heading"><h2>All updates</h2></div><div class="activity-list">${activityRows(payload.activity)}</div></section>`;
}

function queueRows() {
  const entries = payload.students.filter((row) => matchesOffice(row) &&
    (row.name.toLowerCase().includes(query.toLowerCase().trim()) || row.id.includes(query.trim())));
  if (!entries.length) return '<p class="empty-state">No students match your search and filter.</p>';
  return entries.map((row) => `<button type="button" class="office-row queue-row" data-action="decision" data-id="${row.id}">
    <span class="office-icon">${icon('user', 18)}</span><span class="office-copy"><strong>${escapeHtml(row.name)}</strong><small>${row.id} · ${escapeHtml(row.program)}</small></span>
    ${pill(row.status, row.review_pending)}<span class="row-arrow">${icon('chevron', 15)}</span></button>`).join('');
}

function staffQueue() {
  const { students, name } = payload;
  const holds = students.filter((student) => student.status === 'HOLD').length;
  const reviews = students.filter((student) => student.review_pending).length;
  return `${heading('Review queue', `${escapeHtml(name)} · Review office records and record clearance decisions.`)}
    <section class="stats role-stats" aria-label="Queue summary">
      ${stat(students.length, 'Active students', 'From the Registrar roster', 'cleared', 'users')}
      ${stat(holds, 'On hold', 'Students with a hold at this office', 'action', 'circleAlert')}
      ${stat(reviews, 'Review requests', 'Awaiting an office decision', 'pending', 'clock')}
    </section><section class="panel" aria-label="Student records">
      <div class="clearance-tools">${filters([['all', 'All students'], ['HOLD', 'On hold'], ['CLEARED', 'Cleared'], ['review', 'In review']])}
        <label class="search-field">${icon('search', 17)}<input id="queue-search" type="search" placeholder="Search name or ID" value="${escapeHtml(query)}" aria-label="Search name or ID"></label></div>
      <div class="office-list" id="queue-rows" aria-live="polite">${queueRows()}</div>
    </section>`;
}

function importRows(items) {
  return items.map((entry) => `<div class="read-row"><div><strong>${escapeHtml(entry.file_name)}</strong><small>${readDate(entry.processed)}</small></div>
    <div class="import-counts"><span class="pill cleared">${entry.accepted} accepted</span><span class="pill action">${entry.rejected} rejected</span></div></div>`).join('')
    || '<p class="empty-state">No exports have been processed.</p>';
}

function adminOverview() {
  return `${heading('Registrar overview', 'Monitor campus-wide clearance and office imports.', `<div class="report-options">${config.registrar_sync ? button('Sync Registrar', 'sync-registrar', 'history', 'secondary') : ''}${button('Import office files', 'upload', 'clipboard')}</div>`)}
    <section class="stats role-stats" aria-label="Clearance summary">
      ${stat(payload.total, 'Active students', 'From the Registrar masterlist', 'cleared', 'users')}
      ${stat(payload.cleared, 'Fully cleared', 'Approved by every campus office', 'cleared', 'circleCheck')}
      ${stat(payload.total - payload.cleared, 'On hold', 'At least one office still on hold', 'action', 'circleAlert')}
    </section>
    <div class="dashboard-grid"><section class="panel"><div class="panel-heading"><div><h2>Holds by office</h2><p>Active students with unresolved requirements.</p></div></div>
      <div class="office-list">${payload.offices.map((office) => `<div class="read-row"><span class="office-icon">${icon(officeIcons[office.office], 18)}</span>
        <div><strong>${escapeHtml(office.name)}</strong></div><span class="pill action">${office.holds} on hold</span></div>`).join('')}</div></section>
    <section class="panel"><div class="panel-heading"><div><h2>Registrar reports</h2><p>Download office and overall statuses with masked student IDs.</p></div></div>
      <div class="report-options">${['csv', 'json', 'xml'].map((format) => apiOrigin
        ? `<button class="button secondary" data-action="report" data-id="${format}" type="button">${icon('clipboard', 17)} ${format.toUpperCase()}</button>`
        : `<a class="button secondary" href="/api/reports?format=${format}">${icon('clipboard', 17)} ${format.toUpperCase()}</a>`).join('')}</div></section></div>
    <section class="panel spaced"><div class="panel-heading"><div><h2>Recent imports</h2><p>Results from the signed course starter exports.</p></div><a class="text-link" href="#imports">Import logs ${icon('arrow', 16)}</a></div>
      <div class="office-list">${importRows(payload.imports)}</div></section>`;
}

function logs() {
  return `${heading('Import logs', 'Review processed exports and find the reason each row or file was rejected.', button('Import office files', 'upload', 'clipboard'))}
    <section class="panel"><div class="panel-heading"><h2>Processed exports</h2></div><div class="office-list">${importRows(payload.imports)}</div></section>
    <section class="panel spaced"><div class="panel-heading"><h2>Rejected records and files</h2></div><div class="office-list">
    ${payload.records.map((record) => `<div class="read-row"><div><strong>${escapeHtml(record.filename)}${record.row_number ? ` · Row ${record.row_number}` : ' · File'}</strong><small>${escapeHtml(record.reason)}</small></div><time>${readDate(record.occurred)}</time></div>`).join('') || '<p class="empty-state">No rejects recorded.</p>'}</div></section>`;
}

function auditLog() {
  return `${heading('Audit trail', 'Review the 100 most recent import, hold, and sign-off events.')}
    <section class="panel"><div class="panel-heading"><h2>Recorded events</h2></div><div class="office-list">
    ${payload.records.map((record) => `<div class="read-row"><div><strong>${escapeHtml(record.action.replaceAll('_', ' ').toLowerCase())}${record.office ? ` · ${officeNames[record.office]}` : ''}${record.student_id ? ` · ${escapeHtml(record.student_id)}` : ''}</strong>
    <small>${escapeHtml(record.actor)} · ${escapeHtml(record.detail)}</small></div><time>${readDate(record.occurred)}</time></div>`).join('') || '<p class="empty-state">No events recorded.</p>'}</div></section>`;
}

function verifyContent() {
  const token = location.hash.startsWith('#verify/') ? location.hash.slice(8) : '';
  return `${heading('Verify a clearance slip', 'Check a signed clearance code against the Hub.')}
    <section class="panel verify-panel"><form id="verify-form" class="request-fields">
      <label>Clearance code<input name="token" value="${escapeHtml(token)}" maxlength="61" spellcheck="false" autocomplete="off" required placeholder="Enter the code on the slip"></label>
      <button class="button primary" type="submit">${icon('circleCheck', 18)} Verify clearance</button>
      <p class="form-error" role="alert" hidden></p><div id="verify-result" aria-live="polite"></div>
    </form></section>`;
}

function help() {
  const questions = [
    ['What does On hold mean?', 'The office has an unresolved requirement or has yet to provide a record. Open the office in My Clearance for the reason.'],
    ['How do I request a review?', 'Open My Clearance, choose an office on hold, and request a review. That office can see your request and record its decision.'],
    ['When can I get a clearance slip?', 'Once every office shows Cleared, open the student dashboard and select Get clearance slip. The verification code is valid for seven days or until clearance changes.'],
    ['How is the deadline calculated?', 'The Hub counts working days after the configured start date and skips weekends and nationwide Philippine holidays from Nager.Date.'],
  ];
  return `${heading('Help Center', 'Find answers to common questions about semester clearance.')}
    <section class="panel help-page"><div class="panel-heading"><h2>Frequently asked questions</h2></div>
    ${questions.map(([question, answer]) => `<details class="faq"><summary>${question}${icon('down', 18)}</summary><p>${answer}</p></details>`).join('')}</section>`;
}

function programGroups() {
  const query = programQuery.trim().toLowerCase();
  const groups = catalog.groups.map((group) => ({
    ...group,
    programs: group.programs.filter(([, code, name]) =>
      [code, name, group.name, group.abbreviation, group.level].some((text) => text.toLowerCase().includes(query))),
  })).filter((group) => group.programs.length);
  if (!groups.length) return '<p class="panel program-empty">No programs match your search.</p>';
  return groups.map((group) => `<section class="panel program-group">
    <div class="panel-heading"><div><h2>${escapeHtml(group.name)}</h2><p>${escapeHtml(group.level)}${group.abbreviation ? ` · ${escapeHtml(group.abbreviation)}` : ''}</p></div>
      <span class="office-icon">${icon('book', 18)}</span></div>
    <ul class="program-list">${group.programs.map(([, code, name]) => `<li><strong>${escapeHtml(name)}</strong><span>${escapeHtml(code)}</span></li>`).join('')}</ul>
  </section>`).join('');
}

function programs() {
  if (loadError) return `<div class="panel error-panel" role="alert"><p>${escapeHtml(loadError)}</p>${button('Try again', 'retry', 'history')}</div>`;
  if (!catalog) return '<p role="status" class="loading">Loading DNSC program offerings…</p>';
  return `${heading('Program offerings', 'Explore the undergraduate and graduate programs listed by Davao del Norte State College.')}
    <div class="program-tools">
      <label class="search-field">${icon('search', 17)}<input id="program-search" type="search" placeholder="Search program, code or institute" value="${escapeHtml(programQuery)}" aria-label="Search programs"></label>
      <a class="text-link" href="${escapeHtml(catalog.source)}" target="_blank" rel="noopener">DNSC program listings ${icon('arrow', 16)}</a>
    </div><div class="program-grid" id="program-results" aria-live="polite">${programGroups()}</div>`;
}

function setupContent() {
  if (apiOrigin) {
    return `${heading('Set up the Registrar account', 'The site owner must sign in once to create the first administrator.')}
      <section class="panel verify-panel"><a class="button primary" href="${apiOrigin}/owner#setup">Continue to owner setup</a></section>`;
  }
  if (config.owner_setup && !config.owner_signed_in) {
    return `${heading('Set up the Registrar account', 'Sign in as the site owner to create the first administrator.')}
      <section class="panel verify-panel"><a class="button primary" href="/signin-with-chatgpt?return_to=%2Fowner%23setup" target="_top">Continue with owner sign-in</a></section>`;
  }
  return `${heading('Set up the Registrar account', 'Choose the email and password for the first administrator.')}
    <section class="panel verify-panel"><form id="setup-form" class="request-fields">
      ${config.owner_setup ? '' : '<label>Setup code<input name="setup_code" type="password" autocomplete="off" required maxlength="128"></label>'}
      <label>Administrator email<input name="email" type="email" autocomplete="username" required maxlength="154"></label>
      <label>Choose a password<input name="password" type="password" minlength="12" maxlength="256" autocomplete="new-password" required></label>
      <button class="button primary" type="submit">Create Registrar account</button>
      <p class="form-error" role="alert" hidden></p>
    </form></section>`;
}

function accountList() {
  return `${heading('Manage accounts', 'Create accounts for students, clearance staff and Registrar administrators.', button('Create account', 'new-account', 'plus'))}
    <section class="panel"><div class="panel-heading"><h2>Portal accounts</h2>${button('Download login sheet', 'course-logins', '', 'secondary')}</div><div class="office-list">
      ${payload.accounts.map((account) => `<div class="read-row"><div><strong>${escapeHtml(account.email)}</strong>
        <small>${escapeHtml(account.student_id || officeNames[account.office] || 'Registrar administration')}</small></div>
        <span class="pill cleared">${escapeHtml(account.role)}</span></div>`).join('')}
    </div></section>`;
}

function addAccount(trigger) {
  openDialog('Create a portal account', `<form id="account-form"><div class="dialog-body request-fields">
    <label>Email address<input name="email" required type="email" maxlength="154" autocomplete="off"></label>
    <label>Initial password<input name="password" type="password" minlength="12" maxlength="256" autocomplete="new-password" required></label>
    <label>Role<select id="account-role" name="role"><option value="student">Student</option><option value="staff">Office staff</option><option value="admin">Administrator</option></select></label>
    <label id="student-field">Student<select name="student_id" required><option value="">Select a student</option>
      ${payload.students.map((student) => `<option value="${escapeHtml(student.id)}">${escapeHtml(student.name)} · ${escapeHtml(student.id)}</option>`).join('')}</select></label>
    <label id="office-field" hidden>Office<select name="office" disabled><option value="">Select an office</option>
      ${Object.entries(payload.offices).map(([id, name]) => `<option value="${id}">${escapeHtml(name)}</option>`).join('')}</select></label>
    <p class="form-error" role="alert" hidden></p></div>
    <div class="dialog-actions">${button('Cancel', 'close', '', 'secondary')}<button class="button primary" type="submit">Save account</button></div></form>`, trigger);
}

function courseLoginsDialog(trigger) {
  openDialog('Download login sheet', `<form id="course-logins-form"><div class="dialog-body request-fields">
    <p>Create any missing course accounts for two sample students and the four campus offices. The Notepad file includes sign-in details for new accounts and email addresses for existing accounts.</p>
    <p>Keep the file private and share each password only with the person using that account.</p>
    <p class="form-error" role="alert" hidden></p></div>
    <div class="dialog-actions">${button('Cancel', 'close', '', 'secondary')}<button class="button primary" type="submit">Create missing accounts and download</button></div></form>`, trigger);
}

function saveDownload(blob, filename) {
  const resource = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = resource;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(resource), 1000);
}

async function downloadCourseLogins() {
  coursePasswords ??= Object.fromEntries(['student', 'cleared', 'affairs', 'library', 'cashier', 'records'].map((slot) => [
    slot, Array.from(crypto.getRandomValues(new Uint8Array(24)), (byte) => byte.toString(16).padStart(2, '0')).join(''),
  ]));
  const passwords = coursePasswords;
  const { accounts, matched, skipped } = await api('/admin/accounts/course-logins', { method: 'POST', data: { passwords } });
  if (coursePasswords !== passwords) return;
  const lines = [
    'DNSC e-Clearance Hub | Online logins',
    `Sign in at ${location.origin}${location.pathname}`,
    'Keep this file private. Share each password only with the person using that account.',
    '',
  ];
  for (const account of accounts) {
    const { email, role, student_id, office } = account;
    const label = role === 'student' ? `Student ${student_id}` : officeNames[office] || 'Registrar administrator';
    const password = matched[email] ? passwords[matched[email]] : 'Use the existing password for this account.';
    lines.push(label, `Email: ${email}`, `Password: ${password}`, '');
  }
  lines.push(...skipped, '');
  saveDownload(new Blob([lines.join('\r\n')], { type: 'text/plain;charset=utf-8' }), 'DNSC-Hub-Logins.txt');
}

function uploadDialog(trigger) {
  openDialog('Import signed office records', `<form id="import-form"><div class="dialog-body request-fields">
    <p>Choose a Library XML or Accounting CSV export and its matching JSON manifest.</p>
    <label>Office export<input type="file" name="export_file" accept=".xml,.csv" required></label>
    <label>Signed manifest<input type="file" name="manifest" accept=".json" required></label>
    <p class="form-error" role="alert" hidden></p></div>
    <div class="dialog-actions">${button('Cancel', 'close', '', 'secondary')}<button type="submit" class="button primary">Import files</button></div></form>`, trigger);
}

function render() {
  app.classList.toggle('guest', !user);
  if (currentPage === 'login') {
    app.innerHTML = loginScreen();
    return;
  }
  if (!user) {
    app.innerHTML = `<header class="guest-top">${brand()}<a class="text-link" href="#">Sign in ${icon('arrow', 18)}</a></header><main id="main" class="content ${currentPage === 'programs' ? 'public-programs' : 'guest-content'}" tabindex="-1">${currentPage === 'programs' ? programs() : currentPage === 'setup' ? setupContent() : verifyContent()}</main>`;
    return;
  }
  const renderers = {
    dashboard, clearance: studentClearance, activity, queue: staffQueue,
    overview: adminOverview, accounts: accountList, imports: logs, audit: auditLog, verify: verifyContent, help, programs,
  };
  const needsData = !['verify', 'help', 'programs'].includes(currentPage);
  const content = loadError ? `<div class="panel error-panel" role="alert"><p>${escapeHtml(loadError)}</p>${button('Try again', 'retry', 'history')}</div>`
    : busy && needsData ? '<p role="status" class="loading">Loading clearance records…</p>'
    : renderers[currentPage]();
  app.innerHTML = shell(content);
  updateMenu();
}

async function load({ focus = false } = {}) {
  const sequence = ++loadSequence;
  const next = page();
  if (next !== currentPage && !(currentPage === 'dashboard' && next === 'clearance')) filter = 'all';
  if (next !== currentPage) {
    query = '';
    programQuery = '';
  }
  currentPage = next;
  menuOpen = false;
  loadError = '';
  busy = !!user && !['verify', 'help', 'programs'].includes(next);
  render();
  try {
    const endpoints = {
      dashboard: '/me/clearance', clearance: '/me/clearance', activity: '/me/clearance',
      queue: '/staff/queue', overview: '/admin/overview', accounts: '/admin/accounts', imports: '/admin/rejects', audit: '/admin/audit',
    };
    if (next === 'programs' && !catalog) {
      const data = await api('/programs');
      if (sequence !== loadSequence) return;
      catalog = data;
    }
    if (user && endpoints[next]) {
      const [data, extra] = await Promise.all([
        api(endpoints[next]),
        next === 'dashboard' ? api('/deadline').catch(() => null)
          : next === 'imports' ? api('/admin/overview') : Promise.resolve(null),
      ]);
      if (sequence !== loadSequence) return;
      payload = next === 'imports' ? { ...data, imports: extra.imports } : data;
      if (next === 'dashboard') deadline = extra;
    }
  } catch (error) {
    if (sequence !== loadSequence) return;
    if (error.status === 401) {
      user = null;
      currentPage = 'login';
    } else {
      loadError = error.message;
    }
  }
  busy = false;
  render();
  if (focus) document.querySelector('#main').focus();
  const verifyForm = document.querySelector('#verify-form');
  const token = verifyForm?.elements.token.value;
  if (token && token !== verifiedToken) {
    verifiedToken = token;
    verifyForm.requestSubmit();
  }
}

function updateMenu() {
  const sidebar = document.querySelector('.sidebar');
  if (!sidebar) return;
  const open = media.matches && menuOpen;
  sidebar.classList.toggle('is-open', open);
  sidebar.inert = media.matches && !open;
  document.querySelector('.workspace').inert = open;
  document.querySelector('.mobile-scrim').hidden = !open;
  document.querySelector('.menu-button').setAttribute('aria-expanded', String(open));
}

function openDialog(title, content, trigger) {
  if (!dialog.open) dialogTrigger = trigger;
  dialog.innerHTML = `<div class="dialog-header"><h2 id="dialog-title">${escapeHtml(title)}</h2>
    <button type="button" class="icon-button" data-action="close" aria-label="Close dialog">${icon('close', 20)}</button></div>${content}`;
  if (!dialog.open) dialog.showModal();
  dialog.querySelector('[data-action="close"]').focus();
}

function requestDialog(trigger, selected) {
  const options = payload.offices.filter((office) => office.status === 'HOLD' && !office.review_pending);
  if (!options.length) {
    openDialog('Request a review', '<div class="dialog-body"><p>There are no offices available for review. Check your office statuses for any open requests.</p></div>', trigger);
    return;
  }
  openDialog('Request a review', `<form id="request-form"><div class="dialog-body request-fields">
    <label>Office<select name="office" required><option value="">Choose an office</option>
      ${options.map((office) => `<option value="${office.office}" ${selected === office.office ? 'selected' : ''}>${escapeHtml(office.name)}</option>`).join('')}</select></label>
    <label>Note <span class="optional">(optional)</span><input name="note" maxlength="250" placeholder="Add a short note for the office"></label>
    <p class="form-error" role="alert" hidden></p></div>
    <div class="dialog-actions">${button('Cancel', 'close', '', 'secondary')}<button type="submit" class="button primary">${icon('send', 16)} Send request</button></div></form>`, trigger);
}

function officeDialog(trigger, id) {
  const office = payload.offices.find((row) => row.office === id);
  if (!office) return;
  openDialog(office.name, `<div class="dialog-body"><div class="detail-status"><span class="office-icon">${icon(officeIcons[id], 19)}</span><strong>Office status</strong>${pill(office.status)}</div>
    <p>${escapeHtml(office.reason)}</p>${office.review_pending ? '<p class="spaced">A review request is awaiting the office’s decision.</p>' : ''}
    ${office.updated ? `<p class="spaced">Updated ${readDate(office.updated)}</p>` : ''}</div>
    <div class="dialog-actions">${button('Close', 'close', '', 'secondary')}${office.status === 'HOLD' && !office.review_pending
      ? `<button type="button" class="button primary" data-action="request" data-id="${id}">Request review</button>` : ''}</div>`, trigger);
}

function decisionDialog(trigger, id, editAffairs = false) {
  const student = payload.students.find((row) => row.id === id);
  if (!student) return;
  const affairs = student.affairs || {};
  const form = editAffairs ? `<label>Organization memberships<input name="memberships" maxlength="180" value="${escapeHtml(affairs.memberships)}"></label>
    <label>Unreturned equipment<input name="unreturned" type="number" min="0" max="99" step="1" required value="${affairs.unreturned || 0}"></label>`
    : `<label>Decision<select name="status"><option value="CLEARED" ${student.status === 'CLEARED' ? 'selected' : ''}>Cleared</option>
      <option value="HOLD" ${student.status === 'HOLD' ? 'selected' : ''}>Hold</option></select></label>
      <label>Reason<input name="reason" required maxlength="250" placeholder="Reason for this decision"></label>`;
  openDialog(editAffairs ? 'Student Affairs record' : 'Record an office decision', `<form id="${editAffairs ? 'affairs-form' : 'decision-form'}" data-id="${id}">
    <div class="dialog-body request-fields"><div class="detail-status"><span class="office-icon">${icon('user', 18)}</span><span><strong>${escapeHtml(student.name)}</strong><br>${id}</span>${pill(student.status)}</div>
    <p>${escapeHtml(student.reason)}</p>${student.review_pending ? `<p><strong>Review request</strong><br>${escapeHtml(student.note || 'No note provided.')}</p>` : ''}
    ${form}<p class="form-error" role="alert" hidden></p></div>
    <div class="dialog-actions">${!editAffairs && payload.office === 'student-affairs' ? `<button class="button secondary" type="button" data-action="affairs" data-id="${id}">Edit office record</button>` : button('Cancel', 'close', '', 'secondary')}
      <button class="button primary" type="submit">Save ${editAffairs ? 'record' : 'decision'}</button></div></form>`, trigger);
}

function profileDialog(trigger) {
  const name = payload?.student?.name || payload?.name || 'Registrar';
  openDialog('Your account', `<div class="dialog-body"><h3>${escapeHtml(name)}</h3><p>${escapeHtml(user.email)}</p>
    ${user.student_id ? `<p>Student ID ${escapeHtml(user.student_id)}</p>` : ''}
    ${user.office ? `<p>${officeNames[user.office]}</p>` : ''}</div>
    <div class="dialog-actions">${installPrompt ? button('Install Hub', 'install', '', 'secondary') : ''}
      ${button('Sign out', 'logout', '', 'primary')}</div>`, trigger);
}

async function signIn(userRecord) {
  if (userRecord) {
    const { user: sessionUser } = await api('/session');
    if (!sessionUser || sessionUser.email !== userRecord.email) {
      throw new Error('This browser blocked the Hub session. Try signing in from an updated Chrome or Edge tab.');
    }
  }
  user = userRecord;
  coursePasswords = undefined;
  payload = null;
  filter = 'all';
  studentSlip = null;
  if (location.hash) history.replaceState(null, '', location.pathname);
  await load({ focus: true });
}

function formError(form, message) {
  const field = form.querySelector('.form-error');
  field.textContent = message;
  field.hidden = false;
}

async function onSubmit(event) {
  const form = event.target;
  if (!(form instanceof HTMLFormElement)) return;
  event.preventDefault();
  const data = Object.fromEntries(new FormData(form));
  const submit = form.querySelector('[type="submit"]');
  const error = form.querySelector('.form-error');
  if (error) error.hidden = true;
  submit.disabled = true;
  try {
    if (form.id === 'login-form') {
      const result = await api('/login', { method: 'POST', data });
      await signIn(result.user);
    } else if (form.id === 'setup-form') {
      const result = await api('/setup', { method: 'POST', data });
      config.setup_required = false;
      await signIn(result.user);
    } else if (form.id === 'account-form') {
      await api('/admin/accounts', { method: 'POST', data });
      dialog.close();
      await load();
      showToast('Portal account created.');
    } else if (form.id === 'course-logins-form') {
      await downloadCourseLogins();
      if (dialog.contains(form)) dialog.close();
      await load();
      showToast('Login sheet downloaded.');
    } else if (form.id === 'import-form') {
      const outcome = await api('/admin/imports', { method: 'POST', data: new FormData(form) });
      if (outcome.status === 'quarantined') {
        formError(form, outcome.reason);
        return;
      }
      dialog.close();
      await load();
      showToast(outcome.status === 'queued' ? 'Upload queued.' : `Export imported. ${outcome.accepted} accepted, ${outcome.rejected} rejected.`);
    } else if (form.id === 'verify-form') {
      const resultNode = document.querySelector('#verify-result');
      resultNode.replaceChildren();
      const result = await api('/slips/verify', { method: 'POST', data });
      resultNode.innerHTML = `<div class="verified"><strong>${icon('circleCheck', 20)} Valid clearance</strong><p>Student ID ${escapeHtml(result.student_id)} · Expires ${readDate(result.expires * 1000)}</p></div>`;
    } else {
      const actions = {
        'request-form': ['/me/requests', 'POST', 'Review request sent.'],
        'decision-form': [`/staff/students/${form.dataset.id}/decision`, 'PUT', 'Office decision saved.'],
        'affairs-form': [`/staff/students/${form.dataset.id}/affairs`, 'PUT', 'Student Affairs record saved.'],
      };
      const [path, method, message] = actions[form.id];
      if (form.id === 'affairs-form') data.unreturned = Number(data.unreturned);
      await api(path, { method, data });
      dialog.close();
      await load();
      showToast(message);
    }
  } catch (reason) {
    formError(form, reason.message);
  } finally {
    submit.disabled = false;
  }
}

document.addEventListener('submit', onSubmit);
dialog.addEventListener('change', (event) => {
  if (event.target.id !== 'account-role') return;
  for (const [selector, active] of [['#student-field', event.target.value === 'student'], ['#office-field', event.target.value === 'staff']]) {
    const label = dialog.querySelector(selector);
    const select = label.querySelector('select');
    label.hidden = !active;
    select.disabled = !active;
    select.required = active;
  }
});
document.addEventListener('input', (event) => {
  if (event.target.id === 'program-search' && currentPage === 'programs') {
    programQuery = event.target.value;
    document.querySelector('#program-results').innerHTML = programGroups();
    return;
  }
  if (event.target.id !== 'queue-search' || currentPage !== 'queue') return;
  query = event.target.value;
  document.querySelector('#queue-rows').innerHTML = queueRows();
});

document.addEventListener('click', async (event) => {
  const trigger = event.target.closest('[data-action]');
  if (!trigger) return;
  const { action, id } = trigger.dataset;
  if (action === 'reload') { window.location.reload(); return; }
  if (action === 'menu') {
    menuOpen = !menuOpen;
    updateMenu();
    document.querySelector(menuOpen ? '.sidebar .nav-link' : '.menu-button').focus();
    return;
  }
  if (action === 'password-visibility') {
    const input = document.querySelector('#hub-password');
    const showing = input.type === 'password';
    input.type = showing ? 'text' : 'password';
    trigger.setAttribute('aria-pressed', String(showing));
    trigger.textContent = showing ? 'Hide' : 'Show';
    return;
  }
  if (action === 'close') return dialog.close();
  if (action === 'new-account') return addAccount(trigger);
  if (action === 'course-logins') return courseLoginsDialog(trigger);
  if (action === 'upload') return uploadDialog(trigger);
  if (action === 'profile') return profileDialog(trigger);
  if (action === 'office') return officeDialog(trigger, id);
  if (action === 'request') return requestDialog(trigger, id);
  if (action === 'decision') return decisionDialog(trigger, id);
  if (action === 'affairs') return decisionDialog(trigger, id, true);
  if (action === 'retry') return load({ focus: true });
  if (action === 'office-filter') {
    filter = id;
    location.hash = 'clearance';
    return;
  }
  if (action === 'filter') {
    filter = id;
    if (currentPage === 'queue') {
      document.querySelector('#queue-rows').innerHTML = queueRows();
      for (const item of document.querySelectorAll('.filter-button')) item.setAttribute('aria-pressed', String(item === trigger));
    } else {
      render();
      document.querySelector(`.filter-button[data-id="${id}"]`).focus();
    }
    return;
  }
  trigger.disabled = true;
  try {
    if (action === 'logout') {
      await api('/session', { method: 'DELETE' });
      dialog.close();
      await signIn(null);
    } else if (action === 'report') {
      const response = await fetch(`${apiOrigin}/api/reports?format=${id}`, { credentials: 'include', cache: 'no-store' });
      if (!response.ok) throw new Error('The report could not be downloaded. Sign in and try again.');
      saveDownload(await response.blob(), `clearance-report.${id}`);
    } else if (action === 'sync-registrar') {
      const result = await api('/admin/sync', { method: 'POST', data: {} });
      await load();
      showToast(`Registrar synchronized. ${result.roster} active students.`);
    } else if (action === 'slip') {
      studentSlip = await api('/me/slips', { method: 'POST', data: {} });
      openDialog('Clearance slip', `<div class="dialog-body slip-body"><div class="detail-status"><strong>Student ID ${escapeHtml(studentSlip.student_id)}</strong>${pill('CLEARED')}</div>
        <img src="${studentSlip.qr}" width="200" height="200" alt="QR code for verifying this slip">
        <label>Verification code<input readonly value="${escapeHtml(studentSlip.token)}" aria-label="Verification code"></label>
        <p>Expires ${readDate(studentSlip.expires * 1000)}</p></div>
        <div class="dialog-actions">${button('Close', 'close', '', 'secondary')}${button('Copy code', 'copy', 'clipboard')}</div>`, trigger);
    } else if (action === 'copy') {
      await navigator.clipboard.writeText(studentSlip.token);
      trigger.textContent = 'Copied';
    } else if (action === 'install') {
      await installPrompt.prompt();
      installPrompt = null;
      dialog.close();
    }
  } catch (error) {
    openDialog('Action unavailable', `<div class="dialog-body"><p role="alert">${escapeHtml(error.message)}</p></div>`, trigger);
  } finally {
    trigger.disabled = false;
  }
});

document.querySelector('.skip-link').addEventListener('click', (event) => {
  event.preventDefault();
  document.querySelector('#main').focus();
});
dialog.addEventListener('close', () => {
  if (dialogTrigger?.isConnected) dialogTrigger.focus();
  else document.querySelector('#main')?.focus();
  dialogTrigger = null;
});
document.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape' || dialog.open || !menuOpen) return;
  menuOpen = false;
  updateMenu();
  document.querySelector('.menu-button').focus();
});
media.addEventListener('change', () => { menuOpen = false; updateMenu(); });
window.addEventListener('hashchange', () => {
  if (dialog.open) dialog.close();
  window.scrollTo(0, 0);
  load({ focus: true });
});
window.addEventListener('beforeinstallprompt', (event) => {
  event.preventDefault();
  installPrompt = event;
});
if ('serviceWorker' in navigator) navigator.serviceWorker.register('./sw.js').catch(() => {});

try {
  const [settings, session] = await Promise.all([api('/config'), api('/session')]);
  config = settings;
  user = session.user;
  await load();
} catch (error) {
  app.classList.add('guest');
  app.innerHTML = `<main class="content guest-content" id="main" tabindex="-1"><div class="panel error-panel" role="alert">
     <h1>DNSC Clearance Hub</h1><p>${escapeHtml(error.message)}</p><button class="button secondary" type="button" data-action="reload">Reload page</button></div></main>`;
}
