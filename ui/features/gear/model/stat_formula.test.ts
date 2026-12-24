import { StatCapType } from '@generated/proto/api';
import { PseudoStat, Stat } from '@generated/proto/common';
import { StatCap, Stats, UnitStat } from '@sim/proto/stats';
import { describe, expect, it } from 'vitest';

import { formulaGain, formulaStats, missingPoints, type StatFormula, statThresholds, withPoints } from './stat_formula';

const STRENGTH = UnitStat.fromStat(Stat.StatStrength);
const HIT = UnitStat.fromStat(Stat.StatHitRating);
const MELEE_HIT = UnitStat.fromPseudoStat(PseudoStat.PseudoStatMeleeHitPercent);
const NONE: StatFormula = new Map();
const change = (strength: number, hit = 0) => new Stats().withUnitStat(STRENGTH, strength).withUnitStat(HIT, hit);
const hitCap = (percent: number) => statThresholds(new Stats().withUnitStat(MELEE_HIT, percent), []);

describe('missingPoints', () => {
	it('measures a stat with no threshold once, at its largest change', () => {
		expect(missingPoints(NONE, [STRENGTH, HIT], [change(4), change(-9)], [], new Stats())).toEqual([{ unitStat: STRENGTH, change: -9 }]);
	});

	it('measures a capped stat at both ends and at the cap between them, as rating', () => {
		const current = new Stats().withUnitStat(MELEE_HIT, 6);
		const points = missingPoints(NONE, [HIT], [change(0, -10), change(0, 40)], hitCap(8), current);
		expect(points.map(point => Math.round(point.change)).sort((a, b) => a - b)).toEqual([-10, 20, 40]);
	});

	it('asks for nothing the formula already covers', () => {
		const formula = withPoints(NONE, [{ unitStat: STRENGTH, change: 10, gain: 5 }]);
		expect(missingPoints(formula, [STRENGTH], [change(30)], [], new Stats())).toEqual([]);
	});
});

describe('statThresholds', () => {
	it('takes the soft caps as well as the caps', () => {
		const softCap = StatCap.fromPseudoStat(PseudoStat.PseudoStatMeleeHitPercent, {
			breakpoints: [8, 27],
			capType: StatCapType.TypeSoftCap,
			postCapEPs: [0, 0],
		});
		expect(statThresholds(undefined, [softCap])).toEqual([{ unitStat: MELEE_HIT, percents: [8, 27] }]);
	});
});

describe('formulaGain', () => {
	it('is worth less past a threshold, and runs on along the last line', () => {
		const formula = withPoints(NONE, [
			{ unitStat: HIT, change: 20, gain: 30 },
			{ unitStat: HIT, change: 40, gain: 40 },
		]);
		expect([-10, 10, 30, 60].map(hit => formulaGain(formula, [HIT], change(0, hit)))).toEqual([-15, 15, 35, 50]);
	});

	it('gives no estimate for a stat it has not measured', () => {
		expect(formulaGain(NONE, [STRENGTH], change(1))).toBeUndefined();
	});
});

describe('formulaStats', () => {
	it('adds the speed of a weapon hand whose DPS counts', () => {
		const stats = formulaStats({ epStats: [Stat.StatStrength], epPseudoStats: [PseudoStat.PseudoStatMainHandDps] });
		expect(stats).toEqual([STRENGTH, ...[PseudoStat.PseudoStatMainHandDps, PseudoStat.PseudoStatMainHandWeaponSpeed].map(UnitStat.fromPseudoStat)]);
	});
});
