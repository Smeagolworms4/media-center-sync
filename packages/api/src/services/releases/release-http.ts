import { ErrorKey } from '@mcs/shared';
import { ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { buildUrl, type HttpRequestOptions } from '../handlers/handler.http';

/**
 * Talking to an indexer or a download client, which are not media services.
 *
 * `handler.http` exists and is deliberately not reused: every failure it raises is a
 * `SERVICE_*` key, and those are read all over the interface as "one of your media
 * servers is unreachable". A Prowlarr that is down is not a media server being down —
 * it is a search that cannot run — and telling somebody their Jellyfin is unreachable
 * because a tracker timed out sends them to the wrong screen entirely.
 *
 * The caller passes the key its own failure should carry, so the two consumers here
 * stay distinguishable: an indexer that will not answer and a torrent client that will
 * not answer are two different mornings.
 */

/**
 * How long a search may take before it is called a failure.
 *
 * Prowlarr fans a search out and answers when the slowest tracker has, and a tracker
 * behind a challenge page or a rate limit takes a minute or more on an ordinary day.
 * Thirty seconds was here first and turned those days into "the indexer took too long"
 * for a search that was about to answer. Kept under the five minutes at which `fetch`
 * gives up on its own, so the failure that is reported is still this one.
 */
export const INDEXER_SEARCH_TIMEOUT_MS = 180_000;

/** Listing the trackers is Prowlarr reading its own database: no tracker is asked. */
export const INDEXER_TIMEOUT_MS = 30_000;

/**
 * How long an indexer's download link may take to hand over a magnet or a file.
 *
 * The link points back at Prowlarr, which fetches the `.torrent` from the tracker
 * before it answers — the same tracker, as slow as it was for the search. Ten seconds
 * was here first, and running out of them is silent: the link is passed on unresolved
 * to a client that usually cannot reach it, so a slow tracker became a download that
 * never appeared.
 */
export const INDEXER_DOWNLOAD_TIMEOUT_MS = 120_000;

/** A client on the same machine answers in milliseconds or not at all. */
export const CLIENT_TIMEOUT_MS = 10_000;

export interface ReleaseHttpOptions extends HttpRequestOptions {
	/** What a transport failure or a bad status is reported as. */
	unreachable: string;
	/** What a 401 or 403 is reported as. Falls back to `unreachable`. */
	unauthorized?: string;
	/**
	 * What an answer that never arrived is reported as. Falls back to `unreachable`.
	 *
	 * Worth separating because the three failures have three different fixes and only one
	 * of them is the settings. A timeout is load — at either end, and on this gateway it
	 * is routinely a scan — and sending somebody to check an address that is correct is
	 * the one answer guaranteed to waste their evening.
	 */
	timeout?: string;
	/** Sent as a form body rather than JSON, which is what qBittorrent speaks. */
	form?: Record<string, string>;
	/**
	 * Sent as `multipart/form-data`, which is the only way to hand a client a file.
	 *
	 * The boundary is left to `fetch`: setting `Content-Type` by hand here would send one
	 * without it, and the far end would read the whole body as a single malformed field.
	 */
	multipart?: FormData;
}

const send = async (
	baseUrl: string,
	path: string,
	options: ReleaseHttpOptions,
): Promise<Response> => {
	const url = buildUrl(baseUrl, path, options.query);
	const hasJson = options.body !== undefined;
	const hasForm = options.form !== undefined;
	const hasParts = options.multipart !== undefined;

	try {
		return await fetch(url, {
			method: options.method ?? (hasJson || hasForm || hasParts ? 'POST' : 'GET'),
			headers: {
				Accept: 'application/json',
				...(hasJson ? { 'Content-Type': 'application/json' } : {}),
				...(hasForm ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}),
				// Never a `Content-Type` for a multipart body: it carries a boundary only
				// `fetch` knows, and setting one here sends it without.
				...(options.headers ?? {}),
			},
			body: hasParts
				? options.multipart
				: hasJson
					? JSON.stringify(options.body)
					: hasForm
						? new URLSearchParams(options.form).toString()
						: undefined,
			signal: AbortSignal.timeout(options.timeoutMs ?? CLIENT_TIMEOUT_MS),
			// Never followed automatically: qBittorrent answers a failed login with a
			// redirect to its own interface, and following it turns a refusal into a
			// page of HTML that parses as nothing and reports as a transport fault.
			redirect: 'manual',
		});
	} catch (cause) {
		throw new ServiceUnavailableException({
			key: isTimeout(cause) ? (options.timeout ?? options.unreachable) : options.unreachable,
			detail: cause instanceof Error ? cause.message : String(cause),
		});
	}
};

