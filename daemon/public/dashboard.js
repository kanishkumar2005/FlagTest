'use strict';

const byId = id => document.getElementById(id);
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const state = {projects: [], flagRows: new Map(), probe: undefined, results: [], job: null,
  history: [], revision: 0, reportRevision: 0, busy: false, inspected: null, chart: null};
const terminal = new Set(['completed', 'failed', 'cancelled']);
const statusLabels = {
  passed: 'Passed', failed: 'Failed', error: 'Error', queued: 'Queued', running: 'Running',
  completed: 'Completed', cancelled: 'Cancelled', restored: 'Restored', verified: 'Verified',
  failed_restore: 'Restoration failed', pending: 'Pending', not_needed: 'Unchanged',
  recovery_required: 'Recovery required', unverified: 'Unverified',
};
const statusTones = {passed: 'good', failed: 'bad', error: 'warn', completed: 'good',
  restored: 'good', verified: 'good', failed_restore: 'bad', recovery_required: 'warn',
  pending: 'warn', running: 'warn'};
const jsonFields = {
  steps: {
    empty: 'Add your test steps.',
    check(definition) {
      if (!Array.isArray(definition?.steps) || !definition.steps.length) {
        return 'Enter an object with a non-empty "steps" array.';
      }
      const index = definition.steps.findIndex(step => typeof step?.action !== 'string' || !step.action.trim());
      return index === -1 ? '' : `Step ${index + 1} needs an "action" string.`;
    },
  },
  datasets: {
    empty: 'Add at least one input dataset.',
    check(datasets) {
      if (!Array.isArray(datasets) || !datasets.length) {
        return 'Enter a non-empty array of objects, such as [{"quantity": 1}].';
      }
      const index = datasets.findIndex(dataset => !dataset || typeof dataset !== 'object' || Array.isArray(dataset));
      return index === -1 ? '' : `Dataset ${index + 1} must be a JSON object.`;
    },
  },
  candidates: {
    empty: 'Add at least one candidate value.',
    check(values) {
      return Array.isArray(values) && values.length ? '' : 'Enter a non-empty JSON array, such as [true, false].';
    },
  },
};

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function badge(status) {
  return element('span', `status-badge ${statusTones[status] ?? ''}`, statusLabels[status] ?? '—');
}

function notice(message, tone = '') {
  const node = byId('notice');
  node.hidden = !message;
  node.textContent = message;
  node.className = `notice ${tone}`;
}

async function api(path, body) {
  const options = {signal: AbortSignal.timeout(10_000)};
  if (body !== undefined) {
    options.method = 'POST';
    options.headers = {'Content-Type': 'application/json'};
    options.body = JSON.stringify(body);
  }
  const response = await fetch(path, options);
  const payload = await response.json();
  if (!response.ok) throw new Error(payload.error?.message ?? `Request failed (HTTP ${response.status})`);
  return payload;
}

function feedback(error) {
  notice(error.message || 'The request failed. Check the connection and try again.', 'bad');
}

function setConnection(id, label, text, tone) {
  const indicator = byId(id);
  indicator.replaceChildren(element('span', 'dot'), document.createTextNode(`${label} · ${text}`));
  indicator.className = `connection ${tone}`;
}

function isRunning() {
  return state.job && !terminal.has(state.job.status);
}

async function refreshConnections() {
  const [health, upstream] = await Promise.allSettled([api('/health'), api('/api/connections')]);
  const ready = health.status === 'fulfilled' && health.value.status === 'ok';
  setConnection('daemon-connection', 'FlagTest', ready ? 'Ready' : 'Unavailable', ready ? 'good' : 'bad');
  const flagsmith = upstream.status === 'fulfilled' && upstream.value.flagsmith.connected;
  const selenium = upstream.status === 'fulfilled' && upstream.value.selenium.connected;
  setConnection('flagsmith-connection', 'Flagsmith', flagsmith ? 'Ready' : 'Unavailable', flagsmith ? 'good' : 'bad');
  const busy = !selenium && upstream.status === 'fulfilled' && isRunning();
  setConnection('selenium-connection', 'Selenium', selenium ? 'Ready' : busy ? 'Busy' : 'Unavailable',
    selenium ? 'good' : busy ? 'warn' : 'bad');
  const pending = upstream.status === 'fulfilled' ? upstream.value.recoveryEnvironmentIds : [];
  const recovery = byId('recovery-warning');
  recovery.hidden = !pending.length;
  recovery.className = 'notice warn';
  recovery.textContent = pending.length ? `Recovery required for environment ${pending.join(', ')}. Resolve the saved snapshot before starting another job there.` : '';
}

