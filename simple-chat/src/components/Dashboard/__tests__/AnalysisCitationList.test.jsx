/**
 * @jest-environment jsdom
 */

import React from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import AnalysisCitationList from '../AnalysisCitationList';

describe('AnalysisCitationList', () => {
  test('skips 64-char opaque SHA-256 source hash when fileName exists', () => {
    const hash64 = '9c185756'.padEnd(64, 'a');
    const onOpenEvidence = vi.fn();

    render(
      <AnalysisCitationList
        citations={[
          {
            source: hash64,
            fileName: 'kerum 2.pdf',
            page: 4,
            chunkId: 'chunk-1',
            docId: hash64,
          },
        ]}
        onOpenEvidence={onOpenEvidence}
      />,
    );

    const button = screen.getByRole('button');
    expect(button).toHaveTextContent('kerum 2.pdf | str. 4');
    expect(button.textContent).not.toContain(hash64);
    expect(button.textContent).not.toContain('9c185756');

    fireEvent.click(button);
    expect(onOpenEvidence).toHaveBeenCalledWith(expect.objectContaining({
      chunkId: 'chunk-1',
      docId: hash64,
      fileName: 'kerum 2.pdf',
      pageNumbers: [4],
    }));
  });

  test('skips 24-64 char hex source hash when location or page exists without fileName', () => {
    const hash24 = 'abcdef1234567890abcdef12';

    render(
      <AnalysisCitationList
        citations={[
          { source: hash24, location: 'odlomak 2' },
          { source: hash24, pageNumber: 7 },
        ]}
      />,
    );

    expect(screen.getByText('odlomak 2')).toBeInTheDocument();
    expect(screen.getByText('str. 7')).toBeInTheDocument();
    expect(screen.queryByText(new RegExp(hash24))).not.toBeInTheDocument();
  });

  test('formats opaque hash as 8-char fallback when no fileName, location, or page exists', () => {
    const hash64 = '9c185756'.padEnd(64, 'f');

    render(
      <AnalysisCitationList
        citations={[{ source: hash64 }]}
      />,
    );

    expect(screen.getByText('9c185756')).toBeInTheDocument();
    expect(screen.queryByText(hash64)).not.toBeInTheDocument();
  });

  test('preserves human-readable source labels alongside fileName and page', () => {
    render(
      <AnalysisCitationList
        citations={[
          { source: 'Stečajni spis', fileName: 'Rješenje.pdf', page: 3 },
        ]}
      />,
    );

    expect(screen.getByText('Stečajni spis | Rješenje.pdf | str. 3')).toBeInTheDocument();
  });

  test('deduplicates fileName when source matches fileName case-insensitively', () => {
    render(
      <AnalysisCitationList
        citations={[
          { source: 'Podnesak.pdf', fileName: 'Podnesak.pdf' },
          { source: ' Rjesenje.pdf ', fileName: 'rjesenje.pdf', page: 2 },
        ]}
      />,
    );

    expect(screen.getByText('Podnesak.pdf')).toBeInTheDocument();
    expect(screen.queryByText('Podnesak.pdf | Podnesak.pdf')).not.toBeInTheDocument();
    expect(screen.getByText('Rjesenje.pdf | str. 2')).toBeInTheDocument();
  });
});