/**
 * Whether the request ran out of time rather than failing to go anywhere.
 *
 * `AbortSignal.timeout` rejects with a `TimeoutError`; an abort from anywhere else is an
 * `AbortError`, and both are `DOMException` on this runtime. Matched on `name` because
 * the class is not reliably the same object across realms, and a mis-read here only ever
 * costs the more general message.
 */
const isTimeout = (cause: unknown): boolean =>
	cause instanceof Error && (cause.name === 'TimeoutError' || cause.name === 'AbortError');

const check = (response: Response, options: ReleaseHttpOptions): void => {
	if (response.status === 401 || response.status === 403) {
		throw new UnauthorizedException({ key: options.unauthorized ?? options.unreachable });
	}

	if (!response.ok) {
		throw new ServiceUnavailableException({
			key: options.unreachable,
			detail: `HTTP ${response.status}`,
		});
	}
};

/** One JSON request, with the caller's own vocabulary for what went wrong. */
export const releaseJson = async <T>(
	baseUrl: string,
	path: string,
	options: ReleaseHttpOptions,
): Promise<T> => {
	const response = await send(baseUrl, path, options);

	check(response, options);

	const text = await response.text();

	// An empty body is a perfectly good answer to a command — qBittorrent answers
	// `Ok.` to most of them — and `JSON.parse('')` would turn a success into a fault.
	return (text.trim() === '' ? {} : JSON.parse(text)) as T;
};

/** One request whose answer is read as text, and the headers it came back with. */
export const releaseText = async (
	baseUrl: string,
	path: string,
	options: ReleaseHttpOptions,
): Promise<{ body: string; headers: Headers }> => {
	const response = await send(baseUrl, path, options);

	check(response, options);

	return { body: await response.text(), headers: response.headers };
};

/**
 * Follow an indexer's download link far enough to find the magnet behind it.
 *
 * **The reason this exists is a failure that reports success.** Prowlarr does not hand
 * out a tracker's own link: it hands out one back to itself, built from the `Host` of
 * the request that asked — so a search made from the gateway yields
 * `http://localhost:9696/1/download?apikey=…`. Give that to a torrent client running in
 * its own container and `localhost` is the *client*: it fetches nothing, adds nothing,
 * and answers no error at all. The download simply never exists, and every screen says
 * it was handed over.
 *
 * So the gateway follows the link itself, from where the link makes sense, and passes
 * on what it finds. One hop and no more: an indexer answering a redirect chain is an
 * indexer doing something this has no business following, and a bounded walk cannot
 * become a request loop.
 *
 * A link that does not lead to a magnet is answered unchanged. That is honest rather
 * than defeatist — some trackers really do serve `.torrent` bytes at a URL the client
 * can fetch for itself — and the caller can still try it.
 */
export const followToMagnet = async (url: string): Promise<string | null> => {
	try {
		const response = await fetch(url, {
			// Never followed automatically: the whole point is to read the `Location`
			// ourselves rather than to end up holding whatever it pointed at.
			redirect: 'manual',
			signal: AbortSignal.timeout(INDEXER_DOWNLOAD_TIMEOUT_MS),
		});
		const location = response.headers.get('location');

		return location !== null && location.startsWith('magnet:') ? location : null;
	} catch {
		// The indexer is unreachable from here, which the caller is about to find out
		// anyway when it tries the link. Answering null lets it try.
		return null;
	}
};

/**
 * The bytes behind a link, fetched from where the link makes sense.
 *
 * The companion of `followToMagnet` and the same reasoning: an indexer's link is built
 * for whoever asked, so the gateway is the only party that can be sure of resolving it.
 * Redirects are followed here — unlike everywhere else in this file — because a
 * `.torrent` served through two hops is ordinary and the destination is the point.
 *
 * Null on anything that is not a fetch of some bytes: the caller still has the link and
 * may pass it on, which is a case that works for a tracker the client can reach.
 */
export const releaseBytes = async (url: string): Promise<Uint8Array | null> => {
	try {
		const response = await fetch(url, {
			redirect: 'follow',
			signal: AbortSignal.timeout(INDEXER_DOWNLOAD_TIMEOUT_MS),
		});

		if (!response.ok) {
			return null;
		}

		const bytes = new Uint8Array(await response.arrayBuffer());

		// An empty body is not a torrent, and neither is an HTML page saying "log in" —
		// which is what a tracker answers to a request with no session. Both would be
		// accepted by a client and produce nothing, which is the failure being closed here,
		// so the first byte is checked: a bencoded dictionary starts with `d`.
		return bytes.length > 0 && bytes[0] === 0x64 ? bytes : null;
	} catch {
		return null;
	}
};

/** So a caller can name the general failure without importing the key everywhere. */
export const RELEASE_GENERAL = ErrorKey.GENERAL;
