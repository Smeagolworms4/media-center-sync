import { basename, dirname, join, resolve } from 'node:path';
import {
	ErrorKey,
	EventName,
	GrabState,
	isIndexerSuggestion,
	MediaKind,
	PEER_SUGGESTION_PREFIX,
	PeerTrust,
	PlacementStrategy,
	ReleaseKind,
	ReleaseSearchKind,
	SyncState,
	type CoveragePlan,
	type CoverageStep,
	type EpisodeRef,
	type GrabPlacement,
	type GrabRequest,
	type MediaGroup,
	type PeerCopy,
	type Release,
	type ReleaseGrab as ReleaseGrabView,
	type ReleaseGroup,
	type ReleaseSearchQuery,
	type ReleaseSearchResult,
	type DownloadClientSettings,
	type ExternalIds,
	type Settings,
} from '@mcs/shared';
import {
	BadRequestException,
	ConflictException,
	HttpException,
	Injectable,
	Logger,
	NotFoundException,
	OnApplicationBootstrap,
} from '@nestjs/common';
import type { ReleaseGrab as GrabEntity, MediaItem as MediaItemEntity } from '@/entities';
import { MediaItemRepository, PeerRepository, ReleaseGrabRepository } from '@/repositories';
import {
	CacheService,
	DownloadClientRegistry,
	errorKeyOf,
	EventGatewayService,
	FileMoveService,
	FilesystemService,
	followToMagnet,
	groupReleases,
	IndexerRegistry,
	isInside,
	isWorkerThread,
	mappedLocalPath,
	namesMedia,
	NamingService,
	orderGroupsByPreference,
	orderSuggestions,
	parseReleaseName,
	PeerSuggestionService,
	pinnedFolderOf,
	PlacementService,
	releaseBytes,
	resolveReleasePreference,
	releaseTitle,
	searchTerms,
	SettingsService,
	spanOf,
	type IndexerQuery,
	type NameableItem,
	type SuggestionHolding,
} from '@/services';
import { LandingManager } from './landing.manager';
import { LibraryManager } from './library.manager';
import { MediaGroupManager } from './media-group.manager';

/**
 * The tag our downloads carry in the client, and the one thing that keeps this feature
 * from touching anything that is not ours.
 *
 * A torrent client is somebody's own tool as often as it is ours: theirs holds the
 * Linux ISOs and last week's album alongside whatever the gateway put there. Every
 * listing is filtered on this category, so nothing else is ever tracked, reported, or —
 * far worse — copied into a media library.
 */
/**
 * A failure as somebody reading the row will understand it.
 *
 * `String(error)` on a Nest exception yields its class name twice — a row that failed a
 * duplicate add read `ConflictException: Conflict Exception`, which says neither what
 * was refused nor by whom, and the reason had to be reproduced in a lab to be learnt.
 * The key and the detail are already in the payload; this is only putting them where the
 * row is read.
 */
const reasonOf = (error: unknown): string => {
	if (error instanceof HttpException) {
		const payload = error.getResponse();

		if (typeof payload === 'object' && payload !== null && 'key' in payload) {
			const held = payload as { key?: unknown; detail?: unknown };
			const detail = typeof held.detail === 'string' ? ` (${held.detail})` : '';

			return `${String(held.key)}${detail}`;
		}
	}

	return error instanceof Error && error.message !== '' ? error.message : String(error);
};

const CATEGORY = 'media-center-sync';

/** The states a download can still be stopped or started in. */
const LIVE_GRAB_STATES: GrabState[] = [
	GrabState.SENT,
	GrabState.DOWNLOADING,
	GrabState.PAUSED,
];

/** How long a search stays grabbable. A release has no identity outside its search. */
const SEARCH_TTL_SECONDS = 1_800;

/** How often the client is asked where its downloads have got to. */
const POLL_INTERVAL_MS = 5_000;

/**
 * Finding a copy nobody we know holds, and bringing it home.
 *
 * Every other source in this product is somebody's library — ours, a friend's — and
 * answers "where is the copy I know about". This one answers the other question, the
 * one a household actually starts from: nobody has season three.
 *
 * It is one manager rather than two because the two halves are useless apart. A search
 * whose results cannot be grabbed is a list of names; a grab with nothing to file it
 * against is a torrent client. What makes it a feature is the line from a media in our
 * catalogue, through an indexer that has never heard of it, to a file in the library
 * named the way that library names things — and that line is a decision at every step,
 * which is what a manager is for.
 */
/**
 * The first of these links that is, or leads to, a magnet.
 *
 * Tried in order and never trusted by field name: `magnetUrl` holding an http link is
 * what Prowlarr actually answers. Null when neither leads anywhere, which is honest
 * rather than defeatist — some trackers serve `.torrent` bytes at a URL the client can
 * fetch for itself, and the caller still passes the download link on.
 */
const resolveMagnet = async (
	magnetUrl: string | null,
	downloadUrl: string | null,
): Promise<string | null> => {
	for (const link of [magnetUrl, downloadUrl]) {
		if (link === null || link === '') {
			continue;
		}

		if (link.startsWith('magnet:')) {
			return link;
		}

		const followed = await followToMagnet(link);

		if (followed !== null) {
			return followed;
		}
	}

	return null;
};

/**
 * Whether a release names a season or an episode other than the one asked for.
 *
 * Its own function rather than a method because it is a reading of two names and nothing
 * else: no catalogue, no settings, no gateway state. See `Release.offTarget` for why the
 * answer marks a row instead of removing it.
 */
/**
 * How far up a row's parents the grouping is asked about it.
 *
 * Series, season, episode is three. Bounded rather than walked to the root because a
 * parent chain that loops is somebody else's index, and this is not the place to find
 * that out.
 */
const ANCESTRY_DEPTH = 3;

const offTarget = (
	release: Release,
	/** The media's own title, or null when the search was free text. See `_markOffTarget`. */
	title: string | null,
	season: number | null,
	episode: number | null,
): boolean => {
	const { coverage } = release;

	/*
	 * Before the coordinate, and before `wholeSeries` answers "everything".
	 *
	 * A pack of somebody else's complete series is not everything that was asked for, and
	 * reading the coordinate first said it was. The report that produced this: a search
	 * for season four of **From** answered season-four packs of Bridgerton, Snowpiercer,
	 * Dexter, Yellowstone and Gomorra, each of them agreeing with the coordinate, each of
	 * them offered as filling From's missing episodes. See `namesMedia`.
	 */
	if (title !== null && !namesMedia(release.title, title)) {
		return true;
	}

	// Everything, by definition. Whatever it is named, it holds what was asked.
	if (coverage.wholeSeries) {
		return false;
	}

	if (season !== null && coverage.seasonNumber !== null && coverage.seasonNumber !== season) {
		return true;
	}

	if (episode === null || coverage.wholeSeason) {
		return false;
	}

	// A name that spells its episodes has said exactly what it holds, so it is either in
	// it or it is the wrong row. One that spells none has said nothing to be wrong about.
	return coverage.episodeNumbers.length > 0 && !coverage.episodeNumbers.includes(episode);
};

/**
 * What a release's name says about its quality, in one readable line.
 *
 * Assembled from what the name parser already read rather than re-reading the title: the
 * resolution, where it came from, and the languages, which is what somebody compares two
 * lines on. Null when the name said none of it, which is honest — plenty of releases are
 * named nothing useful, and inventing "unknown · unknown" would fill the queue with a
 * column that never says anything.
 *
 * Never a `QualitySummary`: those are measured, and conflating the two would let a name
 * outrank a file that was actually read. See `ReleaseGrab.quality`.
 */
const claimedQuality = (release: Release): string | null => {
	const parts = [release.quality, release.source, ...release.languages].filter(
		(part): part is string => typeof part === 'string' && part !== '',
	);

	return parts.length === 0 ? null : parts.join(' · ');
};

@Injectable()
export class ReleaseManager implements OnApplicationBootstrap {
	private readonly _logger = new Logger(ReleaseManager.name);
	private _polling: NodeJS.Timeout | null = null;
	/**
	 * Whether a pass is already running, because two of them must never overlap.
	 *
	 * The timer fires every five seconds and a placement takes as long as copying tens of
	 * gigabytes takes. Without this, the second tick found the same torrent complete and
	 * started **the same copy again**, and the third did it again five seconds later: half
	 * a dozen writers on one destination file, a progress bar reporting whichever of them
	 * answered last — three hundred megabytes, then one hundred — and, at the end, a file
	 * shorter than its source. That last one is the only reason it was ever noticed: the
	 * size check refused the copy, and the grab failed with a length nobody could explain.
	 */
	private _passing = false;
	/**
	 * The grabs being filed right now, so no two copies of one download run at once.
	 *
	 * The pass guard above is not enough on its own: `poll` is called from a route as well
	 * as from the timer, and a restart leaves a row on `fetched` that the next pass picks
	 * up quite correctly. This is about one grab rather than about the loop, and it is
	 * what makes a second placement of the same row impossible however it was reached.
	 */
	private readonly _placing = new Set<string>();

	public constructor(
		private readonly _grabs: ReleaseGrabRepository,
		private readonly _items: MediaItemRepository,
		private readonly _indexers: IndexerRegistry,
		private readonly _clients: DownloadClientRegistry,
		private readonly _settings: SettingsService,
		/**
		 * Holds the last search, because a release has no existence outside one.
		 *
		 * An indexer's results are not rows in anybody's database: they are what a
		 * tracker said a minute ago. Persisting them would be a second catalogue to keep
		 * in step with reality, and reality here is a list that changes hourly. So a
		 * grab names a release from the search it came from, and a search that has
		 * expired answers "search again" rather than grabbing something else.
		 */
		private readonly _cache: CacheService,
		private readonly _naming: NamingService,
		private readonly _placement: PlacementService,
		private readonly _libraries: LibraryManager,
		/**
		 * Asked what is missing under a media, which is the question every line of the
		 * search is scored against.
		 *
		 * The grouped view and not the raw rows: an episode is held when *any* copy of
		 * ours holds it, and that is a fact about the match graph rather than about one
		 * server's table. Reading the rows here would call an episode missing because the
		 * Plex row has no file, while it sits on the Jellyfin next to it.
		 */
		private readonly _groups: MediaGroupManager,
		private readonly _filesystem: FilesystemService,
		private readonly _mover: FileMoveService,
		private readonly _events: EventGatewayService,
		/**
		 * The other half of what could satisfy a media: the copies our peers already hold.
		 *
		 * See `peer-suggestions.ts` for why this is not a second peer system. It reads
		 * nothing over the wire — the holdings are already in the index — so a friend being
		 * asleep costs an offer that is not there rather than a search that hangs.
		 */
		private readonly _suggestions: PeerSuggestionService,
		/**
		 * Read for one field: whether a peer was introduced by a friend or invited by us.
		 *
		 * The repository rather than `PeerManager`, because the whole of the question is
		 * one column and pulling in the manager that owns links, invitations and relays
		 * would couple a search screen to all of it. `MediaGroupManager` reads it the same
		 * way and for the same field.
		 */
		private readonly _peers: PeerRepository,
		/**
		 * Tells the media server a file has arrived, and re-reads our own index after.
		 *
		 * A manager rather than the repository under it, because recording a landing is
		 * three things — the row, the rescan request, the delayed re-read — and a grab
		 * that wrote only the row would be a file nobody ever looks for. See
		 * `_announceLanding`.
		 */
		private readonly _landings: LandingManager,
	) {}

	/**
	 * The poll loop, started once and never restarted.
	 *
	 * A timer rather than a subscription, because a torrent client has nothing to
	 * subscribe to: qBittorrent has no webhook worth the name and no event stream, so
	 * asking is the only way to find out. Five seconds is fast enough that a progress
	 * bar moves and slow enough that a client on a busy machine is not the thing making
	 * it busy.
	 *
	 * It does nothing at all when no client is configured, which is the ordinary case
	 * for most gateways: the settings are read on every pass rather than at boot, so
	 * configuring one takes effect without a restart.
	 */
	public onApplicationBootstrap(): void {
		if (isWorkerThread()) {
			// The gateway owns this. See `isWorkerThread`: a worker that armed it too would
			// give the household two of everything.
			return;
		}

		this._polling = setInterval(() => {
			void this.poll().catch((error: unknown) => {
				// Swallowed on purpose. A client that is down must not take the timer with
				// it, or the first outage ends downloads for good until somebody restarts
				// the gateway — and nothing would say why.
				this._logger.debug(`Download poll failed: ${String(error)}`);
			});
		}, POLL_INTERVAL_MS);

		// Node keeps the process alive for a pending timer, which makes a container
		// refuse to stop and the test suite hang on its last file.
		this._polling.unref?.();
	}