function setOptions(select, items, prompt, selected) {
  select.replaceChildren(new Option(prompt, ''), ...items.map(item => new Option(item.name, item.id)));
  select.value = selected ? String(selected) : '';
}

function setFlags(flags, selections = {}) {
  state.flagRows.clear();
  const container = byId('flag-options');
  container.replaceChildren();
  for (const [index, {name}] of flags.entries()) {
    const row = element('div', 'flag-option');
    const label = element('label', 'code');
    const selected = element('input', 'form-check-input');
    selected.type = 'checkbox';
    selected.checked = Object.hasOwn(selections, name);
    label.append(selected, document.createTextNode(name));
    const values = element('input', 'form-control code');
    values.type = 'text';
    values.id = `candidate-${index}`;
    values.dataset.jsonInput = '';
    values.spellcheck = false;
    values.autocapitalize = 'off';
    values.value = JSON.stringify(selected.checked ? selections[name] : [true, false]);
    values.setAttribute('aria-label', `Candidate values for ${name}`);
    const error = element('p', 'field-error');
    error.id = `${values.id}-error`;
    error.hidden = true;
    error.setAttribute('aria-live', 'polite');
    values.setAttribute('aria-describedby', `candidate-hint ${error.id}`);
    values.disabled = !selected.checked;
    selected.addEventListener('change', () => { values.disabled = !selected.checked; });
    row.append(label, values, error);
    container.append(row);
    state.flagRows.set(name, {selected, values});
  }
  if (!flags.length) container.append(element('span', 'muted', 'No feature flags in this environment.'));
}

async function loadEnvironments(projectId, selectedId, selections) {
  const revision = ++state.revision;
  setOptions(byId('environment'), [], 'Select environment');
  setFlags([]);
  updateEstimate();
  if (!projectId) return;
  const {environments} = await api(`/api/projects/${projectId}/environments`);
  if (revision !== state.revision) return;
  const id = selectedId ?? environments[0]?.id;
  setOptions(byId('environment'), environments, 'Select environment', id);
  if (id) await loadFlags(id, selections, revision);
}

async function loadFlags(environmentId, selections, revision = ++state.revision) {
  setFlags([]);
  updateEstimate();
  if (!environmentId) return;
  const {flags} = await api(`/api/environments/${environmentId}/flags`);
  if (revision !== state.revision) return;
  setFlags(flags, selections);
  updateEstimate();
}

function showJsonError(input, message) {
  const feedback = byId(`${input.id}-error`);
  input.setAttribute('aria-invalid', String(Boolean(message)));
  feedback.hidden = !message;
  if (feedback.textContent !== message) feedback.textContent = message;
}

function readJsonField(input, {empty, check}) {
  if (!input.value.trim()) {
    showJsonError(input, input.dataset.edited ? empty : '');
    return undefined;
  }
  let value;
  try {
    value = JSON.parse(input.value);
  } catch (error) {
    const location = error.message.match(/line (\d+) column (\d+)/);
    showJsonError(input, location ? `Invalid JSON at line ${location[1]}, column ${location[2]}.`
      : 'Invalid JSON. Check quotes, commas, and brackets.');
    return undefined;
  }
  const message = check(value);
  showJsonError(input, message);
  return message ? undefined : value;
}

function executionInput() {
  const definition = readJsonField(byId('steps'), jsonFields.steps);
  const datasets = readJsonField(byId('datasets'), jsonFields.datasets);
  const selections = [];
  let count = datasets ? BigInt(datasets.length) : null;
  for (const [name, {selected, values}] of state.flagRows) {
    if (!selected.checked) {
      showJsonError(values, '');
      continue;
    }
    const list = readJsonField(values, jsonFields.candidates);
    if (!list) {
      count = null;
      continue;
    }
    selections.push([name, list]);
    if (count !== null) count *= BigInt(list.length);
  }
  return {definition, datasets, flags: Object.fromEntries(selections), count};
}

function updateEstimate() {
  const button = byId('run-test');
  const estimate = byId('estimate');
  const limit = Number(byId('max-executions').value);
  const {count, definition} = executionInput();
  const validLimit = Number.isSafeInteger(limit) && limit > 0;
  const excessive = validLimit && count !== null && count > BigInt(limit);
  estimate.textContent = excessive ? `${count} (limit ${limit})` : count?.toString() ?? '—';
  estimate.classList.toggle('bad', excessive);
  button.disabled = state.busy || Boolean(isRunning()) || !byId('environment').value
    || !byId('target-url').value || !definition || count === null || !validLimit || excessive;
}

