import type { Meta, StoryObj } from '@storybook/react-vite';

import { DpsCell } from './DpsCell';

const meta = {
	title: 'Features/Gear/SelectorModal/Components/DpsCell',
	component: DpsCell,
	tags: ['autodocs'],
	args: { value: { dps: 1168.2, delta: 12.4, clear: true, estimated: false } },
} satisfies Meta<typeof DpsCell>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Upgrade: Story = {};

export const Downgrade: Story = { args: { value: { dps: 1146, delta: -34, clear: true, estimated: false } } };

export const WithinMargin: Story = { args: { value: { dps: 1156, delta: 0.4, clear: false, estimated: false } } };

export const Equipped: Story = { args: { value: { dps: 1155.8, delta: 0, clear: false, estimated: false } } };

export const Estimated: Story = { args: { value: { dps: 1121.7, delta: -34.1, clear: true, estimated: true } } };

export const NotSimmed: Story = { args: { value: undefined } };
