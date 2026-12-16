import { html, nothing } from '../lib/element.js';

/**
 * Brand marks for the services Orbit can connect to. Simplified inline logos,
 * used only to identify the connected service; no external image requests.
 */
const wrap = (size, children) =>
  html`<svg width=${size} height=${size} viewBox="0 0 24 24" aria-hidden="true" focusable="false">${children}</svg>`;

function google(size) {
  return wrap(
    size,
    html`
      <path fill="#4285F4" d="M23.49 12.27c0-.79-.07-1.54-.19-2.27H12v4.51h6.47a5.54 5.54 0 0 1-2.4 3.63v3h3.86c2.26-2.09 3.56-5.17 3.56-8.87z" />
      <path fill="#34A853" d="M12 24c3.24 0 5.95-1.08 7.93-2.91l-3.86-3c-1.08.72-2.45 1.16-4.07 1.16-3.13 0-5.78-2.11-6.73-4.96H1.29v3.09A11.99 11.99 0 0 0 12 24z" />
      <path fill="#FBBC05" d="M5.27 14.29A7.2 7.2 0 0 1 4.9 12c0-.8.14-1.57.37-2.29V6.62H1.29A11.99 11.99 0 0 0 0 12c0 1.94.46 3.77 1.29 5.38l3.98-3.09z" />
      <path fill="#EA4335" d="M12 4.75c1.77 0 3.35.61 4.6 1.8l3.42-3.42C17.95 1.19 15.24 0 12 0 7.31 0 3.26 2.69 1.29 6.62l3.98 3.09C6.22 6.86 8.87 4.75 12 4.75z" />
    `,
  );
}

function gphotos(size) {
  return wrap(
    size,
    html`
      <g transform="translate(12 12)">
        <path d="M-1.4 -10.4A9 9 0 0 1 6.4 -6.4L0 0Z" fill="#EA4335" />
        <path d="M10.4 -1.4A9 9 0 0 1 6.4 6.4L0 0Z" fill="#FBBC05" />
        <path d="M1.4 10.4A9 9 0 0 1 -6.4 6.4L0 0Z" fill="#34A853" />
        <path d="M-10.4 1.4A9 9 0 0 1 -6.4 -6.4L0 0Z" fill="#4285F4" />
        <circle r="2.1" fill="#0b0f10" />
      </g>
    `,
  );
}

function github(size) {
  return wrap(
    size,
    html`<path
      fill="#e6edf3"
      d="M12 .3a12 12 0 0 0-3.8 23.4c.6.1.8-.3.8-.6v-2.2c-3.3.7-4-1.6-4-1.6-.5-1.4-1.3-1.8-1.3-1.8-1.1-.7.1-.7.1-.7 1.2.1 1.8 1.2 1.8 1.2 1.1 1.8 2.8 1.3 3.5 1 .1-.8.4-1.3.8-1.6-2.7-.3-5.5-1.3-5.5-5.9 0-1.3.5-2.4 1.2-3.2-.1-.3-.5-1.5.1-3.2 0 0 1-.3 3.3 1.2a11.5 11.5 0 0 1 6 0C17.3 4.7 18.3 5 18.3 5c.7 1.7.3 2.9.1 3.2.8.8 1.2 1.9 1.2 3.2 0 4.6-2.8 5.6-5.5 5.9.4.4.8 1.1.8 2.2v3.3c0 .3.2.7.8.6A12 12 0 0 0 12 .3z"
    />`,
  );
}

function wikipedia(size) {
  return wrap(
    size,
    html`
      <circle cx="12" cy="12" r="11" fill="#f8f9fa" />
      <text
        x="12"
        y="17.2"
        text-anchor="middle"
        font-family="Georgia, 'Times New Roman', serif"
        font-size="15"
        font-weight="700"
        fill="#111"
      >W</text>
    `,
  );
}

function facebook(size) {
  return wrap(
    size,
    html`
      <circle cx="12" cy="12" r="12" fill="#1877F2" />
      <path
        fill="#fff"
        d="M16.7 15.5 17.2 12h-3.4V9.8c0-1 .5-1.9 2-1.9h1.6V4.8s-1.4-.2-2.8-.2c-2.8 0-4.6 1.7-4.6 4.8V12H6.8v3.5H10v8.3a12.1 12.1 0 0 0 3.8 0v-8.3z"
      />
    `,
  );
}

const marks = {
  google,
  gphotos,
  github,
  wikipedia,
  facebook,
};

/** Render the brand mark for a provider, or nothing when there isn't one. */
export function providerLogo(id, size = 22) {
  return marks[id]?.(size) ?? nothing;
}

export const hasProviderLogo = id => Boolean(marks[id]);

export const providerColors = {
  google: '#4285F4',
  gphotos: '#FBBC05',
  github: '#a9b1ba',
  wikipedia: '#c8ccd1',
  facebook: '#1877F2',
};
