import { BulkSettings, ErrorOutcomeType, StatSweepRequest } from '@generated/proto/api';
import { ItemSlot, Profession } from '@generated/proto/common';
import type { UIItem as Item } from '@generated/proto/ui';
import type { BulkSimOverrides } from '@sim/bulk/types';
import { dropsCacheKey } from '@sim/cache/drops_cache';
import type { Player } from '@sim/player/player';
import { Database } from '@sim/proto/database';
import { EquippedItem } from '@sim/proto/equipped_item';
import type { Gear } from '@sim/proto/gear';
import { gearIdentityKey, getGearIdentityKey } from '@sim/proto/items';
import { Stats } from '@sim/proto/stats';
import { encounterAreaTypes, encounterMobTypes } from '@sim/raid/encounter';
import { type Sim, SimError } from '@sim/sim';
import { RequestTypes } from '@sim/sim_signal_manager';
import { SimRunKind } from '@sim/state/sim_store';
import type { StoreSubscribe } from '@sim/state/subscriptions';
import { estimateRankToBaselineIterations } from '@sim/wasm/bulk_sim/estimate';
import { ROUND_DEFAULT_TARGET_ERROR_PCT } from '@sim/wasm/rounds_constants_auto_gen';

import {
	formulaGain,
	formulaStats,
	gearStatChange,
	hasSpecialEffect,
	itemKind,
	missingPoints,
	type StatFormula,
	type StatPoint,
	type StatThreshold,
	withPoints,
} from './stat_formula';

/** The candidates one request sims. Stopping a run keeps the finished requests' rows. */
const REQUEST_CANDIDATES = 100;

/** A list with no more items than this left is simmed whole: the formula would cost about as much. */
export const SIM_ALL_ITEMS = 30;

/** The best items of a run, all of them simmed. */
export const TOP_ITEMS = 20;

/** The best items of each kind simmed whatever their rank, which place the kind's other items. */
const KIND_SAMPLES = 3;

/** The iterations of each point of the formula. The points share the baseline's seed. */
const POINT_ITERATIONS = 2000;

const Z_95 = 1.96;

interface ItemDpsRow {
	/** The paired DPS difference to the table's baseline gear. */
	gain: number;
	/** The standard error of `gain`. */
	error: number;
}

/** The simmed DPS of whole gear sets, all under one setup and against one baseline, so any two rows compare. */
export interface ItemDpsTable {
	setupKey: string;
	baselineGear: Gear;
	baselineDps: number;
	/** The iterations `baselineDps` averages. */
	baselineIterations: number;
	/** By the gear set's identity key, the baseline's own row included. */
	rows: ReadonlyMap<string, ItemDpsRow>;
	/** What the formula has measured on the baseline gear so far. */
	formula: StatFormula;
	/** By item kind, how far the sims of the kind's items land from the formula. A kind with none has no estimates. */
	offsets: ReadonlyMap<string, KindOffset>;
}

interface KindOffset {
	/** The median difference. */
	offset: number;
	/** The root mean square of what the offset leaves. */
	spread: number;
}

/** What one item is worth beside the worn gear. */
export interface ItemDps {
	dps: number;
	/** The difference to the worn gear. */
	delta: number;
	/** Whether the difference clears its 95% margin. */
	clear: boolean;
	/** Whether the formula gives it and no sim. */
	estimated: boolean;
}

export interface ItemDpsProgress {
	/** 0 to 1. */
	fraction: number;
	/** Undefined until the run has moved. */
	secondsLeft?: number;
}

/** A value with its own subscribers, so a progress tick does not re-read the table. */
interface Emitted<T> {
	value: T | null;
	set: (value: T | null) => void;
	subscribe: StoreSubscribe;
}

interface ItemDpsState {
	table: Emitted<ItemDpsTable>;
	progress: Emitted<ItemDpsProgress>;
	/** The speed of the last finished run. */
	iterationsPerSecond: number;
}

const states = new WeakMap<Player<any>, ItemDpsState>();

const emitted = <T>(): Emitted<T> => {
	const listeners = new Set<() => void>();
	const self: Emitted<T> = {
		value: null,
		set: value => {
			self.value = value;
			listeners.forEach(listener => listener());
		},
		subscribe: onChange => {
			listeners.add(onChange);
			return () => listeners.delete(onChange);
		},
	};
	return self;
};

