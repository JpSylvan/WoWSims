import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, fn, userEvent, within } from 'storybook/test';

import { ItemDpsActionView } from './ItemDpsAction';

const meta = {
	title: 'Features/Gear/SelectorModal/Components/ItemDpsAction',
	component: ItemDpsActionView,
	tags: ['autodocs'],
	args: { missing: 43, estimated: 0, progress: null, onRun: fn(), onStop: fn() },
} satisfies Meta<typeof ItemDpsActionView>;

export default meta;
type Story = StoryObj<typeof meta>;

export const FirstRun: Story = {
	play: async ({ args, canvasElement }) => {
		await userEvent.click(within(canvasElement).getByTestId('selector-modal-sim-items'));
		await expect(args.onRun).toHaveBeenCalledOnce();
	},
};

export const WithEstimate: Story = { args: { seconds: 14.2 } };

export const Running: Story = {
	args: { progress: { fraction: 0.42, secondsLeft: 8 } },
	play: async ({ args, canvasElement }) => {
		await userEvent.click(within(canvasElement).getByTestId('selector-modal-stop-items'));
		await expect(args.onStop).toHaveBeenCalledOnce();
	},
};

export const OnlyEstimatesLeft: Story = { args: { missing: 0, estimated: 380, seconds: 9 } };

export const AllSimmed: Story = { args: { missing: 0, estimated: 0 } };