function jobInput() {
  const {definition, datasets, flags, count} = executionInput();
  if (!definition || count === null) throw new Error('Fix the highlighted JSON fields before starting the test.');
  const input = {targetUrl: byId('target-url').value.trim(), environmentId: Number(byId('environment').value),
    flags, datasets, steps: definition.steps, maxExecutions: Number(byId('max-executions').value)};
  const probe = byId('probe-url').value.trim();
  if (probe) input.probe = {...state.probe, url: probe};
  return input;
}

async function loadDemo() {
  state.busy = true;
  byId('load-demo').disabled = true;
  updateEstimate();
  try {
    const demo = await api('/api/examples/cart');
    if (!state.projects.length) await loadProjects();
    const project = state.projects.find(item => item.name === 'FlagTest Demo');
    if (!project) throw new Error('The demo project is unavailable.');
    byId('project').value = String(project.id);
    await loadEnvironments(project.id, demo.environmentId, demo.flags);
    byId('target-url').value = demo.targetUrl;
    byId('steps').value = JSON.stringify({steps: demo.steps}, null, 2);
    byId('datasets').value = JSON.stringify(demo.datasets, null, 2);
    byId('max-executions').value = demo.maxExecutions;
    state.probe = demo.probe;
    byId('probe-url').value = demo.probe?.url ?? '';
    byId('demo-status').hidden = false;
    notice('');
  } catch (error) {
    feedback(error);
  } finally {
    state.busy = false;
    byId('load-demo').disabled = false;
    updateEstimate();
  }
}

async function loadProjects() {
  const {projects} = await api('/api/projects');
  state.projects = projects;
  setOptions(byId('project'), projects, 'Select project', projects[0]?.id);
  if (projects[0]) await loadEnvironments(projects[0].id);
}

function chartCounts(counts) {
  if (!window.Chart) return;
  const values = [counts.passed, counts.failed, counts.error];
  values.push(values.every(value => value === 0) ? 1 : 0);
  if (!state.chart) {
    state.chart = new window.Chart(byId('result-chart'), {type: 'doughnut',
      data: {datasets: [{data: values, backgroundColor: ['#5ce3ba', '#ff9ea8', '#f4c873', '#344457'], borderWidth: 0}]},
      options: {animation: false, responsive: false, cutout: '72%', events: [],
        plugins: {legend: {display: false}, tooltip: {enabled: false}}}});
  } else {
    state.chart.data.datasets[0].data = values;
    state.chart.update();
  }
}

function drawStatus() {
  const job = state.job;
  const status = job?.status;
  const progress = job?.progress ?? {completed: 0, total: 0};
  const counts = job?.counts ?? {passed: 0, failed: 0, error: 0};
  const restoration = job?.restoration?.status === 'failed' ? 'failed_restore' : job?.restoration?.status;
  const propagation = job?.propagation?.status;
  byId('job-status').className = `status-badge ${statusTones[status] ?? ''}`;
  byId('job-status').textContent = statusLabels[status] ?? 'Idle';
  byId('job-reference').textContent = job ? `Job ${job.jobId.slice(0, 8)}` : 'No job selected';
  byId('progress-count').textContent = `${progress.completed} of ${progress.total} completed`;
  byId('remaining-count').textContent = `${Math.max(0, progress.total - progress.completed)} remaining`;
  byId('run-progress').max = progress.total || 1;
  byId('run-progress').value = progress.completed;
  for (const [key, value] of Object.entries(counts)) {
    const node = byId(`${key}-count`);
    if (node) node.textContent = value;
  }
  for (const [key, value] of [['restoration', restoration], ['propagation', propagation]]) {
    const node = byId(`${key}-status`);
    node.textContent = statusLabels[value] ?? '—';
    node.className = statusTones[value] ?? '';
  }
  const cancel = byId('cancel-job');
  cancel.hidden = !isRunning();
  cancel.disabled = Boolean(job?.cancellationRequested);
  cancel.textContent = job?.cancellationRequested ? 'Cancelling…' : 'Cancel';
  if (job?.error?.message) notice(job.error.message, 'bad');
  else if (job?.restoration?.errorMessage) notice(job.restoration.errorMessage, 'warn');
  chartCounts(counts);
  updateEstimate();
}

function valueText(value) {
  return value == null ? '—' : typeof value === 'object' ? JSON.stringify(value) : String(value);
}

function durationText(value) {
  return Number.isFinite(value) ? (value / 1000).toFixed(2) + ' s' : '—';
}

