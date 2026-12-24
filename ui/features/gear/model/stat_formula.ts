import { type AreaType, HandType, ItemSlot, type MobType, PseudoStat } from '@generated/proto/common';
import type { UIItem as Item } from '@generated/proto/ui';
import type { SpecConfigData } from '@sim/player/player';
import type { EquippedItem } from '@sim/proto/equipped_item';
import type { Gear } from '@sim/proto/gear';
import { type StatCap, Stats, UnitStat } from '@sim/proto/stats';

/** What a change of one stat is worth in DPS: its sims' points by the change, joined by straight lines. The worn gear's 0 at 0 is not among them. */
type StatCurve = ReadonlyMap<number, number>;

/** By the stat's key. The spec's config says which stats count, so no class has code of its own here. */
export type StatFormula = ReadonlyMap<string, StatCurve>;

/** A percent the spec's config names, past which a stat is worth less or nothing. */
export interface StatThreshold {
	unitStat: UnitStat;
	percents: readonly number[];
}

/** One lane of the measuring run: the worn gear with this much more of the stat. */
export interface StatPoint {
	unitStat: UnitStat;
	change: number;
}

/** Each hand's DPS with the speed that shapes it. The average hit follows from the two. */
const SPEED_OF_DPS = new Map([
	[PseudoStat.PseudoStatMainHandDps, PseudoStat.PseudoStatMainHandWeaponSpeed],
	[PseudoStat.PseudoStatOffHandDps, PseudoStat.PseudoStatOffHandWeaponSpeed],
	[PseudoStat.PseudoStatRangedDps, PseudoStat.PseudoStatRangedAttacksPerSecond],
]);

const keyOf = (unitStat: UnitStat): string => (unitStat.isStat() ? `s${unitStat.getStat()}` : `p${unitStat.getPseudoStat()}`);

/** The stats the formula weighs: the ones the spec has EP for, and the speed of each weapon hand it weighs. */
export const formulaStats = ({ epStats, epPseudoStats = [] }: Pick<SpecConfigData<any>, 'epStats' | 'epPseudoStats'>): UnitStat[] => [
	...epStats.map(stat => UnitStat.fromStat(stat)),
	...epPseudoStats.flatMap(pseudoStat => {
		const speed = SPEED_OF_DPS.get(pseudoStat);
		return (speed === undefined ? [] : [pseudoStat, speed]).map(each => UnitStat.fromPseudoStat(each));
	}),
];

/** The caps and soft cap breakpoints of the spec's config, as thresholds. */
export const statThresholds = (statCaps: Stats | undefined, softCaps: readonly StatCap[]): StatThreshold[] => [
	...softCaps.map(({ unitStat, breakpoints }) => ({ unitStat, percents: breakpoints })),
	...UnitStat.getAll()
		.filter(unitStat => unitStat.isPseudoStat() && !!statCaps?.getUnitStat(unitStat))
		.map(unitStat => ({ unitStat, percents: [statCaps!.getUnitStat(unitStat)] })),
];

const statsOf = (equipped: EquippedItem | null, slot: ItemSlot): Stats =>
	equipped ? equipped.withDynamicStats().calcStats(slot).add(Stats.fromProto(equipped.enchant?.unitStats)) : new Stats();

const changedSlots = (baseline: Gear, gear: Gear): ItemSlot[] =>
	gear
		.getItemSlots()
		.map(Number)
		.filter(slot => gear.getEquippedItem(slot) !== baseline.getEquippedItem(slot));

/** The stats `gear` has over `baseline`. */
export const gearStatChange = (baseline: Gear, gear: Gear): Stats =>
	changedSlots(baseline, gear).reduce(
		(change, slot) => change.add(statsOf(gear.getEquippedItem(slot), slot)).subtract(statsOf(baseline.getEquippedItem(slot), slot)),
		new Stats(),
	);

const setPieces = (gear: Gear, setId: number): number => gear.asArray().filter(equipped => equipped?.item.setId === setId).length;

/**
 * Whether the item does more than its stats say, so only a sim can tell its worth: a proc, an on-use effect, a set bonus
 * it would complete, weapon skill, percents of its own, or a bonus the encounter's area or targets turn on.
 */