const stateOf = (player: Player<any>): ItemDpsState => {
	let state = states.get(player);
	if (!state) {
		state = { table: emitted(), progress: emitted(), iterationsPerSecond: 0 };
		states.set(player, state);
	}
	return state;
};

export const subscribeItemDpsTable = (player: Player<any>): StoreSubscribe => stateOf(player).table.subscribe;

export const subscribeItemDpsProgress = (player: Player<any>): StoreSubscribe => stateOf(player).progress.subscribe;

export const itemDpsProgress = (player: Player<any>): ItemDpsProgress | null => stateOf(player).progress.value;

/** What picking `item` in a list equips: the worn item's enchant kept where it fits, and the item's highest EP random suffix. */
export const equippedWith = (player: Player<any>, current: EquippedItem | null, item: Item): EquippedItem =>
	(current ? current.withItem(item) : new EquippedItem({ item })).withRandomSuffix(player.getBestRandomSuffix(item));

// As the sim sends it, so its key is the one its result carries.
const asSent = (player: Player<any>, gear: Gear): Gear => (player.hasProfession(Profession.Enchanting) ? gear : gear.withoutEnchanting());

/** The worn gear with `item` picked in `slot`. */
export const gearWithItem = (player: Player<any>, slot: ItemSlot, item: Item): Gear =>
	asSent(player, player.getGear().withEquippedItem(slot, equippedWith(player, player.getEquippedItem(slot)?.withDynamicStats() ?? null, item)));

// `singleChange` keeps the candidates out of the seed, so every request on one baseline runs on one seed.
const bulkSettings = () => BulkSettings.create({ singleChange: true });

const overridesFor = (sim: Sim, baselineGear: Gear, candidates: readonly Gear[]): BulkSimOverrides => ({
	encounter: sim.encounter.toProto(),
	baselineGear,
	candidates,
	rankToBaseline: true,
	targetErrorPct: ROUND_DEFAULT_TARGET_ERROR_PCT,
});

const setupKeyOf = (sim: Sim, baselineGear: Gear): string | null => {
	try {
		return dropsCacheKey(sim.makeBulkSimRequest(bulkSettings(), overridesFor(sim, baselineGear, [])));
	} catch {
		return null;
	}
};

/** The player's table while it holds the worn gear and the setup it was simmed under, else null. */
export const currentItemDpsTable = (player: Player<any>): ItemDpsTable | null => {
	const table = stateOf(player).table.value;
	if (!table?.rows.has(gearIdentityKey(asSent(player, player.getGear())))) return null;
	return setupKeyOf(player.sim, table.baselineGear) === table.setupKey ? table : null;
};

const medianOf = (values: readonly number[]): number => {
	const sorted = [...values].sort((a, b) => a - b);
	const middle = sorted.length >> 1;
	return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};

/** An item of a list with the gear it is worn in. */
interface Candidate {
	item: Item;
	key: string;
	gear: Gear;
	kind: string;
	special: boolean;
}

const candidatesOf = (player: Player<any>, slot: ItemSlot, items: readonly Item[]): Candidate[] => {
	const { encounter } = player.sim.store.getState();
	const areaTypes = encounterAreaTypes(encounter);
	const mobTypes = encounterMobTypes(encounter);
	return items.map(item => {
		const gear = gearWithItem(player, slot, item);
		return { item, key: gearIdentityKey(gear), gear, kind: itemKind(gear, slot), special: hasSpecialEffect(item, gear, areaTypes, mobTypes) };
	});
};

/** The formula's gain over the table's baseline gear, before the kind's offset. */
const rawEstimate = (player: Player<any>, { baselineGear, formula }: ItemDpsTable, { gear }: Candidate): number | undefined =>
	formulaGain(formula, formulaStats(player.getSpecConfig()), gearStatChange(baselineGear, gear));

const estimateOf = (player: Player<any>, table: ItemDpsTable, candidate: Candidate): ItemDpsRow | undefined => {
	const kind = candidate.special ? undefined : table.offsets.get(candidate.kind);
	const raw = kind && rawEstimate(player, table, candidate);
	return kind && raw !== undefined ? { gain: raw + kind.offset, error: kind.spread } : undefined;
};

