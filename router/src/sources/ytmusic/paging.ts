// Continuation paging for youtubei.js search and playlist results.
// Adapted from Radio_AI's ytmusic plugin.

import type { UpstreamItem } from './mapping.js';

export interface Page {
  items: UpstreamItem[];
  next?: () => Promise<Page>;
}

export const MAX_PAGES = 40;

interface ShapedNode {
  items?: UpstreamItem[];
  contents?: unknown;
}

export function rowsOf(result: unknown, depth = 0): UpstreamItem[] {
  if (!result || typeof result !== 'object' || depth > 3) return [];

  const node = result as ShapedNode;
  if (Array.isArray(node.items)) return node.items;

  const contents = node.contents;
  if (Array.isArray(contents)) {
    const rows = contents as (UpstreamItem & { contents?: UpstreamItem[] })[];
    return rows.some((entry) => Array.isArray(entry?.contents))
      ? rows.flatMap((entry) => entry?.contents ?? [])
      : rows;
  }

  return rowsOf(contents, depth + 1);
}

export function pageOf(result: unknown): Page {
  const node = result as { getContinuation?: () => Promise<unknown> } | undefined;
  const items = rowsOf(result);
  if (typeof node?.getContinuation !== 'function') return { items };

  return {
    items,
    next: async () => {
      try {
        return pageOf(await node.getContinuation!());
      } catch {
        return { items: [] };
      }
    },
  };
}

export async function walk(first: Page, limit?: number): Promise<UpstreamItem[]> {
  const wanted = limit !== undefined && Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : undefined;
  const collected = [...first.items];

  let page = first;
  for (let index = 1; index < MAX_PAGES; index++) {
    if (wanted !== undefined && collected.length >= wanted) break;
    if (!page.next) break;

    page = await page.next();
    if (page.items.length === 0) break;
    collected.push(...page.items);
  }

  return wanted === undefined ? collected : collected.slice(0, wanted);
}

export class PageCursor {
  private readonly rows: UpstreamItem[] = [];
  private next?: () => Promise<Page>;
  private started = false;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly first: () => Promise<Page>) {}

  through(end?: number): Promise<readonly UpstreamItem[]> {
    const run = this.queue.then(() => this.extend(end));
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async extend(end: number | undefined): Promise<readonly UpstreamItem[]> {
    for (let fetched = 0; fetched < MAX_PAGES; fetched++) {
      if (end !== undefined && this.rows.length >= end) break;
      if (this.started && !this.next) break;

      const page = this.started ? await this.next!() : await this.first();
      this.started = true;
      this.next = page.items.length === 0 ? undefined : page.next;
      this.rows.push(...page.items);
    }
    return this.rows;
  }
}