	/**
	 * Everything that could satisfy a media, from the trackers and from the peers.
	 *
	 * The terms are built from the media rather than from what is on screen: an episode
	 * is searched for by its *series* title and coordinate, because that is what is in
	 * every release name and its own title is in none of them. `term` overrides it
	 * entirely, for the ordinary case of a show the trackers know under another name.
	 *
	 * Two sources answer, and only one of them is asked. The indexer is a request over
	 * the network that can fail and is named when it does; the peer copies are read out of
	 * the index this gateway already keeps, so they cost a query and cannot fail on their
	 * own. That asymmetry is why an indexer that is down still returns a useful screen:
	 * the thing a friend holds is there whether or not a tracker answered.
	 */
	public async search(query: ReleaseSearchQuery): Promise<ReleaseSearchResult> {
		const settings = await this._settings.get();
		const indexer = settings.indexer;

		if (indexer === null || !indexer.enabled) {
			throw new ConflictException(ErrorKey.INDEXER_NOT_CONFIGURED);
		}

		const item = query.itemId === undefined ? null : await this._require(query.itemId);
		const asked = await this._terms(item, query);

		if (asked.term.trim() === '') {
			throw new BadRequestException(ErrorKey.RELEASE_NOT_FOUND);
		}

		const failed: { indexer: string; error: string; key: string | null }[] = [];
		let releases: Release[] = [];

		try {
			releases = await this._indexers.get(indexer.type).search(indexer, asked);
		} catch (error: unknown) {
			// Named rather than swallowed, and never turned into an empty list: "nothing
			// found" and "nobody answered" are opposite answers, and a screen that shows
			// the first for the second sends somebody hunting for a better search term
			// while their key is wrong.
			failed.push({
				indexer: indexer.type,
				error: String(error),
				// The key the indexer raised — a refused key, an address nothing answers,
				// an answer that never came — so the screen can say which rather than
				// offering all three at once.
				key: errorKeyOf(error),
			});
		}

		const sizes = await this._sizesHeld(item);
		const marked = this._markOffTarget(releases, asked, item).map((release) => ({
			...release,
			// A release whose size matches a file we hold to the byte is the file we
			// hold. It is a guess and it is labelled as one — the row is still grabbable,
			// it simply sinks to the bottom of the list.
			heldAlready: release.size !== null && sizes.has(release.size),
		}));

		await this._remember(marked);

		const { missing, known, holdings } = item === null
			? {
				missing: [] as EpisodeRef[],
				known: new Set<string>(),
				// Free text names no media, so there is no gap to match a holding against.
				// A peer's catalogue could be searched by title, and deliberately is not:
				// it would answer copies of something nobody has said is the same media,
				// which is the guess the correlation graph exists to avoid making.
				holdings: [] as SuggestionHolding[],
			}
			: await this._coverageOf(item.id);

		/*
		 * The household's order, not the trackers'.
		 *
		 * Seeders are the only order this gateway can produce on its own and they are
		 * the wrong one for everybody: the best-seeded release of an episode is
		 * routinely a 720p re-encode from a group nobody would choose. Resolved most
		 * specific first — this media, then its shelf, then the household — and a level
		 * replaces the one above it whole rather than merging, so an override can be
		 * described and cancelled without reading two other screens.
		 */
		const categoryKeys = await this._libraries.categoryKeysByLibrary();
		const categoryKey = item === null ? null : (categoryKeys.get(item.libraryId) ?? null);
		const { preference } = resolveReleasePreference({
			global: settings.releasePreferences.global,
			// `?? null` and not the bare index: `undefined` at a level has to fall
			// through, or a category with no opinion would shadow the household's.
			category: categoryKey === null
				? null
				: (settings.releasePreferences.byCategory[categoryKey] ?? null),
			media: item?.overrides?.releasePreference ?? null,
		});

		const groups = orderGroupsByPreference(groupReleases(marked), preference).map((group) => ({
			...group,
			fills: fillsOf(group, missing),
			// Episodes no server here has ever reported. See `_coverageOf`.
			brings: known.size === 0 ? [] : newIn(group, known),
		}));

		return {
			// The words that were actually sent, from the one function that spells them.
			// This used to be built here a second time and said `S01` where the search had
			// said `S01E08` — on the line somebody reads to correct a search that found
			// nothing.
			query: searchTerms(asked),
			// One list, tracker and peer together. The rule that puts a copy that exists
			// above a copy that is claimed is in `orderSuggestions`, with the reasoning.
			suggestions: orderSuggestions(
				await this._peerCopies(item, holdings),
				groups,
			),
			missing,
			failed,
		};
	}

	/**
	 * Mark what the tracker sent back that is not what was asked for.
	 *
	 * Reported from use: a search for one episode answers other episodes of the show, and
	 * a row a season away from the one wanted sits in the list looking exactly like the
	 * right one. Indexers match on words, so "Les Schtroumpfs S02E36" and "Les Schtroumpfs
	 * S01E05" both answer the same query — and picking the wrong row costs a download, a
	 * file filed under the wrong episode, and a gap that still reads as missing.
	 *
	 * **Marked and sunk, never removed.** Dropping them was the first answer and it was
	 * the wrong one: what is being read here is a release *name*, tracker naming is not a
	 * standard, and every row this parser misreads would vanish with no way to see that it
	 * had. Sinking them under a heading of their own costs a scroll and keeps the escape
	 * hatch — somebody who can see the name is right and the reading is wrong can still
	 * take it.
	 *
	 * Only contradictions are marked, never silence: a name that says nothing about its
	 * season or its episode cannot be wrong about either.
	 *
	 * A season pack is not off target for an episode search, and that is not an oversight:
	 * a pack of season two contains episode thirty-six, and the grab machinery already
	 * takes one file out of a pack — see `wanted` in `GrabRequest`.
	 *
	 * **The title is only a test when we know what the media is called.** On a search of a
	 * media it is that media's title and the strongest signal there is — `namesMedia` has
	 * the report that proves it. On free text the term is whatever somebody typed, which
	 * may be half a title, a release group or a word they are hunting with, and refusing
	 * every name that does not begin with it would turn the one search that exists for
	 * when the rules fail into the one search that fails hardest.
	 */
	private _markOffTarget(
		releases: Release[],
		asked: IndexerQuery,
		item: MediaItemEntity | null,
	): Release[] {
		const season = asked.seasonNumber ?? null;
		const episode = asked.episodeNumber ?? null;
		const title = item === null ? null : asked.term;

		// Nothing specific was asked, so nothing can contradict it — free text about a
		// film, with no coordinate in it either.
		if (season === null && episode === null && title === null) {
			return releases;
		}

		return releases.map((release) => ({
			...release,
			offTarget: offTarget(release, title, season, episode),
		}));
	}

	/**
	 * The offers that come out of what we already index, rather than out of a tracker.
	 *
	 * Nothing is asked of anybody: a peer that holds a season has already been scanned
	 * into this gateway's catalogue, and the rows are sitting there. Reading them costs one
	 * query for the peer trusts and no network at all — which is what makes a peer
	 * suggestion appear on a screen whose indexer just timed out.
	 */
	private async _peerCopies(
		item: MediaItemEntity | null,
		holdings: SuggestionHolding[],
	): Promise<PeerCopy[]> {
		if (item === null || holdings.length === 0) {
			return [];
		}

		const peers = await this._peers.find();

		return this._suggestions.copiesFor({
			holdings,
			title: item.title,
			friendsOfFriends: new Set(
				peers.filter((peer) => peer.trust === PeerTrust.FRIEND_OF_FRIEND).map((peer) => peer.id),
			),
		});
	}

	/**
	 * A way of covering every gap, made of as few releases as possible.
	 *
	 * The answer to "I am short four episodes of this season", which is the question
	 * somebody actually arrives with. One pack covering all four beats four singles —
	 * one torrent, one connection, one thing to watch — and four singles beat a pack
	 * when no pack exists, which on an older show is most of the time.
	 *
	 * Greedy, and deliberately not cleverer than that. The optimal cover of a set is a
	 * famously hard problem and the input here is twenty releases against twelve
	 * episodes: taking the line that fills the most, then the next, is within a hair of
	 * optimal on inputs that size and is a rule somebody reading the plan can follow.
	 * Ties go to the better seeded, because the alternative to a download that finishes
	 * is not a smaller download.
	 *
	 * What it cannot cover is *named*. A plan that silently dropped two episodes would
	 * be a plan somebody presses and then discovers was never going to work.
	 *
	 * **Tracker releases only, and that is a decision rather than an omission.** A plan is
	 * one press that hands every step to the download client, and a peer copy is not
	 * something a download client can be handed — mixing them would make one button do two
	 * unrelated things to two unrelated machines, and the failure would be silent on
	 * whichever half went to the wrong one. The peer copies are on the list above instead,
	 * sorted above every release, and the plan says which of the episodes it could not
	 * cover a peer is holding — see `ReleasePlan.vue`. Taking the friend's copy first and
	 * planning the rest is then two presses, which is one more than ideal and none of them
	 * ambiguous.
	 */
	public async plan(query: ReleaseSearchQuery): Promise<CoveragePlan> {
		const found = await this.search(query);
		const uncovered = new Map(found.missing.map((one) => [keyOf(one), one]));
		const steps: CoverageStep[] = [];

		// Held copies are not candidates: a release of something already on the disk
		// fills nothing, whatever its name claims.
		const candidates = found.suggestions
			.filter(isIndexerSuggestion)
			.map((one) => one.release)
			.filter((group) => group.fills.length > 0);

		while (uncovered.size > 0) {
			const scored = candidates
				.map((group) => ({
					group,
					covers: group.fills.filter((one) => uncovered.has(keyOf(one))),
				}))
				.filter((one) => one.covers.length > 0)
				.sort(
					(left, right) =>
						right.covers.length - left.covers.length ||
						(right.group.seeders ?? 0) - (left.group.seeders ?? 0),
				);

			const best = scored[0];

			if (best === undefined) {
				break;
			}

			steps.push({
				releaseId: best.group.releases[0].id,
				title: best.group.title,
				kind: best.group.kind,
				size: best.group.size,
				seeders: best.group.seeders,
				covers: best.covers,
				// A pack taken for fewer episodes than it holds. The client is told to
				// fetch those files and to leave the rest at zero, so the disk pays for
				// what was asked for rather than for the whole season.
				partial:
					best.group.coverage.wholeSeason ||
					best.group.coverage.wholeSeries ||
					best.group.coverage.episodeNumbers.length > best.covers.length,
			});

			for (const one of best.covers) {
				uncovered.delete(keyOf(one));
			}
		}

		return { steps, uncovered: [...uncovered.values()] };
	}

	/**
	 * The episodes under a media that no copy of ours holds.
	 *
	 * Read off the grouped view rather than the rows, because an episode is held when
	 * *any* copy of ours holds it: the raw rows would call an episode missing for
	 * having no file on the Plex table while it sits on the Jellyfin beside it.
	 *
	 * Two levels, which is the whole shape of a media tree — a series has seasons and a
	 * season has episodes — and a film answers for itself.
	 */
	public async missingUnder(itemId: string): Promise<EpisodeRef[]> {
		return (await this._coverageOf(itemId)).missing;
	}

	/**
	 * What is under a media: the gaps, and every coordinate anybody knows about.
	 *
	 * The second list is what makes an indexer more than a way of filling holes. A gap
	 * is an episode some server in the household *has heard of* and nobody holds — but
	 * a season that aired last month exists on no server here, so it is not a gap: there
	 * is no row for it and nothing anywhere says it is absent. Against `missing` alone a
	 * search for a running show can only ever offer what we already knew we wanted.
	 *
	 * Knowing every coordinate is what lets a release announce itself as something new.
	 * Episode four of a season nobody has is not a hole in our catalogue; it is a fact
	 * about the world our catalogue has not caught up with, and those are different
	 * sentences on the screen.
	 */
	/**
	 * The trackers the configured indexer knows, for a screen that has to name one.
	 *
	 * Suggestions and nothing else: the order somebody writes accepts any value, because a
	 * tracker this gateway has never heard of is still a tracker they may prefer. What it
	 * prevents is the quiet failure — `Generation-Free` typed for `Generation-Free (API)`
	 * is a preference that matches nothing and orders nothing, and no screen would say so.
	 *
	 * An empty list when nothing is configured or the indexer will not answer, never a
	 * refusal: this feeds a settings screen that has plenty else to show.
	 */
	public async trackers(): Promise<string[]> {
		const settings = await this._settings.get();
		const indexer = settings.indexer;

		if (indexer === null || indexer.enabled === false) {
			return [];
		}

		try {
			return await this._indexers.get(indexer.type).trackers(indexer);
		} catch {
			return [];
		}
	}

	private async _coverageOf(
		itemId: string,
	): Promise<{ missing: EpisodeRef[]; known: Set<string>; holdings: SuggestionHolding[] }> {
		const group = await this._groups.group(itemId);
		const known = new Set<string>();
		/*
		 * The copies of each gap, collected on the same walk.
		 *
		 * Deliberately here and not in a second pass: the walk is already two levels of
		 * `groupChildren` over up to five hundred rows each, and asking for the same tree
		 * again to read a field it has already answered would double the cost of every
		 * search on a series. The group view carries the sources with it — that is what a
		 * group *is* — so a gap and the machines that hold it are read at once.
		 */
		const holdings: SuggestionHolding[] = [];

		if (group.kind === MediaKind.MOVIE || group.kind === MediaKind.EPISODE) {
			const ref = refOf(group);

			remember(known, group);

			if (group.sync === SyncState.MISSING) {
				holdings.push({ ref, sources: group.sources });
			}

			return {
				missing: group.sync === SyncState.MISSING ? [ref] : [],
				known,
				holdings,
			};
		}

		const missing: EpisodeRef[] = [];
		const children = await this._groups.groupChildren(itemId, { limit: 500 });

		const take = (one: MediaGroup): void => {
			if (one.kind !== MediaKind.EPISODE) {
				return;
			}

			const ref = refOf(one);

			remember(known, one);

			if (one.sync === SyncState.MISSING) {
				missing.push(ref);
				holdings.push({ ref, sources: one.sources });
			}
		};

		for (const child of children.items) {
			if (child.kind === MediaKind.EPISODE) {
				take(child);

				continue;
			}

			for (const episode of (await this._groups.groupChildren(child.id, { limit: 500 })).items) {
				take(episode);
			}
		}

		return { missing, known, holdings };
	}

