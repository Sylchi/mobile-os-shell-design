import { OrbitElement, html, nothing, define } from '../lib/element.js';
import { icon } from '../lib/icon.js';
import { getCalendar } from '../lib/data-client.js';
import { fullDate, shortTime } from '../lib/format.js';
import { renderEmpty, renderHeader, renderLoading } from './shared.js';

const WEEKDAYS = ['S', 'M', 'T', 'W', 'T', 'F', 'S'];

export class CalendarApp extends OrbitElement {
  static properties = {
    onBack: { attribute: false },
    onClose: { attribute: false },
    onLaunch: { attribute: false },
  };

  month = new Date();
  events = [];
  loading = true;
  selectedDay = new Date().getDate();
  selectedEvent = null;
  requestId = 0;

  onConnected() {
    this.load();
  }

  async load() {
    const id = ++this.requestId;
    const first = new Date(this.month.getFullYear(), this.month.getMonth(), 1);
    const last = new Date(this.month.getFullYear(), this.month.getMonth() + 1, 0, 23, 59, 59);
    this.loading = true;
    this.requestUpdate();
    try {
      const rows = await getCalendar({ from: first.toISOString(), to: last.toISOString(), limit: 500 });
      if (id !== this.requestId) return;
      this.events = rows;
    } catch {
      if (id !== this.requestId) return;
      this.events = [];
    }
    this.loading = false;
    this.requestUpdate();
  }

  get cells() {
    const first = new Date(this.month.getFullYear(), this.month.getMonth(), 1);
    const days = new Date(this.month.getFullYear(), this.month.getMonth() + 1, 0).getDate();
    const offset = first.getDay();
    return Array.from({ length: 42 }, (_, index) => {
      const day = index - offset + 1;
      return day > 0 && day <= days ? day : null;
    });
  }

  get activeDays() {
    return new Set(this.events.map(event => new Date(event.start).getDate()));
  }

  get dayEvents() {
    return this.events.filter(event => {
      const date = new Date(event.start);
      return (
        date.getFullYear() === this.month.getFullYear() &&
        date.getMonth() === this.month.getMonth() &&
        date.getDate() === this.selectedDay
      );
    });
  }

  shiftMonth(delta) {
    this.month = new Date(this.month.getFullYear(), this.month.getMonth() + delta, 1);
    this.selectedDay = 1;
    this.selectedEvent = null;
    this.load();
  }

  render() {
    const selectedEvent = this.selectedEvent;
    const monthLabel = this.month.toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
    return html`
      <div class="app-page">
        ${renderHeader({
          title: selectedEvent ? selectedEvent.title : monthLabel,
          subtitle: selectedEvent ? fullDate(selectedEvent.start) : `${this.events.length} events in this month`,
          onBack: selectedEvent
            ? () => {
                this.selectedEvent = null;
                this.requestUpdate();
              }
            : () => this.onBack?.(),
        })}
        ${selectedEvent
          ? html`
              <div class="app-scroll">
                <div class="detail-panel">
                  <button class="detail-close" @click=${() => {
                    this.selectedEvent = null;
                    this.requestUpdate();
                  }}>${icon('x')}</button>
                  <h2>${selectedEvent.title}</h2>
                  <p>${fullDate(selectedEvent.start)}${selectedEvent.end ? ` → ${fullDate(selectedEvent.end)}` : ''}</p>
                  <div class="detail-line">${icon('calendar-days', 15)} ${selectedEvent.calendar || 'Calendar'}</div>
                  ${selectedEvent.organizer
                    ? html`<div class="detail-line">Organizer · ${selectedEvent.organizer}</div>`
                    : nothing}
                  ${(selectedEvent.attendees ?? 0) > 0
                    ? html`<div class="detail-line">${selectedEvent.attendees} attendees</div>`
                    : nothing}
                  ${selectedEvent.link
                    ? html`<a class="contact-action" href=${selectedEvent.link} target="_blank" rel="noreferrer">
                        ${icon('link-2')} Open original event
                      </a>`
                    : nothing}
                </div>
              </div>
            `
          : html`
              <div class="app-scroll calendar-body">
                <div class="calendar-month">
                  <div class="calendar-heading">
                    <button aria-label="Previous month" @click=${() => this.shiftMonth(-1)}>${icon('chevron-left')}</button>
                    <b>${monthLabel}</b>
                    <button aria-label="Next month" @click=${() => this.shiftMonth(1)}>${icon('chevron-right')}</button>
                  </div>
                  <div class="calendar-grid">
                    ${this.cells.map((day, index) =>
                      index < 7
                        ? html`<span class="weekday">${WEEKDAYS[index]}</span>`
                        : day
                          ? html`
                              <button
                                class=${`${day === this.selectedDay ? 'today' : ''} ${this.activeDays.has(day) ? 'has-event' : ''}`}
                                @click=${() => {
                                  this.selectedDay = day;
                                  this.requestUpdate();
                                }}
                              >${day}</button>
                            `
                          : html`<span class="calendar-empty" />`,
                    )}
                  </div>
                </div>
                <div class="section-label mt-7">
                  ${new Date(this.month.getFullYear(), this.month.getMonth(), this.selectedDay)
                    .toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' })
                    .toUpperCase()}
                </div>
                ${this.loading
                  ? renderLoading()
                  : this.dayEvents.length
                    ? this.dayEvents.map(
                        (event, index) => html`
                          <button class="event-row" @click=${() => {
                            this.selectedEvent = event;
                            this.requestUpdate();
                          }}>
                            <span class="event-time">
                              ${new Date(event.start).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                            </span>
                            <span class=${`event-mark event-${index % 3}`} />
                            <span class="flex-1 text-left">
                              <b>${event.title}</b>
                              <small>${event.allDay ? 'All day' : event.calendar}</small>
                            </span>
                          </button>
                        `,
                      )
                    : renderEmpty({
                        title: 'No events this day',
                        text: 'The rest of the month is still available in the grid.',
                      })}
                <div class="section-label mt-7">UPCOMING THIS MONTH</div>
                ${this.events.slice(0, 20).map(
                  event => html`
                    <button class="event-row" @click=${() => {
                      this.selectedEvent = event;
                      this.requestUpdate();
                    }}>
                      <span class="event-time">
                        ${new Date(event.start).toLocaleDateString([], { day: 'numeric', month: 'short' })}
                      </span>
                      <span class="event-mark event-1" />
                      <span class="flex-1 text-left">
                        <b>${event.title}</b>
                        <small>${event.allDay ? 'All day' : shortTime(event.start)} · ${event.calendar}</small>
                      </span>
                    </button>
                  `,
                )}
              </div>
            `}
      </div>
    `;
  }
}

define('orbit-app-calendar', CalendarApp);
