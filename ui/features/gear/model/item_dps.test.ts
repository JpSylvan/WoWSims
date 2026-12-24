import {
	BulkGearResult,
	type BulkSettings,
	BulkSimResult,
	DistributionMetrics,
	ErrorOutcome,
	ErrorOutcomeType,
	ProgressMetrics,
	StatSweepResult,
} from '@generated/proto/api';
import { ItemSlot, ItemType, Stat } from '@generated/proto/common';
import { UIDatabase, UIItem as Item } from '@generated/proto/ui';
import type { BulkSimOverrides } from '@sim/bulk/types';
import { BARE_CONFIG, makeIndividualSim, serveDatabase } from '@testing/sim/individual_sim';
import { beforeAll, describe, expect, it, vi } from 'vitest';

import { currentItemDpsTable, equippedWith, itemDpsById, itemDpsProgress, itemDpsSeconds, runItemDps } from './item_dps';

vi.mock('@sim/workers/worker_pool', async () => (await import('@testing/sim/worker_pool')).idleWorkerPool());

const HEAD = ItemSlot.ItemSlotHead;
/** The one helm with a proc. */
const PROC_HELM = 5;
/** Each helm has its id in Strength. */
const helm = (id: number) =>
	Item.create({
		id,
		name: `Helm ${id}`,
		type: ItemType.ItemTypeHead,
		scalingOptions: { 0: { ilvl: 60, stats: { [Stat.StatStrength]: id } } },
		itemEffects: id === PROC_HELM ? [{}] : [],
	});
const HELMS = Array.from({ length: 120 }, (_, index) => helm(index + 1));

beforeAll(() => serveDatabase(UIDatabase.create({ items: HELMS })));

/** A sim whose bulk sims answer at once: a helm's gain to the baseline is its id less the baseline helm's, with an error of 1. */
const itemSim = async () => {
	const { sim, player } = await makeIndividualSim({ config: { ...BARE_CONFIG, epStats: [Stat.StatStrength] } });
	player.equipItem(HEAD, equippedWith(player, null, HELMS[9]));
	const sent: number[][] = [];
	const bulkSim = vi.spyOn(sim, 'runBulkSim').mockImplementation(async (onProgress, _settings: BulkSettings, _signal, overrides: BulkSimOverrides = {}) => {
		const headOf = (gear: BulkSimOverrides['baselineGear']) => gear!.getEquippedItem(HEAD)!.id;
		const candidates = overrides.candidates ?? [];
		sent.push(candidates.map(headOf));
		onProgress(ProgressMetrics.create({ completedIterations: 1000, totalIterations: 2000 }));
		return BulkSimResult.create({
			baseline: { dpsMetrics: DistributionMetrics.create({ avg: 1000, aggregatorData: { n: 1000 } }) },
			topResults: candidates.map(gear =>
				BulkGearResult.create({
					gear: gear.asSpec(),
					pairedDiffToBaseline: headOf(gear) - headOf(overrides.baselineGear),
					pairedErrorToBaseline: 1,
				}),
			),
		});
	});
	// A point of Strength is worth 1 DPS.
	const sweep = vi
		.spyOn(sim, 'statSweep')
		.mockImplementation(async request =>
			StatSweepResult.create({ lanes: request.bonusStats.map(bonus => ({ dps: { avg: 1000 + (bonus.stats[Stat.StatStrength] ?? 0) } })) }),
		);
	const dps = (items = HELMS) => itemDpsById(player, HEAD, items, currentItemDpsTable(player));
	return { sim, player, sent, bulkSim, sweep, dps };
};