/** Each kind's offset, from its simmed items without a special effect. A kind with none keeps the one it had. */
const offsetsFrom = (player: Player<any>, table: ItemDpsTable, candidates: readonly Candidate[]): ReadonlyMap<string, KindOffset> => {
	const misses = new Map<string, number[]>();
	for (const candidate of candidates) {
		const row = table.rows.get(candidate.key);
		const raw = row && !candidate.special ? rawEstimate(player, table, candidate) : undefined;
		if (raw !== undefined) misses.set(candidate.kind, [...(misses.get(candidate.kind) ?? []), row!.gain - raw]);
	}
	const offsets = new Map(table.offsets);
	misses.forEach((values, kind) => {
		const offset = medianOf(values);
		offsets.set(kind, { offset, spread: Math.sqrt(values.reduce((sum, value) => sum + (value - offset) ** 2, 0) / values.length) });
	});
	return offsets;
};

/** Each item's DPS in `slot`, by item id: its sim's, or the formula's estimate. An item with neither is left out. */
export const itemDpsById = (player: Player<any>, slot: ItemSlot, items: readonly Item[], table: ItemDpsTable | null): Map<number, ItemDps> => {
	const found = new Map<number, ItemDps>();
	const worn = table?.rows.get(gearIdentityKey(asSent(player, player.getGear())));
	if (!table || !worn) return found;
	for (const candidate of candidatesOf(player, slot, items)) {
		const simmed = table.rows.get(candidate.key);
		const row = simmed ?? estimateOf(player, table, candidate);
		if (!row) continue;
		const delta = row.gain - worn.gain;
		found.set(candidate.item.id, {
			dps: table.baselineDps + row.gain,
			delta,
			clear: Math.abs(delta) > Z_95 * Math.hypot(row.error, worn.error),
			estimated: !simmed,
		});
	}
	return found;
};

/** What a run over a list does: which items it sims at once, and whether it measures the formula for the others. */
interface ItemDpsPlan {
	first: Candidate[];
	estimates: boolean;
}

/** The best `count` of the candidates by the formula, best first. One it cannot rank goes last. */
const bestOf = (player: Player<any>, table: ItemDpsTable, candidates: readonly Candidate[], count: number): Candidate[] => {
	const gains = new Map(
		candidates.map(candidate => [candidate, estimateOf(player, table, candidate)?.gain ?? rawEstimate(player, table, candidate) ?? -Infinity]),
	);
	return [...candidates].sort((a, b) => gains.get(b)! - gains.get(a)!).slice(0, count);
};

const planOf = (player: Player<any>, table: ItemDpsTable, candidates: readonly Candidate[]): ItemDpsPlan => {
	const unsimmed = candidates.filter(({ key }) => !table.rows.has(key));
	if (unsimmed.length <= SIM_ALL_ITEMS) return { first: unsimmed, estimates: false };
	const unknown = unsimmed.filter(candidate => !estimateOf(player, table, candidate));
	if (!unknown.length) return { first: bestOf(player, table, unsimmed, TOP_ITEMS), estimates: false };
	const plain = unsimmed.filter(({ special }) => !special);
	const kinds = new Set(unknown.filter(({ special }) => !special).map(({ kind }) => kind));
	const samples = [...kinds].flatMap(kind =>
		bestOf(
			player,
			table,
			plain.filter(candidate => candidate.kind === kind),
			KIND_SAMPLES,
		),
	);
	return { first: [...new Set([...unknown.filter(({ special }) => special), ...bestOf(player, table, plain, TOP_ITEMS), ...samples])], estimates: true };
};

const iterationsOf = (candidates: number): number => {
	let iterations = 0;
	for (let left = candidates; left > 0; left -= REQUEST_CANDIDATES) iterations += estimateRankToBaselineIterations(Math.min(left, REQUEST_CANDIDATES));
	return iterations;
};

/** The points the formula lacks for these candidates. */
const pointsFor = (player: Player<any>, table: ItemDpsTable, candidates: readonly Candidate[], thresholds: readonly StatThreshold[], current: Stats) =>
	missingPoints(
		table.formula,
		formulaStats(player.getSpecConfig()),
		candidates.filter(({ special }) => !special).map(({ gear }) => gearStatChange(table.baselineGear, gear)),
		thresholds,
		current,
	);

const emptyTable = (setupKey: string, baselineGear: Gear): ItemDpsTable => ({
	setupKey,
	baselineGear,
	baselineDps: 0,
	baselineIterations: 0,
	rows: new Map([[gearIdentityKey(baselineGear), { gain: 0, error: 0 }]]),
	formula: new Map(),
	offsets: new Map(),
});

const wornStats = (player: Player<any>): Stats => Stats.fromProto(player.getCurrentStats().finalStats);

