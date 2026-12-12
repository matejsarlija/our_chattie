import { render, screen } from '@testing-library/react';
import AnalysisCoverageBanner from '../AnalysisCoverageBanner';

describe('AnalysisCoverageBanner', () => {
  test('returns null without coverage', () => {
    const { container } = render(<AnalysisCoverageBanner coverage={null} />);
    expect(container).toBeEmptyDOMElement();
  });

  // #19 — truncated filings are surfaced explicitly and stay visually
  // distinct from failed files.
  test('shows truncatedCount separately from failed/partial and badges truncated filings', () => {
    render(
      <AnalysisCoverageBanner
        coverage={{
          analyzed: 790,
          total: 798,
          failed: 3,
          partial: 134,
          truncatedCount: 4,
          coverageRatio: 0.99,
          failedFiles: [
            { fileName: 'failed-1.pdf', docId: 'doc-failed-1', code: 'download-failed', reason: 'HTTP 503' },
          ],
          partialFiles: [
            { fileName: 'kerum.pdf', docId: 'doc-kerum', truncated: true, degraded: true, pageCount: 115, entryTitle: 'Rješenje o stečaju' },
            { fileName: 'partial-1.pdf', docId: 'doc-p1', degraded: true },
          ],
        }}
      />,
    );

    const summary = screen.getByText(/dokumenata/);
    expect(summary.textContent).toContain('790 od 798 dokumenata');
    expect(summary.textContent).toContain('3 nije uspjelo');
    expect(summary.textContent).toContain('134 djelomično obrađeno');
    expect(screen.getByTestId('truncated-count')).toHaveTextContent('4 skraćeno (nedostaju stranice)');

    // truncated filing is badged and described as page-capped, not as failed
    expect(screen.getByTestId('truncated-badge')).toBeInTheDocument();
    expect(screen.getByText('kerum.pdf').closest('li').textContent).toContain('skraćeno (115 str.)');
    // the routine partial file is not badged as truncated
    expect(screen.getByText('partial-1.pdf').closest('li').textContent).not.toContain('skraćeno');
    // failed files live in their own disclosure with the failure reason
    expect(screen.getByText('Dokumenti koji nisu analizirani (1)')).toBeInTheDocument();
    expect(screen.getByText('failed-1.pdf').closest('li').textContent).toContain('HTTP 503');
    expect(screen.getByText('failed-1.pdf').closest('li').querySelector('[data-testid="truncated-badge"]')).toBeNull();
  });

  test('derives truncatedCount from partialFiles when the metadata field is absent', () => {
    render(
      <AnalysisCoverageBanner
        coverage={{
          analyzed: 5,
          total: 6,
          partial: 1,
          partialFiles: [{ fileName: 'scan.pdf', docId: 'doc-scan', truncated: true }],
          failedFiles: [],
        }}
      />,
    );
    expect(screen.getByTestId('truncated-count')).toHaveTextContent('1 skraćeno');
  });

  test('hides the truncated counter when nothing was truncated', () => {
    render(
      <AnalysisCoverageBanner
        coverage={{
          analyzed: 9,
          total: 10,
          partial: 1,
          truncatedCount: 0,
          partialFiles: [{ fileName: 'p.pdf', docId: 'doc-p', degraded: true }],
          failedFiles: [],
        }}
      />,
    );
    expect(screen.queryByTestId('truncated-count')).not.toBeInTheDocument();
  });
});