	/**
	 * Hand a release to the download client, and remember what it is for.
	 *
	 * The remembering is the point. A torrent client knows it is fetching
	 * `Spartacus.S03E08.1080p-GRP` and has never heard of the media it belongs to, so
	 * without this row nothing could ever file the file when it lands — it would sit in
	 * the download folder for ever, complete, with nothing coming to collect it.
	 */
	public async grab(request: GrabRequest): Promise<ReleaseGrabView> {
		/*
		 * A peer copy is not something a download client can be given, and this is where
		 * that is said out loud.
		 *
		 * The search answers two kinds of row and only one of them belongs here. Handing a
		 * peer copy to qBittorrent would be a magnetless add: the client takes nothing,
		 * reports nothing, and every screen says the release was handed over while no byte
		 * ever moves — the exact silent success this whole feature keeps producing. It
		 * would also *almost* work by accident, because a peer identifier is not in the
		 * release cache and the recall below would answer nothing; refusing on the prefix
		 * instead means the guard is a rule somebody can read rather than a coincidence
		 * that a caching change can remove.
		 *
		 * The right action for one of these is a sync run over `PeerCopy.itemIds`, through
		 * the transfer machinery that moves every other byte in this product.
		 */
		if (request.releaseId.startsWith(PEER_SUGGESTION_PREFIX)) {
			throw new BadRequestException(ErrorKey.RELEASE_NOT_GRABBABLE);
		}

		const settings = await this._settings.get();
		const client = settings.downloadClient;

		if (client === null || !client.enabled) {
			throw new ConflictException(ErrorKey.DOWNLOAD_CLIENT_NOT_CONFIGURED);
		}

		/*
		 * Before a byte is fetched, not after.
		 *
		 * The mapping is the whole difficulty of this feature: a client in its own
		 * container writes to `/downloads` while the gateway reaches the same directory
		 * at `/share/torrents`. Getting it wrong succeeds at every step — the torrent
		 * completes, the client is happy — and the file is never filed, with nothing
		 * anywhere reporting a fault. So every local root is probed, and one that cannot
		 * be read refuses the grab rather than the placement an hour later.
		 */
		const roots = client.rootMappings ?? [];

		if (roots.length === 0) {
			throw new ConflictException({
				key: ErrorKey.DOWNLOAD_PATH_UNREADABLE,
				detail: 'no root mapping is configured for the download client',
			});
		}

		for (const mapping of roots) {
			if (!(await this._filesystem.rights(mapping.localRoot)).readable) {
				/*
				 * The path, named, because the refusal is otherwise unactionable.
				 *
				 * This refusal is about **our** side of the mapping and it reads as being
				 * about the client: somebody who has just been told the download client
				 * cannot read a path goes and looks at the download client, where everything
				 * is fine. What cannot be read is the folder *this gateway* was told the
				 * client's downloads appear at — a directory the container does not mount,
				 * or a spelling that does not exist — and saying which one turns an evening
				 * into a minute.
				 */
				throw new ConflictException({
					key: ErrorKey.DOWNLOAD_PATH_UNREADABLE,
					detail: `this gateway cannot read ${mapping.localRoot}, `
						+ `where it was told ${mapping.remoteRoot} appears`,
				});
			}
		}

		const item = await this._require(request.itemId);
		const release = await this._recall(request.releaseId);

		if (release === null) {
			throw new NotFoundException(ErrorKey.RELEASE_NOT_FOUND);
		}

		/*
		 * A grab for part of a release is added stopped, and that is the whole of partial
		 * fetching. A torrent's file list does not exist until the client has its
		 * metadata, so "take two episodes out of this pack" can only be said afterwards —
		 * and by then a running torrent has already started paying for the other eight.
		 * The poll loop chooses the files and starts it; see `_choose`.
		 */
		const partial = (request.wanted?.length ?? 0) > 0;
		/*
		 * Resolved here, from where the link makes sense.
		 *
		 * An indexer's download link commonly points back at the indexer, built from the
		 * `Host` of the request that asked for it — so a search made by this gateway
		 * yields `http://localhost:9696/…`. Handed to a client in its own container,
		 * `localhost` is the client: it fetches nothing, adds nothing and reports no
		 * error, and every screen says the release was handed over. See `followToMagnet`.
		 *
		 * **And the field called `magnetUrl` is not necessarily a magnet.** A real Prowlarr
		 * puts one of its own http links in it — the field names what it leads to, not what
		 * it is — so trusting the name skipped the whole guard above and handed the client
		 * exactly the link the guard exists to resolve. Found by grabbing through the lab:
		 * the client answered, took nothing, and the only trace was a refusal several
		 * layers away saying it had accepted something and added no torrent.
		 *
		 * So both fields are tried, and only a string that really begins `magnet:` is
		 * passed on as one.
		 */
		const magnetUrl = await resolveMagnet(release.magnetUrl, release.downloadUrl);
		/*
		 * No magnet means a file, and the file is fetched here rather than by the client.
		 *
		 * The same trap as the magnet above, on the other branch and just as silent: the
		 * link an indexer hands out is built from the `Host` of the request that asked, so
		 * a client in its own container resolving `localhost:9696` reaches itself, takes
		 * nothing, and reports nothing. Half the private trackers serve a `.torrent` rather
		 * than a magnet, so this is not an edge — it is the other half of every search.
		 */
		const torrentFile = magnetUrl !== null || release.downloadUrl === null
			? null
			: await releaseBytes(release.downloadUrl);

		const clientId = await this._clients.get(client.type).grab(client, {
			magnetUrl,
			downloadUrl: release.downloadUrl,
			torrentFile,
			title: release.title,
			savePath: await this._savePathFor(client),
			category: CATEGORY,
			paused: partial,
		});

		const grab = await this._grabs.save(
			this._grabs.create({
				// What somebody pressed download on, when that was more than this release:
				// three seasons asked for in one act are one lot and three downloads.
				lot: request.lot ?? null,
				plannedPath: await this.plannedDirectory(
					item,
					settings,
					request.libraryId ?? null,
					request.folder ?? null,
				),
				itemId: item.id,
				title: release.title,
				indexer: release.indexer,
				/*
				 * What the name claims, so the queue says what is arriving. Twelve gigabytes
				 * reads the same whether it is a 2160p remux or a 720p re-encode, and the
				 * only way to know was to remember which line had been pressed.
				 *
				 * Claimed and never measured — see the column's own doc. It is the release's
				 * own words, kept apart from everything `QualityService` reads off a file.
				 */
				quality: claimedQuality(release),
				state: GrabState.SENT,
				clientId,
				bytesDone: 0,
				bytesTotal: release.size ?? 0,
				// Where somebody said it should go, if anybody did. Null is the ordinary
				// case and means the placement chain decides.
				targetLibraryId: request.libraryId ?? null,
				targetFolder: request.folder ?? null,
				// Said rather than deduced: a whole-release grab and a partial one look
				// identical on their first pass, and guessing wrong chooses files on a
				// torrent nobody paused.
				partial,
				// What it was taken for. One entry for a single episode, several for a
				// pack — and the file each one turns out to be is filled in once the
				// client can say what is inside.
				placements: (request.wanted ?? [refOf({
					id: item.id,
					seasonNumber: item.seasonNumber,
					episodeNumber: item.episodeNumber,
					title: item.title,
				})]).map((one) => ({ ...one, fileName: null, bytes: null, targetPath: null })),
			}),
		);

		this._logger.log(`Grabbed ${release.title} for ${item.title}`);
		this._events.emit(EventName.RELEASE_GRAB, toGrabView(grab));

		return toGrabView(grab);
	}

	/**
	 * Send a torrent somewhere else, before it is filed.
	 *
	 * The same answer a redirected transfer takes — a library, optionally a folder — and
	 * refused once the file is in the library: at that point it is a file like any
	 * other, and moving it is the media's business rather than this row's.
	 *
	 * Nothing is copied here. The destination is read when the download finishes, so
	 * changing it before then costs one row write, whatever the torrent is doing.
	 */
	public async setDestination(
		id: string,
		libraryId: string | null,
		folder: string | null,
	): Promise<ReleaseGrabView> {
		const grab = await this._grabs.findOne({ where: { id } });

		if (grab === null) {
			throw new NotFoundException(ErrorKey.GRAB_NOT_FOUND);
		}

		if (grab.state === GrabState.PLACED) {
			throw new ConflictException(ErrorKey.TRANSFER_NOT_RESUMABLE);
		}

		grab.targetLibraryId = libraryId;
		grab.targetFolder = folder;

		await this._grabs.save(grab);
		this._events.emit(EventName.RELEASE_GRAB, toGrabView(grab));

		return toGrabView(grab);
	}

	/**
	 * Put a failed download back in the queue, once whatever failed it has been repaired.
	 *
	 * The case this is for, from the gateway it happened on: a root mapping named a folder
	 * the client could not write, every grab failed, and the mapping was then corrected —
	 * at which point there was nothing to press. The torrents were still in the client,
	 * most of them finished, and the only way back was to search for the same release and
	 * grab it a second time.
	 *
	 * It re-opens the row rather than re-sending anything, which is the whole point: the
	 * client still holds the torrent, so the next poll reads its state and carries on from
	 * there. A torrent that finished while the row said `failed` is filed within seconds;
	 * one still downloading resumes its progress; one somebody removed from the client is
	 * cancelled, which is the truth about it.
	 *
	 * Refused on a row with no client identifier, because there is nothing to go back to:
	 * the grab failed before the client ever took it, and what that needs is a new grab
	 * rather than a retry of a download that never started.
	 */
	public async retry(id: string): Promise<ReleaseGrabView> {
		const grab = await this._grabs.findOne({ where: { id } });

		if (grab === null) {
			throw new NotFoundException(ErrorKey.GRAB_NOT_FOUND);
		}

		if (grab.state !== GrabState.FAILED && grab.state !== GrabState.CANCELLED) {
			throw new ConflictException(ErrorKey.GRAB_NOT_RETRYABLE);
		}

		if (grab.clientId === null) {
			throw new ConflictException({
				key: ErrorKey.GRAB_NOT_RETRYABLE,
				detail: 'the download client never took this one, so there is nothing to resume',
			});
		}

		grab.state = GrabState.DOWNLOADING;
		grab.error = null;

		await this._grabs.save(grab);
		this._logger.log(`Retrying ${grab.title}, which the client still holds as ${grab.clientId}`);
		this._events.emit(EventName.RELEASE_GRAB, toGrabView(grab));

		return toGrabView(grab);
	}

	/**
	 * Stop a download without giving it up, and let it go again.
	 *
	 * The other half of a queue: somebody wanting their line back for an evening had to
	 * open the download client's own interface and find the torrent there, which is the
	 * errand this screen exists to spare them. The bytes are kept — that is what makes it
	 * a pause — and the row stays live, so the moment it is started again the gateway is
	 * watching and will file it.
	 *
	 * Written here as well as asked of the client, because the client is polled every five
	 * seconds and a button that does nothing visible for five seconds is a button people
	 * press twice.
	 */
	public async pause(id: string): Promise<ReleaseGrabView> {
		return this._suspend(id, true);
	}

	public async resume(id: string): Promise<ReleaseGrabView> {
		return this._suspend(id, false);
	}

	private async _suspend(id: string, paused: boolean): Promise<ReleaseGrabView> {
		const grab = await this._grabs.findOne({ where: { id } });

		if (grab === null) {
			throw new NotFoundException(ErrorKey.GRAB_NOT_FOUND);
		}

		if (grab.clientId === null || !LIVE_GRAB_STATES.includes(grab.state)) {
			// Nothing to stop: it was never taken by the client, or it is already filed.
			throw new ConflictException(ErrorKey.GRAB_NOT_RETRYABLE);
		}

		const settings = await this._settings.get();
		const client = settings.downloadClient;

		if (client === null || !client.enabled) {
			throw new ConflictException(ErrorKey.DOWNLOAD_CLIENT_NOT_CONFIGURED);
		}

		const driver = this._clients.get(client.type);

		await (paused ? driver.pause(client, grab.clientId) : driver.start(client, grab.clientId));

		grab.state = paused ? GrabState.PAUSED : GrabState.DOWNLOADING;
		grab.error = null;
		await this._grabs.save(grab);
		this._events.emit(EventName.RELEASE_GRAB, toGrabView(grab));

		return toGrabView(grab);
	}

	/**
	 * Take a download off the queue, whatever state it is in.
	 *
	 * The row and nothing else: the torrent stays in the client, seeding or paused as it
	 * was, and a file already filed stays in its library. A queue nobody can take anything
	 * off stops being read, and a torrent that failed for a reason somebody has dealt with
	 * has nothing left to say.
	 */
	public async archive(id: string): Promise<void> {
		const grab = await this._grabs.findOne({ where: { id } });

		if (grab === null) {
			throw new NotFoundException(ErrorKey.GRAB_NOT_FOUND);
		}

		await this._grabs.delete({ id: grab.id });

		this._logger.log(`Archived ${grab.title}, which was ${grab.state}`);
		this._events.emit(EventName.RELEASE_GRAB_REMOVED, { id: grab.id });
	}

	/** What has been grabbed, newest first — or only what belongs to one media. */
	public async downloads(itemId?: string): Promise<ReleaseGrabView[]> {
		const rows = itemId === undefined
			? await this._grabs.findRecent()
			: await this._grabs.findForItem(itemId);

		return rows.map((row) => toGrabView(row));
	}

	/**
	 * Ask the client where everything has got to, and file what has arrived.
	 *
	 * One request for every download rather than one each: a client with thirty
	 * torrents would otherwise be asked thirty times every five seconds, which is a
	 * poll loop that costs more than the download.
	 */
	public async poll(): Promise<void> {
		/*
		 * One pass at a time. See `_passing`: a placement outlasts the timer's interval by
		 * minutes, and the passes that piled up behind it each started the same copy over.
		 *
		 * Skipped rather than queued: the next tick is five seconds away and asks the same
		 * question, so a pass that cannot run now has nothing to say that will be missed.
		 */
		if (this._passing) {
			return;
		}

		this._passing = true;

		try {
			await this._pass();
		} finally {
			this._passing = false;
		}
	}

