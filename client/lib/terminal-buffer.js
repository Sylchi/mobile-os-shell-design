// Small ANSI terminal emulator for the shell's Terminal app.
//
// It keeps a character grid and paints it with canvas 2D. No xterm.js, no
// WebAssembly and no native dependency: only the control sequences a real
// shell and OpenSSH need are handled.

const PALETTE = [
  '#1b1b1f', '#cd3131', '#0dbc79', '#e5e510',
  '#2472c8', '#bc3fbc', '#11a8cd', '#e5e5e5',
  '#666666', '#f14c4c', '#23d18b', '#f5f543',
  '#3b8eea', '#d670d6', '#29b8db', '#ffffff',
];

const DEFAULT_BG = '#0b0b10';
const DEFAULT_FG = '#d8d8d8';

function blankCell(fg = DEFAULT_FG, bg = DEFAULT_BG) {
  return { ch: ' ', fg, bg };
}

export class TerminalBuffer {
  constructor(cols, rows) {
    this.cols = Math.max(20, cols);
    this.rows = Math.max(4, rows);
    this.fg = DEFAULT_FG;
    this.bg = DEFAULT_BG;
    this.bold = false;
    this.reverse = false;
    this.cursor = { x: 0, y: 0 };
    this.state = 'ground';
    this.params = '';
    this.decoder = { codePoint: 0, bytes: 0 };
    this.buffer = this.#blankRows();
  }

