import { useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useT, type Messages } from "../i18n";
import { api, errorMessage } from "../lib/ipc";
import { forEachLimit, formatDuration, heightLabel, looksLikeUrl, parseLinks, pickHeight, STANDARD_HEIGHTS } from "../lib/format";
import type { DownloadOptions, EnqueueItem, PlaylistProbe, ProbeResult, VideoProbe } from "../lib/types";
import { useQueue } from "../stores/queue";
import { optionsFromSettings, useSettings } from "../stores/settings";
import { OptionsPanel, shortPath } from "./OptionsPanel";
import { QueueList } from "./QueueList";
import { Button, Checkbox, ErrorNote, Group, Icon, Notice, Spinner, Thumb } from "./ui";

/** One line of a pasted list of links, and what reading it gave. */
type BatchRow =
  | { link: string; state: "loading" }
  | { link: string; state: "ok"; result: ProbeResult }
  | { link: string; state: "error"; error: string };

/** How many links of a list are read at once: each one runs yt-dlp. */
const BATCH_CONCURRENCY = 3;

/** Queue items for one read link: a video, or every entry of a playlist. */
function itemsFor(r: ProbeResult, options: DownloadOptions): EnqueueItem[] {
  if (r.kind === "video") return [{ url: r.url, videoId: r.id, title: r.title, thumbnail: r.thumbnail, options, playlist: null }];
  return r.entries.map((e) => ({
    url: e.url,
    videoId: e.id,
    title: e.title,
    thumbnail: e.thumbnail,
    options,
    playlist: { title: r.title, index: e.index },
  }));
}