describe('runItemDps', () => {
	it('sims the given items alone, and gives each its DPS and its difference to the worn item', async () => {
		const { player, sent, dps } = await itemSim();
		await runItemDps(player, HEAD, [HELMS[9], HELMS[10], HELMS[14]], []);

		expect(sent).toEqual([[11, 15]]);
		expect([...dps()]).toEqual([
			[10, { dps: 1000, delta: 0, clear: false, estimated: false }],
			[11, { dps: 1001, delta: 1, clear: false, estimated: false }],
			[15, { dps: 1005, delta: 5, clear: true, estimated: false }],
		]);
		expect(itemDpsProgress(player)).toBeNull();
	});

	it('sims only the items the table lacks on a later run', async () => {
		const { player, sent, dps } = await itemSim();
		await runItemDps(player, HEAD, [HELMS[10]], []);
		await runItemDps(player, HEAD, [HELMS[10], HELMS[11]], []);

		expect(sent).toEqual([[11], [12]]);
		expect([...dps().keys()]).toEqual([10, 11, 12]);
	});

	it('keeps the results once a simmed item is worn, measured against it, and runs on against the first baseline', async () => {
		const { player, bulkSim, dps } = await itemSim();
		await runItemDps(player, HEAD, [HELMS[10], HELMS[14]], []);
		player.equipItem(HEAD, equippedWith(player, player.getEquippedItem(HEAD), HELMS[14]));

		expect(dps().get(15)).toEqual({ dps: 1005, delta: 0, clear: false, estimated: false });
		expect(dps().get(10)).toMatchObject({ dps: 1000, delta: -5 });

		await runItemDps(player, HEAD, [HELMS[19]], []);
		expect(bulkSim.mock.lastCall![3]!.baselineGear!.getEquippedItem(HEAD)!.id).toBe(10);
		expect(dps().get(20)).toMatchObject({ dps: 1010, delta: 5 });
	});

	it('shows no result once the setup or another slot changes, and shows them again when the setup is back', async () => {
		const { sim, player, dps } = await itemSim();
		await runItemDps(player, HEAD, [HELMS[10]], []);
		const duration = sim.encounter.getDuration();
		sim.encounter.setDuration(duration + 60);
		expect(dps().size).toBe(0);
		sim.encounter.setDuration(duration);
		expect(dps().size).toBe(2);

		player.equipItem(HEAD, null);
		expect(dps().size).toBe(0);
	});

	it('ranks a long list by its stats, sims the best of it and those with an effect, and estimates the rest', async () => {
		const { player, sent, sweep, dps } = await itemSim();
		await runItemDps(player, HEAD, HELMS, []);

		expect(sweep).toHaveBeenCalledOnce();
		expect(sent).toHaveLength(1);
		expect(new Set(sent[0])).toEqual(new Set([PROC_HELM, ...HELMS.slice(-20).map(({ id }) => id)]));
		expect(dps().size).toBe(HELMS.length);
		expect(dps().get(120)).toMatchObject({ dps: 1110, delta: 110, estimated: false });
		expect(dps().get(50)).toMatchObject({ dps: 1040, delta: 40, estimated: true });
	});

	it('sims the next best items once every item has a DPS, without measuring again', async () => {
		const { player, sent, sweep, dps } = await itemSim();
		await runItemDps(player, HEAD, HELMS, []);
		await runItemDps(player, HEAD, HELMS, []);

		expect(sweep).toHaveBeenCalledOnce();
		expect(sent[1]).toEqual(Array.from({ length: 20 }, (_, index) => 100 - index));
		expect(dps().get(81)).toMatchObject({ dps: 1071, estimated: false });
	});

	it('keeps the finished requests of a stopped run', async () => {
		const { player, bulkSim, dps } = await itemSim();
		await runItemDps(player, HEAD, [HELMS[10]], []);
		bulkSim.mockImplementationOnce(async () => ErrorOutcome.create({ type: ErrorOutcomeType.ErrorOutcomeAborted }));
		await runItemDps(player, HEAD, HELMS, []);

		expect([...dps().keys()]).toEqual([10, 11]);
		expect(itemDpsProgress(player)).toBeNull();
	});

	it('clears its progress and passes the error on when a request fails', async () => {
		const { player, bulkSim } = await itemSim();
		bulkSim.mockRejectedValueOnce(new Error('crash'));
		await expect(runItemDps(player, HEAD, [HELMS[10]], [])).rejects.toThrow('crash');
		expect(itemDpsProgress(player)).toBeNull();
	});

	it('estimates a run once one has measured the speed', async () => {
		const { player } = await itemSim();
		expect(itemDpsSeconds(player, HEAD, [HELMS[20]], [])).toBeUndefined();
		await runItemDps(player, HEAD, [HELMS[10]], []);
		expect(itemDpsSeconds(player, HEAD, HELMS.slice(20, 40), [])).toBeGreaterThan(itemDpsSeconds(player, HEAD, [HELMS[20]], [])!);
	});
});
