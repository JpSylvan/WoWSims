import { percentDone } from '@features/results/model/target_precision';
import type { ItemSlot } from '@generated/proto/common';
import type { UIItem as Item } from '@generated/proto/ui';
import i18n from '@i18n/config';
import { useSimHost } from '@sim/context/SimHostContext';
import { useSimRun } from '@sim/hooks/useSimRun';
import { useStoreSubscribe } from '@sim/hooks/useStoreSubscribe';
import { SimRunKind } from '@sim/state/sim_store';
import { formatDurationSeconds } from '@sim/utils/format';
import { Button } from '@ui-kit/Button';
import { useEffect, useMemo } from 'react';
import { useStore } from 'zustand';

import {
	type ItemDps,
	type ItemDpsProgress,
	itemDpsProgress,
	itemDpsSeconds,
	runItemDps,
	SIM_ALL_ITEMS,
	stopItemDps,
	subscribeItemDpsProgress,
	TOP_ITEMS,
} from '../../model/item_dps';
import { statThresholds } from '../../model/stat_formula';

export interface ItemDpsActionViewProps {
	/** The listed items without a DPS. */
	missing: number;
	/** The listed items whose DPS is an estimate. */
	estimated: number;
	/** How long the next run is expected to take, once a run has measured the speed. */
	seconds?: number;
	/** Set while a run goes, which turns the button into Stop. */
	progress: ItemDpsProgress | null;
	disabled?: boolean;
	onRun: () => void;
	onStop: () => void;
}

const duration = (seconds: number) => formatDurationSeconds(Math.max(1, Math.ceil(seconds)));

const runLabel = (missing: number, estimated: number, seconds?: number): string => {
	if (!missing && !estimated) return i18n.t('gear_tab.gear_picker.item_dps.done');
	const label = missing
		? i18n.t('gear_tab.gear_picker.item_dps.calculate', { count: missing })
		: i18n.t('gear_tab.gear_picker.item_dps.sim_next', { count: estimated > SIM_ALL_ITEMS ? TOP_ITEMS : estimated });
	return seconds === undefined ? label : i18n.t('gear_tab.gear_picker.item_dps.timed', { label, duration: duration(seconds) });
};

const progressLabel = ({ fraction, secondsLeft }: ItemDpsProgress): string =>
	secondsLeft === undefined
		? percentDone(fraction)
		: i18n.t('gear_tab.gear_picker.item_dps.time_left', { progress: percentDone(fraction), duration: duration(secondsLeft) });

export const ItemDpsActionView = ({ missing, estimated, seconds, progress, disabled, onRun, onStop }: ItemDpsActionViewProps) =>
	progress ? (
		<div className="flex items-center gap-2" data-testid="selector-modal-sim-items-progress">
			<Button variant="danger" className="-my-2 max-lg:my-0" data-testid="selector-modal-stop-items" onClick={onStop}>
				{i18n.t('gear_tab.gear_picker.item_dps.stop')}
			</Button>
			<span className="text-sm whitespace-nowrap tabular-nums">{progressLabel(progress)}</span>
		</div>
	) : (
		<Button
			variant="primary"
			className="-my-2 whitespace-nowrap max-lg:my-0"
			data-testid="selector-modal-sim-items"
			disabled={disabled || !(missing + estimated)}
			onClick={onRun}>
			{runLabel(missing, estimated, seconds)}
		</Button>
	);

export interface ItemDpsActionProps {
	slot: ItemSlot;
	/** The listed items. */
	items: readonly Item[];
	/** The DPS known so far, by item id. */
	itemDps: ReadonlyMap<number, ItemDps>;
	onStart: () => void;
}

export const ItemDpsAction = ({ slot, items, itemDps, onStart }: ItemDpsActionProps) => {
	const host = useSimHost();
	const { player, sim, individualConfig, reforger } = host;
	const { isRunning } = useSimRun(SimRunKind.BulkSim);
	const progress = useStoreSubscribe(subscribeItemDpsProgress(player), () => itemDpsProgress(player));
	const batchRunning = useStore(sim.store, s => !!s.bulk[player.storeKey]?.isRunning);

	// A run goes only while its list is mounted, so closing the dialog or opening another slot stops it.
	useEffect(
		() => () => {
			stopItemDps(player).catch(console.error);
		},
		[player],
	);

	const missing = items.filter(item => !itemDps.has(item.id)).length;
	const estimated = items.filter(item => itemDps.get(item.id)?.estimated).length;
	// The spec's own caps are what its stats' worth turns at. Its config may move them with the gear, so they are read as the run starts.
	const thresholds = () => {
		const { statCaps, softCapBreakpoints = [] } = individualConfig.defaults;
		return statThresholds(statCaps, reforger?.softCapsConfig ?? softCapBreakpoints);
	};
	// The time left stands in for the estimate while a run goes, and the plan behind it reads every listed item.
	const seconds = useMemo(
		() => (isRunning ? undefined : itemDpsSeconds(player, slot, items, thresholds())),
		// oxlint-disable-next-line react-hooks/exhaustive-deps
		[player, slot, items, itemDps, isRunning],
	);

	return (
		<ItemDpsActionView
			missing={missing}
			estimated={estimated}
			seconds={seconds}
			progress={isRunning ? (progress ?? { fraction: 0 }) : null}
			disabled={batchRunning || host.simDisabled}
			onRun={() => {
				onStart();
				runItemDps(player, slot, items, thresholds()).catch(error => host.handleCrash(error));
			}}
			onStop={() => stopItemDps(player).catch(console.error)}
		/>
	);
};
