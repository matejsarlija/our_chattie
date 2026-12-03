import React from 'react';
import { render, screen } from '@testing-library/react';
import PipelinePhases from '../PipelinePhases';

describe('PipelinePhases', () => {
  test('uses persisted terminal run status even when the last event is still marked active', () => {
    const { container } = render(<PipelinePhases runStatus="done" stages={[{ key: 'queued', label: 'Zaprimljeno', active: true }]} />);

    expect(screen.getByRole('heading', { name: 'Završeno' })).toBeInTheDocument();
    expect(container.querySelector('.glyph-spin')).toBeNull();
  });

  test('shows in-progress and spins active glyph when the run is active', () => {
    const { container } = render(<PipelinePhases runStatus="running" stages={[{ key: 'extracting', label: 'Obrada', active: true }]} />);

    expect(screen.getByRole('heading', { name: 'U tijeku' })).toBeInTheDocument();
    expect(container.querySelector('.glyph-spin')).not.toBeNull();
  });

  test.each([
    ['queued', 'U redu čekanja', 'ink-muted'],
    ['partial', 'Djelomično', 'warning'],
    ['interrupted', 'Prekinuto', 'warning'],
    ['canceled', 'Otkazano', 'ink-muted'],
  ])('renders %s with a glyph, label, and tone', (status, label, tone) => {
    render(<PipelinePhases runStatus={status} stages={[]} />);
    const heading = screen.getByRole('heading', { name: label });
    expect(heading.querySelector('[aria-hidden="true"]')).toBeTruthy();
    expect(heading.querySelector(`.text-${tone}`)).toBeTruthy();
  });
});