export function DownloadView() {
  const t = useT();
  const d = t.download;
  const settings = useSettings((s) => s.settings);
  const hasJobs = useQueue((s) => s.jobs.length > 0);
  const [url, setUrl] = useState("");
  const [probing, setProbing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<ProbeResult | null>(null);
  const [batch, setBatch] = useState<BatchRow[] | null>(null);
  const [options, setOptions] = useState<DownloadOptions>(() => optionsFromSettings(settings));
  const [notice, setNotice] = useState<string | null>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const probeId = useRef(0);
  // The action bar is portalled here so it spans the window while the column stays narrow.
  const [barSlot, setBarSlot] = useState<HTMLDivElement | null>(null);

  useEffect(() => inputRef.current?.focus(), []);

  useEffect(() => {
    if (!notice) return;
    const t = setTimeout(() => setNotice(null), 3500);
    return () => clearTimeout(t);
  }, [notice]);

  async function runProbe(target = url) {
    const links = parseLinks(target);
    if (links.length > 1) return runBatch(links);
    const link = links[0];
    if (!link) return;
    if (!looksLikeUrl(link)) {
      setError(d.notALink);
      return;
    }
    const id = ++probeId.current;
    setProbing(true);
    setError(null);
    setResult(null);
    setBatch(null);
    try {
      const r = await api.probe(link);
      if (id !== probeId.current) return; // a newer probe superseded this one
      const base = optionsFromSettings(useSettings.getState().settings);
      setOptions(r.kind === "video" ? { ...base, maxHeight: pickHeight(r.heights, base.maxHeight) } : base);
      setResult(r);
    } catch (e) {
      if (id === probeId.current) setError(errorMessage(e));
    } finally {
      if (id === probeId.current) setProbing(false);
    }
  }

  async function runBatch(links: string[]) {
    if (!links.some(looksLikeUrl)) {
      setError(d.notALink);
      return;
    }
    const id = ++probeId.current;
    setProbing(false);
    setError(null);
    setResult(null);
    setOptions(optionsFromSettings(useSettings.getState().settings));
    setBatch(links.map((link): BatchRow => (looksLikeUrl(link) ? { link, state: "loading" } : { link, state: "error", error: d.notALink })));
    const update = (i: number, row: BatchRow) => {
      if (id === probeId.current) setBatch((rows) => rows && rows.map((r, j) => (j === i ? row : r)));
    };
    const pending = links.flatMap((link, i) => (looksLikeUrl(link) ? [i] : []));
    await forEachLimit(pending, BATCH_CONCURRENCY, async (i) => {
      if (id !== probeId.current) return; // superseded: don't start more yt-dlp runs
      const link = links[i];
      try {
        update(i, { link, state: "ok", result: await api.probe(link) });
      } catch (e) {
        update(i, { link, state: "error", error: errorMessage(e) });
      }
    });
  }

  async function pasteFromClipboard() {
    try {
      const text = parseLinks(await navigator.clipboard.readText()).join("\n");
      if (text) {
        setUrl(text);
        void runProbe(text);
      }
    } catch {
      inputRef.current?.focus();
      setError(d.clipboardFailed);
    }
  }

  function reset(message: string) {
    probeId.current++;
    setResult(null);
    setBatch(null);
    setUrl("");
    setNotice(message);
    inputRef.current?.focus();
  }

  const batchLoading = batch?.some((r) => r.state === "loading") ?? false;

  return (
    <div className="flex min-h-full flex-col">
      <div className="mx-auto flex w-full max-w-[640px] flex-1 flex-col gap-6 px-5 pt-8 pb-8">
        <form
          className="flex min-h-12 items-start gap-3 rounded-[var(--radius-group)] bg-surface py-1.5 pr-1.5 pl-4 elev-group transition-shadow focus-within:focus-ring"
          onSubmit={(e) => {
            e.preventDefault();
            void runProbe();
          }}
        >
          <Icon name="link" className="mt-2.5 size-4 shrink-0 text-label-secondary" />
          {/* A textarea so a list of links, one per line, can be pasted or typed (Shift+Return adds a line). */}
          <textarea
            ref={inputRef}
            rows={Math.min(url.split("\n").length, 6)}
            className="min-w-0 flex-1 resize-none bg-transparent py-2 text-sm leading-5 text-label outline-none placeholder:text-label-tertiary"
            placeholder={d.placeholder}
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                e.currentTarget.form?.requestSubmit();
              }
            }}
            onPaste={(e) => {
              const links = parseLinks(e.clipboardData.getData("text"));
              // Pasting into a list that's being built adds to it; otherwise links replace the field and are read at once.
              if (url.includes("\n") || !links.some(looksLikeUrl)) return;
              e.preventDefault();
              const text = links.join("\n");
              setUrl(text);
              void runProbe(text);
            }}
            spellCheck={false}
            autoComplete="off"
            aria-label={d.linkLabel}
          />
          <Button variant="ghost" className="mt-1" onClick={pasteFromClipboard} title={d.pasteTitle}>
            <Icon name="clipboard" className="size-3.5" /> {d.paste}
          </Button>
          {/* Fetch is the primary action until there's something to download. */}
          <Button
            type="submit"
            variant={result || batch ? "secondary" : "primary"}
            className="mt-1 min-w-18"
            disabled={probing || batchLoading || !url.trim()}
          >
            {probing || batchLoading ? <Spinner className="size-3.5" /> : d.fetch}
          </Button>
        </form>

        {notice && <Notice>{notice}</Notice>}
        {error && <ErrorNote>{error}</ErrorNote>}
        {probing && (
          <div className="flex items-center gap-2.5 px-1 text-[13px] text-label-secondary">
            <Spinner className="size-3.5" /> {d.reading}
          </div>
        )}

        {result?.kind === "video" && (
          <VideoSection
            video={result}
            options={options}
            onOptions={setOptions}
            barSlot={barSlot}
            onDownload={async () => {
              await api.enqueue([
                { url: result.url, videoId: result.id, title: result.title, thumbnail: result.thumbnail, options, playlist: null },
              ]);
              reset(d.addedOne(result.title));
            }}
          />
        )}

        {result?.kind === "playlist" && (
          <PlaylistSection
            playlist={result}
            options={options}
            onOptions={setOptions}
            barSlot={barSlot}
            onDownload={async (indices) => {
              const items = result.entries
                .filter((e) => indices.has(e.index))
                .map((e) => ({
                  url: e.url,
                  videoId: e.id,
                  title: e.title,
                  thumbnail: e.thumbnail,
                  options,
                  playlist: { title: result.title, index: e.index },
                }));
              await api.enqueue(items);
              reset(d.addedMany(items.length, result.title));
            }}
          />
        )}

        {batch && (
          <BatchSection
            rows={batch}
            options={options}
            onOptions={setOptions}
            barSlot={barSlot}
            onDownload={async (results) => {
              const items = results.flatMap((r) => itemsFor(r, options));
              await api.enqueue(items);
              reset(d.addedBatch(items.length));
            }}
          />
        )}

        {!result && !batch && !probing && !error && !hasJobs && (
          <div className="flex flex-col items-center gap-3 py-16 text-center">
            <span className="flex size-14 items-center justify-center rounded-2xl bg-accent-soft text-accent-strong">
              <Icon name="download" className="size-6" />
            </span>
            <div>
              <p className="text-[15px] font-semibold">{d.emptyTitle}</p>
              <p className="mt-1 text-[13px] text-label-secondary">{d.emptyBody}</p>
            </div>
          </div>
        )}

        <QueueList />
      </div>
      <div ref={setBarSlot} className="sticky bottom-0 empty:hidden" />
    </div>
  );
}

