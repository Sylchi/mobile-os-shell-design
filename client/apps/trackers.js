import { OrbitElement, html, nothing, define } from '../lib/element.js';
import { icon } from '../lib/icon.js';
import { renderHeader, renderEmpty } from './shared.js';
import { clampProgress, goalPercent, goalProgress, issueProgress } from '../lib/progress.js';
import {
  ISSUE_PRIORITIES,
  ISSUE_STATUSES,
  addGoal,
  addIssue,
  adjustGoal,
  issues,
  progressGoals,
  removeGoal,
  removeIssue,
  setIssueStatus,
  updateGoal,
} from '../stores/trackers.js';

const STATUS_LABELS = {
  open: 'Open',
  doing: 'In progress',
  blocked: 'Blocked',
  done: 'Done',
};

const STATUS_ICONS = {
  open: 'circle-minus',
  doing: 'activity',
  blocked: 'alert-triangle',
  done: 'circle-check',
};

const PRIORITY_LABELS = { low: 'Low', normal: 'Normal', high: 'High' };

const dateLabel = value => {
  if (!value) return '';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleDateString();
};

function meter(value, label = '') {
  const percent = clampProgress(value);
  return html`
    <div class="tracker-meter" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow=${percent} aria-label=${label || 'Progress'}>
      <span style=${`width: ${percent}%`}></span>
    </div>
  `;
}

/* --------------------------------------------------------------- issues */

export class IssuesApp extends OrbitElement {
  static properties = { onBack: { attribute: false } };

  filter = 'all';
  title = '';
  detail = '';
  priority = 'normal';
  error = '';

  onConnected() {
    this.subscribeStore(issues);
  }

  submit(event) {
    event?.preventDefault?.();
    const item = addIssue({ title: this.title, detail: this.detail, priority: this.priority });
    if (!item) {
      this.error = 'Add a short issue title first.';
      this.requestUpdate();
      return;
    }
    this.title = '';
    this.detail = '';
    this.priority = 'normal';
    this.error = '';
    this.requestUpdate();
  }

  renderIssue(item) {
    const status = ISSUE_STATUSES.includes(item.status) ? item.status : 'open';
    return html`
      <article class="tracker-item ${status === 'done' ? 'done' : ''}">
        <div class="tracker-item-head">
          <span class="tracker-status ${status}">${icon(STATUS_ICONS[status], 14)} ${STATUS_LABELS[status]}</span>
          <span class="tracker-priority ${item.priority || 'normal'}">${PRIORITY_LABELS[item.priority] || 'Normal'}</span>
          <button
            type="button"
            class="tracker-icon-button"
            aria-label=${`Delete ${item.title}`}
            @click=${() => removeIssue(item.id)}
          >${icon('trash', 15)}</button>
        </div>
        <b class="tracker-title">${item.title}</b>
        ${item.detail ? html`<p class="tracker-detail">${item.detail}</p>` : nothing}
        <div class="tracker-item-actions">
          ${ISSUE_STATUSES.map(
            state => html`
              <button
                type="button"
                class=${`tracker-state-button ${state === status ? 'active' : ''}`}
                aria-pressed=${state === status ? 'true' : 'false'}
                @click=${() => setIssueStatus(item.id, state)}
              >${STATUS_LABELS[state]}</button>
            `,
          )}
          <small>${dateLabel(item.updatedAt || item.createdAt)}</small>
        </div>
      </article>
    `;
  }

