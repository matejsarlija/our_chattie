import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import DocketSearchPanel from '../DocketSearchPanel';
import AnalysisScopeCard from '../AnalysisScopeCard';
import LiveRunControlBar from '../LiveRunControlBar';
import OuterCataloguePanel from '../OuterCataloguePanel';
import PartiesDirectoryPanel from '../PartiesDirectoryPanel';
import * as apiClient from '../../../lib/apiClient';

vi.mock('../../../lib/apiClient', () => ({
  searchRunChunks: vi.fn(),
  cancelAnalysisRun: vi.fn(),
  getRunCatalogDocuments: vi.fn(),
  getRunRevisions: vi.fn(),
  getRunParties: vi.fn(),
}));

describe('Backend-fixture fidelity checks', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test('DocketSearchPanel renders SQLite FTS5 <mark> snippets without literal tag leaks', async () => {
    apiClient.searchRunChunks.mockResolvedValue({
      chunks: [
        {
          chunkId: 'chunk-fts-1',
          docId: 'doc-1',
          fileName: 'Diobeni popis.pdf',
          caseNumber: 'St-2/2013',
          pageNumbers: [4],
          snippet: 'Otvara se <mark>stečaj</mark> nad dužnikom u <mark>Splitu</mark>.',
        },
      ],
      total: 1,
    });

    const { container } = render(<DocketSearchPanel runId="run-fts" onOpenEvidence={vi.fn()} />);

    fireEvent.change(screen.getByLabelText('Pretraga teksta spisa'), { target: { value: 'stečaj' } });

    await waitFor(() => {
      expect(screen.getByText('Diobeni popis.pdf')).toBeInTheDocument();
    });

    const marks = container.querySelectorAll('mark');
    expect(marks).toHaveLength(2);
    expect(marks[0]).toHaveTextContent('stečaj');
    expect(container.textContent).not.toContain('<mark>');
    expect(container.textContent).not.toContain('</mark>');
  });

  test('AnalysisScopeCard formats ISO timestamps cleanly without leaking T00:00:00.000Z', () => {
    const { container } = render(
      <AnalysisScopeCard
        scope={{
          analysisStatus: 'sufficient',
          supported: ['docket_timeline', 'documented_claims'],
          blocked: [],
          corpus: {
            totalResults: 382,
            dateRange: {
              oldestEntryDate: '2018-10-03T00:00:00.000Z',
              newestEntryDate: '2025-05-16T00:00:00.000Z',
              spanDays: 2417,
            },
          },
        }}
      />,
    );

    expect(screen.getByText('2417 dana raspona')).toBeInTheDocument();
    expect(container.textContent).not.toContain('T00:00:00.000Z');
  });

  test('LiveRunControlBar displays OCR batch docsDone/docsTotal + page ratio from runBus lane shape', () => {
    render(
      <LiveRunControlBar
        run={{ id: 'run-live', status: 'running', preflight: { estimatedMinUsd: 0.42, estimatedExpectedUsd: 0.71 } }}
        isRunning
        onRefresh={vi.fn()}
        lanes={{
          download: { done: 5, failed: 0, total: 5, unit: 'datoteka' },
          preflight: { done: 10, failed: 0, total: 10, unit: 'datoteka' },
          ocr: { done: 14, failed: 0, total: 28, unit: 'stranica', docsDone: 2, docsTotal: 4, pagesDone: 14, pagesTotal: 28 },
          extract: { done: 3, failed: 0, total: 10, unit: 'dokument' },
        }}
      />,
    );

    expect(screen.getByText('5/5')).toBeInTheDocument();
    expect(screen.getByText('10/10')).toBeInTheDocument();
    expect(screen.getByText('2/4 dok. · 14/28 str.')).toBeInTheDocument();
    expect(screen.getByText('3/10')).toBeInTheDocument();
  });

  test('Wave 3 OuterCataloguePanel and PartiesDirectoryPanel handle empty 0-row runs and populated runs calmly', async () => {
    apiClient.getRunCatalogDocuments.mockResolvedValue({ documents: [], total: 0 });
    apiClient.getRunRevisions.mockResolvedValue({ revisionDiffs: [], edges: [], currentState: [], total: 0 });
    apiClient.getRunParties.mockResolvedValue({ parties: [], total: 0 });

    const { rerender } = render(
      <>
        <OuterCataloguePanel runId="run-legacy" onOpenEvidence={vi.fn()} />
        <PartiesDirectoryPanel runId="run-legacy" />
      </>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('revisions-empty')).toBeInTheDocument();
      expect(screen.getByTestId('catalog-empty')).toBeInTheDocument();
      expect(screen.getByTestId('parties-directory-empty')).toBeInTheDocument();
    });

    apiClient.getRunCatalogDocuments.mockResolvedValue({
      documents: [
        {
          docId: 'doc-w3-1',
          fileName: 'Diobeni popis rev 2.pdf',
          docLane: 'creditor_schedule',
          isActiveHead: true,
          filingReference: 'St-2/2013-1201',
          date: '2025-05-16',
          trackKey: 'dioba-1::r1::general',
        },
      ],
      total: 1,
    });
    apiClient.getRunRevisions.mockResolvedValue({
      revisionDiffs: [
        {
          id: 'rev-1',
          docId: 'doc-w3-1',
          baseDocId: 'doc-w3-0',
          trackKey: 'dioba-1::r1::general',
          diff: { delta: { rateBefore: 12.5, rateAfter: 18.0 } },
        },
      ],
      edges: [{ fromDocId: 'doc-w3-1', toDocId: 'doc-w3-0', edgeType: 'amends' }],
      currentState: [],
      total: 1,
    });
    apiClient.getRunParties.mockResolvedValue({
      parties: [
        {
          partyId: 'oib:11223344556',
          canonicalName: 'B2 KAPITAL d.o.o.',
          oib: '11223344556',
          roles: ['vjerovnik', 'stjecatelj'],
          aliases: ['B2 KAPITAL d.o.o.'],
          activeClaimTotalEur: 1245000.5,
          factCount: 41,
        },
      ],
      total: 1,
    });

    rerender(
      <>
        <OuterCataloguePanel runId="run-wave3" onOpenEvidence={vi.fn()} />
        <PartiesDirectoryPanel runId="run-wave3" />
      </>,
    );

    await waitFor(() => {
      expect(screen.getByText('Diobeni popis rev 2.pdf')).toBeInTheDocument();
      expect(screen.getByText('12,5% → 18%')).toBeInTheDocument();
      expect(screen.getByText('B2 KAPITAL d.o.o.')).toBeInTheDocument();
    });
  });
});