	private async _pass(): Promise<void> {
		const live = await this._grabs.findLive();

		if (live.length === 0) {
			return;
		}

		const settings = await this._settings.get();
		const client = settings.downloadClient;

		if (client === null || !client.enabled) {
			return;
		}

		/*
		 * The rows this poll is about, asked for by name.
		 *
		 * By hash rather than by our category, because a torrent the client already held
		 * when it was grabbed is filed under the category its owner gave it — and a poll
		 * that asked only about ours never saw it. The grab then sat on `sent` while the
		 * download it was following ran to completion and nothing was ever filed. The
		 * category is still what a grab is *made* under; it is not what identifies one.
		 */
		const tracked = live
			.map((grab) => grab.clientId)
			.filter((id): id is string => id !== null);

		if (tracked.length === 0) {
			return;
		}

		const statuses = new Map(
			(await this._clients.get(client.type).statuses(client, CATEGORY, tracked)).map((one) => [
				one.clientId,
				one,
			]),
		);

		for (const grab of live) {
			const status = grab.clientId === null ? undefined : statuses.get(grab.clientId);

			if (status === undefined) {
				/*
				 * The client has never heard of it. Somebody removed it from the client, or
				 * it was never accepted — and either way it is not coming, so the row says
				 * so rather than sitting on `downloading` for ever.
				 *
				 * Only for a row that was already downloading: one just sent has not
				 * necessarily appeared in the client's list yet, and cancelling it on the
				 * first poll would cancel every grab a second after making it.
				 */
				if (grab.state === GrabState.DOWNLOADING) {
					await this._settle(grab, GrabState.CANCELLED, null);
				}

				continue;
			}

			// Stopped and waiting to be told what to fetch. Until the files are chosen
			// nothing is downloading, so this comes before every other reading of the
			// status — a torrent with no bytes yet is not a torrent that has failed.
			if (grab.state === GrabState.SENT && this._awaitsChoice(grab)) {
				await this._choose(grab, client);

				continue;
			}

			/*
			 * The client has given up on it, and says so in its own words.
			 *
			 * Without this the row stays on `downloading` at zero bytes for ever, which is
			 * what a production gateway did: qBittorrent had the torrent in `error` because
			 * the save path it was handed was not one it could write into, every screen said
			 * the download was in progress, and the only place the truth existed was the
			 * client's own log. A failure nobody is told about is the same defect as an
			 * operation that succeeds while doing nothing.
			 *
			 * After the choice branch on purpose: a stopped torrent waiting for its files
			 * has no bytes yet, and that is not a failure.
			 */
			if (status.failed) {
				await this._settle(
					grab,
					GrabState.FAILED,
					status.failedReason ?? `the download client reports ${status.state}`,
				);

				continue;
			}

			grab.bytesDone = status.bytesDone;
			grab.bytesTotal = status.bytesTotal || grab.bytesTotal;

			if (!status.complete) {
				// Stopped by somebody rather than stalled: opposite news, and a row that
				// said "downloading" at a standstill is one people look into for nothing.
				grab.state = status.paused ? GrabState.PAUSED : GrabState.DOWNLOADING;
				await this._grabs.save(grab);
				this._events.emit(EventName.RELEASE_GRAB, toGrabView(grab, status.rate));

				continue;
			}

			grab.state = GrabState.FETCHED;
			// Translated into our spelling here and stored that way, so no later reader
			// has to remember to do it — and the one that forgets finds nothing and
			// reports nothing.
			grab.sourcePath = this._localise(status, client);
			await this._grabs.save(grab);

			await this._place(grab, settings);
		}
	}

	/** A partial grab whose files have not been chosen yet. */
	private _awaitsChoice(grab: GrabEntity): boolean {
		return grab.partial && (grab.placements ?? []).every((one) => one.fileName === null);
	}

	/**
	 * Tell the client which files to fetch, then let it run.
	 *
	 * The file list is asked for and may not be there yet: a magnet has no metadata for
	 * the first seconds of its life, and the honest answer to that is to come back on
	 * the next pass rather than to guess. Nothing is downloading meanwhile, which is the
	 * point of having added it stopped.
	 *
	 * Each file is matched to an episode by reading its *own* name — not the torrent's.
	 * A pack is called `Show.S02.1080p-GRP` and says nothing about which file is which;
	 * the files inside carry `S02E04`, which is the only thing that can tell them apart.
	 *
	 * A file nothing matches is left out. The alternative — taking the largest, or
	 * taking them in order — files episode four as episode one on the first pack whose
	 * extras sort before its episodes, and nothing anywhere reports it.
	 */
	private async _choose(grab: GrabEntity, client: DownloadClientSettings): Promise<void> {
		if (grab.clientId === null) {
			return;
		}

		const driver = this._clients.get(client.type);
		const files = await driver.files(client, grab.clientId);

		if (files.length === 0) {
			return;
		}

		const placements = [...(grab.placements ?? [])];
		const wanted: number[] = [];

		for (const file of files) {
			const parsed = parseReleaseName(basename(file.name), true);
			const episode = parsed.coverage.episodeNumbers[0] ?? null;
			const match = placements.find(
				(one) =>
					one.fileName === null &&
					one.episodeNumber === episode &&
					(one.seasonNumber === parsed.coverage.seasonNumber ||
						parsed.coverage.seasonNumber === null),
			);

			if (match === undefined) {
				continue;
			}

			match.fileName = file.name;
			// Taken while the list is in hand: it is the only moment anything knows the
			// size of a file nobody has downloaded yet, and the queue needs a total from
			// the first byte. See `GrabPlacement.bytes`.
			match.bytes = file.size;
			wanted.push(file.index);
		}

		if (wanted.length === 0) {
			/*
			 * The pack holds nothing we asked for, which is a mislabelled release rather
			 * than a fault of ours. Failed rather than started: starting it would fetch a
			 * whole season to file none of it.
			 */
			await this._settle(grab, GrabState.FAILED, 'none of the wanted episodes are in this release');

			return;
		}

		await driver.selectFiles(client, grab.clientId, wanted);
		await driver.start(client, grab.clientId);

		grab.placements = placements;
		grab.state = GrabState.DOWNLOADING;
		await this._grabs.save(grab);

		this._logger.log(
			`${grab.title}: fetching ${wanted.length} of ${files.length} files`,
		);
		this._events.emit(EventName.RELEASE_GRAB, toGrabView(grab));
	}

	/**
	 * Copy what the client fetched into the library, named the way that library names
	 * things.
	 *
	 * **Copied and never moved.** The torrent is still seeding, and a file moved out
	 * from under a client is a torrent that errors and a ratio that stops — which is
	 * somebody's account on a private tracker. The cost is the disk space, for as long
	 * as they choose to keep seeding, and that is their decision rather than ours.
	 *
	 * The same placement and naming as everything else. A file that arrived by torrent
	 * is a file, and the day it is filed by a second rule is the day a library has two
	 * conventions in it.
	 */
	private async _place(grab: GrabEntity, settings: Settings): Promise<void> {
		// Already being filed. See `_placing`: a second copy of one download into one
		// destination is two writers on one file, and what comes out is shorter than what
		// went in.
		if (this._placing.has(grab.id)) {
			return;
		}

		this._placing.add(grab.id);

		try {
			const item = await this._items.findOne({ where: { id: grab.itemId } });

			/*
			 * Two different failures wearing one sentence, which is how "the media or the
			 * downloaded file is gone" reached a screen: it names neither which of the two
			 * happened nor anything to go and look at, and the two are repaired in opposite
			 * places.
			 */
			if (grab.sourcePath === null) {
				throw new Error(
					'the client did not say where it wrote this download, so there is nothing to copy',
				);
			}

			/*
			 * Where the bytes actually are, when the path the client named is not it.
			 *
			 * Looked for before anything else fails, because a stale translation is the
			 * commonest way a finished download goes nowhere and the bytes are never the
			 * thing that is wrong. See `_reachable`.
			 */
			const reachable = await this._reachable(grab, settings);

			if (reachable !== null && reachable !== grab.sourcePath) {
				this._logger.warn(
					`${grab.title}: the client reports ${grab.sourcePath}, which this gateway cannot `
					+ `read; filing ${reachable} instead. The download client's root mappings are `
					+ 'out of date — this worked, and it will go on needing this until they are fixed',
				);

				grab.sourcePath = reachable;
				await this._grabs.save(grab);
			}

			if (item === null) {
				/*
				 * The media this was grabbed for no longer exists — a scan dropped the row
				 * a friend's server stopped reporting, somebody deleted it, a library was
				 * removed. The bytes are on the disk and complete, so throwing them away
				 * because a row went missing is the worst of the answers available.
				 *
				 * The destination worked out when the download was sent is used instead:
				 * it was decided when the media *did* exist, and the file keeps the name
				 * the tracker gave it, which is what the default naming order would have
				 * kept anyway.
				 */
				if (grab.plannedPath === null) {
					throw new Error(
						`the media ${grab.itemId} this was grabbed for no longer exists, `
						+ 'and no destination was worked out when it was sent',
					);
				}

				await this._placeOrphan(grab, settings);

				return;
			}

			/*
			 * A pack taken for several episodes is several files, and every one of them has
			 * to be filed.
			 *
			 * This used to file the largest file and stop, which is right for "this release
			 * for this episode" and quietly wrong for everything the coverage plan does: a
			 * run of three episodes under one info hash arrived, one episode was filed, two
			 * sat in the download folder for ever, and the row said `placed`. Nothing
			 * reported it — the copy that did happen succeeded — and the season stayed
			 * incomplete with a finished download next to it.
			 *
			 * `_choose` has already worked out which file answers which episode, so the
			 * names are on the row — for a *partial* grab. A whole-release grab names
			 * nothing, and the largest file was then taken to be the answer: right for one
			 * episode, and the whole of the owner's next report for a season. He pressed
			 * download on a twelve-gigabyte pack of ten episodes and one episode was
			 * filed, in his words *il a déplacé qu'un fichier alors que j'ai toute une
			 * saison*, with the row saying `placed` and nothing anywhere disagreeing.
			 *
			 * So the files are read when nobody named them: several episodes means several
			 * placements, worked out from the names on the disk. One file, or a pack
			 * nothing can be read off, still falls through to the largest — see `_spreadOf`.
			 */
			/*
			 * A pack taken for **one episode** files that episode and nothing else.
			 *
			 * The owner pressed download on the last episode of VisionQuest, the best
			 * release was the season pack, and filing it spread all eight files: the seven
			 * he already had were aimed at the library under the eighth episode's row, the
			 * first of them landed on his own copy of episode one, and the conflict failed
			 * the whole row — episode eight included — in his words *il a voulu copier la
			 * saison et a foiré la copie*. A row already spread that way before this rule
			 * existed is narrowed here too, so pressing retry on it files the one episode.
			 *
			 * Not a partial grab: its placements are the list somebody asked for, by name.
			 */
			const forOne = item.kind === MediaKind.EPISODE && !grab.partial;

			if (forOne && (grab.placements ?? []).length > 1) {
				grab.placements = (grab.placements ?? []).filter(
					(one) => keyOf(one) === keyOf(item),
				);
				await this._grabs.save(grab);
			}

			const named = (grab.placements ?? []).filter((one) => one.fileName !== null);

			if (named.length > 0) {
				await this._placeEach(grab, settings);

				return;
			}

			const spread = await this._spreadOf(grab, item);

			// One placement is enough for an episode: the file that carries its coordinate,
			// which the largest file of a season pack is not.
			if (spread.length > 1 || (spread.length === 1 && forOne)) {
				/*
				 * Written onto the row, not just used. The queue draws one line per
				 * placement with its own path, which is how somebody sees that ten episodes
				 * arrived rather than one — and a failure halfway leaves a row saying which
				 * files are already in the library.
				 */
				grab.placements = spread;
				await this._grabs.save(grab);
				await this._placeEach(grab, settings);

				return;
			}

			const source = await this._largestFile(grab.sourcePath);

			if (source === null) {
				throw new Error(await this._unreadable(grab.sourcePath));
			}

			const libraries = await this._libraries.placementLibraries();
			const categoryKeys = await this._libraries.categoryKeysByLibrary();
			/*
			 * This download's folder, and failing that the one pinned on the media itself.
			 *
			 * Two answers to the same question, asked in the order they were given: a folder
			 * named for this download is about this download, while a folder pinned in the
			 * correction dialog is about the media for ever — so a one-off choice wins over
			 * a standing one, and both win over the rule.
			 */
			// What this file actually is, which the row it was grabbed against often
			// cannot say: a grab made from a series page carries the series, and a series
			// is not something that can be filed. See `_nameableOf`.
			const { nameable, siblingPath } = await this._nameableOf(item, basename(source));
			// Read after it, and that order is the fix: a pinned folder has to carry the
			// season of the file being filed, and only the file knows which that is.
			const folder = grab.targetFolder
				?? await this._pinnedFolder(item, nameable.seasonNumber ?? null);
			const target = await this._placement.resolve({
				kind: nameable.kind,
				categoryKey: categoryKeys.get(item.libraryId) ?? null,
				settings,
				/*
				 * Where a copy of this show already sits, which keeps a show together.
				 *
				 * The rule has always existed and a torrent never fed it: an episode of a
				 * show living in one library was filed into whichever the category or the
				 * default named, beside nothing, and no media server shows the two folders
				 * as one series. A pull from a peer has passed this from the start.
				 */
				existingPath: siblingPath,
				// A folder somebody named, above every rule — see `PlacementRequest.pinnedPath`.
				// This used to be said by rewriting the settings into the fixed-path strategy,
				// which placed it *below* the library the very same dialog had just chosen:
				// the library answered first, the file landed in its root, and the folder
				// somebody typed was never reached.
				pinnedPath: folder,
				libraries,
				// Consulted after an existing copy and before the category, exactly as a
				// run's preferred library is: it decides where something new goes and
				// never splits a show across two folders.
				preferredLibraryId: grab.targetLibraryId,
				relativeName: (root: string) =>
					this._naming.render(
						settings.namingOrder,
						{
							...nameable,
							// The release's own name, so `SOURCE` keeps what the tracker
							// called it — which is what a library full of scene names wants.
							sourcePath: source,
						},
						// A file of this show we already hold, so the folders this library
						// really uses are imitated rather than invented: `Saison 1` where
						// that is what it says, instead of a second `Season 01` beside it.
						// And the pin, so naming inside it builds only what it does not
						// already name — see `NamingContext.pinnedFolder`.
						{ libraryRoot: root, siblingPath, pinnedFolder: folder },
					),
				requiredBytes: 0,
			});

			await this._placement.prepare(target);

			// Said on the row while it happens, because it is not instant: a season pack
			// is tens of gigabytes across two filesystems, and a line that sat on
			// "fetched" for twenty minutes with nothing moving is a line somebody
			// reasonably reads as stuck. The bytes are the copy's, not the torrent's —
			// the state says which of the two is being counted.
			grab.bytesDone = 0;
			grab.bytesTotal = 0;
			grab.targetPath = target.path;

			await this._mover.move({
				source,
				destination: target.path,
				reserveBytes: settings.diskReserveBytes,
				// A copy, not a move: see the doc block above.
				keepSource: true,
				// And, if asked, a symlink where the copy came from, so the seeding torrent
				// and the filed library copy are one file on the disk. See `_link`.
				linkSource: linksAfterCopy(settings),
				absoluteLink: absoluteLinks(settings),
				onProgress: (progress) => {
					grab.bytesDone = progress.bytesDone;
					grab.bytesTotal = progress.bytesTotal;

					this._events.emit(EventName.RELEASE_GRAB, toGrabView(grab, progress.rate));
				},
			});

			grab.state = GrabState.PLACED;
			grab.targetPath = target.path;
			grab.error = null;
			await this._grabs.save(grab);

			this._logger.log(`Placed ${grab.title} at ${target.path}`);
			this._events.emit(EventName.RELEASE_GRAB, toGrabView(grab));

			await this._announceLanding(grab, item.id, target.libraryId, target.path, grab.bytesTotal);
		} catch (error: unknown) {
			// The bytes are still on the disk and the row says where, so this is
			// recoverable by hand — which is the whole reason the failure is recorded
			// rather than retried for ever.
			await this._settle(grab, GrabState.FAILED, reasonOf(error));
		} finally {
			this._placing.delete(grab.id);
		}
	}