  render() {
    const all = issues.get();
    const list = Array.isArray(all) ? all : [];
    const summary = issueProgress(list);
    const visible = this.filter === 'all' ? list : list.filter(item => item.status === this.filter);
    return html`
      <div class="app-page tracker-page">
        ${renderHeader({
          title: 'Issues',
          subtitle: `${summary.open} open · ${summary.done} resolved · ${summary.percent}% complete`,
          onBack: () => this.onBack?.(),
        })}
        <div class="app-scroll">
          <section class="tracker-summary">
            <div class="tracker-summary-top">
              <span>${icon('alert-triangle', 16)} Issue progress</span>
              <b>${summary.percent}%</b>
            </div>
            ${meter(summary.percent, 'Issue completion')}
            <div class="tracker-summary-meta">
              <button type="button" @click=${() => this.onLaunch?.('progress')}>${icon('gauge', 13)} Open progress tracker</button>
              <span>${summary.done}/${summary.total} resolved${summary.blocked ? ` · ${summary.blocked} blocked` : ''}</span>
            </div>
          </section>

          <form class="tracker-form" @submit=${event => this.submit(event)}>
            <input
              aria-label="Issue title"
              placeholder="New issue title"
              .value=${this.title}
              @input=${event => {
                this.title = event.target.value;
                this.error = '';
              }}
            />
            <input
              aria-label="Issue detail"
              placeholder="Detail (optional)"
              .value=${this.detail}
              @input=${event => {
                this.detail = event.target.value;
              }}
            />
            <div class="tracker-form-row">
              <select
                aria-label="Priority"
                .value=${this.priority}
                @change=${event => {
                  this.priority = event.target.value;
                }}
              >
                ${ISSUE_PRIORITIES.map(
                  value => html`<option value=${value} ?selected=${value === this.priority}>${PRIORITY_LABELS[value]}</option>`,
                )}
              </select>
              <button class="accent-button" type="submit">${icon('plus', 15)} Add issue</button>
            </div>
            ${this.error ? html`<p class="tracker-error" role="alert">${this.error}</p>` : nothing}
          </form>

          <div class="tracker-filters" role="tablist" aria-label="Filter issues">
            ${['all', ...ISSUE_STATUSES].map(
              value => html`
                <button
                  type="button"
                  role="tab"
                  aria-selected=${this.filter === value ? 'true' : 'false'}
                  class=${this.filter === value ? 'active' : ''}
                  @click=${() => {
                    this.filter = value;
                    this.requestUpdate();
                  }}
                >${value === 'all' ? 'All' : STATUS_LABELS[value]}</button>
              `,
            )}
          </div>

          <div class="tracker-list">
            ${visible.length
              ? visible.map(item => this.renderIssue(item))
              : renderEmpty({
                  title: 'No issues here',
                  text: list.length
                    ? 'Try another status filter.'
                    : 'Add an issue above; it persists in IndexedDB and appears on the home screen.',
                })}
          </div>
        </div>
      </div>
    `;
  }
}

/* ------------------------------------------------------------- progress */

export class ProgressApp extends OrbitElement {
  static properties = { onBack: { attribute: false } };

  title = '';
  target = '10';
  current = '0';
  unit = '';
  error = '';

  onConnected() {
    this.subscribeStore(progressGoals);
  }

  submit(event) {
    event?.preventDefault?.();
    const goal = addGoal({
      title: this.title,
      target: this.target,
      current: this.current,
      unit: this.unit,
    });
    if (!goal) {
      this.error = 'Add a goal title first.';
      this.requestUpdate();
      return;
    }
    this.title = '';
    this.target = '10';
    this.current = '0';
    this.unit = '';
    this.error = '';
    this.requestUpdate();
  }