export const hasSpecialEffect = (item: Item, gear: Gear, areaTypes: readonly AreaType[], mobTypes: readonly MobType[]): boolean => {
	const { weaponSkills = [], areaStats = [], mobTypeStats = [] } = item.scalingOptions[0] ?? {};
	return (
		item.itemEffects.length > 0 ||
		!!item.procRate ||
		weaponSkills.length > 0 ||
		item.pseudoStats.some(value => value !== 0) ||
		areaStats.some(entry => areaTypes.includes(entry.areaType)) ||
		mobTypeStats.some(entry => entry.mobTypes.some(mobType => mobTypes.includes(mobType))) ||
		(item.setId > 0 && setPieces(gear, item.setId) > 1)
	);
};

/**
 * The items one offset corrects: those of the slot, and in a weapon slot those of one kind of weapon in the same hands,
 * since a kind brings its own skill, normalized speed and off hand.
 */
export const itemKind = (gear: Gear, slot: ItemSlot): string => {
	const item = gear.getEquippedItem(slot)?.item;
	if (!item?.handType && !item?.rangedWeaponType) return `${slot}`;
	return [slot, item.weaponType, item.rangedWeaponType, item.handType === HandType.HandTypeTwoHand, !!gear.getEquippedItem(ItemSlot.ItemSlotOffHand)].join(
		'-',
	);
};

/** The changes of `unitStat` at which the gear crosses one of its thresholds, from the character's `current` percents. */
const crossings = (unitStat: UnitStat, thresholds: readonly StatThreshold[], current: Stats): number[] =>
	thresholds.flatMap(({ unitStat: capped, percents }) => {
		if (!unitStat.isStat() || !capped.linkedToStat(unitStat.getStat())) return [];
		return percents.map(percent => unitStat.convertPercentToRating(percent - current.getUnitStat(capped)) ?? 0);
	});

/**
 * The points still to sim before the formula covers every one of `changes`. A stat with no threshold takes one, at the
 * largest change. One with a threshold takes both ends and each threshold between them.
 */
export const missingPoints = (
	formula: StatFormula,
	unitStats: readonly UnitStat[],
	changes: readonly Stats[],
	thresholds: readonly StatThreshold[],
	current: Stats,
): StatPoint[] =>
	unitStats.flatMap(unitStat => {
		const values = changes.map(change => change.getUnitStat(unitStat));
		const low = Math.min(0, ...values);
		const high = Math.max(0, ...values);
		if (!low && !high) return [];
		const measured = [...(formula.get(keyOf(unitStat))?.keys() ?? [])];
		const capped = crossings(unitStat, thresholds, current);
		if (!capped.length) return measured.length ? [] : [{ unitStat, change: high >= -low ? high : low }];
		// A line runs on past its last point, so an end needs a new one only where a threshold lies between the two.
		const needsEnd = (end: number, known: number) =>
			end !== 0 && (known === 0 || (Math.abs(end) > Math.abs(known) && capped.some(at => (at - known) * (at - end) < 0)));
		const wanted = [
			...capped.filter(at => at > low && at < high && at !== 0),
			...(needsEnd(low, Math.min(0, ...measured)) ? [low] : []),
			...(needsEnd(high, Math.max(0, ...measured)) ? [high] : []),
		];
		return [...new Set(wanted)].filter(change => !measured.includes(change)).map(change => ({ unitStat, change }));
	});

export const withPoints = (formula: StatFormula, points: ReadonlyArray<StatPoint & { gain: number }>): StatFormula => {
	const next = new Map(formula);
	for (const { unitStat, change, gain } of points) next.set(keyOf(unitStat), new Map(next.get(keyOf(unitStat))).set(change, gain));
	return next;
};

const gainAt = (curve: StatCurve, change: number): number => {
	const points = [[0, 0], ...curve].sort(([a], [b]) => a - b);
	const next = points.findIndex(([at]) => at >= change);
	const right = next === -1 ? points.length - 1 : Math.max(1, next);
	const [[x0, y0], [x1, y1]] = [points[right - 1], points[right]];
	return y0 + ((y1 - y0) * (change - x0)) / (x1 - x0);
};

/** The DPS a change of stats is worth, or undefined where the formula has not measured one of them. */
export const formulaGain = (formula: StatFormula, unitStats: readonly UnitStat[], change: Stats): number | undefined => {
	let gain = 0;
	for (const unitStat of unitStats) {
		const value = change.getUnitStat(unitStat);
		if (!value) continue;
		const curve = formula.get(keyOf(unitStat));
		if (!curve?.size) return undefined;
		gain += gainAt(curve, value);
	}
	return gain;
};
