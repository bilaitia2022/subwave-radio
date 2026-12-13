'use client';

import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';
import { useQueryClient, type QueryClient } from '@tanstack/react-query';
import {
  ArrowUpToLine,
  ChevronDown,
  ChevronUp,
  FastForward,
  Lock,
  Play,
  Radio,
  Search,
  SkipForward,
  Square,
  Trash2,
  X,
} from 'lucide-react';
import { useAdminAuth } from '../../lib/adminAuth';
import { AdminResponseError, adminJson, useAdminMutation, useAdminQuery } from '../../lib/admin-query';
import { useDynamicStyle } from '../../hooks/useDynamicStyle';
import { cn } from '../../lib/cn';
import { formatFileFormat } from '../../lib/fileFormat';
import { fmtClock, fmtClockMinute, fmtTime } from '../../lib/format';
import { errorMessage, notify } from '../../lib/notify';
import { FILE_FORMAT_RETRY_MS } from '../../lib/schemas.generated';
import type { QueueEntry } from '../../lib/types';
import { ErrorState } from '@/components/ui/error-state';
import { SkeletonText } from '@/components/ui/skeleton';
import { V3AlertDialog } from '../ui/alert-dialog';
import { Btn, Card, Pill } from './ui';
import QueueHeldBadge from './dash/QueueHeldBadge';
import { SkipChoices } from './dash/SkipChoices';
import {
  blockPlayingTrack,
  neverPlayToast,
  notifyNeverPlay,
  notifySkipped,
  refetchOnAirId,
  skipDecision,
  skipFailureOutcome,
  type SkipChoice,
  type SkipOutcome,
  type SkipTarget,
} from './dash/never-play';
import {
  dashKeys,
  fetchDashStatus,
  fetchNowPlayingFile,
  fetchSteer,
  removeQueuedRow,
  runDashAction,
  type SteerData,
} from './dash/queries';
import type { ActResponse, DashStatus, QueueState } from './dash/types';
import { deleteBlockEntry, reconcileBlockCaches } from './library/block-actions';
import type { BlockEntry, BlockType } from './library/types';

interface QueueEditResponse {
  ok?: boolean;
  moved?: boolean;
  landedAfterCommitted?: boolean;
  removed?: number | boolean;
  kept?: Array<{ qid: string; reason: string }>;
  queueRev?: string;
  upcoming?: QueueEntry[];
  error?: string;
  reason?: string;
}

interface MoveVars {
  qid: string;
  to: 'next' | 'up' | 'down' | number;
  expectRev: string;
  title?: string;
}

interface RemoveVars {
  id: string;
  qid?: string;
  expectRev?: string;
}

function useNowMs(active: boolean): number | null {
  const [nowMs, setNowMs] = useState<number | null>(null);
  useEffect(() => {
    if (!active) return;
    const init = window.setTimeout(() => setNowMs(Date.now()), 0);
    const id = window.setInterval(() => setNowMs(Date.now()), 1_000);
    return () => {
      window.clearTimeout(init);
      window.clearInterval(id);
    };
  }, [active]);
  return active ? nowMs : null;
}

/** Merge the authoritative queue revision + order returned by an edit/refusal. */
function applyQueueOrder(
  client: QueryClient,
  payload: Pick<QueueEditResponse, 'queueRev' | 'upcoming'> | undefined | null,
): void {
  if (!payload || !Array.isArray(payload.upcoming)) return;
  client.setQueryData<DashStatus>(dashKeys.status(), current =>
    current
      ? {
          ...current,
          queue: {
            ...(current.queue || {}),
            upcoming: payload.upcoming,
            ...(typeof payload.queueRev === 'string' ? { queueRev: payload.queueRev } : {}),
          },
        }
      : current,
  );
}

function formatTotalDuration(tracks: QueueEntry[]): string {
  const known = tracks.reduce((sum, t) => (typeof t.duration === 'number' && Number.isFinite(t.duration) ? sum + t.duration : sum), 0);
  if (known <= 0) return '—';
  const totalSec = Math.round(known);
  const hours = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (hours > 0) return `${hours}h ${mins}m`;
  if (mins > 0) return `${mins}m ${String(secs).padStart(2, '0')}s`;
  return `${secs}s`;
}

function sourceBadgeLabel(source: string | undefined): string | null {
  switch (source) {
    case 'ai':
      return 'AI pick';
    case 'operator':
      return 'Operator';
    case 'request':
      return 'Request';
    case 'auto':
      return 'Fallback';
    default:
      return null;
  }
}

