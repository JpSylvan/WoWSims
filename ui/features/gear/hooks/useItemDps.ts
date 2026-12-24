import type { ItemSlot } from '@generated/proto/common';
import type { UIItem as Item } from '@generated/proto/ui';
import { useSimHost } from '@sim/context/SimHostContext';
import { useStoreSubscribe } from '@sim/hooks/useStoreSubscribe';
import { subscribeSimChange } from '@sim/state/subscriptions';
import { useCallback, useMemo } from 'react';

import { currentItemDpsTable, type ItemDps, itemDpsById, subscribeItemDpsTable } from '../model/item_dps';
import type { ItemDataFields, ItemListType } from '../types';

const NONE: ReadonlyMap<number, ItemDps> = new Map();

/** The simmed DPS of the listed items in the slot, by item id. It is empty with no list, and once a change to the setup outdates it. */
export const useItemDps = (list: { slot: ItemSlot; itemData: ReadonlyArray<ItemDataFields<ItemListType>> } | null): ReadonlyMap<number, ItemDps> => {
	const { player } = useSimHost();
	const enabled = list !== null;
	const subscribe = useCallback(
		(onChange: () => void) => {
			if (!enabled) return () => {};
			const unsubscribes = [subscribeSimChange(player.sim)(onChange), subscribeItemDpsTable(player)(onChange)];
			return () => unsubscribes.forEach(unsubscribe => unsubscribe());
		},
		[player, enabled],
	);
	const read = useStoreSubscribe(subscribe, () => {
		const table = enabled ? currentItemDpsTable(player) : null;
		return table && { table, gear: player.getGear() };
	});
	const slot = list?.slot;
	const itemData = list?.itemData;
	return useMemo(
		() =>
			read && slot !== undefined && itemData
				? itemDpsById(
						player,
						slot,
						itemData.map(row => row.item as unknown as Item),
						read.table,
					)
				: NONE,
		[player, slot, itemData, read],
	);
};
