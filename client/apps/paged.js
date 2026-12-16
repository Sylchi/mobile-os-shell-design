/**
 * Client-side page cache and infinite list.
 *
 * Kept framework-free: the owner element subscribes and calls `requestUpdate()`.
 * The data bridge is local, but a cached page still paints before a refresh.
 */
const pageCache = new Map();
const CACHE_TTL = 45_000;
const MAX_CACHE_ENTRIES = 80;

function readCache(key) {
  return pageCache.get(key) ?? null;
}

function writeCache(key, value) {
  pageCache.set(key, { ...value, at: Date.now() });
  if (pageCache.size > MAX_CACHE_ENTRIES) {
    pageCache.delete(pageCache.keys().next().value);
  }
}

export class PagedList {
  constructor({ pageSize = 120 } = {}) {
    this.pageSize = pageSize;
    this.items = [];
    this.total = 0;
    this.loading = true;
    this.loadingMore = false;
    this.error = null;
    this.hasMore = false;
    this.nextCursor = '';
    this.stale = false;
    this.listeners = new Set();
    this.activeKey = '';
    this.activeFetcher = null;
    this.generation = 0;
    this.moreInFlight = false;
  }

  subscribe(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emit() {
    for (const listener of [...this.listeners]) listener();
  }

  apply(page, { append = false } = {}) {
    const nextItems = append ? [...this.items, ...(page.items ?? [])] : page.items ?? [];
    const nextTotal = Number(page.total ?? nextItems.length);
    const nextHasMore = Boolean(page.hasMore && page.nextCursor);
    this.items = nextItems;
    this.total = nextTotal;
    this.hasMore = nextHasMore;
    this.nextCursor = page.nextCursor ?? '';
    this.stale = append ? this.stale : Boolean(page.stale);
    writeCache(this.activeKey, {
      items: nextItems,
      total: nextTotal,
      hasMore: nextHasMore,
      nextCursor: page.nextCursor ?? '',
      stale: this.stale,
    });
    this.emit();
  }

  async fetchFirst(key, fetcher, gen, { background = false, baseline = 0 } = {}) {
    if (!background) this.loading = !this.items.length || baseline > 0;
    this.loadingMore = false;
    this.error = null;
    this.emit();
    try {
      const page = await fetcher('', this.pageSize);
      if (gen !== this.generation || key !== this.activeKey) return;
      // A background refresh must not discard pages already scrolled through.
      if (background && this.items.length > baseline) {
        this.loading = false;
        this.stale = false;
        this.emit();
        return;
      }
      this.apply(page);
      this.loading = false;
      this.emit();
    } catch (error) {
      if (gen !== this.generation || key !== this.activeKey) return;
      if (!background) {
        this.items = [];
        this.total = 0;
        this.hasMore = false;
        this.nextCursor = '';
        this.stale = false;
        this.error = error;
      }
      this.loading = false;
      this.emit();
    }
  }

  reset(key, fetcher) {
    if (key === this.activeKey && this.activeFetcher && this.items.length) {
      this.activeFetcher = fetcher;
      return;
    }
    this.activeKey = key;
    this.activeFetcher = fetcher;
    this.generation += 1;
    const gen = this.generation;
    const cached = readCache(key);
    this.moreInFlight = false;
    this.loadingMore = false;
    this.error = null;

    if (cached) {
      this.items = cached.items;
      this.total = cached.total;
      this.hasMore = cached.hasMore;
      this.nextCursor = cached.nextCursor;
      this.stale = Boolean(cached.stale);
      this.loading = false;
      this.emit();
      if (Date.now() - cached.at > CACHE_TTL) {
        void this.fetchFirst(key, fetcher, gen, { background: true, baseline: cached.items.length });
      }
      return;
    }

    if (!this.items.length) {
      this.items = [];
      this.total = 0;
    }
    this.hasMore = false;
    this.nextCursor = '';
    this.stale = false;
    this.emit();
    void this.fetchFirst(key, fetcher, gen);
  }

  async more() {
    if (this.moreInFlight || this.loading || this.loadingMore || !this.hasMore || !this.activeFetcher || !this.nextCursor) {
      return;
    }
    this.moreInFlight = true;
    const gen = this.generation;
    const key = this.activeKey;
    const fetcher = this.activeFetcher;
    const cursor = this.nextCursor;
    this.loadingMore = true;
    this.emit();
    try {
      const page = await fetcher(cursor, this.pageSize);
      if (gen !== this.generation || key !== this.activeKey) return;
      this.apply(page, { append: true });
      this.error = null;
    } catch (error) {
      if (gen !== this.generation || key !== this.activeKey) return;
      this.error = error;
      this.hasMore = false;
    } finally {
      if (gen === this.generation && key === this.activeKey) {
        this.loadingMore = false;
        this.emit();
      }
      this.moreInFlight = false;
    }
  }

  refresh() {
    if (!this.activeFetcher) return;
    this.generation += 1;
    this.hasMore = false;
    this.nextCursor = '';
    void this.fetchFirst(this.activeKey, this.activeFetcher, this.generation);
  }
}

/** Scroll handler that asks for the next page before the bottom is reached. */
export function infiniteScroll(list, margin = 900) {
  return event => {
    const element = event.currentTarget;
    if (!element || list.loading || list.loadingMore || !list.hasMore) return;
    if (element.scrollHeight - element.scrollTop - element.clientHeight < margin) {
      void list.more();
    }
  };
}

/** Debounced search helper: no refetch on every keystroke. */
export function debounce(fn, wait = 180) {
  let timer = null;
  return (...args) => {
    if (timer) window.clearTimeout(timer);
    timer = window.setTimeout(() => {
      timer = null;
      fn(...args);
    }, wait);
  };
}
