import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { DpsCell } from './DpsCell';

const value = () => screen.getByTestId('selector-modal-list-item-dps-value').textContent;
const delta = () => screen.getByTestId('selector-modal-list-item-dps-delta');

describe('DpsCell', () => {
	it('shows the DPS and a signed difference to the worn gear', () => {
		render(<DpsCell value={{ dps: 1168.4, delta: -12.3, clear: true, estimated: false }} />);
		expect(value()).toBe('1168');
		expect(delta().textContent).toBe('-12');
		expect(delta().getAttribute('data-sign')).toBe('negative');
	});

	it('marks an estimate', () => {
		render(<DpsCell value={{ dps: 1168.4, delta: -12.3, clear: true, estimated: true }} />);
		expect(value()).toBe('~1168');
	});

	it('leaves a difference within its margin without a sign colour', () => {
		render(<DpsCell value={{ dps: 1180, delta: 0.4, clear: false, estimated: false }} />);
		expect(delta().textContent).toBe('+0.4');
		expect(delta().hasAttribute('data-sign')).toBe(false);
	});

	it('shows no difference for the worn item, and a dash for an item that is not simmed', () => {
		const { unmount } = render(<DpsCell value={{ dps: 1180, delta: 0, clear: false, estimated: false }} />);
		expect(value()).toBe('1180');
		expect(delta().textContent).toBe('');
		unmount();

		render(<DpsCell />);
		expect(value()).toBe('–');
		expect(delta().textContent).toBe('');
	});
});
