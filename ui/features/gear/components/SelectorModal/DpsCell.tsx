import { formatDeltaText } from '@sim/utils/format';
import { toneTextClass } from '@ui-kit/utils/css';
import clsx from 'clsx';

import type { ItemDps } from '../../model/item_dps';

export interface DpsCellProps {
	/** Undefined for an item that is not simmed yet. */
	value?: ItemDps;
}

export const DpsCell = ({ value }: DpsCellProps) => {
	const delta = value && value.delta !== 0 ? formatDeltaText(0, value.delta, Math.abs(value.delta) < 9.95 ? 1 : 0) : null;
	const tone = value?.clear ? delta?.tone : undefined;
	return (
		<div className="flex w-24 items-center max-md:w-20" data-testid="selector-modal-list-item-dps">
			<span
				className={value && !value.estimated ? 'text-white' : 'text-gray-400'}
				data-testid="selector-modal-list-item-dps-value"
				data-estimated={value?.estimated ? '' : undefined}>
				{value ? `${value.estimated ? '~' : ''}${Math.round(value.dps)}` : '–'}
			</span>
			<span
				className={clsx('ml-1 text-xs', tone ? toneTextClass(tone) : 'text-gray-400')}
				data-testid="selector-modal-list-item-dps-delta"
				data-sign={tone ?? undefined}>
				{delta?.text}
			</span>
		</div>
	);
};