  #blankRows() {
    return Array.from({ length: this.rows }, () =>
      Array.from({ length: this.cols }, () => blankCell(this.fg, this.bg)));
  }

  reset() {
    this.fg = DEFAULT_FG;
    this.bg = DEFAULT_BG;
    this.bold = false;
    this.reverse = false;
    this.buffer = this.#blankRows();
    this.cursor = { x: 0, y: 0 };
    this.state = 'ground';
    this.params = '';
    this.decoder = { codePoint: 0, bytes: 0 };
  }

  resize(cols, rows) {
    const nextCols = Math.max(20, cols);
    const nextRows = Math.max(4, rows);
    if (nextCols === this.cols && nextRows === this.rows) return;
    const buffer = Array.from({ length: nextRows }, (_, row) =>
      Array.from({ length: nextCols }, (_, column) =>
        this.buffer[row]?.[column] ?? blankCell(this.fg, this.bg)));
    this.cols = nextCols;
    this.rows = nextRows;
    this.buffer = buffer;
    this.cursor.x = Math.min(this.cursor.x, nextCols - 1);
    this.cursor.y = Math.min(this.cursor.y, nextRows - 1);
  }

  #decode(bytes) {
    const output = [];
    for (const byte of bytes) {
      if (!this.decoder.bytes) {
        if (byte < 0x80) output.push(String.fromCodePoint(byte));
        else if (byte >= 0xc2 && byte <= 0xdf) {
          this.decoder.codePoint = byte & 0x1f;
          this.decoder.bytes = 1;
        } else if (byte >= 0xe0 && byte <= 0xef) {
          this.decoder.codePoint = byte & 0x0f;
          this.decoder.bytes = 2;
        } else if (byte >= 0xf0 && byte <= 0xf4) {
          this.decoder.codePoint = byte & 0x07;
          this.decoder.bytes = 3;
        } else output.push('\ufffd');
        continue;
      }
      if ((byte & 0xc0) !== 0x80) {
        this.decoder.bytes = 0;
        output.push('\ufffd');
        continue;
      }
      this.decoder.codePoint = (this.decoder.codePoint << 6) | (byte & 0x3f);
      this.decoder.bytes -= 1;
      if (!this.decoder.bytes) output.push(String.fromCodePoint(this.decoder.codePoint));
    }
    return output.join('');
  }

  feed(input) {
    let bytes = input;
    if (typeof input === 'string') {
      bytes = Uint8Array.from(input, character => character.charCodeAt(0) & 255);
    }
    for (const character of this.#decode(bytes)) this.#accept(character);
  }

  #accept(character) {
    const code = character.codePointAt(0);
    if (this.state === 'escape') {
      if (character === '[') {
        this.state = 'csi';
        this.params = '';
      } else if (character === ']' || character === 'P' || character === 'X' || character === '^') {
        this.state = 'string';
      } else this.state = 'ground';
      return;
    }
    if (this.state === 'string') {
      if (code === 0x07 || code === 0x1b || code === 0x9c) this.state = 'ground';
      return;
    }
    if (this.state === 'csi') {
      if (code >= 0x40 && code <= 0x7e) {
        this.#csi(character, this.params);
        this.state = 'ground';
        this.params = '';
      } else if (code >= 0x20 && code <= 0x3f) this.params += character;
      return;
    }
    if (code === 0x1b) {
      this.state = 'escape';
      return;
    }
    if (code === 0x0d) {
      this.cursor.x = 0;
      return;
    }
    if (code === 0x0a || code === 0x0b || code === 0x0c) {
      this.#lineFeed();
      return;
    }
    if (code === 0x08) {
      this.cursor.x = Math.max(0, this.cursor.x - 1);
      return;
    }
    if (code === 0x09) {
      this.cursor.x = Math.min(this.cols - 1, Math.ceil((this.cursor.x + 1) / 8) * 8);
      return;
    }
    if (code < 0x20) return;
    this.#put(character);
  }

  #put(character) {
    if (this.cursor.x >= this.cols) this.#lineFeed();
    const foreground = this.reverse ? this.bg : this.fg;
    const background = this.reverse ? this.fg : this.bg;
    this.buffer[this.cursor.y][this.cursor.x] = { ch: character, fg: foreground, bg: background };
    this.cursor.x += 1;
  }

  #lineFeed() {
    if (this.cursor.y >= this.rows - 1) {
      this.buffer.shift();
      this.buffer.push(Array.from({ length: this.cols }, () => blankCell(this.fg, this.bg)));
    } else this.cursor.y += 1;
  }

  #numbers() {
    const text = this.params.replace(/^[?>=!<]/, '');
    return text.split(';').map(part => {
      if (part === '') return 0;
      const number = Number(part);
      return Number.isFinite(number) ? number : 0;
    });
  }

  #sgr(params) {
    const values = params.length ? params : [0];
    for (const value of values) {
      if (value === 0) {
        this.fg = DEFAULT_FG;
        this.bg = DEFAULT_BG;
        this.bold = false;
        this.reverse = false;
      } else if (value === 1) this.bold = true;
      else if (value === 22) this.bold = false;
      else if (value === 7) this.reverse = true;
      else if (value === 27) this.reverse = false;
      else if (value >= 30 && value <= 37) this.fg = PALETTE[value - 30];
      else if (value >= 90 && value <= 97) this.fg = PALETTE[value - 90 + 8];
      else if (value >= 40 && value <= 47) this.bg = PALETTE[value - 40];
      else if (value >= 100 && value <= 107) this.bg = PALETTE[value - 100 + 8];
      else if (value === 39) this.fg = DEFAULT_FG;
      else if (value === 49) this.bg = DEFAULT_BG;
    }
  }

  #eraseLine(mode) {
    const row = this.buffer[this.cursor.y];
    const [start, end] = mode === 1 ? [0, this.cursor.x + 1]
      : mode === 2 ? [0, this.cols] : [this.cursor.x, this.cols];
    for (let index = start; index < end; index += 1) row[index] = blankCell(this.fg, this.bg);
  }

  #eraseDisplay(mode) {
    if (mode === 2 || mode === 3) {
      this.buffer = this.#blankRows();
      return;
    }
    if (mode === 1) {
      for (let row = 0; row < this.cursor.y; row += 1) {
        this.buffer[row] = Array.from({ length: this.cols }, () => blankCell(this.fg, this.bg));
      }
      this.#eraseLine(1);
      return;
    }
    this.#eraseLine(0);
    for (let row = this.cursor.y + 1; row < this.rows; row += 1) {
      this.buffer[row] = Array.from({ length: this.cols }, () => blankCell(this.fg, this.bg));
    }
  }

  #csi(final, raw) {
    if (raw.startsWith('?')) return;
    const values = this.#numbers();
    const value = (index, fallback) => values[index] || fallback;
    switch (final) {
      case 'm': this.#sgr(values); break;
      case 'A': this.cursor.y = Math.max(0, this.cursor.y - value(0, 1)); break;
      case 'B': this.cursor.y = Math.min(this.rows - 1, this.cursor.y + value(0, 1)); break;
      case 'C': this.cursor.x = Math.min(this.cols - 1, this.cursor.x + value(0, 1)); break;
      case 'D': this.cursor.x = Math.max(0, this.cursor.x - value(0, 1)); break;
      case 'G': this.cursor.x = Math.min(this.cols - 1, value(0, 1) - 1); break;
      case 'H':
      case 'f':
        this.cursor.y = Math.min(this.rows - 1, Math.max(0, value(0, 1) - 1));
        this.cursor.x = Math.min(this.cols - 1, Math.max(0, value(1, 1) - 1));
        break;
      case 'J': this.#eraseDisplay(value(0, 0)); break;
      case 'K': this.#eraseLine(value(0, 0)); break;
      case 'r': this.cursor.x = 0; this.cursor.y = 0; break;
      default: break;
    }
  }

  render(context, metrics) {
    const { cellWidth, cellHeight, fontFamily = 'ui-monospace, SFMono-Regular, Menlo, monospace' } = metrics;
    context.fillStyle = DEFAULT_BG;
    context.fillRect(0, 0, this.cols * cellWidth, this.rows * cellHeight);
    context.textBaseline = 'top';
    for (let row = 0; row < this.rows; row += 1) {
      for (let column = 0; column < this.cols; column += 1) {
        const item = this.buffer[row][column];
        if (item.ch === ' ') continue;
        const x = column * cellWidth;
        const y = row * cellHeight;
        if (item.bg !== DEFAULT_BG) {
          context.fillStyle = item.bg;
          context.fillRect(x, y, cellWidth, cellHeight);
        }
        context.font = `${this.bold && item.fg === DEFAULT_FG ? '600 ' : ''}${cellHeight - 1}px ${fontFamily}`;
        context.fillStyle = item.fg;
        context.fillText(item.ch, x, y + 1);
      }
    }
    context.fillStyle = '#7ee787';
    context.fillRect(this.cursor.x * cellWidth, this.cursor.y * cellHeight + cellHeight - 2, cellWidth, 2);
  }
}