  renderGoal(goal) {
    const target = Math.max(0.01, Number(goal.target) || 1);
    const current = clampProgress(goal.current, target);
    const percent = goalPercent(goal);
    const unit = goal.unit ? ` ${goal.unit}` : '';
    const step = target <= 20 ? 1 : Math.max(1, Math.round(target / 100));
    const rangeLabel = target <= 20 ? target : Math.max(1, Math.round(target / 100));
    return html`
      <article class="tracker-item goal-item">
        <div class="tracker-item-head">
          <span class="tracker-status doing">${icon('gauge', 14)} ${percent}%</span>
          <button
            type="button"
            class="tracker-icon-button"
            aria-label=${`Delete ${goal.title}`}
            @click=${() => removeGoal(goal.id)}
          >${icon('trash', 15)}</button>
        </div>
        <b class="tracker-title">${goal.title}</b>
        <div class="tracker-item-actions goal-values">
          <span class="tracker-goal-total">${Number.isInteger(current) ? current : Number(current.toFixed(2))} / ${Number.isInteger(target) ? target : Number(target.toFixed(2))}${unit}</span>
          <button type="button" @click=${() => adjustGoal(goal.id, -step)}>− ${step}</button>
          <button type="button" @click=${() => adjustGoal(goal.id, step)}>+ ${step}</button>
        </div>
        ${meter(percent, `${goal.title} progress`)}
        <div class="tracker-goal-controls">
          <input
            type="range"
            min="0"
            max=${target}
            step=${Math.max(0.01, target / 100)}
            .value=${String(current)}
            aria-label=${`${goal.title} progress value`}
            @input=${event => updateGoal(goal.id, { current: Number(event.target.value) })}
          />
          <input
            type="number"
            min="0"
            max=${target}
            step=${Math.max(0.01, rangeLabel / 100)}
            .value=${String(current)}
            aria-label=${`${goal.title} current value`}
            @change=${event => updateGoal(goal.id, { current: Number(event.target.value) })}
          />
        </div>
      </article>
    `;
  }

  render() {
    const all = progressGoals.get();
    const list = Array.isArray(all) ? all : [];
    const summary = goalProgress(list);
    const formatTotal = value =>
      Number.isInteger(value) ? String(value) : String(Number(value.toFixed(2)));
    return html`
      <div class="app-page tracker-page">
        ${renderHeader({
          title: 'Progress',
          subtitle: `${summary.goals} ${summary.goals === 1 ? 'goal' : 'goals'} · ${summary.percent}% overall`,
          onBack: () => this.onBack?.(),
        })}
        <div class="app-scroll">
          <section class="tracker-summary">
            <div class="tracker-summary-top">
              <span>${icon('gauge', 16)} Overall progress</span>
              <b>${summary.percent}%</b>
            </div>
            ${meter(summary.percent, 'Overall goal progress')}
            <div class="tracker-summary-meta">
              <button type="button" @click=${() => this.onLaunch?.('issues')}>${icon('alert-triangle', 13)} Open issue tracker</button>
              <span>${formatTotal(summary.current)} / ${formatTotal(summary.target)} units</span>
            </div>
          </section>

          <form class="tracker-form" @submit=${event => this.submit(event)}>
            <input
              aria-label="Goal title"
              placeholder="New goal title"
              .value=${this.title}
              @input=${event => {
                this.title = event.target.value;
                this.error = '';
              }}
            />
            <div class="tracker-form-row">
              <label class="tracker-field">
                <small>Current</small>
                <input
                  type="number"
                  min="0"
                  step="any"
                  .value=${this.current}
                  @input=${event => {
                    this.current = event.target.value;
                  }}
                />
              </label>
              <label class="tracker-field">
                <small>Target</small>
                <input
                  type="number"
                  min="0.01"
                  step="any"
                  .value=${this.target}
                  @input=${event => {
                    this.target = event.target.value;
                  }}
                />
              </label>
              <label class="tracker-field">
                <small>Unit</small>
                <input
                  placeholder="pages"
                  .value=${this.unit}
                  @input=${event => {
                    this.unit = event.target.value;
                  }}
                />
              </label>
            </div>
            <button class="accent-button" type="submit">${icon('plus', 15)} Add goal</button>
            ${this.error ? html`<p class="tracker-error" role="alert">${this.error}</p>` : nothing}
          </form>

          <div class="tracker-list">
            ${list.length
              ? list.map(goal => this.renderGoal(goal))
              : renderEmpty({
                  title: 'No goals yet',
                  text: 'Add a goal above; its progress stays synced across reloads and shows on the home screen.',
                })}
          </div>
        </div>
      </div>
    `;
  }
}

define('orbit-app-issues', IssuesApp);
define('orbit-app-progress', ProgressApp);