	/**
	 * File a download whose media has since disappeared, where it was always going to go.
	 *
	 * Not a guess: `plannedPath` was resolved by the placement chain when the grab was
	 * made, against the libraries as they were and the media as it was. The alternative is
	 * to fail a complete download because a row went missing, leaving the bytes in the
	 * client's folder with nothing pointing at them.
	 *
	 * The file keeps the name it arrived with, which is what `SOURCE` — the first step of
	 * the default naming order — would have kept in any case. Nothing else could be built
	 * anyway: every template here reads the media that is gone.
	 */
	private async _placeOrphan(grab: GrabEntity, settings: Settings): Promise<void> {
		const source = await this._largestFile(grab.sourcePath as string);

		if (source === null) {
			throw new Error(await this._unreadable(grab.sourcePath as string));
		}

		const destination = join(grab.plannedPath as string, basename(source));

		grab.bytesDone = 0;
		grab.bytesTotal = 0;
		grab.targetPath = destination;

		await this._mover.move({
			source,
			destination,
			reserveBytes: settings.diskReserveBytes,
			// A copy, as everywhere here: the torrent is still seeding.
			keepSource: true,
			linkSource: linksAfterCopy(settings),
			absoluteLink: absoluteLinks(settings),
			onProgress: (progress) => {
				grab.bytesDone = progress.bytesDone;
				grab.bytesTotal = progress.bytesTotal;

				this._events.emit(EventName.RELEASE_GRAB, toGrabView(grab, progress.rate));
			},
		});

		grab.state = GrabState.PLACED;
		grab.error = `the media it was grabbed for is gone; filed at ${destination} by the name it arrived with`;
		await this._grabs.save(grab);

		this._logger.warn(`Filed ${grab.title} at ${destination}: its media no longer exists`);
		this._events.emit(EventName.RELEASE_GRAB, toGrabView(grab));
	}

	/**
	 * One copy per episode the pack was taken for, each filed as that episode.
	 *
	 * Filed against the episode's own row rather than the row the grab was made from, so
	 * the naming has a season and an episode number to render and the file lands where a
	 * sync would have put it. Anything else would file three episodes under the show's
	 * own name, three times.
	 *
	 * Sequential and not parallel: two copies across the same two filesystems take the
	 * same total time and make the progress on the row meaningless, and the row is the
	 * only thing anybody watching has.
	 *
	 * An episode whose file cannot be found is skipped and named in the error, and the
	 * ones that did arrive keep their place: a season two files short is worth having,
	 * and saying nothing about the two is what leaves somebody waiting for them.
	 */
	private async _placeEach(grab: GrabEntity, settings: Settings): Promise<void> {
		if (grab.sourcePath === null) {
			throw new Error('the downloaded file is gone');
		}

		// The client spells a file relative to the directory everything lands in, which is
		// the parent of the folder this torrent produced.
		const root = dirname(grab.sourcePath);
		const placements = [...(grab.placements ?? [])];
		const libraries = await this._libraries.placementLibraries();
		const categoryKeys = await this._libraries.categoryKeysByLibrary();
		const missing: string[] = [];

		let placed = 0;
		let base = 0;

		/*
		 * What this download comes to, worked out before a byte of it moves.
		 *
		 * The total used to be `base + progress.bytesTotal` — everything already filed,
		 * plus the one file being copied — so a thirty-nine gigabyte season read
		 * `7,6 GB / 7,8 GB` and built its own total up an episode at a time, in the
		 * owner's words *a chaque fichier transferer il refait le total pendant la copie*.
		 * A denominator that climbs with its numerator is a bar that never advances, and
		 * the remaining time it feeds is the one number somebody watching this line wants.
		 *
		 * Only the files that will actually be copied: a placement nobody named is skipped
		 * below, and counting it would leave the bar short of its end for ever.
		 *
		 * Zero for a row written before the sizes were kept, and `Math.max` below leaves
		 * those on the old creeping figure rather than drawing an empty bar.
		 */
		const total = placements.reduce(
			(sum, one) => sum + (one.fileName === null ? 0 : one.bytes ?? 0),
			0,
		);

		grab.bytesDone = 0;
		grab.bytesTotal = total;

		for (const placement of placements) {
			if (placement.fileName === null) {
				missing.push(placement.title);
				continue;
			}

			const source = await this._fileNamed(placement.fileName, grab.sourcePath, root);

			if (source === null) {
				missing.push(placement.title);
				continue;
			}

			const episode = await this._items.findOne({ where: { id: placement.itemId } });

			if (episode === null) {
				missing.push(placement.title);
				continue;
			}

			// What this file is, and where a copy of its show already sits. See
			// `_nameableOf` and `_existingCopy`.
			const { nameable, siblingPath } = await this._nameableOf(episode, basename(source));
			const folder = grab.targetFolder
				?? await this._pinnedFolder(episode, nameable.seasonNumber ?? null);
			const target = await this._placement.resolve({
				kind: episode.kind as MediaKind,
				categoryKey: categoryKeys.get(episode.libraryId) ?? null,
				settings,
				// See the single-file placement: a copy we already hold decides the library,
				// and the folders that library uses decide their own spelling.
				existingPath: siblingPath,
				// See the single-file placement: a named folder is a decision about one
				// thing, and it outranks every rule including the library beside it.
				pinnedPath: folder,
				libraries,
				preferredLibraryId: grab.targetLibraryId,
				relativeName: (libraryRoot: string) =>
					this._naming.render(
						settings.namingOrder,
						{ ...nameable, sourcePath: source },
						// The folders this library really uses, imitated rather than
						// invented — the other half of keeping a show in one place. And the
						// pin, so naming inside it builds only what it does not already
						// name: nothing under a season's folder, a season under a show's.
						{ libraryRoot, siblingPath, pinnedFolder: folder },
					),
				requiredBytes: 0,
			});

			await this._placement.prepare(target);

			await this._mover.move({
				source,
				destination: target.path,
				reserveBytes: settings.diskReserveBytes,
				// A copy, as everywhere here: the torrent is still seeding.
				keepSource: true,
				linkSource: linksAfterCopy(settings),
				absoluteLink: absoluteLinks(settings),
				onProgress: (progress) => {
					// Across the whole pack rather than per file, because what somebody is
					// watching is one line for one download.
					grab.bytesDone = base + progress.bytesDone;
					grab.bytesTotal = Math.max(total, base + progress.bytesTotal);

					this._events.emit(EventName.RELEASE_GRAB, toGrabView(grab, progress.rate));
				},
			});

			placement.targetPath = target.path;
			base = grab.bytesDone;
			placed += 1;
			// Saved as each one lands, so a failure halfway leaves a row that says which
			// files are already in the library rather than none of them.
			grab.placements = placements;
			grab.targetPath = target.path;
			await this._grabs.save(grab);

			// Announced here rather than at the end, where the destination of each file is
			// no longer in hand: a landing is about one file in one library, and the pack's
			// files can be resolved into different ones.
			await this._announceLanding(grab, episode.id, target.libraryId, target.path, 0);
		}

		if (placed === 0) {
			throw new Error(`none of the wanted files are under ${grab.sourcePath}`);
		}

		grab.state = GrabState.PLACED;
		grab.error = missing.length === 0
			? null
			: `filed ${placed} of ${placements.length}; nothing found for ${missing.join(', ')}`;
		await this._grabs.save(grab);

		this._logger.log(`Placed ${placed} file(s) of ${grab.title}`);
		this._events.emit(EventName.RELEASE_GRAB, toGrabView(grab));

	}

	/**
	 * Tell the media server a file has arrived, and arrange to look ourselves.
	 *
	 * The half of a grab that was never written. A pull from a peer has done this from
	 * the start — `LandingManager` asks the destination's server to rescan and re-reads
	 * our own index once it has had time — and a torrent did none of it: the file was
	 * copied into the library and nobody was told. On a server that scans on a schedule
	 * the file stayed invisible until the small hours, unidentified, with **no metadata
	 * and no poster**, while our own screens went on calling the media missing.
	 *
	 * That is where artwork comes from for a torrent, and the only place it can: a
	 * `.torrent` carries no poster beside it, unlike a peer's copy, so the media server
	 * identifying the file is the whole of the mechanism.
	 *
	 * Never fatal. The bytes are in the library and the row says so; a media server that
	 * will not answer is a thing to log, not a reason to report a placement that happened
	 * as a failure.
	 */
	private async _announceLanding(
		grab: GrabEntity,
		itemId: string,
		libraryId: string | null,
		path: string,
		bytes: number,
	): Promise<void> {
		try {
			await this._landings.recordFile({
				itemId,
				// No transfer behind it, which is the whole difference: there is no queue
				// row to paint, and `LandingManager` skips that half on its own.
				transferId: null,
				libraryId,
				path,
				bytes,
				contentId: null,
				title: grab.title,
			});
		} catch (error: unknown) {
			this._logger.warn(`${grab.title} was placed but could not be announced: ${reasonOf(error)}`);
		}
	}

	/**
	 * What a downloaded file is, when the row it was grabbed against cannot say.
	 *
	 * A grab made from a series page — or from a season's — carries that row as its item,
	 * and a series is not a thing that can be filed: `NamingService` builds folders for an
	 * episode and for a film and answers nothing for anything else, so the copy landed
	 * **at the library root**, named after the release. On the gateway this was found on,
	 * that is `/share/SeriesTV5/Stuart.Fails.to.Save.the.Universe.S01E10.…mkv` sitting
	 * beside the show's own folder, which no media server groups into anything.
	 *
	 * It is also the ordinary case rather than an edge, and that is the point: the episode
	 * somebody grabs is usually the one nothing here reports yet — a show that is still
	 * running puts out an episode no server knows about, so there is no episode row to
	 * grab it against and the series is the only thing there is to press.
	 *
	 * The name knows. `parseReleaseName` reads `S01E10` off it, the series comes from the
	 * row the grab was made from, and between them the file is an episode of that show
	 * with a season and a number — everything the folders are built from. Nothing is
	 * invented: a name that spells out no numbers leaves the item as it was, and the file
	 * lands where it would have landed before.
	 */
	private async _nameableOf(
		item: MediaItemEntity,
		fileName: string,
	): Promise<{ nameable: NameableItem; siblingPath: string | null }> {
		if (item.kind === MediaKind.EPISODE) {
			const show = await this._showFacts(item);
			/*
			 * The show is the anchor and the coordinate comes off the file.
			 *
			 * The series is the one thing a grab always knows: it is what was pressed, or
			 * what the pressed row hangs from. The season and the episode are properties of
			 * *this file*, and the file says so in its name — so a release named `S02E03`
			 * is season two whatever row somebody started from. Reading the row instead was
			 * fine while the two always agreed and wrong the moment they did not: a page
			 * whose numbering a media server got wrong, a release that covers a different
			 * episode than the one clicked, a pack named for its season.
			 *
			 * Only ever a correction, never an invention: a name that spells no numbers
			 * leaves the row's own, which is what this did before and is still the right
			 * answer when the name says nothing.
			 */
			const parsed = parseReleaseName(fileName);

			return {
				nameable: {
					kind: MediaKind.EPISODE,
					title: item.title,
					year: item.year,
					seasonNumber: parsed.seasonNumber ?? item.seasonNumber,
					episodeNumber: parsed.episodeNumber ?? item.episodeNumber,
					// The show, not the episode — see `_showFacts`. Null here filed an
					// episode in a folder named after the episode.
					seriesTitle: show?.title ?? null,
					seriesYear: show?.year ?? null,
				},
				siblingPath: await this._existingCopy(item),
			};
		}

		if (item.kind !== MediaKind.SERIES && item.kind !== MediaKind.SEASON) {
			return {
				nameable: {
					kind: item.kind as MediaKind,
					title: item.title,
					year: item.year,
					seasonNumber: item.seasonNumber,
					episodeNumber: item.episodeNumber,
				},
				siblingPath: null,
			};
		}

		const series = item.kind === MediaKind.SERIES
			? item
			: (item.parentId === null
				? null
				: await this._items.findOne({ where: { id: item.parentId } }));
		const parsed = parseReleaseName(fileName);
		// The name first and the row second: a file that says `S02E03` is season two
		// whatever page somebody pressed download on, and a season row is only the answer
		// when the name carries no season of its own.
		const seasonNumber = parsed.seasonNumber
			?? (item.kind === MediaKind.SEASON ? item.seasonNumber : null);

		if (parsed.episodeNumber === null && seasonNumber === null) {
			// Nothing to read. Left exactly as it was, which is the behaviour this had
			// before — a file at the root is bad, and a file filed under a guess is worse.
			return {
				nameable: { kind: item.kind as MediaKind, title: item.title, year: item.year },
				siblingPath: null,
			};
		}

		return {
			nameable: {
				kind: MediaKind.EPISODE,
				// The episode's own title is unknown — nothing here reports it, which is
				// why the grab was made against the show. The naming order decides the file
				// name anyway, and `SOURCE` leads it: the release keeps its name.
				title: item.title,
				year: null,
				seasonNumber,
				episodeNumber: parsed.episodeNumber,
				seriesTitle: series?.title ?? item.title,
				seriesYear: series?.year ?? null,
			},
			siblingPath: await this._existingCopy(series ?? item),
		};
	}

