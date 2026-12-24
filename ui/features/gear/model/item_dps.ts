import { BulkSettings } from '@generated/proto/api';
import { ItemSlot, Profession } from '@generated/proto/common';
import type { UIItem as Item } from '@generated/proto/ui';
import type { BulkSimOverrides } from '@sim/bulk/types';
import { dropsCacheKey } from '@sim/cache/drops_cache';
import type { Player } from '@sim/player/player';
import { EquippedItem } from '@sim/proto/equipped_item';
import type { Gear } from '@sim/proto/gear';
import { gearIdentityKey, getGearIdentityKey } from '@sim/proto/items';
import type { Sim } from '@sim/sim';
import { SimRunKind } from '@sim/state/sim_store';
import type { StoreSubscribe } from '@sim/state/subscriptions';
import { estimateRankToBaselineIterations } from '@sim/wasm/bulk_sim/estimate';
import { ROUND_DEFAULT_TARGET_ERROR_PCT } from '@sim/wasm/rounds_constants_auto_gen';

/** The candidates one request sims. Stopping a run keeps the finished requests' rows. */
const REQUEST_CANDIDATES = 50;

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
}

/** What one item is worth beside the worn gear. */
export interface ItemDps {
	dps: number;
	/** The difference to the worn gear. */
	delta: number;
	/** Whether the difference clears its 95% margin. */
	clear: boolean;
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

/** Each item's DPS in `slot`, by item id. An item the table holds no row for is left out. */
export const itemDpsById = (player: Player<any>, slot: ItemSlot, items: readonly Item[], table: ItemDpsTable | null): Map<number, ItemDps> => {
	const found = new Map<number, ItemDps>();
	const worn = table?.rows.get(gearIdentityKey(asSent(player, player.getGear())));
	if (!table || !worn) return found;
	for (const item of items) {
		const row = table.rows.get(gearIdentityKey(gearWithItem(player, slot, item)));
		if (!row) continue;
		const delta = row.gain - worn.gain;
		found.set(item.id, { dps: table.baselineDps + row.gain, delta, clear: Math.abs(delta) > Z_95 * Math.hypot(row.error, worn.error) });
	}
	return found;
};

const iterationsOf = (candidates: number): number => {
	let iterations = 0;
	for (let left = candidates; left > 0; left -= REQUEST_CANDIDATES) iterations += estimateRankToBaselineIterations(Math.min(left, REQUEST_CANDIDATES));
	return iterations;
};

/** The seconds a run over this many items is expected to take at the last run's speed, or undefined before a first run. */
export const itemDpsSeconds = (player: Player<any>, items: number): number | undefined => {
	const { iterationsPerSecond } = stateOf(player);
	return iterationsPerSecond > 0 ? iterationsOf(items) / iterationsPerSecond : undefined;
};

/**
 * Sims the worn gear with each item in `slot`, in the given order, and adds their rows to the player's table. A table
 * that no longer fits the setup is replaced. A stop keeps the rows of the finished requests.
 */
export const runItemDps = (player: Player<any>, slot: ItemSlot, items: readonly Item[]): Promise<void> => {
	const { sim } = player;
	const state = stateOf(player);
	return sim.runs.start(SimRunKind.BulkSim, async () => {
		const stopped = () => sim.runs.isAborting(SimRunKind.BulkSim);
		try {
			await sim.waitForInit();
			const kept = currentItemDpsTable(player);
			const baselineGear = kept?.baselineGear ?? asSent(player, player.getGear());
			const setupKey = kept?.setupKey ?? setupKeyOf(sim, baselineGear);
			const candidates = new Map<string, Gear>();
			for (const item of items) {
				const gear = gearWithItem(player, slot, item);
				candidates.set(gearIdentityKey(gear), gear);
			}
			const baselineKey = gearIdentityKey(baselineGear);
			const pending = [...candidates].filter(([key]) => key !== baselineKey && !kept?.rows.has(key)).map(([, gear]) => gear);
			const total = iterationsOf(pending.length);
			const startedAt = Date.now();
			let before = 0;
			let simmed = 0;
			let fraction = 0;
			state.progress.set({ fraction });

			// The worn item alone is a run with no candidate, which gives the baseline's DPS.
			for (let first = 0; first === 0 || first < pending.length; first += REQUEST_CANDIDATES) {
				if (stopped()) return;
				const batch = pending.slice(first, first + REQUEST_CANDIDATES);
				const expected = estimateRankToBaselineIterations(batch.length);
				let iterations = 0;
				const result = await sim.runBulkSim(
					({ completedIterations, totalIterations }) => {
						if (totalIterations <= 0) return;
						iterations = Math.max(iterations, completedIterations);
						fraction = Math.max(fraction, (before + expected * Math.min(1, completedIterations / totalIterations)) / Math.max(total, expected));
						const seconds = (Date.now() - startedAt) / 1000;
						state.progress.set({ fraction, secondsLeft: fraction > 0 ? (seconds * (1 - fraction)) / fraction : undefined });
					},
					bulkSettings(),
					undefined,
					overridesFor(sim, baselineGear, batch),
				);
				if ('type' in result) return;
				const metrics = result.baseline?.dpsMetrics;
				if (!metrics || setupKey === null) return;
				const baseline = { baselineDps: metrics.avg, baselineIterations: metrics.aggregatorData?.n ?? 0 };
				// The setup may have changed while the request ran. The rows are the setup's the run started on.
				const table = state.table.value;
				const sameTable = table?.setupKey === setupKey ? table : null;
				const rows = new Map(sameTable?.rows ?? [[baselineKey, { gain: 0, error: 0 }]]);
				for (const { gear, pairedDiffToBaseline, pairedErrorToBaseline } of result.topResults) {
					if (gear) rows.set(getGearIdentityKey(gear), { gain: pairedDiffToBaseline, error: pairedErrorToBaseline });
				}
				before += expected;
				simmed += iterations;
				state.iterationsPerSecond = simmed / Math.max(0.001, (Date.now() - startedAt) / 1000);
				// Every row's DPS stands on the baseline's, so the longest of its runs gives it.
				const longest = sameTable && sameTable.baselineIterations >= baseline.baselineIterations ? sameTable : baseline;
				state.table.set({
					setupKey,
					baselineGear,
					baselineDps: longest.baselineDps,
					baselineIterations: longest.baselineIterations,
					rows,
				});
			}
		} finally {
			state.progress.set(null);
		}
	});
};
