/**
 * One shared `/api/stream?views=` EventSource per page: a browser allows six HTTP/1.1 connections per host, and one
 * stream per resource held enough of them to stall a plain fetch (the composer's "Checking …" control read).
 */
import type { Stream } from "./resource.ts";

export const BACKOFF_MS = [1000, 2000, 4000, 8000, 16000, 30000] as const;
/** This page's id on its stream and its control writes: the server skips the refresh window only for its own writes. */
export const CLIENT_HEADER = {"x-cp-client": Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => b.toString(16).padStart(2, "0")).join("")};
const REOPEN_MS = 100;
/** A route that renders a big list mounts its readers well after the old ones leave; the source waits for them. */
const CLOSE_MS = 1000;
/** After the grace, mounts a blocked page queued (effects flush within 100 ms of a commit) get one more turn. */
const SETTLE_MS = 150;
const CLOSED = 2, OPEN = 1;

type Subscriber = { views: readonly string[]; target: EventTarget };
const subscribers = new Set<Subscriber>();
let source: EventSource | null = null, key = "", attempt = 0, opening = false;
let reopen: ReturnType<typeof setTimeout> | undefined, closing: ReturnType<typeof setTimeout> | undefined;
const wantedViews = () => [...new Set([...key.split(",").filter(Boolean), ...[...subscribers].flatMap((s) => s.views)])].sort();

/** The views a resource's legacy stream URL names (`?view=a` or `?views=a,b`); none for a URL that names none. */
function viewsOf(streamUrl: string): string[] {
	const query = new URL(streamUrl, "http://page").searchParams;
	return (query.get("views") ?? query.get("view") ?? "").split(",").filter(Boolean);
}

const fire = (type: string, only?: ReadonlySet<string>, data?: string) => {
	for (const subscriber of [...subscribers]) {
		if (only && !subscriber.views.some((view) => only.has(view))) continue;
		subscriber.target.dispatchEvent(Object.assign(new Event(type), data === undefined ? {} : { data }));
	}
};

function onRefresh(event: Event): void {
	let named: ReadonlySet<string> | undefined;
	try {
		const views = (JSON.parse(String((event as MessageEvent).data)) as { views?: unknown }).views;
		if (Array.isArray(views)) named = new Set(views.map(String));
	} catch { /* unparsable data refreshes every subscriber */ }
	// The server's first frame on every connection names its views; each subscriber's "open" already re-reads.
	// By position, not by time: a page busy between the open and the frame must not take it for a change.
	const first = opening && named !== undefined;
	opening = false;
	if (first) return;
	fire("refresh", named);
}
const onReply = (event: Event) => fire("reply", undefined, String((event as MessageEvent).data));
const onOpen = () => { attempt = 0; opening = true; fire("open"); };
function onError(): void {
	fire("error");
	// A CONNECTING source is the browser's own retry; a CLOSED one (a non-200 from a proxy mid-restart) never retries.
	if (source?.readyState === CLOSED) schedule(BACKOFF_MS[Math.min(attempt++, BACKOFF_MS.length - 1)]!);
}

function close(): void {
	source?.removeEventListener("open", onOpen);
	source?.removeEventListener("refresh", onRefresh);
	source?.removeEventListener("reply", onReply);
	source?.removeEventListener("error", onError);
	source?.close();
	source = null; key = ""; opening = false;
}

function schedule(ms: number): void {
	clearTimeout(reopen);
	reopen = setTimeout(connect, ms);
}

function connect(): void {
	reopen = undefined;
	const views = subscribers.size ? wantedViews() : [];
	close();
	if (views.length === 0) return;
	key = views.join(",");
	try {
		source = new EventSource(`/api/stream?views=${key}&client=${CLIENT_HEADER["x-cp-client"]}`);
	} catch {
		fire("error");
		return schedule(BACKOFF_MS[Math.min(attempt++, BACKOFF_MS.length - 1)]!);
	}
	source.addEventListener("open", onOpen);
	source.addEventListener("refresh", onRefresh);
	source.addEventListener("reply", onReply);
	source.addEventListener("error", onError);
}

/**
 * Reopens once a new view is subscribed; closes the source CLOSE_MS + SETTLE_MS (≥ 1,150 ms, later on a busy page) after
 * its last reader leaves (a route change remounts its readers in that gap). Views a route left stay subscribed.
 */
function sync(): void {
	if (subscribers.size === 0) {
		clearTimeout(reopen); reopen = undefined;
		// A backoff an error scheduled in the grace is stale once closed: readers that rejoin connect at once.
		closing ??= setTimeout(() => {
			closing = setTimeout(() => { closing = undefined; attempt = 0; clearTimeout(reopen); reopen = undefined; close(); }, SETTLE_MS);
		}, CLOSE_MS);
		return;
	}
	const rejoined = closing !== undefined;
	clearTimeout(closing); closing = undefined;
	// A source that failed closed in the grace holds a backoff no reader chose: readers back from zero connect at once.
	if (rejoined && source?.readyState === CLOSED) { clearTimeout(reopen); reopen = undefined; attempt = 0; close(); }
	// The first open waits only for the mounts of the same turn; a new view waits REOPEN_MS.
	if (!source && reopen === undefined) schedule(0);
	else if (source && wantedViews().join(",") !== key) schedule(REOPEN_MS);
}

/**
 * A resource's `Stream` over the shared source: `refresh` only for its views, `reply` (with `data`), `open`/`error`
 * always; `close` leaves.
 */
export function liveStreamFor(streamUrl: string): Stream {
	const target = new EventTarget();
	const subscriber: Subscriber = { views: viewsOf(streamUrl), target };
	subscribers.add(subscriber);
	// Joining a source that is already open: say so, as a fresh EventSource would; `joined`: no gap to re-read.
	if (source?.readyState === OPEN && subscriber.views.every((view) => key.split(",").includes(view))) setTimeout(() => { if (subscribers.has(subscriber)) target.dispatchEvent(Object.assign(new Event("open"), { joined: true })); }, 0);
	sync();
	return Object.assign(target, { close() { if (subscribers.delete(subscriber)) sync(); } });
}