/** Bottom bar with the page's one primary action and a summary of exactly what it will do. */
function ActionBar({ slot, title, detail, children }: { slot: HTMLElement | null; title: ReactNode; detail: ReactNode; children: ReactNode }) {
  if (!slot) return null;
  return createPortal(
    <div className="flex h-15 items-center justify-between gap-4 border-t-[0.5px] border-separator px-5 material-bar">
      <div className="flex min-w-0 flex-col">
        <span className="text-[13px] font-medium">{title}</span>
        <span className="truncate text-xs text-label-secondary">{detail}</span>
      </div>
      {children}
    </div>,
    slot,
  );
}

function summary(t: Messages, options: DownloadOptions, folder: string): string {
  const parts =
    options.mode === "audio"
      ? [t.common.audio, options.audioFormat.toUpperCase()]
      : [t.common.video, options.maxHeight ? heightLabel(options.maxHeight) : t.common.bestQuality, options.videoContainer.toUpperCase()];
  return [...parts, folder].join(" · ");
}

function useBusy() {
  const [busy, setBusy] = useState(false);
  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    try {
      await fn();
    } finally {
      setBusy(false);
    }
  };
  return [busy, run] as const;
}

function VideoSection({
  video,
  options,
  onOptions,
  onDownload,
  barSlot,
}: {
  video: VideoProbe;
  options: DownloadOptions;
  onOptions: (o: DownloadOptions) => void;
  onDownload: () => Promise<void>;
  barSlot: HTMLElement | null;
}) {
  const t = useT();
  const [busy, run] = useBusy();
  return (
    <>
      <div className="flex items-center gap-4">
        <Thumb src={video.thumbnail} alt="" className="aspect-video w-36 !rounded-lg" />
        <div className="min-w-0 flex-1">
          <h2 className="line-clamp-2 text-xl leading-[25px] font-semibold tracking-tight">{video.title}</h2>
          <p className="mt-0.5 text-[13px] text-label-secondary">
            {[video.uploader, formatDuration(video.duration), video.heights[0] && t.download.upTo(video.heights[0])].filter(Boolean).join(" · ")}
          </p>
        </div>
      </div>
      <OptionsPanel options={options} onChange={onOptions} heights={video.heights} subtitleLangs={video.subtitleLangs} />
      <ActionBar slot={barSlot} title={t.download.oneVideo} detail={summary(t, options, shortPath(options.outputDir))}>
        <Button variant="primary" size="lg" disabled={busy} onClick={() => run(onDownload)}>
          <Icon name="download" /> {t.download.download}
        </Button>
      </ActionBar>
    </>
  );
}