/** The seconds a run over this list is expected to take at the last run's speed, or undefined before a first run. */
export const itemDpsSeconds = (player: Player<any>, slot: ItemSlot, items: readonly Item[], thresholds: readonly StatThreshold[]): number | undefined => {
	const { iterationsPerSecond } = stateOf(player);
	if (!(iterationsPerSecond > 0)) return undefined;
	const table = currentItemDpsTable(player) ?? emptyTable('', asSent(player, player.getGear()));
	const candidates = candidatesOf(player, slot, items);
	const { first, estimates } = planOf(player, table, candidates);
	const points = estimates ? pointsFor(player, table, candidates, thresholds, wornStats(player)).length : 0;
	return (iterationsOf(first.length) + (points && points + 1) * POINT_ITERATIONS) / iterationsPerSecond;
};

/** Stops the player's run, whichever of its requests is out. */
export const stopItemDps = async (player: Player<any>): Promise<void> => {
	const { sim } = player;
	if (!stateOf(player).progress.value) return;
	await Promise.all([sim.runs.abort(SimRunKind.BulkSim), sim.signalManager.abortType(RequestTypes.StatSweep)]);
};

/** The run's progress over its requests, each weighted by the iterations it is expected to sim. */
const progressOf = (state: ItemDpsState, planned: number) => {
	const startedAt = Date.now();
	let before = 0;
	let simmed = 0;
	let fraction = 0;
	state.progress.set({ fraction });
	return {
		plan: (iterations: number) => {
			planned += iterations;
		},
		request: (expected: number) => {
			let iterations = 0;
			return {
				report: ({ completedIterations, totalIterations }: { completedIterations: number; totalIterations: number }) => {
					if (totalIterations <= 0) return;
					iterations = Math.max(iterations, completedIterations);
					fraction = Math.max(fraction, Math.min(1, (before + expected * Math.min(1, completedIterations / totalIterations)) / Math.max(1, planned)));
					const seconds = (Date.now() - startedAt) / 1000;
					state.progress.set({ fraction, secondsLeft: fraction > 0 ? (seconds * (1 - fraction)) / fraction : undefined });
				},
				end: () => {
					before += expected;
					simmed += iterations;
					state.iterationsPerSecond = simmed / Math.max(0.001, (Date.now() - startedAt) / 1000);
				},
			};
		},
	};
};

type RunProgress = ReturnType<typeof progressOf>;

/** Sims the points on the table's baseline gear and seed. Null when the run was stopped. */
const measurePoints = async (player: Player<any>, table: ItemDpsTable, points: readonly StatPoint[], progress: RunProgress): Promise<StatFormula | null> => {
	const { sim } = player;
	const base = sim.makeBulkSimRequest(bulkSettings(), overridesFor(sim, table.baselineGear, [])).baseRequest!;
	const basePlayer = base.raid!.parties[0].players[0];
	const gearDatabase = table.baselineGear.toDatabase(sim.db);
	basePlayer.database = basePlayer.database ? Database.mergeSimDatabases(basePlayer.database, gearDatabase) : gearDatabase;
	base.simOptions = { ...base.simOptions!, iterations: POINT_ITERATIONS, precision: undefined, useLabeledRands: true };
	const own = Stats.fromProto(basePlayer.bonusStats);
	const request = progress.request((points.length + 1) * POINT_ITERATIONS);
	const result = await sim.statSweep(
		StatSweepRequest.create({
			baseRequest: base,
			bonusStats: [own, ...points.map(({ unitStat, change }) => own.withUnitStat(unitStat, own.getUnitStat(unitStat) + change))].map(stats =>
				stats.toProto(),
			),
			// Points of several stats are no walk, so none of them stands above another.
			upwardLanes: 1,
		}),
		request.report,
	);
	if (result.error?.type === ErrorOutcomeType.ErrorOutcomeAborted) return null;
	if (result.error) throw new SimError(result.error.message);
	request.end();
	const [baseline, ...lanes] = result.lanes.map(lane => lane.dps?.avg ?? 0);
	return withPoints(
		table.formula,
		points.map((point, index) => ({ ...point, gain: lanes[index] - baseline })),
	);
};