	/**
	 * Where a copy of this show already sits on **our** disk.
	 *
	 * Two questions are answered by this one path, and both were being answered wrongly.
	 *
	 * The placement chain uses it as `existingPath`, which is the rule that keeps a show
	 * together: a new episode lands in the library the others are in, whatever the
	 * category or the default would have said. A pull from a peer has always passed it and
	 * a grab never did — so a torrent of an episode of a show sitting in `SeriesTV2` was
	 * filed into `SeriesTV5`, beside nothing, and no media server shows the two as one
	 * series. The owner's report, in his words: it should have seen.
	 *
	 * The naming service uses it to imitate the folders that library really uses —
	 * `Saison 4` where that is what it says, rather than a second `Season 04` beside it.
	 *
	 * **In our spelling, not the server's.** `file.path` is the path the media server
	 * reports, and both consumers compare against a local root: handed the server's
	 * spelling, the placement finds no library holding it and the naming discards it as
	 * being outside the destination. Translating it is what makes either of them work, and
	 * it is the same translation every other local path goes through.
	 */
	private async _existingCopy(root: MediaItemEntity): Promise<string | null> {
		/*
		 * One question, asked once, of the thing that owns the answer.
		 *
		 * This used to ask it three times over: walk the children of the row that was
		 * grabbed, then walk them from the top of its tree, then compare normalised titles
		 * across the whole catalogue. Each was added to repair the same defect reported
		 * again — an episode filed away from the show it belongs to — and each repaired a
		 * case rather than the cause, because none of them is where this application
		 * decides that two rows are the same media. The grouping is.
		 *
		 * The grouping reads the applied match graph under the configured threshold, and
		 * the library screens have been answering this correctly the whole time: the media
		 * page displays `MisaMisa · Ici · /share/SeriesTV/…/Lanterns/Saison 1` beside a
		 * placement that could not find it. A grab made from a page the request source
		 * supplied is the ordinary case and the worst one for a hand-made walk — the tree
		 * it climbs is made entirely of that source's rows, not one of which carries a
		 * file.
		 *
		 * Losing the title search is deliberate. A show the grouping has not joined is a
		 * correlation that needs fixing, and matching by title behind its back hid that
		 * while quietly disagreeing with every screen.
		 */
		/*
		 * Every step of this row's own ancestry, not only the top of it.
		 *
		 * The grouping joins an episode to an episode, a season to a season and a series
		 * to a series, and which of those three a given pair of libraries agreed on is not
		 * something this code can assume. Asking only at the top found nothing whenever the
		 * two sides had been joined lower down — and the folder is the same answer from any
		 * of them, because they all stand over the same files.
		 *
		 * Nearest first: an episode's own twin points at the file itself, which is the
		 * exact folder wanted, while a series' twin has to be walked down to reach one.
		 */
		const twins = await this._correlatedLocals(await this._ancestry(root));

		for (const twin of twins) {
			const held = await this._heldUnder(twin);

			if (held !== null) {
				this._logger.log(`Filing beside ${held} — the grouping holds ${root.id} as ${twin.id}`);

				return held;
			}
		}

		/*
		 * Said out loud, because the silence is what let this defect survive several
		 * repairs. A new episode filed away from the show it belongs to looks, from the
		 * outside, exactly like a gateway that chose a destination — and the one thing
		 * nobody could see was whether it had looked for the show at all.
		 */
		this._logger.warn(
			`Nothing to file beside for ${root.id}: the grouping names ${twins.length} local `
			+ `${twins.length === 1 ? 'copy' : 'copies'} across its ancestry`
			+ `${twins.length === 0 ? '' : ` (${twins.map((one) => one.id).join(', ')})`}`
			+ ', and none of them holds a file this gateway can reach',
		);

		return null;
	}

	/**
	 * The first file we hold anywhere beneath this row, as a path on our disk.
	 *
	 * A file and never a folder: `existingPath` is matched against library roots by
	 * containment, and `siblingPath` has its directory taken off by the naming service.
	 * Handing either a directory would file the next episode one level too high.
	 */
	private async _heldUnder(row: MediaItemEntity): Promise<string | null> {
		/*
		 * This row first, and that is not a formality.
		 *
		 * An episode is the row that carries a file, and it has no children: a version of
		 * this that only ever read children of children found nothing whenever the
		 * grouping named an episode — which is most of the time, because an episode is
		 * what a correlation joins. The same shape of mistake was already written down
		 * once in this file, about a walk that read the children of the row it was handed.
		 */
		const own = await this._heldAt(row);

		if (own !== null) {
			return own;
		}

		for (const child of await this._items.findChildren(row.id)) {
			const held = await this._heldAt(child);

			if (held !== null) {
				return held;
			}

			for (const grandchild of await this._items.findChildren(child.id)) {
				const deeper = await this._heldAt(grandchild);

				if (deeper !== null) {
					return deeper;
				}
			}
		}

		return null;
	}

	/**
	 * The rows this gateway decided are the same media as this one, on our own disks.
	 *
	 * Asked of the grouping rather than re-derived, because grouping is where that
	 * decision lives: one match graph, one threshold, one set of rules — and the library
	 * screens have been answering this question correctly all along while the placement
	 * answered it again, differently, and worse.
	 *
	 * Never fatal. A grouping that cannot be read leaves the two searches around this one
	 * exactly as they were, which is the behaviour this had before.
	 */
	private async _ancestry(row: MediaItemEntity): Promise<MediaItemEntity[]> {
		const chain = [row];

		// Bounded: a series, a season and an episode is three, and a parent chain that
		// loops is somebody's index and not a reason to spin here.
		for (let depth = 0; depth < ANCESTRY_DEPTH; depth += 1) {
			const parentId = chain[chain.length - 1].parentId;

			if (parentId === null) {
				break;
			}

			const parent = await this._items.findOne({ where: { id: parentId } });

			if (parent === null) {
				break;
			}

			chain.push(parent);
		}

		return chain;
	}

	private async _correlatedLocals(rows: MediaItemEntity[]): Promise<MediaItemEntity[]> {
		const twins: MediaItemEntity[] = [];
		const seen = new Set<string>();

		for (const row of rows) {
			for (const twin of await this._localsOf(row)) {
				if (!seen.has(twin.id)) {
					seen.add(twin.id);
					twins.push(twin);
				}
			}
		}

		return twins;
	}

	/** The local rows the grouping puts with this one. See `_correlatedLocals`. */
	private async _localsOf(row: MediaItemEntity): Promise<MediaItemEntity[]> {
		const group = await this._groups.group(row.id).catch((error: unknown) => {
			// Never fatal, and never silent either: a grouping that cannot be read is the
			// difference between filing an episode with its show and filing it alone.
			this._logger.warn(`Could not read the grouping for ${row.id}: ${String(error)}`);

			return null;
		});

		if (group === null) {
			return [];
		}

		const twins: MediaItemEntity[] = [];

		for (const source of group.sources) {
			// `local` is the gateway reaching the files on disk rather than over HTTP: a
			// friend's copy is a real copy and nothing we can file an episode beside.
			//
			// The row that was grabbed is not skipped. A show this gateway already holds
			// is its own answer, and a group of one is exactly that case — which is why
			// the plain walk this replaced is no longer needed beside it.
			if (!source.local) {
				continue;
			}

			const item = await this._items.findOne({ where: { id: source.itemId } });

			if (item !== null) {
				twins.push(item);
			}
		}

		return twins;
	}

	/**
	 * Where one row's file is on **our** disk, or null when it is on nobody's we can read.
	 *
	 * Through the library manager, which translates with the mappings of the service that
	 * reported the path. Translating with the library's single `localPath` sent every
	 * path on a shelf's second disk onto its first — and this answer is what the whole
	 * placement then imitates, so a show held on disk five had its next season filed on
	 * disk one, beside nothing. See `toLocalPath`.
	 */
	private async _heldAt(item: MediaItemEntity): Promise<string | null> {
		if (!item.file?.path) {
			return null;
		}

		return this._libraries.localPathOf(item.libraryId, item.file.path).catch(() => null);
	}

	/**
	 * The show an episode belongs to, which is what its folder is named after.
	 *
	 * Without it an episode is filed under its own title: three episodes of one season
	 * land in three folders called *Dulcinea*, *The Big Empty* and *Remember the Cant*,
	 * each with a `Season 01` inside it. The same mistake was found in a sync once, one
	 * show in four folders, and the fix there is the fix here — the naming service takes a
	 * `seriesTitle` precisely because an episode's own title is never the show's.
	 *
	 * The **series'** year and never the season's or the episode's: a media server dates
	 * an episode by when it aired, so building the folder from that gives one folder per
	 * season. A season's title is the fallback for a show row nothing reported, which is
	 * better than the episode's own.
	 */
	/**
	 * The folder the client is told to write into, asked of the client itself.
	 *
	 * In order: what somebody configured here, then the client's own default, and
	 * otherwise **nothing at all** — an empty answer is "you decide", and the client then
	 * writes where it writes everything else.
	 *
	 * The middle one is worth the extra call. A root mapping is a translation between two
	 * spellings of the same directory, not a claim that either end is writable — and
	 * handing its remote side over as the folder to write into is what told a production
	 * client to write into `/home/elewendyl`. It answered `Permission denied`, the torrent
	 * sat in `error` at zero bytes, and the gateway went on reporting a download in
	 * progress.
	 *
	 * The last one is why nothing is sent rather than a mapping root, and it cost six
	 * gigabytes to learn. `defaultSavePath` swallows a failure and answers null — a login
	 * that hiccupped, a timeout, a client busy for a second — and that null used to mean
	 * "write into the first mapping's remote root". On this household's seedbox that root
	 * is `/share`, the media root itself, and on the machine the client runs on it is a
	 * different disk from the gateway's `/share`: a film landed at
	 * `/share/<release>.mkv` on an SD card, the gateway read nothing there, and the grab
	 * failed at the end of the download. Two grabs an hour apart, the same gateway and
	 * the same client, one correct and one not — the only difference being whether one
	 * HTTP call answered. A transient fault must never move where files are written, and
	 * the client's own configuration is both the right answer and one we cannot get wrong.
	 *
	 * A mapping that covers none of it is said out loud rather than left to be discovered
	 * when the copy fails: the download will work and the filing will not, and that is a
	 * sentence worth having in the log before anybody goes looking.
	 */
	private async _savePathFor(client: DownloadClientSettings): Promise<string> {
		const configured = client.savePath?.trim();

		if (configured) {
			return configured;
		}

		const own = await this._clients.get(client.type).defaultSavePath(client);

		if (own === null) {
			this._logger.warn(
				`${client.baseUrl} did not say where it writes, so it is being left to write`
				+ ' where it is configured to; nothing of ours is sent',
			);

			return '';
		}

		await this._warnUnlessReadable(own, client);

		return own;
	}

	/**
	 * Say now what would otherwise be found out three gigabytes later.
	 *
	 * The gateway hands the client a folder to write into and then reads the same string
	 * back, translated. Everything between those two moments is a download, so a path it
	 * cannot read is hours of fetching and a filing that fails at the end — which is how
	 * it was reported: 3,2 Go complete, `Échec`, and a message about a path.
	 *
	 * Two things can be wrong and both are said here rather than left to the copy:
	 *
	 * - no mapping covers the folder, so there is no translation at all;
	 * - there is one, and what it points at is not readable from here.
	 *
	 * Warned and never refused. A mount that is down for a minute is not a reason to
	 * refuse a download — the bytes would be fine and the filing would come right on the
	 * next pass — and a household whose share is briefly away must not be told it cannot
	 * fetch anything. What this buys is the line in the log being there *before* somebody
	 * goes looking, which is the whole difference between a diagnosis and a hunt.
	 *
	 * It cannot catch everything, and the limit is worth stating: where the client runs on
	 * another machine, the same path can name a directory on each, both readable, holding
	 * different files. Nothing visible from this side distinguishes them — see
	 * `_unreadable`, which says so where it will be read.
	 */
	private async _warnUnlessReadable(path: string, client: DownloadClientSettings): Promise<void> {
		const mapped = mappedLocalPath(path, client.rootMappings ?? []);

		if (mapped === null) {
			this._logger.warn(
				`${client.baseUrl} writes into ${path}, which none of this client's root mappings `
				+ 'translate — the downloads will run and the gateway will not be able to file them',
			);

			return;
		}

		if (!(await this._filesystem.rights(mapped)).readable) {
			this._logger.warn(
				`${client.baseUrl} writes into ${path}, which this client's root mappings put at `
				+ `${mapped} — and this gateway cannot read that. The downloads will run and the `
				+ 'filing will fail at the end of each one',
			);
		}
	}

	/**
	 * Where a file for this media would go today, for a screen that has to prefill a field.
	 *
	 * The same chain that places it, asked without placing anything: the correction dialog
	 * offers a folder to pin, and a folder field that opened blank made somebody type a
	 * path the gateway had already worked out — or, worse, invent one beside the folder
	 * the series is already in. A series we hold keeps its folder, which is exactly what
	 * `BESIDE_EXISTING` answers here.
	 *
	 * Null rather than a refusal when nothing can be worked out: the field then opens
	 * empty, which is the honest state, and the rule decides at placement as it always
	 * did.
	 */
	public async plannedFolderFor(itemId: string, libraryId: string | null): Promise<string | null> {
		const item = await this._require(itemId);

		return this.plannedDirectory(item, await this._settings.get(), libraryId, null);
	}