function safeScreenshot(result) {
  const jobId = state.job?.jobId;
  const id = result.screenshot?.id;
  if (uuid.test(jobId ?? '') && uuid.test(id ?? '')) {
    const path = `/api/jobs/${jobId}/artifacts/${id}`;
    if (path === result.screenshot.url) return path;
  }
  return '';
}

function inspectExecution(result) {
  state.inspected = result.id;
  const panel = byId('inspection');
  panel.hidden = false;
  const close = element('button', 'btn btn-sm btn-outline-light', 'Close details');
  close.type = 'button';
  close.addEventListener('click', () => {
    state.inspected = null;
    panel.hidden = true;
    drawMatrix();
  });
  const heading = element('div', 'd-flex justify-content-between align-items-center gap-2');
  heading.append(element('h3', '', result.id), close);
  const layout = element('div', 'inspect-layout');
  const input = element('div', 'detail-card', 'Input dataset');
  input.append(element('pre', 'code', JSON.stringify(result.dataset, null, 2)));
  const steps = element('details', 'detail-card');
  steps.append(element('summary', '', 'Step results'));
  const list = element('ol', 'step-list');
  for (const step of result.steps ?? []) {
    const row = element('li');
    row.append(badge(step.status), document.createTextNode(`${step.action} · ${durationText(step.durationMs)}`));
    if (step.expected != null || step.actual != null) {
      row.append(element('div', '', `Expected ${valueText(step.expected)} · Observed ${valueText(step.actual)}`));
    }
    if (step.errorMessage) row.append(element('div', '', step.errorMessage));
    list.append(row);
  }
  if (list.childElementCount) steps.append(list);
  else steps.append(element('p', 'mt-2 mb-0', result.errorMessage ?? 'No browser steps recorded.'));
  layout.append(input, steps);
  panel.replaceChildren(heading, layout);
  if (result.errorMessage) panel.append(element('p', 'mt-2 mb-0 bad', result.errorMessage));
  const screenshot = safeScreenshot(result);
  if (screenshot) {
    const image = element('img', 'failure-image');
    image.alt = `Browser screenshot for ${result.id}`;
    image.src = screenshot;
    const link = element('a', 'd-inline-block mt-2', 'Open full screenshot');
    link.href = screenshot;
    link.target = '_blank';
    link.rel = 'noopener';
    panel.append(image, link);
  } else if (result.screenshotError) {
    panel.append(element('p', 'mt-2 mb-0 warn', result.screenshotError));
  }
  drawMatrix();
  panel.scrollIntoView({block: 'nearest'});
}

function drawMatrix() {
  const results = state.results;
  const columns = [...new Set(results.flatMap(result => Object.keys(result.flags)))];
  const filter = byId('result-filter').value;
  const visible = filter === 'all' ? results : results.filter(result => result.status === filter);
  const header = element('tr');
  for (const [index, name] of ['Outcome', ...columns, 'Input', 'Expected', 'Observed', 'Duration', 'Details'].entries()) {
    const cell = element('th', index > 0 && index <= columns.length ? 'flag-column' : '', name);
    cell.scope = 'col';
    header.append(cell);
  }
  byId('matrix-head').replaceChildren(...(results.length ? [header] : []));
  const body = byId('matrix-body');
  body.replaceChildren();
  for (const result of visible) {
    const row = element('tr', [result.status === 'failed' ? 'failed-row' : '',
      result.status === 'error' ? 'error-row' : '', result.id === state.inspected ? 'active-row' : ''].join(' '));
    row.dataset.outcome = result.status;
    const status = element('td');
    status.append(badge(result.status));
    row.append(status);
    for (const name of columns) {
      const cell = element('td');
      const value = result.flags[name];
      cell.append(element('span', `flag-value ${value === true ? 'good' : ''}`,
        typeof value === 'boolean' ? (value ? 'ON' : 'OFF') : valueText(value)));
      row.append(cell);
    }
    const entries = Object.entries(result.dataset ?? {});
    const input = entries.find(([name]) => name === 'quantity') ?? entries[0];
    const inspect = element('button', 'btn btn-sm btn-outline-light', 'Inspect');
    inspect.type = 'button';
    inspect.setAttribute('aria-label', `Inspect ${result.id}`);
    inspect.addEventListener('click', () => inspectExecution(result));
    const actions = element('td');
    actions.append(inspect);
    row.append(element('td', 'code', input ? `${input[0]} ${valueText(input[1])}` : '—'),
      element('td', 'code', valueText(result.expected)), element('td', 'code', valueText(result.actual)),
      element('td', 'code', durationText(result.durationMs)), actions);
    body.append(row);
  }
  const count = byId('result-count');
  count.textContent = results.length ? `${visible.length} of ${results.length} executions shown` : 'No executions recorded';
  byId('empty-results').hidden = visible.length > 0;
  if (!visible.length && results.length) {
    byId('empty-results').replaceChildren(element('strong', '', 'No matching executions'));
  } else if (!results.length) {
    byId('empty-results').replaceChildren(element('strong', '', 'No test results yet'),
      element('span', '', 'Load the demo or configure a job to compare combinations.'));
  }
}

