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
import { useEffect } from 'react';
import { useStore } from 'zustand';

import { type ItemDpsProgress, itemDpsProgress, itemDpsSeconds, runItemDps, subscribeItemDpsProgress } from '../../model/item_dps';

export interface ItemDpsActionViewProps {
	/** The listed items without a simmed DPS. */
	count: number;
	/** How long simming them is expected to take, once a run has measured the speed. */
	seconds?: number;
	/** Set while a run goes, which turns the button into Stop. */
	progress: ItemDpsProgress | null;
	disabled?: boolean;
	onRun: () => void;
	onStop: () => void;
}

const duration = (seconds: number) => formatDurationSeconds(Math.max(1, Math.ceil(seconds)));

const runLabel = (count: number, seconds?: number): string => {
	if (!count) return i18n.t('gear_tab.gear_picker.item_dps.done');
	if (seconds === undefined) return i18n.t('gear_tab.gear_picker.item_dps.simulate', { count });
	return i18n.t('gear_tab.gear_picker.item_dps.simulate_timed', { count, duration: duration(seconds) });
};

const progressLabel = ({ fraction, secondsLeft }: ItemDpsProgress): string =>
	secondsLeft === undefined
		? percentDone(fraction)
		: i18n.t('gear_tab.gear_picker.item_dps.time_left', { progress: percentDone(fraction), duration: duration(secondsLeft) });

export const ItemDpsActionView = ({ count, seconds, progress, disabled, onRun, onStop }: ItemDpsActionViewProps) =>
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
			disabled={disabled || !count}
			onClick={onRun}>
			{runLabel(count, seconds)}
		</Button>
	);

export interface ItemDpsActionProps {
	slot: ItemSlot;
	/** The listed items without a simmed DPS, in list order. */
	items: readonly Item[];
	onStart: () => void;
}

export const ItemDpsAction = ({ slot, items, onStart }: ItemDpsActionProps) => {
	const host = useSimHost();
	const { player, sim } = host;
	const { isRunning, abort } = useSimRun(SimRunKind.BulkSim);
	const progress = useStoreSubscribe(subscribeItemDpsProgress(player), () => itemDpsProgress(player));
	const batchRunning = useStore(sim.store, s => !!s.bulk[player.storeKey]?.isRunning);

	// A run goes only while its list is mounted, so closing the dialog or opening another slot stops it.
	useEffect(
		() => () => {
			sim.runs.abort(SimRunKind.BulkSim).catch(console.error);
		},
		[sim],
	);

	return (
		<ItemDpsActionView
			count={items.length}
			seconds={itemDpsSeconds(player, items.length)}
			progress={isRunning ? (progress ?? { fraction: 0 }) : null}
			disabled={batchRunning || host.simDisabled}
			onRun={() => {
				onStart();
				runItemDps(player, slot, items).catch(error => host.handleCrash(error));
			}}
			onStop={() => abort().catch(console.error)}
		/>
	);
};