	/**
	 * Where a download is expected to land, worked out before it has landed.
	 *
	 * The same chain that will place it, run against the same libraries — a prediction and
	 * never a decision, because it is run again with the bytes in hand and the disk it
	 * answered against may have filled since. Nothing reads the answer to place anything.
	 *
	 * It exists because the queue had nothing to say for the whole length of a download:
	 * `targetPath` is written at the end and `targetFolder` only when somebody chose one,
	 * so a torrent running for six hours showed a library name at best — and "where is
	 * this going to end up" is the question somebody asks while it is still running.
	 *
	 * Null on any failure at all, and the caller draws nothing. A prediction that refused
	 * a download would be a prediction nobody asked for turning into a fault.
	 */
	public async plannedDirectory(
		item: MediaItemEntity,
		settings: Settings,
		libraryId: string | null,
		folder: string | null,
	): Promise<string | null> {
		try {
			const libraries = await this._libraries.placementLibraries();
			const categoryKeys = await this._libraries.categoryKeysByLibrary();
			const show = await this._showFacts(item);
			// The row's own season, which is the only one a prediction has: the file that
			// will carry the real one does not exist yet. See `_pinnedFolder`.
			const pinned = folder ?? await this._pinnedFolder(item, item.seasonNumber ?? null);
			/*
			 * The copy we already hold, asked for here too.
			 *
			 * This is what made three repairs of the placement look like no repair at all.
			 * The rule that keeps a show together lives in the chain, and this prediction
			 * called the chain without the one input that rule reads — so it answered the
			 * category's folder while the placement itself answered the show's. Somebody
			 * watching a download reads this, not the log: the gateway was promising the
			 * wrong destination for hours and then quietly doing the right thing, which is
			 * indistinguishable from doing the wrong thing.
			 *
			 * The comment above this method has claimed "the same chain that will place it"
			 * all along. It is now true.
			 */
			const siblingPath = await this._existingCopy(item);
			const target = await this._placement.resolve({
				kind: item.kind as MediaKind,
				categoryKey: categoryKeys.get(item.libraryId) ?? null,
				settings: pinned
					? { ...settings, placement: PlacementStrategy.FIXED_PATH, fixedPath: pinned }
					: settings,
				existingPath: siblingPath,
				libraries,
				preferredLibraryId: libraryId,
				relativeName: (root: string) =>
					this._naming.render(
						settings.namingOrder,
						{
							kind: item.kind as MediaKind,
							title: item.title,
							year: item.year,
							seasonNumber: item.seasonNumber,
							episodeNumber: item.episodeNumber,
							// The show and not the episode, or the folder is named after one
							// episode — the same trap `_showFacts` exists for.
							seriesTitle: show?.title ?? null,
							seriesYear: show?.year ?? null,
							// No file yet, which costs nothing here: the directory comes from
							// the hierarchy above the file rather than from its name.
							sourcePath: null,
						},
						// The folders that library really uses, imitated rather than invented
						// — `Saison 1` where that is what it says. The placement has done this
						// since it existed and the prediction never did.
						//
						// The pin too, or the prediction promises a path the placement will
						// not use: it is the same chain, and this is the line somebody reads
						// for hours while a download runs.
						{ libraryRoot: root, siblingPath, pinnedFolder: pinned },
					),
				requiredBytes: 0,
			});

			return target.directory;
		} catch (error: unknown) {
			this._logger.debug?.(`Could not work out where ${item.title} would go: ${reasonOf(error)}`);

			return null;
		}
	}

	/**
	 * The folder pinned in the correction dialog for the show this file belongs to.
	 *
	 * Asked of the top of the tree, because that is where somebody pins it: the dialog
	 * offers the field on a series or a film, and every episode of that series is filed
	 * inside the one folder. Reading it off the episode would find nothing and place the
	 * file by the rule, which is the bug this exists to prevent.
	 */
	/** The nearest pin above this row, carrying the season being filed. See `pinnedFolderOf`. */
	private async _pinnedFolder(
		item: MediaItemEntity,
		seasonNumber: number | null,
	): Promise<string | null> {
		return pinnedFolderOf(await this._items.ancestry(item), seasonNumber);
	}

	private async _showFacts(
		item: MediaItemEntity,
	): Promise<{ title: string; year: number | null } | null> {
		if (item.kind !== MediaKind.EPISODE || item.parentId === null) {
			return null;
		}

		const season = await this._items.findOne({ where: { id: item.parentId } });
		const show = season?.parentId === null || season?.parentId === undefined
			? null
			: await this._items.findOne({ where: { id: season.parentId } });
		const title = show?.title ?? season?.title ?? null;

		return title === null ? null : { title, year: show?.year ?? null };
	}

	/**
	 * Where one of the client's file names actually is on our disk.
	 *
	 * The client spells a file relative to the directory everything lands in, so a
	 * multi-file torrent says `Torrent.Name/episode.mkv` — but a single-file torrent says
	 * just `episode.mkv` while its content path is the file itself, and some clients
	 * answer the second spelling for a folder too. Both are tried rather than guessed at
	 * from the shape of the torrent, because getting it wrong here files nothing and
	 * reports a file that is missing when it is not.
	 *
	 * Every candidate is checked to be inside the download directory first: the name is
	 * the client's string, and a `..` in it would file into a directory nothing here
	 * chose.
	 */
	private async _fileNamed(
		fileName: string,
		contentPath: string,
		root: string,
	): Promise<string | null> {
		for (const candidate of [resolve(root, fileName), resolve(contentPath, fileName)]) {
			if (!isInside(candidate, root)) {
				continue;
			}

			if ((await this._filesystem.rights(candidate)).readable) {
				return candidate;
			}
		}

		return null;
	}

	/**
	 * One placement per episode a pack really holds, when nobody named them.
	 *
	 * The owner's report: a twelve-gigabyte pack of ten episodes, pressed download on as
	 * a whole release, and one episode filed — *il a déplacé qu'un fichier alors que j'ai
	 * toute une saison*. A partial grab has its files named by `_choose` before it is
	 * started; a whole-release grab names nothing, so the largest file was taken to be
	 * the answer. For one episode it is. For a season it files one tenth of it and says
	 * `placed`.
	 *
	 * Read off the names on the disk, and only a **coordinate** is believed. That is the
	 * one rule narrow enough to be safe here: a sample is `sample.mkv`, a screenshot is
	 * `proof.jpg`, an `.nfo` is an `.nfo`, and none of them says `S04E05`. An extension
	 * list would be wrong on somebody's library — the reason `largestFileUnder` refuses
	 * to keep one — and a size threshold would drop a twenty-minute episode.
	 *
	 * The largest file wins a coordinate claimed twice, which is how a `sample` that does
	 * carry the episode tag loses to the episode.
	 *
	 * Empty for one file, and empty for a pack whose names say nothing: the caller then
	 * falls back to the largest file, which is the behaviour this had and the right answer
	 * for "this release for this episode".
	 *
	 * The episode's own row when the catalogue has one, so the landing is announced
	 * against the media it fills and the gap closes. The grabbed row otherwise — a season
	 * nothing reports the episodes of yet — because filing the bytes and naming them from
	 * their own name is still right, and losing them is not.
	 */
	private async _spreadOf(
		grab: GrabEntity,
		item: MediaItemEntity,
	): Promise<GrabPlacement[]> {
		if (grab.sourcePath === null) {
			return [];
		}

		const files = await this._filesystem.filesUnder(grab.sourcePath);

		if (files.length < 2) {
			return [];
		}

		const episodes = await this._episodesUnder(item);
		const best = new Map<
			string,
			{ file: { path: string; size: number }; ref: { seasonNumber: number; episodeNumber: number } }
		>();

		for (const file of files) {
			const parsed = parseReleaseName(basename(file.path), true);
			const seasonNumber = parsed.coverage.seasonNumber;
			const episodeNumber = parsed.coverage.episodeNumbers[0] ?? null;

			if (seasonNumber === null || episodeNumber === null) {
				continue;
			}

			const ref = { seasonNumber, episodeNumber };
			const key = keyOf(ref);
			const held = best.get(key);

			if (held === undefined || file.size > held.file.size) {
				best.set(key, { file, ref });
			}
		}

		/*
		 * An episode takes its own file out of a pack, and refuses the pack when it has
		 * none rather than letting the caller fall back to the largest file — which in a
		 * season pack is some other episode, filed under this one's name.
		 */
		if (item.kind === MediaKind.EPISODE && best.size > 0) {
			const own = best.get(keyOf(item));

			if (own === undefined) {
				throw new Error(
					`${grab.title} holds no file for S${item.seasonNumber ?? '?'}E${item.episodeNumber ?? '?'}`,
				);
			}

			best.clear();
			best.set(keyOf(item), own);
		}

		return [...best].map(([key, found]) => {
			const row = episodes.get(key) ?? null;

			return {
				itemId: row?.id ?? item.id,
				seasonNumber: found.ref.seasonNumber,
				episodeNumber: found.ref.episodeNumber,
				title: row?.title ?? basename(found.file.path),
				// Absolute, which `_fileNamed` resolves unchanged: it is already inside the
				// download directory, which is the one thing that method checks.
				fileName: found.file.path,
				// Already read by the walk that found the file, and what the pack's total
				// is summed from. See `GrabPlacement.bytes`.
				bytes: found.file.size,
				targetPath: null,
			};
		});
	}

	/**
	 * The episode rows beneath a grabbed media, by coordinate.
	 *
	 * Two levels at most, which is the whole tree: a series holds seasons and a season
	 * holds episodes. An episode grabbed directly is its own answer.
	 */
	private async _episodesUnder(item: MediaItemEntity): Promise<Map<string, MediaItemEntity>> {
		if (item.kind === MediaKind.EPISODE) {
			return new Map([[keyOf(item), item]]);
		}

		const found = new Map<string, MediaItemEntity>();

		for (const child of await this._items.findChildren(item.id)) {
			const rows = child.kind === MediaKind.EPISODE
				? [child]
				: await this._items.findChildren(child.id);

			for (const row of rows) {
				const key = keyOf(row);

				if (row.kind === MediaKind.EPISODE && !found.has(key)) {
					found.set(key, row);
				}
			}
		}

		return found;
	}

	/**
	 * The download, wherever this gateway can actually reach it.
	 *
	 * A client says where *it* wrote; this gateway reaches the same disk under another
	 * prefix, and the download client's root mappings are the bridge. When that bridge is
	 * stale — a folder moved, a volume renamed, a mapping never written — the gateway
	 * stared at a path that does not exist and failed a download whose bytes were sitting
	 * complete and safe a directory away. Reported exactly so: three gigabytes fetched,
	 * `Échec`, and `nothing playable under /share/Spider.Man…mkv`.
	 *
	 * So the declared roots are tried before giving up. **By exact name, under a root the
	 * settings already name, and nothing else**: the torrent's own basename joined to each
	 * `localRoot`. No search of the disk, no pattern, no recursion — one `rights` call per
	 * mapping. A guess here would file the wrong film under the right name, which is worse
	 * than the failure it replaces, so the only thing accepted is the same name in a place
	 * somebody has already declared holds this client's downloads.
	 *
	 * Said out loud when it works, and that is deliberate rather than quiet success: the
	 * mapping is still wrong, every download will go on needing this, and a recovery
	 * nobody is told about is a misconfiguration that never gets fixed.
	 *
	 * Null when nothing is reachable, which leaves the failure to `_unreadable` — and it
	 * then says which setting to change, having now also proved the bytes are not under any
	 * root the settings know.
	 */
	private async _reachable(grab: GrabEntity, settings: Settings): Promise<string | null> {
		const reported = grab.sourcePath as string;

		if ((await this._filesystem.rights(reported)).readable) {
			return reported;
		}

		const name = basename(reported);
		const roots = [
			...new Set(
				(settings.downloadClient?.rootMappings ?? [])
					.map((mapping) => mapping.localRoot.trim())
					.filter((root) => root.startsWith('/')),
			),
		];

		for (const root of roots) {
			const candidate = join(root, name);

			// `isInside` because the name came from a client's string: a `..` in it would
			// reach outside the root somebody declared, which is the one thing a recovery
			// must not do.
			if (
				candidate !== reported
				&& isInside(candidate, root)
				&& (await this._filesystem.rights(candidate)).readable
			) {
				return candidate;
			}
		}

		return null;
	}

	/**
	 * Why nothing could be filed, in words that name what to go and change.
	 *
	 * `nothing playable under <path>` was the whole of it, and it is true but it is not
	 * usable: it names the path, which is right — somebody has to be able to go and look
	 * — and says nothing about which of two very different things happened. The owner hit
	 * the second one, asked what it meant, and the answer was a setting on another screen.
	 *
	 * - **The path is not reachable at all.** The client is reporting where *it* wrote,
	 *   and this gateway reaches the same disk under another prefix: that translation is
	 *   the download client's root mappings. A mapping that is missing or stale — a folder
	 *   moved since, which is exactly what happened — leaves the gateway staring at a path
	 *   that does not exist, with the bytes sitting safely somewhere else.
	 * - **The path is there and holds nothing playable.** A different fault entirely: a
	 *   torrent of archives, or one whose video the client has not finished moving.
	 *
	 * The bytes are never lost either way, and the message says so, because the thing
	 * somebody reaches for first is the download button they do not need: the client still
	 * holds the torrent, so correcting the mapping and pressing retry files it without
	 * fetching a byte. See `retry`, which keeps the client's own identifier.
	 */
	private async _unreadable(path: string): Promise<string> {
		const rights = await this._filesystem.rights(path);

		if (rights.readable) {
			return `nothing playable under ${path}, which this gateway can read but found no file in`;
		}

		return `the download client reports this download at ${path}, and this gateway cannot read `
			+ 'that path. That string is the client\'s own spelling of it, translated by this '
			+ 'client\'s root mappings — so if the client runs on another machine, an identical '
			+ 'path can name two different directories, and the files are on the other one. Check '
			+ 'that the gateway and the client really see the same files there, then the mappings, '
			+ 'then whether the folder was moved. The bytes are still with the client: correct it '
			+ 'and retry, nothing is re-fetched';
	}

	/**
	 * The file worth filing out of what a torrent produced.
	 *
	 * A torrent is a folder as often as it is a file, and that folder holds the video
	 * beside a sample, a screenshot, an `.nfo` and sometimes the whole thing again in
	 * another container. The largest file is the one people mean, every time, and any
	 * rule cleverer than that — extensions, names — is a rule that is wrong on somebody's
	 * library.
	 */
	private async _largestFile(path: string): Promise<string | null> {
		const rights = await this._filesystem.rights(path);

		if (!rights.readable) {
			return null;
		}

		const found = await this._filesystem.largestFileUnder(path);

		return found;
	}