export default function PlayingPanel() {
  const { adminFetch, needsAuth, hydrated } = useAdminAuth();
  const queryClient = useQueryClient();
  const ready = hydrated && !needsAuth;

  const [busy, setBusy] = useState<string | null>(null);
  const [filterText, setFilterText] = useState('');
  const [confirmSkip, setConfirmSkip] = useState(false);
  const [confirmStop, setConfirmStop] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  const [skipTarget, setSkipTarget] = useState<SkipTarget | null>(null);
  const [skipChoice, setSkipChoice] = useState<SkipChoice>('skip');

  const statusQuery = useAdminQuery<DashStatus>({
    key: dashKeys.status(),
    adminFetch,
    enabled: ready,
    staleTime: 0,
    refetchInterval: () => 3_000,
    request: fetchDashStatus,
  });

  const steerQuery = useAdminQuery<SteerData>({
    key: dashKeys.steer(),
    adminFetch,
    enabled: ready,
    staleTime: 0,
    refetchInterval: () => 30_000,
    request: fetchSteer,
  });

  const status = statusQuery.data ?? null;
  const np = status?.nowPlaying ?? null;
  const npId = np?.subsonic_id || '';

  const fileQuery = useAdminQuery({
    key: dashKeys.nowPlayingFile(npId),
    adminFetch,
    enabled: ready && !!npId,
    staleTime: Infinity,
    request: (fetcher, signal) => fetchNowPlayingFile(fetcher, npId, signal),
    refetchInterval: query =>
      query.state.status === 'error' || query.state.data?.format === null ? FILE_FORMAT_RETRY_MS : false,
  });
  const fileFormat = fileQuery.data?.id === npId ? formatFileFormat(fileQuery.data.format) : null;

  const actionMutation = useAdminMutation<ActResponse, { path: string; body: Record<string, unknown> | null }>({
    adminFetch,
    toastOnError: false,
    request: ({ path, body }, fetcher) => runDashAction(fetcher, path, body),
    onDone: async (_data, _vars, client) => {
      await client.invalidateQueries({ queryKey: dashKeys.status() });
    },
  });

  const blockMutation = useAdminMutation({
    adminFetch,
    toastOnError: false,
    request: ({ trackId, scope }: { trackId: string; scope: BlockType }, fetcher) =>
      blockPlayingTrack(fetcher, trackId, scope),
    onDone: (_data, _vars, client) => {
      void reconcileBlockCaches(client, adminFetch);
    },
  });

  const unblockMutation = useAdminMutation<void, BlockEntry>({
    adminFetch,
    toastOnError: false,
    request: (entry, fetcher) => deleteBlockEntry(fetcher, entry),
    onDone: (_data, _vars, client) => reconcileBlockCaches(client, adminFetch),
  });

  const moveMutation = useAdminMutation<QueueEditResponse, MoveVars>({
    adminFetch,
    toastOnError: false,
    request: ({ qid, to, expectRev }, fetcher) =>
      adminJson<QueueEditResponse>(fetcher, '/dj/queue/move', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ qid, to, expectRev }),
      }),
    onDone: async (data, _vars, client) => {
      applyQueueOrder(client, data);
      await client.invalidateQueries({ queryKey: dashKeys.status() });
    },
  });

  const removeMutation = useAdminMutation<QueueEditResponse, RemoveVars>({
    adminFetch,
    toastOnError: false,
    request: ({ id, qid, expectRev }, fetcher) => {
      const params = new URLSearchParams();
      if (qid) params.set('qid', qid);
      if (expectRev) params.set('expectRev', expectRev);
      const qs = params.toString();
      return adminJson<QueueEditResponse>(
        fetcher,
        `/dj/queue/${encodeURIComponent(id)}${qs ? `?${qs}` : ''}`,
        { method: 'DELETE' },
      );
    },
    onDone: async (data, _vars, client) => {
      applyQueueOrder(client, data);
      await Promise.all([
        client.invalidateQueries({ queryKey: dashKeys.status() }),
        client.invalidateQueries({ queryKey: dashKeys.requests() }),
      ]);
    },
  });

  const clearMutation = useAdminMutation<QueueEditResponse, string>({
    adminFetch,
    toastOnError: false,
    request: (expectRev, fetcher) =>
      adminJson<QueueEditResponse>(fetcher, '/dj/queue/clear', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ expectRev }),
      }),
    onDone: async (data, _vars, client) => {
      applyQueueOrder(client, data);
      await Promise.all([
        client.invalidateQueries({ queryKey: dashKeys.status() }),
        client.invalidateQueries({ queryKey: dashKeys.requests() }),
      ]);
    },
  });

  const cancelBlockMutation = useAdminMutation<
    { removed?: number; kept?: number; label?: string | null; error?: string },
    string
  >({
    adminFetch,
    toastOnError: false,
    request: (blockId, fetcher) =>
      adminJson(fetcher, `/dj/queue/block/${encodeURIComponent(blockId)}`, { method: 'DELETE' }),
    onDone: async (_data, _vars, client) => {
      await Promise.all([
        client.invalidateQueries({ queryKey: dashKeys.status() }),
        client.invalidateQueries({ queryKey: dashKeys.requests() }),
      ]);
    },
  });

  const openSkip = () => {
    if (!np?.title) return;
    setSkipTarget({
      id: np.subsonic_id || undefined,
      title: np.title,
      artist: np.artist || undefined,
      album: np.album || undefined,
    });
    setSkipChoice('skip');
    setConfirmSkip(true);
  };

  const blockAfterSkip = async (target: SkipTarget, scope: BlockType) => {
    if (!target.id) return;
    try {
      const r = await blockMutation.mutateAsync({ trackId: target.id, scope });
      notifyNeverPlay(
        neverPlayToast({ ...target, scope, block: r.block, purged: r.purged }),
        r.entry,
        e => unblockMutation.mutateAsync(e),
      );
    } catch (e) {
      notify.err(`never play: ${errorMessage(e)}`);
    }
  };

  const doSkip = async () => {
    const target = skipTarget;
    setBusy('skip');
    try {
      await actionMutation.mutateAsync({ path: '/dj/skip', body: {} });
      if (target) notifySkipped(target, scope => void blockAfterSkip(target, scope));
      else notify.ok('skipped current track');
    } catch (e) {
      notify.err(`skip: ${errorMessage(e)}`);
    } finally {
      setBusy(null);
    }
  };

  const doNeverPlay = async (scope: BlockType, skipToo: boolean) => {
    const target = skipTarget;
    if (!target?.id) return;
    setBusy('never-play');
    try {
      const r = await blockMutation.mutateAsync({ trackId: target.id, scope });
      let skip: SkipOutcome = 'not-asked';
      let skipError: string | undefined;
      if (skipToo) {
        const onAirId = await refetchOnAirId(queryClient);
        const decision = skipDecision({ targetId: target.id, onAirId });
        if (decision === 'skip') {
          setBusy('skip');
          try {
            await actionMutation.mutateAsync({ path: '/dj/skip', body: { expectId: target.id } });
            skip = 'done';
          } catch (e) {
            skip = skipFailureOutcome(e);
            if (skip === 'failed') skipError = errorMessage(e);
          }
        } else {
          skip = decision;
        }
      }
      const toast = neverPlayToast({ ...target, scope, block: r.block, purged: r.purged, skip, skipError });
      notifyNeverPlay(toast, r.entry, e => unblockMutation.mutateAsync(e));
    } catch (e) {
      notify.err(`never play: ${errorMessage(e)}`);
    } finally {
      setBusy(null);
      void queryClient.invalidateQueries({ queryKey: dashKeys.status() });
    }
  };

  const doFade = async () => {
    setBusy('fade');
    try {
      await actionMutation.mutateAsync({
        path: '/dj/fade',
        body: np?.subsonic_id ? { expectId: np.subsonic_id } : {},
      });
      notify.ok('fading to next track');
    } catch (e) {
      notify.err(`fade: ${errorMessage(e)}`);
    } finally {
      setBusy(null);
    }
  };

  const doStopStream = async () => {
    setBusy('stream-stop');
    try {
      await actionMutation.mutateAsync({ path: '/stream-stop', body: {} });
      notify.ok('stream stopped, station is off air');
    } catch (e) {
      notify.err(`stop stream: ${errorMessage(e)}`);
    } finally {
      setBusy(null);
    }
  };

  const doStartStream = async () => {
    setBusy('stream-start');
    try {
      await actionMutation.mutateAsync({ path: '/stream-start', body: {} });
      notify.ok('stream started, station is on air');
    } catch (e) {
      notify.err(`start stream: ${errorMessage(e)}`);
    } finally {
      setBusy(null);
    }
  };

  const moveRow = async (t: QueueEntry, to: MoveVars['to']) => {
    const qid = typeof t.qid === 'string' ? t.qid : '';
    const expectRev = typeof q.queueRev === 'string' ? q.queueRev : '';
    if (!qid || !expectRev) return;
    setBusy(`move:${qid}`);
    try {
      const out = await moveMutation.mutateAsync({ qid, to, expectRev, title: t.title });
      if (out.moved === false) {
        notify.ok('track is already in that position');
      } else if (to === 'next') {
        notify.ok(
          out.landedAfterCommitted
            ? `moved “${t.title || 'track'}” after the track already on its way to air`
            : `moved “${t.title || 'track'}” to play next`,
        );
      } else {
        notify.ok(`moved “${t.title || 'track'}” ${to === 'up' ? 'up' : 'down'}`);
      }
    } catch (e) {
      if (e instanceof AdminResponseError) {
        const body = e.body as QueueEditResponse | undefined;
        applyQueueOrder(queryClient, body);
      }
      await queryClient.invalidateQueries({ queryKey: dashKeys.status() });
      notify.err(errorMessage(e));
    } finally {
      setBusy(null);
    }
  };

  const removeRow = async (t: QueueEntry) => {
    const id = typeof t.subsonic_id === 'string' ? t.subsonic_id : '';
    if (!id) return;
    const qid = typeof t.qid === 'string' ? t.qid : undefined;
    const expectRev = typeof q.queueRev === 'string' ? q.queueRev : undefined;
    setBusy(`remove:${qid ?? id}`);
    await removeQueuedRow(queryClient, id);
    try {
      await removeMutation.mutateAsync({ id, qid, expectRev });
      notify.ok(`removed from queue: ${t.title || 'track'}`);
    } catch (e) {
      if (e instanceof AdminResponseError) {
        const body = e.body as QueueEditResponse | undefined;
        applyQueueOrder(queryClient, body);
      }
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: dashKeys.status() }),
        queryClient.invalidateQueries({ queryKey: dashKeys.requests() }),
      ]);
      notify.err(`remove: ${errorMessage(e)}`);
    } finally {
      setBusy(null);
    }
  };

  const clearQueue = async () => {
    const expectRev = typeof q.queueRev === 'string' ? q.queueRev : '';
    if (!expectRev) return;
    setBusy('clear');
    try {
      const out = await clearMutation.mutateAsync(expectRev);
      const removed = typeof out.removed === 'number' ? out.removed : 0;
      const keptCount = Array.isArray(out.kept) ? out.kept.length : 0;
      notify.ok(
        `cleared ${removed} track${removed === 1 ? '' : 's'}`
        + (keptCount ? ` · kept ${keptCount}` : ''),
      );
    } catch (e) {
      if (e instanceof AdminResponseError) {
        const body = e.body as QueueEditResponse | undefined;
        applyQueueOrder(queryClient, body);
      }
      await queryClient.invalidateQueries({ queryKey: dashKeys.status() });
      notify.err(`clear queue: ${errorMessage(e)}`);
    } finally {
      setBusy(null);
    }
  };

  const cancelBlock = async (block: { id: string; label: string }) => {
    setBusy(`block:${block.id}`);
    try {
      const out = await cancelBlockMutation.mutateAsync(block.id);
      const removed = out.removed ?? 0;
      notify.ok(
        `cancelled ${removed} track${removed === 1 ? '' : 's'} from ${out.label || block.label}`
        + (out.kept ? ` · ${out.kept} already committed and will play out` : ''),
      );
    } catch (e) {
      notify.err(`cancel block: ${errorMessage(e)}`);
    } finally {
      setBusy(null);
    }
  };

  const q: QueueState = status?.queue || {};
  const currentEntry = q.current ?? null;
  const upcoming = q.upcoming || [];
  const history = q.history || [];
  const tz = status?.timezone;
  const locale = status?.locale;
  const err = statusQuery.error ? errorMessage(statusQuery.error) : null;
  const steerQueued = new Set((steerQuery.data?.queued || []).map(t => t.id).filter(Boolean));

  const online = status?.streamOnline === true;
  const offline = status?.streamOnline === false;
  const liveRunsAs = q.mode?.runsAs ?? 'auto';
  const showName = status?.activeShow?.name || status?.context?.time?.show || '—';
  const djName =
    status?.dj && typeof status.dj === 'object' && 'name' in status.dj
      ? String((status.dj as { name?: unknown }).name ?? '—')
      : '—';
  const queueRev = typeof q.queueRev === 'string' ? q.queueRev : '';

  const startedAt = currentEntry?.startedAt;
  const npRequestedBy = currentEntry?.requestedBy;
  const durationSec =
    typeof np?.duration === 'number' && Number.isFinite(np.duration)
      ? np.duration
      : typeof currentEntry?.duration === 'number' && Number.isFinite(currentEntry.duration)
        ? currentEntry.duration
        : null;
  const nowMs = useNowMs(Boolean(startedAt && durationSec != null && durationSec > 0));
  const startedMs = startedAt ? Date.parse(startedAt) : NaN;
  const elapsedSec =
    nowMs != null && Number.isFinite(startedMs) && durationSec != null
      ? Math.max(0, Math.min(durationSec, (nowMs - startedMs) / 1000))
      : null;
  const progressPct =
    elapsedSec != null && durationSec != null && durationSec > 0
      ? Math.round((elapsedSec / durationSec) * 1000) / 10
      : null;

  const progressBarRef = useRef<HTMLDivElement | null>(null);
  useDynamicStyle(progressBarRef, { width: `${progressPct ?? 0}%` });

  const trimmedFilter = filterText.trim().toLowerCase();
  const indexedUpcoming = upcoming.map((t, index) => ({ t, index }));
  const filteredUpcoming = !trimmedFilter
    ? indexedUpcoming
    : indexedUpcoming.filter(({ t }) => {
        const hay = [t.title, t.artist, t.album, t.requestedBy, t.block?.label]
          .filter(Boolean)
          .join(' ')
          .toLowerCase();
        return hay.includes(trimmedFilter);
      });

  const totalNextDuration = formatTotalDuration(upcoming);
  const nextTransition = q.nextTransition ?? '—';

  return (
    <div className="grid gap-4">
      {err && <ErrorState error={err} />}

      <Card
        title="Now playing"
        sub={
          online
            ? `on air${status?.streamBitrate ? ` · ${status.streamBitrate} kbps` : ''}`
            : offline
              ? 'off air'
              : 'connecting…'
        }
        right={
          <div className="flex flex-wrap items-center gap-2">
            <Pill tone={online ? 'accent' : 'default'} dot={online}>
              {online ? 'Live' : offline ? 'Off Air' : '…'}
            </Pill>
            <Pill tone="default">Mode: {liveRunsAs}</Pill>
            {q.pickerBusy && <Pill tone="ink">DJ thinking</Pill>}
          </div>
        }
        className="border-ink"
      >
        {!status && !err ? (
          <SkeletonText lines={3} />
        ) : (
          <div className="grid gap-4">
            <div className="stack-mobile flex items-start justify-between gap-4">
              <div className="min-w-0 flex-1">
                {np?.title ? (
                  <>
                    <div className="text-[20px] leading-[1.2] font-bold tracking-[-0.01em] text-ink">
                      {np.title}{' '}
                      {np.artist ? <span className="font-semibold text-muted">— {np.artist}</span> : null}
                    </div>
                    <div className="caption mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1">
                      {np.album ? <span>album · {np.album}</span> : null}
                      <span>DJ {djName}</span>
                      <span>· {showName}</span>
                      {fileFormat ? <span>· {fileFormat}</span> : null}
                      {startedAt ? (
                        <span className="mono-num">
                          · started {fmtClock(startedAt, tz, locale)}
                        </span>
                      ) : null}
                      {npRequestedBy ? (
                        <span className="font-bold tracking-[0.12em] text-vermilion uppercase">
                          · requested by {npRequestedBy}
                        </span>
                      ) : null}
                    </div>
                  </>
                ) : (
                  <div className="text-[18px] font-bold text-muted">
                    {offline ? 'Stream stopped — station is off air' : 'Nothing reported playing'}
                  </div>
                )}

                {np?.title && durationSec != null && (
                  <div className="mt-3 max-w-[540px]">
                    <div className="h-1.5 w-full overflow-hidden border border-separator-strong bg-[var(--overlay)]">
                      <div
                        ref={progressBarRef}
                        className="h-full bg-vermilion transition-[width] duration-500"
                      />
                    </div>
                    <div className="mono-num mt-1 flex justify-between text-[10px] text-muted">
                      <span>{elapsedSec != null ? fmtTime(elapsedSec) : '–:––'}</span>
                      <span>{fmtTime(durationSec)}</span>
                    </div>
                  </div>
                )}
              </div>

              <div className="flex shrink-0 flex-wrap items-center gap-2">
                <Btn
                  tone="danger"
                  disabled={!!busy || !np?.title || offline}
                  onClick={openSkip}
                  title="Skip current track or block it from airing again"
                >
                  <SkipForward className="size-3.5" aria-hidden="true" />
                  {busy === 'never-play' ? 'Blocking…' : busy === 'skip' ? 'Skipping…' : 'Skip'}
                </Btn>
                <Btn
                  disabled={!!busy || !np?.title || offline}
                  onClick={() => void doFade()}
                  title="Fade smoothly into the next track"
                >
                  <FastForward className="size-3.5" aria-hidden="true" />
                  {busy === 'fade' ? 'Fading…' : 'Fade'}
                </Btn>
                {offline ? (
                  <Btn
                    tone="accent"
                    disabled={!!busy}
                    onClick={() => void doStartStream()}
                    title="Start broadcast stream output"
                  >
                    <Play className="size-3.5" aria-hidden="true" />
                    {busy === 'stream-start' ? 'Starting…' : 'Start stream'}
                  </Btn>
                ) : (
                  <Btn
                    tone="danger"
                    disabled={!!busy || !status}
                    onClick={() => setConfirmStop(true)}
                    title="Stop the live broadcast stream"
                  >
                    <Square className="size-3.5" aria-hidden="true" />
                    {busy === 'stream-stop' ? 'Stopping…' : 'Stop stream'}
                  </Btn>
                )}
              </div>
            </div>
          </div>
        )}
      </Card>

      <Card
        title="Next on air"
        sub={`${upcoming.length} track${upcoming.length === 1 ? '' : 's'} · ${totalNextDuration}`}
        right={
          <div className="flex flex-wrap items-center gap-2.5">
            <span className="text-[9px] font-bold tracking-[0.18em] text-muted uppercase">
              Next seam: <span className="text-ink">{nextTransition}</span>
            </span>
            <Link
              href="/admin/library"
              className="inline-flex h-7 items-center border border-separator-strong px-2.5 text-[10px] font-bold tracking-[0.14em] text-ink uppercase hover:bg-[var(--overlay)]"
            >
              + Add from Library
            </Link>
            <Btn
              sm
              tone="danger"
              disabled={!!busy || upcoming.length === 0 || !queueRev}
              onClick={() => setConfirmClear(true)}
              title="Clear editable upcoming tracks from the queue"
            >
              <Trash2 className="size-3" aria-hidden="true" />
              {busy === 'clear' ? 'Clearing…' : 'Clear queue'}
            </Btn>
          </div>
        }
        bodyClass="px-3.5 py-2.5"
      >
        {upcoming.length > 0 && (
          <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2 border-b border-dashed border-separator-strong pb-2">
            <label className="relative flex min-w-[220px] flex-1 items-center sm:max-w-[360px]">
              <Search className="pointer-events-none absolute left-2 size-3.5 text-muted" aria-hidden="true" />
              <input
                type="search"
                value={filterText}
                onChange={e => setFilterText(e.target.value)}
                placeholder="Filter upcoming tracks, artists, albums…"
                aria-label="Filter upcoming tracks"
                className="h-8 w-full border border-separator-strong bg-transparent pr-2 pl-7 text-[12px] text-ink placeholder:text-muted focus:border-ink focus:outline-none"
              />
            </label>
            <div className="text-[10px] tracking-[0.06em] text-muted">
              {trimmedFilter
                ? `Showing ${filteredUpcoming.length} of ${upcoming.length} upcoming tracks`
                : `Showing all ${upcoming.length} upcoming tracks`}
            </div>
          </div>
        )}

        {upcoming.length === 0 ? (
          <div className="flex flex-wrap items-center justify-between gap-2 py-3 text-[12px] text-muted italic">
            <span>Queue is empty — fallback rotation will take over unless tracks are added.</span>
            <Link
              href="/admin/library"
              className="border border-separator-strong px-2.5 py-1 text-[10px] font-bold tracking-[0.14em] text-ink uppercase not-italic hover:bg-[var(--overlay)]"
            >
              Browse Library
            </Link>
          </div>
        ) : filteredUpcoming.length === 0 ? (
          <div className="py-3 text-[12px] text-muted italic">
            No upcoming tracks match “{filterText.trim()}”.
          </div>
        ) : (
          <ul className="divide-y divide-dashed divide-separator-strong">
            {filteredUpcoming.map(({ t, index }) => {
              const rowKey = t.qid || `${t.subsonic_id ?? ''}:${index}`;
              const isLocked = t.locked === true;
              const isFirst = index === 0;
              const isLast = index === upcoming.length - 1;
              const rowDisabled = !!busy || isLocked || !t.qid || !queueRev;
              const removeDisabled = !!busy || isLocked || !t.subsonic_id;
              const badge = sourceBadgeLabel(t.source);
              const firstOfBlock =
                t.block && upcoming.findIndex(u => u.block?.id === t.block!.id) === index;

              return (
                <li
                  key={rowKey}
                  className="flex flex-wrap items-center gap-2.5 px-1.5 py-2 transition-colors hover:bg-[var(--overlay)] sm:flex-nowrap"
                >
                  <span
                    className={cn(
                      'size-2 shrink-0 border',
                      t.requestedBy ? 'border-vermilion bg-vermilion' : 'border-ink/40 bg-transparent',
                    )}
                    aria-hidden="true"
                  />
                  <span className="mono-num w-6 shrink-0 text-[10px] text-muted">
                    {String(index + 1).padStart(2, '0')}
                  </span>

                  <div className="min-w-0 flex-1">
                    <div className="truncate text-[13px] font-semibold text-ink">
                      {t.title || 'Untitled track'}{' '}
                      {t.artist ? <span className="font-normal text-muted">— {t.artist}</span> : null}
                      {t.album ? (
                        <span className="hidden font-normal text-muted/80 md:inline"> · {t.album}</span>
                      ) : null}
                    </div>
                    {(t.requestedBy || badge || t.stemSeam || isLocked || t.sent || firstOfBlock || (typeof t.subsonic_id === 'string' && steerQueued.has(t.subsonic_id))) && (
                      <div className="mt-0.5 flex flex-wrap items-center gap-2">
                        {t.requestedBy ? (
                          <span className="text-[9px] font-bold tracking-[0.16em] text-vermilion uppercase">
                            ↳ {t.requestedBy}
                          </span>
                        ) : null}
                        {badge ? (
                          <span className="text-[9px] font-bold tracking-[0.14em] text-muted uppercase">
                            {badge}
                          </span>
                        ) : null}
                        {typeof t.subsonic_id === 'string' && steerQueued.has(t.subsonic_id) ? (
                          <span className="text-[9px] font-bold tracking-[0.14em] text-ink/70 uppercase">
                            steer
                          </span>
                        ) : null}
                        {t.stemSeam ? (
                          <span className="text-[9px] font-bold tracking-[0.14em] text-vermilion/80 uppercase">
                            Stem blend
                          </span>
                        ) : null}
                        {firstOfBlock && t.block ? (
                          <span className="inline-flex items-center gap-1.5">
                            <span className="text-[9px] font-bold tracking-[0.14em] text-ink/70 uppercase">
                              {t.block.label} · {t.block.index}/{t.block.size}
                            </span>
                            <button
                              type="button"
                              onClick={() => void cancelBlock({ id: t.block!.id, label: t.block!.label })}
                              disabled={!!busy}
                              className="text-[9px] font-bold tracking-[0.14em] text-muted uppercase hover:text-vermilion disabled:opacity-50"
                            >
                              cancel block
                            </button>
                          </span>
                        ) : null}
                        <QueueHeldBadge sent={t.sent} />
                        {isLocked ? (
                          <span
                            title="Pause-and-talk break is armed ahead of this track"
                            className="inline-flex items-center gap-1 text-[9px] font-bold tracking-[0.14em] text-muted uppercase"
                          >
                            <Lock className="size-2.5" aria-hidden="true" />
                            Locked
                          </span>
                        ) : null}
                      </div>
                    )}
                  </div>

                  <span
                    title={t.airsAt ? 'Forecast start time' : undefined}
                    className="mono-num shrink-0 text-[11px] whitespace-nowrap text-muted"
                  >
                    {[
                      t.airsAt ? fmtClockMinute(t.airsAt, tz, locale) : '',
                      typeof t.duration === 'number' ? fmtTime(t.duration) : '',
                    ]
                      .filter(Boolean)
                      .join(' · ') || '—'}
                  </span>

                  <div className="flex shrink-0 items-center gap-1">
                    <button
                      type="button"
                      disabled={rowDisabled || isFirst}
                      onClick={() => void moveRow(t, 'next')}
                      title="Play next"
                      aria-label={`Play ${t.title || 'track'} next`}
                      className="inline-flex size-7 items-center justify-center border border-separator-strong text-muted transition-colors hover:border-ink hover:text-ink disabled:cursor-not-allowed disabled:opacity-35"
                    >
                      <ArrowUpToLine className="size-3.5" aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      disabled={rowDisabled || isFirst}
                      onClick={() => void moveRow(t, 'up')}
                      title="Move up"
                      aria-label={`Move ${t.title || 'track'} up`}
                      className="inline-flex size-7 items-center justify-center border border-separator-strong text-muted transition-colors hover:border-ink hover:text-ink disabled:cursor-not-allowed disabled:opacity-35"
                    >
                      <ChevronUp className="size-3.5" aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      disabled={rowDisabled || isLast}
                      onClick={() => void moveRow(t, 'down')}
                      title="Move down"
                      aria-label={`Move ${t.title || 'track'} down`}
                      className="inline-flex size-7 items-center justify-center border border-separator-strong text-muted transition-colors hover:border-ink hover:text-ink disabled:cursor-not-allowed disabled:opacity-35"
                    >
                      <ChevronDown className="size-3.5" aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      disabled={removeDisabled}
                      onClick={() => void removeRow(t)}
                      title="Remove from queue"
                      aria-label={`Remove ${t.title || 'track'} from queue`}
                      className="inline-flex size-7 items-center justify-center border border-separator-strong text-muted transition-colors hover:border-vermilion hover:bg-vermilion/10 hover:text-vermilion disabled:cursor-not-allowed disabled:opacity-35"
                    >
                      <X className="size-3.5" aria-hidden="true" />
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </Card>

      <Card
        title="Recently played"
        sub={`${history.length} track${history.length === 1 ? '' : 's'}`}
        bodyClass="px-3.5 py-2"
      >
        {history.length === 0 ? (
          <div className="py-2 text-[12px] text-muted italic">No tracks in recent history yet.</div>
        ) : (
          <ul className="divide-y divide-dashed divide-separator-strong">
            {history.map((t, i) => (
              <li
                key={`${t.subsonic_id ?? ''}:${t.startedAt ?? t.t ?? ''}:${i}`}
                className="flex items-center gap-2.5 px-1.5 py-1.5"
              >
                <Radio className="size-3 shrink-0 text-muted/70" aria-hidden="true" />
                <div className="min-w-0 flex-1 truncate text-[12px] text-ink">
                  {t.title || 'Untitled track'}{' '}
                  {t.artist ? <span className="text-muted">— {t.artist}</span> : null}
                </div>
                <span className="mono-num shrink-0 text-[10px] whitespace-nowrap text-muted">
                  {fmtClock(t.startedAt ?? t.t, tz, locale) || '—'}
                </span>
              </li>
            ))}
          </ul>
        )}
      </Card>

      <V3AlertDialog
        open={confirmSkip}
        onOpenChange={setConfirmSkip}
        title="Skip current track"
        description={
          skipTarget
            ? `Skip “${skipTarget.title}”${skipTarget.artist ? ` — ${skipTarget.artist}` : ''} for everyone tuned in, keep it off the air for good, or both.`
            : ''
        }
        details={skipTarget && <SkipChoices target={skipTarget} value={skipChoice} onChange={setSkipChoice} />}
        altLabel={skipChoice === 'skip' ? undefined : 'block, let it finish'}
        onAlt={() => {
          if (skipChoice !== 'skip') void doNeverPlay(skipChoice, false);
        }}
        confirmLabel={skipChoice === 'skip' ? 'skip track' : 'block + skip now'}
        danger
        onConfirm={() => void (skipChoice === 'skip' ? doSkip() : doNeverPlay(skipChoice, true))}
      />

      <V3AlertDialog
        open={confirmStop}
        onOpenChange={setConfirmStop}
        title="Stop live stream"
        description="Stop the Icecast broadcast output? Listeners will be disconnected and the station will remain off air until you start it again."
        confirmLabel="stop stream"
        danger
        onConfirm={() => void doStopStream()}
      />

      <V3AlertDialog
        open={confirmClear}
        onOpenChange={setConfirmClear}
        title="Clear upcoming queue"
        description={
          liveRunsAs === 'auto'
            ? 'Remove editable upcoming tracks? In Auto mode, listener requests and the track already handed to the mixer stay queued.'
            : 'Remove all uncommitted upcoming tracks? Any track already handed to the mixer will finish airing.'
        }
        confirmLabel="clear queue"
        danger
        onConfirm={() => void clearQueue()}
      />
    </div>
  );
}