/** Sims the candidates and returns the table with their rows, or null when the run was stopped. The finished requests' rows show either way. */
const simCandidates = async (
	player: Player<any>,
	start: ItemDpsTable,
	candidates: readonly Candidate[],
	progress: RunProgress,
): Promise<ItemDpsTable | null> => {
	const { sim } = player;
	const pending = [...new Map(candidates.filter(({ key }) => !start.rows.has(key)).map(({ key, gear }) => [key, gear])).values()];
	let table = start;
	// The worn item alone is a run with no candidate, which gives the baseline's DPS.
	for (let first = 0; first < pending.length || !table.baselineIterations; first += REQUEST_CANDIDATES) {
		if (sim.runs.isAborting(SimRunKind.BulkSim)) return null;
		const batch = pending.slice(first, first + REQUEST_CANDIDATES);
		const request = progress.request(estimateRankToBaselineIterations(batch.length));
		const result = await sim.runBulkSim(request.report, bulkSettings(), undefined, overridesFor(sim, table.baselineGear, batch));
		if ('type' in result) return null;
		const metrics = result.baseline?.dpsMetrics;
		if (!metrics) return null;
		request.end();
		const rows = new Map(table.rows);
		for (const { gear, pairedDiffToBaseline, pairedErrorToBaseline } of result.topResults) {
			if (gear) rows.set(getGearIdentityKey(gear), { gain: pairedDiffToBaseline, error: pairedErrorToBaseline });
		}
		// Every row's DPS stands on the baseline's, so the longest of its runs gives it.
		const iterations = Math.max(1, metrics.aggregatorData?.n ?? 0);
		const longer = iterations > table.baselineIterations;
		table = {
			...table,
			rows,
			baselineDps: longer ? metrics.avg : table.baselineDps,
			baselineIterations: longer ? iterations : table.baselineIterations,
		};
		stateOf(player).table.set(table);
	}
	return table;
};

/**
 * Gives each listed item in `slot` its DPS, in the player's table. A short list is simmed whole. In a long one a formula
 * over the items' stats ranks them, and the sim runs the best ones and those with a special effect. Where every item has
 * an estimate already, the next best ones are simmed. A table that no longer fits the setup is replaced.
 */
export const runItemDps = (player: Player<any>, slot: ItemSlot, items: readonly Item[], thresholds: readonly StatThreshold[]): Promise<void> => {
	const { sim } = player;
	const state = stateOf(player);
	return sim.runs.start(SimRunKind.BulkSim, async () => {
		try {
			// Shown from the first moment, and what a stop looks for.
			state.progress.set({ fraction: 0 });
			await sim.waitForInit();
			const wornGear = asSent(player, player.getGear());
			let table = currentItemDpsTable(player);
			if (!table) {
				const setupKey = setupKeyOf(sim, wornGear);
				if (setupKey === null) return;
				table = emptyTable(setupKey, wornGear);
			}
			const candidates = candidatesOf(player, slot, items);
			if (!planOf(player, table, candidates).estimates) {
				const { first } = planOf(player, table, candidates);
				await simCandidates(player, table, first, progressOf(state, iterationsOf(first.length)));
				return;
			}

			const current = table.baselineGear.equals(wornGear)
				? wornStats(player)
				: Stats.fromProto((await sim.getCharacterStatsForGear(table.baselineGear)).finalStats);
			const points = pointsFor(player, table, candidates, thresholds, current);
			const progress = progressOf(
				state,
				(points.length && points.length + 1) * POINT_ITERATIONS + iterationsOf(planOf(player, table, candidates).first.length),
			);
			if (points.length) {
				const formula = await measurePoints(player, table, points, progress);
				if (!formula) return;
				table = { ...table, formula };
			}
			const simmed = await simCandidates(player, table, planOf(player, table, candidates).first, progress);
			if (!simmed) return;
			table = { ...simmed, offsets: offsetsFrom(player, simmed, candidates) };
			state.table.set(table);

			// The offsets can lift an estimate among the best, so those are simmed too.
			const ranked = candidates
				.map(candidate => ({ candidate, row: table!.rows.get(candidate.key) ?? estimateOf(player, table!, candidate) }))
				.sort((a, b) => (b.row?.gain ?? -Infinity) - (a.row?.gain ?? -Infinity));
			const risen = ranked.slice(0, TOP_ITEMS).flatMap(({ candidate }) => (table!.rows.has(candidate.key) ? [] : [candidate]));
			if (!risen.length) return;
			progress.plan(iterationsOf(risen.length));
			await simCandidates(player, table, risen, progress);
		} finally {
			state.progress.set(null);
		}
	});
};