	/** Writes a final state once, with its reason, and says so on the stream. */
	private async _settle(
		grab: GrabEntity,
		state: GrabState,
		error: string | null,
	): Promise<void> {
		grab.state = state;
		grab.error = error;
		await this._grabs.save(grab);

		if (error !== null) {
			this._logger.warn(`${grab.title}: ${error}`);
		}

		this._events.emit(EventName.RELEASE_GRAB, toGrabView(grab));
	}

	/**
	 * Where the client wrote it, as this gateway reaches it.
	 *
	 * `contentPath` rather than `savePath`, because the first names the folder or file
	 * the torrent produced and the second names the directory everything lands in —
	 * filing from the second would copy the largest file of the whole download folder,
	 * which is somebody else's torrent as often as it is ours.
	 */
	private _localise(
		status: { savePath: string | null; contentPath: string | null; name: string },
		client: DownloadClientSettings,
	): string {
		const reported =
			status.contentPath ?? join(status.savePath ?? savePathOf(client), status.name);
		// The same translation a media service's paths go through, because it is the
		// same statement: one row per disk, the client's prefix and ours.
		const mapped = mappedLocalPath(reported, client.rootMappings ?? []);

		// A client that reports a path outside the root it was told to write into is
		// answering about somebody else's torrent, or has been reconfigured since. Its
		// own spelling is kept so the failure names a path somebody can go and look at.
		return mapped ?? reported;
	}

	/**
	 * The terms an indexer is asked for, built from the media.
	 *
	 * An episode is searched for by its series' title, because that is what release
	 * names carry — its own title appears in none of them. A season is searched for by
	 * the series' title too, with the coordinate and no episode, which is what makes a
	 * pack come back rather than one file.
	 *
	 * **The kind is asked for and only guessed as a last resort.** It picks the Newznab
	 * categories, so getting it wrong is a search that succeeds and finds nothing: a film
	 * asked for under television answers an empty list and reports no fault, which reads
	 * exactly like a film no tracker carries. A media says which it is; a free-text search
	 * has nothing to read it off, which is why the caller may say — and why the interface
	 * always does. What is left when nobody said anything is television, because a query
	 * with a season in it is the only one that can arrive here unlabelled from an older
	 * client.
	 */
	private async _terms(
		item: MediaItemEntity | null,
		query: ReleaseSearchQuery,
	): Promise<{
		term: string;
		seasonNumber?: number | null;
		episodeNumber?: number | null;
		seasonPack?: boolean;
		kind: ReleaseSearchKind;
		externalIds?: ExternalIds;
	}> {
		if (item === null) {
			// Words somebody typed, about nothing in the catalogue: there is no media to
			// read an identifier off, and inventing one would be worse than not having it.
			return {
				term: query.term ?? '',
				seasonNumber: query.seasonNumber ?? null,
				episodeNumber: query.episodeNumber ?? null,
				seasonPack: query.seasonPack,
				kind: query.kind ?? ReleaseSearchKind.SHOW,
			};
		}

		const show = await this._showTitleOf(item);
		const isShow = item.kind !== MediaKind.MOVIE && item.kind !== MediaKind.COLLECTION;

		return {
			term: query.term?.trim() || show,
			seasonNumber: query.seasonNumber ?? item.seasonNumber,
			episodeNumber: query.seasonPack === true ? null : (query.episodeNumber ?? item.episodeNumber),
			seasonPack: query.seasonPack,
			// Said beats derived, for the same reason a typed term beats the media's title:
			// a media the servers have filed as the wrong kind is an ordinary thing to have
			// to search around, and the whole point of the field is to be able to.
			kind: query.kind ?? (isShow ? ReleaseSearchKind.SHOW : ReleaseSearchKind.MOVIE),
			// The show's, never the episode's — see `_showIdsOf`. The indexer decides which
			// of them any given tracker can actually be asked by.
			externalIds: await this._showIdsOf(item),
		};
	}

	/**
	 * The title release names carry: the show's for anything under one, its own otherwise.
	 *
	 * Stripped of the bracket a media server files it under — see `releaseTitle`. What is
	 * on the shelf is `Scrubs (2026)`; what is on the trackers is `Scrubs`.
	 */
	private async _showTitleOf(item: MediaItemEntity): Promise<string> {
		return releaseTitle((await this._showOf(item)).title);
	}

	/**
	 * The identifiers a tracker can be asked by: the *show's*, for anything under one.
	 *
	 * An episode has no identifier of its own that any tracker has heard of — releases are
	 * indexed against the series, with the season and the episode as separate numbers. So
	 * this climbs for the same reason the title does, and the two climb together.
	 */
	private async _showIdsOf(item: MediaItemEntity): Promise<ExternalIds> {
		return (await this._showOf(item)).externalIds ?? {};
	}

	/** The media a release name would be about: the show above it, or the media itself. */
	private async _showOf(item: MediaItemEntity): Promise<MediaItemEntity> {
		let current: MediaItemEntity | null = item;

		// Two hops at most, which is the whole shape of a media tree. A walk with no
		// bound would follow a cycle in a corrupt parent chain for as long as the
		// request lasted.
		for (let depth = 0; depth < 2 && current?.parentId; depth += 1) {
			const parent: MediaItemEntity | null = await this._items.findOne({
				where: { id: current.parentId },
			});

			if (parent === null) {
				break;
			}

			current = parent;
		}

		return current ?? item;
	}

	/**
	 * The exact byte counts of every copy we hold of this media.
	 *
	 * Size and nothing else, because it is the only thing a tracker and a filesystem
	 * both report about a file without either having been asked to agree on anything. A
	 * fingerprint would be better and is not available: the file is on somebody else's
	 * machine and has not been downloaded yet.
	 */
	private async _sizesHeld(item: MediaItemEntity | null): Promise<Set<number>> {
		if (item === null) {
			return new Set();
		}

		const sizes = new Set<number>();

		if (item.file?.size) {
			sizes.add(item.file.size);
		}

		for (const child of await this._items.find({ where: { parentId: item.id } })) {
			if (child.file?.size) {
				sizes.add(child.file.size);
			}
		}

		return sizes;
	}

	/** Keeps the last search grabbable, one entry per release. */
	private async _remember(releases: Release[]): Promise<void> {
		await Promise.all(
			releases.map((release) =>
				this._cache.set(`release:${release.id}`, release, SEARCH_TTL_SECONDS),
			),
		);
	}

	private _recall(id: string): Promise<Release | null> {
		return this._cache.get<Release>(`release:${id}`);
	}

	private async _require(itemId: string): Promise<MediaItemEntity> {
		const item = await this._items.findOne({ where: { id: itemId } });

		if (item === null) {
			throw new NotFoundException(ErrorKey.MEDIA_NOT_FOUND);
		}

		return item;
	}
}

/**
 * What a release group would fill, out of what is missing.
 *
 * A pack claims its whole season and a name that spells its episodes claims exactly
 * those — and the difference decides whether a line is worth anything at all. A release
 * that fills nothing is still shown: "you already have this one" is an answer, and a
 * list that hid it would look like a search that found less than it did.
 */
const fillsOf = (group: ReleaseGroup, missing: EpisodeRef[]): EpisodeRef[] => {
	const { coverage } = group;

	/*
	 * A row that names something other than what was asked for fills nothing.
	 *
	 * This is the line that kept a fifteen-gigabyte pack of Bridgerton out of the list
	 * headed "what fills the gaps you have". The coverage agreed — it really is a
	 * season-four pack — and agreeing with the coordinate was all anything checked. See
	 * `offTarget`, which now reads the title too.
	 */
	if (group.offTarget) {
		return [];
	}

	if (coverage.wholeSeries) {
		return missing;
	}

	if (coverage.wholeSeason) {
		return missing.filter((one) => one.seasonNumber === coverage.seasonNumber);
	}

	if (coverage.episodeNumbers.length > 0) {
		return missing.filter(
			(one) =>
				one.seasonNumber === coverage.seasonNumber &&
				one.episodeNumber !== null &&
				coverage.episodeNumbers.includes(one.episodeNumber),
		);
	}

	// A film, or a name nothing could be read off. The first fills the one thing there
	// is to fill; the second claims nothing, because a guess here grabs the wrong file.
	return group.kind === ReleaseKind.MOVIE ? missing : [];
};

/**
 * Where the client is told to write.
 *
 * The first mapping's remote root unless somebody named something else: a client
 * already configured to put everything in one folder needs no second opinion from us,
 * and a path we invent is a path nothing maps back.
 */
/**
 * Whether a placed copy leaves a symlink behind it.
 *
 * On the client rather than on the settings root, because it is a statement about one
 * client's folders: it is only sound where that client can see the library, and a
 * household with its torrents on a share this gateway reaches and its downloads
 * elsewhere would have to answer it twice.
 */
const linksAfterCopy = (settings: Settings): boolean =>
	settings.downloadClient?.linkSourceAfterCopy === true;

/**
 * Whether that link is written as an absolute path. True unless somebody said otherwise.
 *
 * Defaulting to absolute rather than to the stored value's falsiness: an absent setting
 * is a household that has never been asked, and the answer it should get is the one that
 * reads correctly to a person, an `ls -l` and an rsync. See `FileMoveRequest.absoluteLink`.
 */
const absoluteLinks = (settings: Settings): boolean =>
	settings.downloadClient?.absoluteSymlinks !== false;

const savePathOf = (client: DownloadClientSettings): string =>
	client.savePath?.trim() || client.rootMappings?.[0]?.remoteRoot || '';

/**
 * The episodes a release names that nobody here has ever reported.
 *
 * Not a gap and not a mistake: a show that is still running puts out an episode and no
 * server in the household knows it exists until one of them indexes it. Against the
 * missing list alone those rows look like releases of nothing, which is exactly
 * backwards — they are the only rows carrying news.
 *
 * A pack claims a season rather than an enumeration, so it can only be said to bring
 * something new when the season itself is unknown here. Claiming more would put a
 * number on screen that nothing supports.
 */
const newIn = (group: ReleaseGroup, known: Set<string>): { seasonNumber: number | null; episodeNumber: number | null }[] => {
	const { coverage } = group;

	// Same rule as `fillsOf`: a row that is not about this media brings nothing to it,
	// whatever its own name says it holds.
	if (group.offTarget) {
		return [];
	}

	if (coverage.episodeNumbers.length > 0) {
		return coverage.episodeNumbers
			.map((episodeNumber) => ({ seasonNumber: coverage.seasonNumber, episodeNumber }))
			.filter((one) => !known.has(`${one.seasonNumber ?? ''}:${one.episodeNumber ?? ''}`));
	}

	if (coverage.wholeSeason && coverage.seasonNumber !== null) {
		const seen = [...known].some((key) => key.startsWith(`${coverage.seasonNumber}:`));

		return seen ? [] : [{ seasonNumber: coverage.seasonNumber, episodeNumber: null }];
	}

	return [];
};

/**
 * A media's coordinate, which is what a plan and a partial grab are keyed on.
 *
 * Typed by the two fields it reads rather than by `EpisodeRef`, so the rows and the file
 * names that carry nothing else can be keyed the same way. One spelling of a coordinate
 * is the point: two would be two maps that look alike and never match.
 */
const keyOf = (one: { seasonNumber: number | null; episodeNumber: number | null }): string =>
	`${one.seasonNumber ?? ''}:${one.episodeNumber ?? ''}`;

/**
 * Write down every coordinate one row accounts for, range and all.
 *
 * One file is usually one episode. It exists for the case where it is not: `S01E01-E02`
 * is one row carrying two, and there is no row at all for the second — so without the
 * expansion the search reports it as an episode no server here has ever heard of, and
 * the household is invited to download an episode playing off its own disk. The owner's
 * Monk, Beetlejuice and Eureka are all this shape.
 *
 * The same `spanOf` the gap detection and the season's missing count read, which is the
 * point of its existing at all: three readers of one range that must not disagree about
 * what is held.
 *
 * It widens `known` and never `missing`, and that is safe only because the group answers
 * its range off a copy *we hold* — see where `episodeNumberEnd` is assembled. A remote
 * server's two-part file therefore still announces its second half as news, which is
 * correct: nobody here has it.
 */
const remember = (known: Set<string>, group: MediaGroup): void => {
	for (const episodeNumber of spanOf(group)) {
		// The coordinate and nothing else, which is all `keyOf` ever read.
		known.add(keyOf({ seasonNumber: group.seasonNumber, episodeNumber }));
	}

	// A film and a season carry no episode number, so the span is empty and the
	// coordinate is still theirs to claim.
	if (group.episodeNumber === null) {
		known.add(keyOf(refOf(group)));
	}
};

const refOf = (group: { id: string; seasonNumber: number | null; episodeNumber: number | null; title: string }): EpisodeRef => ({
	itemId: group.id,
	seasonNumber: group.seasonNumber,
	episodeNumber: group.episodeNumber,
	title: group.title,
});

/**
 * The wire shape.
 *
 * The rate is the client's and is not stored: it is true for one second and a column
 * holding it would be a number that is wrong whenever nothing is polling.
 */
const toGrabView = (grab: GrabEntity, rate = 0): ReleaseGrabView => ({
	id: grab.id,
	itemId: grab.itemId,
	title: grab.title,
	indexer: grab.indexer,
	// What the name claimed, never what anything measured. See `ReleaseGrab.quality`.
	quality: grab.quality ?? null,
	state: grab.state,
	clientId: grab.clientId,
	bytesDone: Number(grab.bytesDone ?? 0),
	bytesTotal: Number(grab.bytesTotal ?? 0),
	rate,
	savePath: grab.sourcePath,
	targetPath: grab.targetPath,
	targetLibraryId: grab.targetLibraryId,
	targetFolder: grab.targetFolder,
	plannedPath: grab.plannedPath ?? null,
	lot: grab.lot ?? null,
	placements: grab.placements ?? [],
	error: grab.error,
	createdAt: grab.createdAt.toISOString(),
	updatedAt: grab.updatedAt.toISOString(),
});