function drawHistory() {
  const container = byId('history-list');
  container.replaceChildren();
  for (const job of state.history) {
    if (!uuid.test(job.jobId)) continue;
    const button = element('button', 'history-job');
    button.type = 'button';
    if (state.job?.jobId === job.jobId) button.setAttribute('aria-current', 'true');
    const timestamp = job.completedAt ?? job.createdAt;
    const date = new Date(timestamp);
    const time = element('time', '', Number.isNaN(date.getTime()) ? '—' : date.toLocaleString());
    button.append(element('span', 'code', job.jobId.slice(0, 8)), time, badge(job.status));
    button.addEventListener('click', () => viewJob(job.jobId));
    container.append(button);
  }
  if (!container.childElementCount) container.append(element('p', 'muted mb-0', 'No jobs yet.'));
}

async function refreshHistory() {
  const {jobs} = await api('/api/jobs?limit=20');
  state.history = jobs;
  drawHistory();
}

function viewJob(id) {
  if (!uuid.test(id)) return;
  const revision = ++state.reportRevision;
  state.results = [];
  state.inspected = null;
  state.job = {jobId: id, status: 'queued'};
  byId('result-filter').value = 'all';
  byId('inspection').hidden = true;
  drawStatus();
  drawMatrix();
  drawHistory();
  notice('');
  async function poll() {
    try {
      const job = await api(`/api/jobs/${id}`);
      if (revision !== state.reportRevision) return;
      state.job = job;
      drawStatus();
      if (job.progress.completed !== state.results.length) {
        const report = await api(`/api/jobs/${id}/results`);
        if (revision !== state.reportRevision) return;
        state.results = report.results;
        drawMatrix();
      }
      if (terminal.has(job.status)) {
        await Promise.all([refreshHistory(), refreshConnections()]);
        return;
      }
      setTimeout(poll, 850);
    } catch (error) {
      if (revision !== state.reportRevision) return;
      feedback(error);
      setTimeout(poll, 2000);
    }
  }
  void poll();
}

byId('project').addEventListener('change', event => {
  byId('demo-status').hidden = true;
  void loadEnvironments(event.target.value).catch(feedback);
});
byId('environment').addEventListener('change', event => {
  byId('demo-status').hidden = true;
  void loadFlags(event.target.value).catch(feedback);
});
byId('test-form').addEventListener('input', event => {
  if (event.target.matches('[data-json-input]')) event.target.dataset.edited = 'true';
  updateEstimate();
});
for (const button of document.querySelectorAll('[data-format]')) {
  button.addEventListener('click', () => {
    const field = button.dataset.format;
    const input = byId(field);
    input.dataset.edited = 'true';
    const value = readJsonField(input, jsonFields[field]);
    input.focus();
    if (value !== undefined) {
      input.value = JSON.stringify(value, null, 2);
      input.setSelectionRange(0, 0);
      input.scrollTop = 0;
    }
    updateEstimate();
  });
}
byId('load-demo').addEventListener('click', () => void loadDemo());
byId('result-filter').addEventListener('change', drawMatrix);
byId('refresh-history').addEventListener('click', () => void refreshHistory().catch(feedback));
byId('cancel-job').addEventListener('click', async () => {
  const id = state.job?.jobId;
  byId('cancel-job').disabled = true;
  try {
    const job = await api(`/api/jobs/${id}/cancel`, {});
    if (state.job?.jobId === id) {
      state.job = job;
      drawStatus();
    }
  } catch (error) {
    feedback(error);
    drawStatus();
  }
});
byId('test-form').addEventListener('submit', async event => {
  event.preventDefault();
  if (state.busy || isRunning()) return;
  state.busy = true;
  updateEstimate();
  try {
    const {jobId} = await api('/api/jobs', jobInput());
    viewJob(jobId);
  } catch (error) {
    feedback(error);
  } finally {
    state.busy = false;
    updateEstimate();
  }
});

drawStatus();
void refreshConnections();
void loadProjects().catch(feedback);
void refreshHistory().then(() => {
  if (!state.job && state.history[0]) viewJob(state.history[0].jobId);
}).catch(feedback);
setInterval(refreshConnections, 6000);