function PlaylistSection({
  playlist,
  options,
  onOptions,
  onDownload,
  barSlot,
}: {
  playlist: PlaylistProbe;
  options: DownloadOptions;
  onOptions: (o: DownloadOptions) => void;
  onDownload: (indices: Set<number>) => Promise<void>;
  barSlot: HTMLElement | null;
}) {
  const t = useT();
  const d = t.download;
  const [selected, setSelected] = useState<Set<number>>(() => new Set(playlist.entries.map((e) => e.index)));
  const [filter, setFilter] = useState("");
  const [busy, run] = useBusy();
  const visible = playlist.entries.filter((e) => e.title.toLowerCase().includes(filter.trim().toLowerCase()));
  const total = playlist.entries.length;
  const allSelected = selected.size === total;

  const toggle = (index: number) =>
    setSelected((s) => {
      const next = new Set(s);
      if (next.has(index)) next.delete(index);
      else next.add(index);
      return next;
    });

  return (
    <>
      <div className="flex items-center gap-4">
        <span className="flex size-16 shrink-0 items-center justify-center rounded-[14px] bg-accent-soft text-accent-strong">
          <Icon name="list" className="size-6" />
        </span>
        <div className="min-w-0">
          <h2 className="line-clamp-2 text-xl leading-[25px] font-semibold tracking-tight">{playlist.title}</h2>
          <p className="mt-0.5 text-[13px] text-label-secondary">
            {[playlist.uploader, d.videos(total), d.playlistFolder].filter(Boolean).join(" · ")}
          </p>
        </div>
      </div>

      {total === 0 ? (
        <ErrorNote>{d.playlistEmpty}</ErrorNote>
      ) : (
        <Group
          header={<span className="tabular-nums">{d.selected(selected.size, total)}</span>}
          accessory={
            <div className="flex items-center gap-2 font-normal">
              <label className="flex h-6 w-40 items-center gap-1.5 rounded-md bg-fill px-2 transition-colors focus-within:bg-surface focus-within:focus-ring">
                <Icon name="search" className="size-3.5 shrink-0 text-label-tertiary" />
                <input
                  className="min-w-0 flex-1 bg-transparent text-xs text-label outline-none placeholder:text-label-tertiary"
                  placeholder={d.filter}
                  value={filter}
                  onChange={(e) => setFilter(e.target.value)}
                  aria-label={d.filterLabel}
                />
              </label>
              <Button
                size="sm"
                variant="plain"
                onClick={() => setSelected(allSelected ? new Set() : new Set(playlist.entries.map((e) => e.index)))}
              >
                {allSelected ? d.selectNone : d.selectAll}
              </Button>
            </div>
          }
          className="max-h-[316px] overflow-y-auto"
        >
          <ul>
            {visible.map((e) => {
              const on = selected.has(e.index);
              return (
                <li
                  key={`${e.index}-${e.id}`}
                  className="relative [&+&]:before:absolute [&+&]:before:top-0 [&+&]:before:right-0 [&+&]:before:left-[144px] [&+&]:before:border-t-[0.5px] [&+&]:before:border-separator"
                >
                  <label className="flex h-[52px] items-center gap-3 px-4 transition-colors hover:bg-accent-faint">
                    <Checkbox checked={on} onChange={() => toggle(e.index)} />
                    <span className="w-5 shrink-0 text-right text-[11px] tabular-nums text-label-tertiary">{e.index}</span>
                    <Thumb src={e.thumbnail} alt="" className={`aspect-video w-14 transition-opacity ${on ? "" : "opacity-50"}`} />
                    <span className={`min-w-0 flex-1 truncate text-sm ${on ? "" : "text-label-secondary"}`}>{e.title}</span>
                    <span className="shrink-0 text-xs tabular-nums text-label-secondary">{formatDuration(e.duration)}</span>
                  </label>
                </li>
              );
            })}
            {visible.length === 0 && <li className="px-4 py-5 text-center text-[13px] text-label-secondary">{d.noMatch(filter)}</li>}
          </ul>
        </Group>
      )}

      <OptionsPanel options={options} onChange={onOptions} heights={STANDARD_HEIGHTS} />
      <ActionBar
        slot={barSlot}
        title={selected.size === 0 ? d.nothingSelected : d.items(selected.size)}
        detail={summary(t, options, `${shortPath(options.outputDir)}/${playlist.title}`)}
      >
        <Button variant="primary" size="lg" disabled={busy || selected.size === 0} onClick={() => run(() => onDownload(selected))}>
          <Icon name="download" /> {selected.size > 0 ? d.downloadN(selected.size) : d.download}

        </Button>
      </ActionBar>
    </>
  );
}

function BatchSection({
  rows,
  options,
  onOptions,
  onDownload,
  barSlot,
}: {
  rows: BatchRow[];
  options: DownloadOptions;
  onOptions: (o: DownloadOptions) => void;
  onDownload: (results: ProbeResult[]) => Promise<void>;
  barSlot: HTMLElement | null;
}) {
  const t = useT();
  const d = t.download;
  // Links are selected as soon as they're read, so track what was turned off.
  const [unchecked, setUnchecked] = useState<Set<string>>(() => new Set());
  const [busy, run] = useBusy();
  const read = rows.filter((r) => r.state !== "loading").length;
  const chosen = rows.flatMap((r) => (r.state === "ok" && !unchecked.has(r.link) ? [r.result] : []));
  const count = chosen.reduce((n, r) => n + (r.kind === "video" ? 1 : r.entries.length), 0);

  const toggle = (link: string) =>
    setUnchecked((s) => {
      const next = new Set(s);
      if (next.has(link)) next.delete(link);
      else next.add(link);
      return next;
    });

  return (
    <>
      <Group
        header={
          <span className="flex items-center gap-2 tabular-nums">
            {d.links(rows.length)}
            {read < rows.length && (
              <span className="flex items-center gap-1.5 font-normal text-label-secondary">
                <Spinner className="size-3" /> {d.linksRead(read, rows.length)}
              </span>
            )}
          </span>
        }
        className="max-h-[316px] overflow-y-auto"
      >
        <ul>
          {rows.map((row) => {
            const on = row.state === "ok" && !unchecked.has(row.link);
            const r = row.state === "ok" ? row.result : null;
            return (
              <li
                key={row.link}
                className="relative [&+&]:before:absolute [&+&]:before:top-0 [&+&]:before:right-0 [&+&]:before:left-[116px] [&+&]:before:border-t-[0.5px] [&+&]:before:border-separator"
              >
                <label className="flex min-h-[52px] items-center gap-3 px-4 py-1.5 transition-colors hover:bg-accent-faint">
                  <Checkbox checked={on} disabled={row.state !== "ok"} onChange={() => toggle(row.link)} label={r?.title ?? row.link} />
                  {r?.kind === "playlist" ? (
                    <span className="flex aspect-video w-14 shrink-0 items-center justify-center rounded bg-accent-soft text-accent-strong">
                      <Icon name="list" className="size-4" />
                    </span>
                  ) : (
                    <Thumb src={r?.kind === "video" ? r.thumbnail : null} alt="" className={`aspect-video w-14 transition-opacity ${on ? "" : "opacity-50"}`} />
                  )}
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span className={`truncate text-sm ${on ? "" : "text-label-secondary"}`}>{r?.title ?? row.link}</span>
                    {row.state === "loading" && (
                      <span className="flex items-center gap-1.5 text-xs text-label-secondary">
                        <Spinner className="size-3" /> {d.reading}
                      </span>
                    )}
                    {row.state === "error" && <span className="line-clamp-2 text-xs text-accent-strong">{row.error}</span>}
                    {r && (
                      <span className="truncate text-xs text-label-secondary">
                        {(r.kind === "video"
                          ? [r.uploader, formatDuration(r.duration)]
                          : [d.playlist, r.uploader, d.videos(r.entries.length)]
                        )
                          .filter(Boolean)
                          .join(" · ")}
                      </span>
                    )}
                  </span>
                </label>
              </li>
            );
          })}
        </ul>
      </Group>

      <OptionsPanel options={options} onChange={onOptions} heights={STANDARD_HEIGHTS} />
      <ActionBar slot={barSlot} title={count === 0 ? d.nothingSelected : d.items(count)} detail={summary(t, options, shortPath(options.outputDir))}>
        <Button variant="primary" size="lg" disabled={busy || count === 0} onClick={() => run(() => onDownload(chosen))}>
          <Icon name="download" /> {count > 0 ? d.downloadN(count) : d.download}
        </Button>
      </ActionBar>
    </>
  );
}
