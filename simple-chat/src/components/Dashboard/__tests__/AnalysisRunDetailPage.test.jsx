/**
 * @jest-environment jsdom
 */

import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import AnalysisRunDetailPage from '../AnalysisRunDetailPage';
import { useAnalysisRunDetail } from '../../../hooks/useAnalysisRunDetail';
import { useAnalysisEvents } from '../../../hooks/useAnalysisEvents';
import { retryAnalysisReport, getRunParties } from '../../../lib/apiClient';

vi.mock('../../../hooks/useAnalysisRunDetail', () => ({
  useAnalysisRunDetail: vi.fn(),
}));

vi.mock('../../../hooks/useAnalysisEvents', () => ({
  useAnalysisEvents: vi.fn(),
}));

vi.mock('../../../lib/env', () => ({
  env: {
    analysisDetailSseEnabled: false,
  },
}));

vi.mock('../../../lib/apiClient', () => ({
  apiFetch: vi.fn(),
  retryAnalysisReport: vi.fn(),
  cancelAnalysisRun: vi.fn(),
  getRunChunk: vi.fn(),
  searchRunChunks: vi.fn(),
  getRunFacts: vi.fn().mockResolvedValue({ facts: [], total: 0 }),
  getRunCatalogDocuments: vi.fn().mockResolvedValue({ documents: [], total: 0 }),
  getRunRevisions: vi.fn().mockResolvedValue({ revisionDiffs: [], edges: [], currentState: [], total: 0 }),
  getRunParties: vi.fn().mockResolvedValue({ parties: [], total: 0 }),
  listRunTraces: vi.fn().mockResolvedValue({ traces: [], total: 0 }),
  getRunTrace: vi.fn(),
  getChangeDetectionHistory: vi.fn().mockResolvedValue({ snapshots: [], diffs: [] }),
  runChangeDetectionCheck: vi.fn(),
  resolveApiUrl: (url) => url,
}));

vi.mock('../DashboardShell', () => ({
  __esModule: true,
  default: ({ children }) => <div data-testid="dashboard-shell">{children}</div>,
}));


vi.mock('react-router-dom', async () => {
  const ReactActual = await import('react');
  return {
    __esModule: true,
    Link: ({ children, to }) => <a href={to}>{children}</a>,
    useNavigate: () => vi.fn(),
    useParams: () => ({ id: 'run-1' }),
    useSearchParams: () => {
      const [params, setParams] = ReactActual.useState(() => new URLSearchParams(globalThis.location.search));
      const update = (next) => {
        const resolved = typeof next === 'function' ? next(params) : next;
        setParams(new URLSearchParams(resolved));
      };
      return [params, update];
    },
  };
});

describe('AnalysisRunDetailPage metadata modules', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.history.replaceState({}, '', '/dashboard/runs/run-1');

    useAnalysisEvents.mockReturnValue({
      timeline: [],
      stages: [],
      activity: [],
      isErrored: false,
    });

    useAnalysisRunDetail.mockReturnValue({
      run: {
        id: 'run-1',
        status: 'done',
        oib: '12345678901',
        result_text: 'Rezultat',
        result_json: {
          processedCases: [
            {
              caseResult: {
                title: 'Objava 14/2026 - Stecaj duznika',
                caseNumber: 'St-357/2013',
                detailLink: 'https://e-oglasna.pravosudje.hr/objave/128734',
              },
            },
          ],
        },
      },
      events: [],
      loading: false,
      eventsLoading: false,
      error: '',
      isRunning: false,
      connectionMode: 'idle',
      lastUpdatedAt: '2026-02-27T12:00:00.000Z',
      refresh: vi.fn(),
    });
  });

  test('renders per-entry metadata cards with naziv objave and broj predmeta', () => {
    render(<AnalysisRunDetailPage />);

    fireEvent.click(screen.getByRole('tab', { name: /Kronologija i spisi/i }));
    fireEvent.click(screen.getByRole('button', { name: /Povezane objave/i }));
    expect(screen.getByText('Naziv objave')).toBeInTheDocument();
    expect(screen.getByText('Objava 14/2026 - Stecaj duznika')).toBeInTheDocument();
    expect(screen.getByText('Broj predmeta')).toBeInTheDocument();
    expect(screen.getAllByText('St-357/2013').length).toBeGreaterThan(0);
  });

  test('derives ID objave from detailLink when entryDisplayId is missing', () => {
    render(<AnalysisRunDetailPage />);

    fireEvent.click(screen.getByRole('tab', { name: /Kronologija i spisi/i }));
    fireEvent.click(screen.getByRole('button', { name: /Povezane objave/i }));
    expect(screen.getByText('ID objave')).toBeInTheDocument();
    expect(screen.getByText('128734')).toBeInTheDocument();
  });

  test('prefers backend entryDisplayId over derived value when available', () => {
    useAnalysisRunDetail.mockReturnValue({
      run: {
        id: 'run-1',
        status: 'done',
        oib: '12345678901',
        result_text: 'Rezultat',
        result_json: {
          processedCases: [
            {
              caseResult: {
                title: 'Objava 15/2026 - Dodatna dokumentacija',
                caseNumber: 'St-357/2013',
                detailLink: 'https://e-oglasna.pravosudje.hr/objave/999999',
                entryDisplayId: 'EXTERNAL-ID-42',
              },
            },
          ],
        },
      },
      events: [],
      loading: false,
      eventsLoading: false,
      error: '',
      isRunning: false,
      connectionMode: 'idle',
      lastUpdatedAt: '2026-02-27T12:00:00.000Z',
      refresh: vi.fn(),
    });

    render(<AnalysisRunDetailPage />);

    fireEvent.click(screen.getByRole('tab', { name: /Kronologija i spisi/i }));
    fireEvent.click(screen.getByRole('button', { name: /Povezane objave/i }));
    expect(screen.getByText('EXTERNAL-ID-42')).toBeInTheDocument();
  });

  test('collapses docket metadata by default inside the timeline tab', () => {
    useAnalysisRunDetail.mockReturnValue({
      run: {
        id: 'run-1',
        status: 'done',
        oib: '12345678901',
        result_text: 'Rezultat',
        result_json: {
          processedCases: [
            {
              caseResult: {
                title: 'Objava 14/2026 - Stecaj duznika',
                caseNumber: 'St-357/2013',
                detailLink: 'https://e-oglasna.pravosudje.hr/objave/128734',
              },
            },
          ],
          report: {
            findings: [{ text: 'Nalaz.', confidence: 'high', citations: [] }],
          },
        },
      },
      events: [],
      loading: false,
      eventsLoading: false,
      error: '',
      isRunning: false,
      connectionMode: 'idle',
      lastUpdatedAt: '2026-02-27T12:00:00.000Z',
      refresh: vi.fn(),
    });

    render(<AnalysisRunDetailPage />);

    // Overview tab shows Prilozi analize
    expect(screen.getByText('Prilozi analize')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('tab', { name: /Kronologija i spisi/i }));

    // Collapsed: toggle visible, inner cards hidden.
    expect(screen.getByRole('button', { name: /Povezane objave/i })).toBeInTheDocument();
    expect(screen.queryByText('Objava 14/2026 - Stecaj duznika')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Povezane objave/i }));
    expect(screen.getByText('Objava 14/2026 - Stecaj duznika')).toBeInTheDocument();
  });

  test('shows the persisted report narrative first without duplicating the composed overview', () => {
    useAnalysisRunDetail.mockReturnValue({
      run: {
        id: 'run-1',
        status: 'done',
        oib: '12345678901',
        result_text: 'Persisted narrative.\\n\\n## Otvorena pitanja\\n- Persisted question.',
        result_json: {
          processedCases: [],
          report: {
            narrative: 'Persisted narrative.',
            openQuestions: ['Persisted question.'],
            nextSteps: ['Persisted next step.'],
          },
        },
      },
      events: [],
      loading: false,
      eventsLoading: false,
      error: '',
      isRunning: false,
      connectionMode: 'idle',
      lastUpdatedAt: '2026-02-27T12:00:00.000Z',
      refresh: vi.fn(),
    });

    const { container } = render(<AnalysisRunDetailPage />);
    const brief = container.querySelector('[data-testid="analysis-case-brief"]');
    expect(brief).toBeInTheDocument();
    expect(brief).toHaveTextContent('Persisted narrative.');
    expect(brief).not.toHaveTextContent('Persisted question.');
    expect(container.textContent.indexOf('Sažetak predmeta'))
      .toBeLessThan(container.textContent.indexOf('Prilozi analize'));
    expect(screen.queryByText('Rezultat analize')).not.toBeInTheDocument();
    expect(screen.getByText('Persisted question.')).toBeInTheDocument();
    expect(screen.getByText('Persisted next step.')).toBeInTheDocument();
  });

  test('TU-1: lawyer-first section order on a complete run', async () => {
    useAnalysisRunDetail.mockReturnValue({
      run: {
        id: 'run-1',
        status: 'done',
        oib: '66124057408',
        result_text: 'Narativ.',
        result_json: {
          processedCases: [{
            groupMetadata: { selectedForReasoning: true },
            analysis: { coverage: { analyzed: 57, failed: 6, total: 63, coverageRatio: 0.9, complete: false, failedFiles: [], groundedClaims: 366, totalClaims: 375 } },
          }],
          clusterEvidencePackage: {
            analyses: [{
              id: 'analysis-1',
              fileName: 'Rješenje.pdf',
              sourceDocumentLinkId: 'link-1',
            }],
            documentLinks: [{ id: 'link-1', url: 'https://court.example.test/rjesenje.pdf', text: 'Rješenje.pdf' }],
            flows: { entries: [{ id: 'money-1', kind: 'amount', description: 'Tražbina.', sourceAmount: 100, sourceCurrency: 'EUR', amountEur: 100, grounded: true }] },
            reconciliation: { valueChanges: [] },
          },
          report: {
            schemaVersion: '1.0.0',
            narrative: 'Narativ.',
            findings: [{ text: 'Nalaz.', confidence: 'high', citations: [] }],
            timeline: [
              { date: '2025-01-01', description: 'Stari korak.' },
              { date: '2026-06-23', description: 'Najnoviji korak.' },
            ],
            conflicts: [{ finding: 'Sukob.', kind: 'arithmetic', source: 'reconciliation', sources: ['analysis-1'] }],
            openQuestions: [{ text: 'Pitanje.', kind: 'lifecycle', source: 'reconciliation' }],
            meta: {
              scope: { analysisStatus: 'partial', supported: [], blocked: [], blockingEvidence: [], degraded: [], corpus: {} },
              retrieval: { queries: [], results: [], metrics: { matchCount: 14 } },
              rerank: { rerankStatus: 'active', metrics: {} },
            },
          },
        },
      },
      events: [],
      loading: false,
      eventsLoading: false,
      error: '',
      isRunning: false,
      connectionMode: 'idle',
      lastUpdatedAt: '2026-02-27T12:00:00.000Z',
      refresh: vi.fn(),
    });

    const { container } = render(<AnalysisRunDetailPage />);
    const text = container.textContent;
    // Overview tab: coverage and scope lead the answer column; the reasoning
    // trace lives in the right rail.
    const order = [
      'Sažetak predmeta',
      'Pokrivenost analize',
      'Opseg analize',
      'Konflikti i pitanja',
      'Prilozi analize',
      'Telemetrija zaključivanja',
    ].map((heading) => ({ heading, index: text.indexOf(heading) }));
    for (const { heading, index } of order) {
      expect(index).toBeGreaterThanOrEqual(0);
    }
    const indexes = order.map((entry) => entry.index);
    expect([...indexes].sort((a, b) => a - b)).toEqual(indexes);
    expect(screen.getByRole('link', { name: 'Rješenje.pdf' })).toHaveAttribute(
      'href',
      'https://court.example.test/rjesenje.pdf',
    );
    expect(screen.getAllByText('Determinističko usklađivanje')).toHaveLength(2);

    // Flows tab shows financial/property entries
    fireEvent.click(screen.getByRole('tab', { name: /Tražbine i imovina/i }));
    await waitFor(() => {
      expect(screen.getAllByText('Novčane stavke').length).toBeGreaterThan(0);
    });

    // Timeline tab shows latest procedural step
    fireEvent.click(screen.getByRole('tab', { name: /Kronologija i spisi/i }));
    expect(screen.getByText('2026-06-23 — Najnoviji korak.')).toBeInTheDocument();
  });

  test('renders Predmet label for case-number query runs', () => {
    useAnalysisRunDetail.mockReturnValue({
      run: {
        id: 'run-1',
        status: 'done',
        oib: '12345678901',
        query_type: 'case_number',
        query_value: 'St-357/2013',
        result_text: 'Rezultat',
        result_json: { processedCases: [] },
      },
      events: [],
      loading: false,
      eventsLoading: false,
      error: '',
      isRunning: false,
      connectionMode: 'idle',
      lastUpdatedAt: '2026-02-27T12:00:00.000Z',
      refresh: vi.fn(),
    });

    render(<AnalysisRunDetailPage />);

    expect(screen.getByText('Predmet St-357/2013')).toBeInTheDocument();
  });

  test('renders Tekst label for text query runs', () => {
    useAnalysisRunDetail.mockReturnValue({
      run: {
        id: 'run-1',
        status: 'done',
        oib: '12345678901',
        query_type: 'text',
        query_value: 'adriatic osiguranje',
        result_text: 'Rezultat',
        result_json: { processedCases: [] },
      },
      events: [],
      loading: false,
      eventsLoading: false,
      error: '',
      isRunning: false,
      connectionMode: 'idle',
      lastUpdatedAt: '2026-02-27T12:00:00.000Z',
      refresh: vi.fn(),
    });

    render(<AnalysisRunDetailPage />);

    expect(screen.getByText('Tekst adriatic osiguranje')).toBeInTheDocument();
  });

  test('renders OIB label for explicit oib query runs', () => {
    useAnalysisRunDetail.mockReturnValue({
      run: {
        id: 'run-1',
        status: 'done',
        oib: '12345678901',
        query_type: 'oib',
        query_value: '12345678901',
        result_text: 'Rezultat',
        result_json: { processedCases: [] },
      },
      events: [],
      loading: false,
      eventsLoading: false,
      error: '',
      isRunning: false,
      connectionMode: 'idle',
      lastUpdatedAt: '2026-02-27T12:00:00.000Z',
      refresh: vi.fn(),
    });

    render(<AnalysisRunDetailPage />);

    expect(screen.getByText('OIB 12345678901')).toBeInTheDocument();
  });

  test('renders neutral Upit label for unknown query types', () => {
    useAnalysisRunDetail.mockReturnValue({
      run: {
        id: 'run-1',
        status: 'done',
        oib: '12345678901',
        query_type: 'unknown',
        query_value: 'nepoznato',
        result_text: 'Rezultat',
        result_json: { processedCases: [] },
      },
      events: [],
      loading: false,
      eventsLoading: false,
      error: '',
      isRunning: false,
      connectionMode: 'idle',
      lastUpdatedAt: '2026-02-27T12:00:00.000Z',
      refresh: vi.fn(),
    });

    render(<AnalysisRunDetailPage />);

    expect(screen.getByText('Upit nepoznato')).toBeInTheDocument();
    expect(screen.queryByText(/OIB nepoznato/)).toBeNull();
  });

  test('renders structured annex sections when report exists', () => {
    useAnalysisRunDetail.mockReturnValue({
      run: {
        id: 'run-1',
        status: 'done',
        oib: '12345678901',
        result_text: 'Legacy rezultat',
        result_json: {
          processedCases: [],
          report: {
            findings: [
              { claim: 'Utvrden je kontinuitet postupanja.', confidence: 'high' },
            ],
            timeline: [
              { date: '2026-01-10', event: 'Otvoren postupak.' },
            ],
            conflicts: [
              { description: 'Nesklad u navodu o datumu dospijeca.' },
            ],
          },
        },
      },
      events: [],
      loading: false,
      eventsLoading: false,
      error: '',
      isRunning: false,
      connectionMode: 'idle',
      lastUpdatedAt: '2026-02-27T12:00:00.000Z',
      refresh: vi.fn(),
    });

    render(<AnalysisRunDetailPage />);

    expect(screen.getByText('Nalazi')).toBeInTheDocument();
    expect(screen.getByText('Utvrden je kontinuitet postupanja.')).toBeInTheDocument();
    // TU-1: conflicts live in the merged severity-ranked risk list now.
    expect(screen.getByText('Konflikti i pitanja')).toBeInTheDocument();
    expect(screen.getByText('Nesklad u navodu o datumu dospijeca.')).toBeInTheDocument();

    // Chronology is owned by CaseTimeline in the Kronologija i spisi tab.
    fireEvent.click(screen.getByRole('tab', { name: /Kronologija i spisi/i }));
    expect(screen.getByTestId('case-timeline')).toBeInTheDocument();
    expect(screen.queryByText('Vremenska crta')).not.toBeInTheDocument();
    expect(screen.getByText('Otvoren postupak.')).toBeInTheDocument();
    expect(screen.getByText('10. sij 2026.')).toBeInTheDocument();
  });

  test('renders open questions section when report includes open_questions', () => {
    useAnalysisRunDetail.mockReturnValue({
      run: {
        id: 'run-1',
        status: 'done',
        oib: '12345678901',
        result_text: 'Legacy rezultat',
        result_json: {
          processedCases: [],
          report: {
            open_questions: [
              { question: 'Nedostaje datum dospijeća glavnog potraživanja.' },
            ],
          },
        },
      },
      events: [],
      loading: false,
      eventsLoading: false,
      error: '',
      isRunning: false,
      connectionMode: 'idle',
      lastUpdatedAt: '2026-02-27T12:00:00.000Z',
      refresh: vi.fn(),
    });

    render(<AnalysisRunDetailPage />);

    // TU-1: open questions render inside the merged risk list.
    expect(screen.getByText('Konflikti i pitanja')).toBeInTheDocument();
    expect(screen.getByText('Nedostaje datum dospijeća glavnog potraživanja.')).toBeInTheDocument();
  });

  test('shows robust empty and malformed item fallback states inside annex sections', () => {
    useAnalysisRunDetail.mockReturnValue({
      run: {
        id: 'run-1',
        status: 'done',
        oib: '12345678901',
        result_text: 'Legacy rezultat',
        result_json: {
          processedCases: [],
          report: {
            findings: [{ irrelevant: true }],
            timeline: [{ wrong: 'shape' }],
            conflicts: [{}],
            open_questions: [{}],
          },
        },
      },
      events: [],
      loading: false,
      eventsLoading: false,
      error: '',
      isRunning: false,
      connectionMode: 'idle',
      lastUpdatedAt: '2026-02-27T12:00:00.000Z',
      refresh: vi.fn(),
    });

    render(<AnalysisRunDetailPage />);

    expect(screen.getByText('Prilozi analize')).toBeInTheDocument();
    expect(screen.getAllByText('—').length).toBeGreaterThanOrEqual(2);
  });

  test('renders narrative fallback when report is missing', () => {
    useAnalysisRunDetail.mockReturnValue({
      run: {
        id: 'run-1',
        status: 'done',
        oib: '12345678901',
        result_text: '## Legacy nalaz\n\n- ključna točka',
        result_json: {
          processedCases: [],
        },
      },
      events: [],
      loading: false,
      eventsLoading: false,
      error: '',
      isRunning: false,
      connectionMode: 'idle',
      lastUpdatedAt: '2026-02-27T12:00:00.000Z',
      refresh: vi.fn(),
    });

    render(<AnalysisRunDetailPage />);

    expect(screen.getByText(/Legacy nalaz/)).toBeInTheDocument();
    expect(screen.getByTestId('react-markdown')).toHaveTextContent('ključna točka');
    expect(screen.queryByText('Prilozi analize')).not.toBeInTheDocument();
  });

  test('hides structured annex sections when report is missing', () => {
    useAnalysisRunDetail.mockReturnValue({
      run: {
        id: 'run-1',
        status: 'done',
        oib: '12345678901',
        result_text: 'Samo legacy markdown',
        result_json: {
          processedCases: [],
        },
      },
      events: [],
      loading: false,
      eventsLoading: false,
      error: '',
      isRunning: false,
      connectionMode: 'idle',
      lastUpdatedAt: '2026-02-27T12:00:00.000Z',
      refresh: vi.fn(),
    });

    render(<AnalysisRunDetailPage />);

    expect(screen.queryByText('Nalazi')).not.toBeInTheDocument();
    expect(screen.queryByTestId('case-timeline')).not.toBeInTheDocument();
    expect(screen.queryByText('Konflikti')).not.toBeInTheDocument();
  });

  test('renders citation rows for findings and timeline with copy-friendly source text and links', () => {
    useAnalysisRunDetail.mockReturnValue({
      run: {
        id: 'run-1',
        status: 'done',
        oib: '12345678901',
        result_text: 'Legacy rezultat',
        result_json: {
          processedCases: [],
          report: {
            findings: [
              {
                claim: 'Utvrden je kontinuitet postupanja.',
                citations: [
                  {
                    source: 'Stecajni spis',
                    fileName: 'Rjesenje.pdf',
                    page: '3',
                    url: 'https://example.com/rjesenje.pdf',
                  },
                ],
              },
            ],
            timeline: [
              {
                event: 'Otvoren postupak.',
                citations: [
                  {
                    source: 'Objava',
                    location: 'odlomak 2',
                  },
                ],
              },
            ],
          },
        },
      },
      events: [],
      loading: false,
      eventsLoading: false,
      error: '',
      isRunning: false,
      connectionMode: 'idle',
      lastUpdatedAt: '2026-02-27T12:00:00.000Z',
      refresh: vi.fn(),
    });

    render(<AnalysisRunDetailPage />);

    expect(screen.getAllByTestId('citation-list').length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText('Stecajni spis | Rjesenje.pdf | str. 3')).toBeInTheDocument();
    const sourceLink = screen.getByRole('link', { name: /Otvori izvor/ });
    expect(sourceLink).toHaveAttribute('href', 'https://example.com/rjesenje.pdf');
    expect(sourceLink).toHaveAccessibleName(/Stecajni spis/);
    expect(sourceLink).toHaveAccessibleName(/str\. 3/);

    fireEvent.click(screen.getByRole('tab', { name: /Kronologija i spisi/i }));
    expect(screen.getByText('Objava | odlomak 2')).toBeInTheDocument();
  });

  test('handles invalid citation arrays safely', () => {
    useAnalysisRunDetail.mockReturnValue({
      run: {
        id: 'run-1',
        status: 'done',
        oib: '12345678901',
        result_text: 'Legacy rezultat',
        result_json: {
          processedCases: [],
          report: {
            findings: [
              {
                claim: 'Nalaz bez valjanih citata.',
                citations: [null, {}, { source: '' }],
              },
            ],
          },
        },
      },
      events: [],
      loading: false,
      eventsLoading: false,
      error: '',
      isRunning: false,
      connectionMode: 'idle',
      lastUpdatedAt: '2026-02-27T12:00:00.000Z',
      refresh: vi.fn(),
    });

    render(<AnalysisRunDetailPage />);

    expect(screen.getByText('Nalaz bez valjanih citata.')).toBeInTheDocument();
    expect(screen.queryAllByTestId('citation-list')).toHaveLength(0);
  });

  test('M-09: citations expand into the retrieval that surfaced them', () => {
    useAnalysisRunDetail.mockReturnValue({
      run: {
        id: 'run-1',
        status: 'done',
        oib: '12345678901',
        result_text: 'Narativ',
        result_json: {
          processedCases: [],
          report: {
            findings: [
              {
                claim: 'Utvrđena tražbina od 10.000 EUR.',
                citations: [
                  {
                    source: 'doc-1',
                    fileName: 'Rjesenje.pdf',
                    retrievedBy: [
                      {
                        queryId: 'planned-trazbina',
                        queryText: 'trazbina Kerum dug',
                        queryPurpose: 'trazbina',
                        planned: true,
                        score: 4.2,
                        reasons: ['token:trazbina', 'anchor:St-2/2013'],
                      },
                    ],
                  },
                ],
              },
            ],
          },
        },
      },
      events: [],
      loading: false,
      eventsLoading: false,
      error: '',
      isRunning: false,
      connectionMode: 'idle',
      lastUpdatedAt: '2026-02-27T12:00:00.000Z',
      refresh: vi.fn(),
    });

    render(<AnalysisRunDetailPage />);

    // A native <details> keeps its content in the DOM and reveals it on
    // activation, so the meaningful assertion is the open state, not absence.
    const summary = screen.getByText(/Zašto je dohvaćeno \(1\)/);
    const disclosure = summary.closest('details');
    expect(disclosure).not.toBeNull();
    expect(disclosure.open).toBe(false);

    fireEvent.click(summary);
    expect(disclosure.open).toBe(true);
    expect(screen.getByText('trazbina Kerum dug')).toBeInTheDocument();
    expect(screen.getByText(/token:trazbina/)).toBeInTheDocument();
  });

  test('renders annex sections for backend-native report shapes (string open questions, finding/reason conflicts)', () => {
    useAnalysisRunDetail.mockReturnValue({
      run: {
        id: 'run-1',
        status: 'done',
        oib: '12345678901',
        result_text: 'Narativ',
        result_json: {
          processedCases: [],
          report: {
            schemaVersion: '1.0.0',
            narrative: 'Narativ',
            findings: [{ id: 'f1', text: 'Utvrdena aktivna parnica.', confidence: 'high', citations: [] }],
            openQuestions: ['Nedostaje datum dospijeća glavnog potraživanja.'],
            nextSteps: ['Podnijeti tužbu.'],
            conflicts: [{ finding: 'Nesklad datuma.', reason: 'Dva različita datuma u dokumentima.' }],
          },
        },
      },
      events: [],
      loading: false,
      eventsLoading: false,
      error: '',
      isRunning: false,
      connectionMode: 'idle',
      lastUpdatedAt: '2026-02-27T12:00:00.000Z',
      refresh: vi.fn(),
    });

    render(<AnalysisRunDetailPage />);

    expect(screen.getByText('Utvrdena aktivna parnica.')).toBeInTheDocument();
    expect(screen.getByText('Nedostaje datum dospijeća glavnog potraživanja.')).toBeInTheDocument();
    expect(screen.getByText('Dva različita datuma u dokumentima.')).toBeInTheDocument();
  });

  test('TU-1: conflicts and open questions merge into one severity-ranked risk list', () => {
    useAnalysisRunDetail.mockReturnValue({
      run: {
        id: 'run-1',
        status: 'done',
        oib: '12345678901',
        result_text: 'Narativ',
        result_json: {
          processedCases: [],
          report: {
            schemaVersion: '1.0.0',
            narrative: 'Narativ',
            findings: [],
            conflicts: [
              { finding: 'Različiti iznosi za istu namjenu (EUR): 1,200 vs 2,500.', kind: 'arithmetic', source: 'reconciliation' },
              { finding: 'Model sumnja na nedosljednost datuma.', reason: 'Provjeriti.', kind: 'verification', source: 'verification' },
            ],
            openQuestions: [
              { text: 'Tražbina se pojavljuje bez lanca — isti postupak?', source: 'reconciliation', kind: 'lifecycle' },
              'Treba li pratiti rok za žalbu?',
            ],
          },
        },
      },
      events: [],
      loading: false,
      eventsLoading: false,
      error: '',
      isRunning: false,
      connectionMode: 'idle',
      lastUpdatedAt: '2026-02-27T12:00:00.000Z',
      refresh: vi.fn(),
    });

    render(<AnalysisRunDetailPage />);

    // One merged surface with per-item kind tags instead of provenance groups.
    expect(screen.getByText('Konflikti i pitanja')).toBeInTheDocument();
    expect(screen.queryByText('Utvrđeno kodom — aritmetička nepodudaranja')).not.toBeInTheDocument();
    expect(screen.queryByText('Životni ciklus tražbina — nerazriješena pitanja')).not.toBeInTheDocument();
    expect(screen.getByText('Aritmetika')).toBeInTheDocument();
    expect(screen.getByText('Životni ciklus tražbine')).toBeInTheDocument();
    expect(screen.getByText(/Različiti iznosi za istu namjenu/)).toBeInTheDocument();
    expect(screen.getByText(/Tražbina se pojavljuje bez lanca/)).toBeInTheDocument();
  });

  test('renders a transparent error banner with the persisted friendly message for failed runs', () => {
    useAnalysisRunDetail.mockReturnValue({
      run: {
        id: 'run-1',
        status: 'error',
        oib: '12345678901',
        error: 'Analiza nije uspjela tijekom faze analize i sintetiziranja izvješća. Dnevni limit AI analize je iscrpljen.',
        result_text: '',
        result_json: { processedCases: [] },
      },
      events: [],
      loading: false,
      eventsLoading: false,
      error: '',
      isRunning: false,
      connectionMode: 'idle',
      lastUpdatedAt: '2026-02-27T12:00:00.000Z',
      refresh: vi.fn(),
    });

    render(<AnalysisRunDetailPage />);

    expect(
      screen.getByText(/Analiza nije uspjela tijekom faze analize i sintetiziranja izvješća\./)
    ).toBeInTheDocument();
  });

  test('does not duplicate the banner when the hook-level error is also present', () => {
    useAnalysisRunDetail.mockReturnValue({
      run: {
        id: 'run-1',
        status: 'error',
        oib: '12345678901',
        error: 'Analiza nije uspjela tijekom faze analize i sintetiziranja izvješća.',
        result_text: '',
        result_json: { processedCases: [] },
      },
      events: [],
      loading: false,
      eventsLoading: false,
      error: 'Mrežna greška pri učitavanju detalja analize.',
      isRunning: false,
      connectionMode: 'idle',
      lastUpdatedAt: '2026-02-27T12:00:00.000Z',
      refresh: vi.fn(),
    });

    render(<AnalysisRunDetailPage />);

    expect(screen.queryByText(/Analiza nije uspjela/)).not.toBeInTheDocument();
    expect(screen.getByText(/Mrežna greška pri učitavanju/)).toBeInTheDocument();
  });

  test('renders partial discovery results alongside the error when an errored run carries result_json', () => {
    useAnalysisRunDetail.mockReturnValue({
      run: {
        id: 'run-1',
        status: 'error',
        oib: '12345678901',
        error: 'Analiza nije uspjela tijekom faze analize i sintetiziranja izvješća. Djelomični rezultati su sačuvani i prikazani su niže na ovoj stranici.',
        result_text: '',
        result_json: {
          processedCases: [
            {
              caseResult: {
                title: 'Objava 14/2026 - Stecaj duznika',
                caseNumber: 'St-357/2013',
                detailLink: 'https://e-oglasna.pravosudje.hr/objave/128734',
              },
            },
          ],
          discoverySummary: {
            reasoningClusterId: 'St-357/2013',
            capturedDistinctCaseCount: 1,
          },
        },
      },
      events: [],
      loading: false,
      eventsLoading: false,
      error: '',
      isRunning: false,
      connectionMode: 'idle',
      lastUpdatedAt: '2026-02-27T12:00:00.000Z',
      refresh: vi.fn(),
    });

    render(<AnalysisRunDetailPage />);

    expect(screen.getByText(/Djelomični rezultati su sačuvani/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: /Kronologija i spisi/i }));
    fireEvent.click(screen.getByRole('button', { name: /Povezane objave/i }));
    expect(screen.getByText('Objava 14/2026 - Stecaj duznika')).toBeInTheDocument();
    expect(screen.getAllByText('St-357/2013').length).toBeGreaterThan(0);
  });

  test('shows an error-aware result empty state when an errored run has no partial result_text', () => {
    useAnalysisRunDetail.mockReturnValue({
      run: {
        id: 'run-1',
        status: 'error',
        oib: '12345678901',
        error: 'Analiza nije uspjela tijekom faze preuzimanja dokumenata.',
        result_text: '',
        result_json: { processedCases: [] },
      },
      events: [],
      loading: false,
      eventsLoading: false,
      error: '',
      isRunning: false,
      connectionMode: 'idle',
      lastUpdatedAt: '2026-02-27T12:00:00.000Z',
      refresh: vi.fn(),
    });

    render(<AnalysisRunDetailPage />);

    expect(
      screen.getByText(/Rezultat analize nije dostupan jer obrada nije uspješno dovršena\./)
    ).toBeInTheDocument();
  });

  test('renders secondary clusters from result_json with identity badges', () => {
    useAnalysisRunDetail.mockReturnValue({
      run: {
        id: 'run-1',
        status: 'done',
        oib: '12345678901',
        result_text: 'Rezultat',
        result_json: {
          processedCases: [],
          secondaryClusters: [
            {
              clusterId: 'Povrv-297/2020',
              caseNumber: 'Povrv-297/2020',
              entryCount: 4,
              documentCount: 3,
              participantNames: ['KERUM d.o.o.'],
              identityConsistency: 'consistent',
              acquisitionProvenance: [{ mode: 'search-window' }],
            },
            {
              clusterId: 'P-170/2023',
              caseNumber: 'P-170/2023',
              entryCount: 2,
              documentCount: 0,
              participantNames: ['Nepoznato'],
              identityConsistency: 'unresolved',
              acquisitionProvenance: [{ mode: 'search-window' }],
            },
          ],
        },
      },
      events: [],
      loading: false,
      eventsLoading: false,
      error: '',
      isRunning: false,
      connectionMode: 'idle',
      lastUpdatedAt: '2026-02-27T12:00:00.000Z',
      refresh: vi.fn(),
    });

    render(<AnalysisRunDetailPage />);

    fireEvent.click(screen.getByRole('tab', { name: /Kronologija i spisi/i }));
    expect(screen.getByText('Ostali pronađeni predmeti')).toBeInTheDocument();
    expect(screen.getByText('Povrv-297/2020')).toBeInTheDocument();
    expect(screen.getByText('P-170/2023')).toBeInTheDocument();
    expect(screen.getByText('Identičan subjekt')).toBeInTheDocument();
    expect(screen.getByText('Nepotvrđena identifikacija')).toBeInTheDocument();
    expect(screen.getByText('2 predmeta')).toBeInTheDocument();
  });

  test('falls back to discoverySummary.clusters when secondaryClusters is absent', () => {
    useAnalysisRunDetail.mockReturnValue({
      run: {
        id: 'run-1',
        status: 'done',
        oib: '12345678901',
        result_text: 'Rezultat',
        result_json: {
          processedCases: [],
          discoverySummary: {
            clusters: [
              { clusterId: 'ST-100/2023', selectedForReasoning: true, entryCount: 5, documentCount: 5 },
              { clusterId: 'ST-200/2021', selectedForReasoning: false, entryCount: 3, documentCount: 1 },
            ],
          },
        },
      },
      events: [],
      loading: false,
      eventsLoading: false,
      error: '',
      isRunning: false,
      connectionMode: 'idle',
      lastUpdatedAt: '2026-02-27T12:00:00.000Z',
      refresh: vi.fn(),
    });

    render(<AnalysisRunDetailPage />);

    fireEvent.click(screen.getByRole('tab', { name: /Kronologija i spisi/i }));
    expect(screen.getByText('Ostali pronađeni predmeti')).toBeInTheDocument();
    expect(screen.getByText('ST-200/2021')).toBeInTheDocument();
    expect(screen.queryByText('ST-100/2023')).not.toBeInTheDocument();
  });

  test('hides the secondary-clusters section entirely for a single-cluster run', () => {
    useAnalysisRunDetail.mockReturnValue({
      run: {
        id: 'run-1',
        status: 'done',
        oib: '12345678901',
        result_text: 'Rezultat',
        result_json: {
          processedCases: [],
          secondaryClusters: [],
          discoverySummary: {
            capturedDistinctCaseCount: 1,
            reasoningClusterId: 'ST-2/2013',
            recommendedPrimaryClusterId: 'ST-2/2013',
            secondaryClusterIds: [],
            clusters: [
              { clusterId: 'ST-2/2013', selectedForReasoning: true, entryCount: 50, documentCount: 50 },
            ],
          },
        },
      },
      events: [],
      loading: false,
      eventsLoading: false,
      error: '',
      isRunning: false,
      connectionMode: 'idle',
      lastUpdatedAt: '2026-02-27T12:00:00.000Z',
      refresh: vi.fn(),
    });

    render(<AnalysisRunDetailPage />);

    expect(screen.queryByText('Ostali pronađeni predmeti')).not.toBeInTheDocument();
    expect(screen.queryByText('2 predmeta')).not.toBeInTheDocument();
  });

  test('renders the analysis coverage banner with failed document counts', () => {
    useAnalysisRunDetail.mockReturnValue({
      run: {
        id: 'run-1',
        status: 'done',
        oib: '12345678901',
        result_text: 'Rezultat',
        result_json: {
          processedCases: [
            {
              caseResult: { caseNumber: 'ST-700/2024' },
              groupMetadata: { selectedForReasoning: true },
                analysis: {
                  coverage: {
                    analyzed: 2,
                    failed: 1,
                    total: 3,
                    coverageRatio: 0.67,
                    complete: false,
                    failedFiles: [
                      {
                        fileName: 'doc3.pdf',
                        // Backend-classified shape: stable code + Croatian reason.
                        code: 'daily-quota',
                        reason: 'Dnevni limit AI analize je iscrpljen. Pokušajte ponovno sutra.',
                      },
                    ],
                  },
                },
            },
          ],
        },
      },
      events: [],
      loading: false,
      eventsLoading: false,
      error: '',
      isRunning: false,
      connectionMode: 'idle',
      lastUpdatedAt: '2026-02-27T12:00:00.000Z',
      refresh: vi.fn(),
    });

    render(<AnalysisRunDetailPage />);

    expect(screen.getByText('Pokrivenost analize')).toBeInTheDocument();
    expect(screen.getByText(/2 od 3 dokumenata/)).toBeInTheDocument();
    expect(screen.getByText(/2 od 3 dokumenata · 1 nije uspjelo/)).toBeInTheDocument();
    expect(screen.getByText(/doc3\.pdf/)).toBeInTheDocument();
    // The classified Croatian reason surfaces — never the raw technical message.
    expect(screen.getByText(/Dnevni limit AI analize je iscrpljen/)).toBeInTheDocument();
    expect(screen.queryByText(/timed out after/)).not.toBeInTheDocument();
  });

  test('renders the token usage summary from run.token_usage', () => {
    useAnalysisRunDetail.mockReturnValue({
      run: {
        id: 'run-1',
        status: 'done',
        oib: '12345678901',
        result_text: 'Rezultat',
        result_json: { processedCases: [] },
        token_usage: { inputTokens: 100, outputTokens: 40, totalTokens: 140, calls: 3 },
      },
      events: [],
      loading: false,
      eventsLoading: false,
      error: '',
      isRunning: false,
      connectionMode: 'idle',
      lastUpdatedAt: '2026-02-27T12:00:00.000Z',
      refresh: vi.fn(),
    });

    render(<AnalysisRunDetailPage />);

    expect(screen.getByText('Potrošnja tokena')).toBeInTheDocument();
    expect(screen.getByText('100')).toBeInTheDocument();
    expect(screen.getByText('40')).toBeInTheDocument();
    expect(screen.getByText('140')).toBeInTheDocument();
    expect(screen.getByText(/3 poziva/)).toBeInTheDocument();
  });

  test('hides the token usage summary when no usage is present', () => {
    useAnalysisRunDetail.mockReturnValue({
      run: {
        id: 'run-1',
        status: 'done',
        oib: '12345678901',
        result_text: 'Rezultat',
        result_json: { processedCases: [] },
      },
      events: [],
      loading: false,
      eventsLoading: false,
      error: '',
      isRunning: false,
      connectionMode: 'idle',
      lastUpdatedAt: '2026-02-27T12:00:00.000Z',
      refresh: vi.fn(),
    });

    render(<AnalysisRunDetailPage />);

    expect(screen.queryByText('Potrošnja tokena')).not.toBeInTheDocument();
  });
});

describe('AnalysisRunDetailPage report retry', () => {
  const baseRun = {
    id: 'run-1',
    status: 'done',
    oib: '12345678901',
    result_text: 'fallback',
    result_json: {
      comparativeAnalysis: 'fallback',
      report: null,
      reportError: 'boom',
      clusterEvidencePackage: { clusterId: 'ST-2/2013' },
    },
  };

  beforeEach(() => {
    vi.clearAllMocks();
    window.history.replaceState({}, '', '/dashboard/runs/run-1');
    useAnalysisEvents.mockReturnValue({
      timeline: [],
      stages: [],
      activity: [],
      isErrored: false,
      headerCounter: null,
      counterKnown: false,
    });
  });

  function mockDetail(run, isRunning = false) {
    useAnalysisRunDetail.mockReturnValue({
      run,
      events: [],
      loading: false,
      eventsLoading: false,
      error: '',
      isRunning,
      connectionMode: 'idle',
      lastUpdatedAt: '2026-02-27T12:00:00.000Z',
      refresh: vi.fn(),
    });
  }

  test('offers a retry when the report is missing but evidence is stored', () => {
    mockDetail(baseRun);
    render(<AnalysisRunDetailPage />);

    expect(screen.getByRole('button', { name: 'Ponovi izradu izvještaja' })).toBeInTheDocument();
  });

  test('hides the retry when a report already exists', () => {
    mockDetail({
      ...baseRun,
      result_json: { ...baseRun.result_json, report: { findings: [] }, reportError: null },
    });
    render(<AnalysisRunDetailPage />);

    expect(screen.queryByRole('button', { name: 'Ponovi izradu izvještaja' })).not.toBeInTheDocument();
  });

  test('hides the retry while the run is still in flight', () => {
    mockDetail(baseRun, true);
    render(<AnalysisRunDetailPage />);

    expect(screen.queryByRole('button', { name: 'Ponovi izradu izvještaja' })).not.toBeInTheDocument();
  });

  test('posts to the retry endpoint and refreshes on success', async () => {
    const refresh = vi.fn();
    retryAnalysisReport.mockResolvedValue({ run: baseRun });
    useAnalysisRunDetail.mockReturnValue({
      run: baseRun,
      events: [],
      loading: false,
      eventsLoading: false,
      error: '',
      isRunning: false,
      connectionMode: 'idle',
      lastUpdatedAt: '2026-02-27T12:00:00.000Z',
      refresh,
    });
    render(<AnalysisRunDetailPage />);

    fireEvent.click(screen.getByRole('button', { name: 'Ponovi izradu izvještaja' }));

    await waitFor(() => {
      expect(retryAnalysisReport).toHaveBeenCalledWith('run-1');
      expect(refresh).toHaveBeenCalled();
    });
  });

  test('shows the server error inline when the retry fails', async () => {
    retryAnalysisReport.mockRejectedValue(new Error('Analiza nije uspjela.'));
    mockDetail(baseRun);
    render(<AnalysisRunDetailPage />);

    fireEvent.click(screen.getByRole('button', { name: 'Ponovi izradu izvještaja' }));

    await waitFor(() => {
      expect(screen.getByText('Analiza nije uspjela.')).toBeInTheDocument();
    });
  });

  test('renders deterministic_fallback warning callout with primary AI upgrade button', async () => {
    retryAnalysisReport.mockResolvedValue({ run: baseRun });
    const fallbackRun = {
      ...baseRun,
      status: 'partial',
      result_json: {
        ...baseRun.result_json,
        report: {
          generationMode: 'deterministic_fallback',
          fallbackReason: 'OpenRouter krediti su privremeno iscrpljeni (HTTP 402).',
          narrative: 'Deterministički sažetak.',
          findings: [],
        },
      },
    };
    mockDetail(fallbackRun);
    render(<AnalysisRunDetailPage />);

    expect(screen.getByText('Prikazan je deterministički sažetak ($0)')).toBeInTheDocument();
    expect(screen.getByText('Kredit OpenRoutera je iscrpljen. Nadopunite kredit pa odaberite „Izradi potpuni AI izvještaj”.')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Izradi potpuni AI izvještaj' }));
    await waitFor(() => {
      expect(retryAnalysisReport).toHaveBeenCalledWith('run-1');
    });
  });

  test('supports 5-tab navigation, ?tab= deep link, and Ispis sažetka print action', () => {
    window.history.replaceState({}, '', '/dashboard/runs/run-1?tab=search');
    const printSpy = vi.spyOn(window, 'print').mockImplementation(() => {});
    mockDetail(baseRun);

    render(<AnalysisRunDetailPage />);
    expect(screen.getByTestId('docket-search-panel')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('tab', { name: 'Stranke i vjerovnici' }));
    expect(screen.getByTestId('entities-explorer')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Ispis sažetka' }));
    expect(printSpy).toHaveBeenCalledTimes(1);
    printSpy.mockRestore();
  });

  test('offers report retry for discovery_only scope runs', () => {
    mockDetail({
      ...baseRun,
      status: 'partial',
      result_json: {
        ...baseRun.result_json,
        report: {
          narrative: 'Samo otkrivanje.',
          findings: [],
          meta: {
            scope: { analysisStatus: 'discovery_only' },
          },
        },
      },
    });
    render(<AnalysisRunDetailPage />);

    expect(screen.getByRole('button', { name: 'Ponovi izradu izvještaja' })).toBeInTheDocument();
  });

  test('hides report retry for errored runs with 0 analyzed documents and no fallback report', () => {
    mockDetail({
      ...baseRun,
      status: 'error',
      error: 'Preuzimanje dokumenata nije uspjelo.',
      result_json: {
        ...baseRun.result_json,
        processedCases: [
          {
            groupMetadata: { selectedForReasoning: true },
            analysis: { coverage: { analyzed: 0, failed: 3, total: 3 } },
          },
        ],
        report: null,
      },
    });
    render(<AnalysisRunDetailPage />);

    expect(screen.queryByRole('button', { name: 'Ponovi izradu izvještaja' })).not.toBeInTheDocument();
  });

  test('offers report retry for errored runs when at least 1 document was analyzed', () => {
    mockDetail({
      ...baseRun,
      status: 'error',
      error: 'Sinteza izvještaja nije uspjela.',
      result_json: {
        ...baseRun.result_json,
        processedCases: [
          {
            groupMetadata: { selectedForReasoning: true },
            analysis: { coverage: { analyzed: 2, failed: 1, total: 3 } },
          },
        ],
        report: null,
      },
    });
    render(<AnalysisRunDetailPage />);

    expect(screen.getByRole('button', { name: 'Ponovi izradu izvještaja' })).toBeInTheDocument();
  });

  test('uses SQLite /parties total on Tab 2 badge and flows.count (not factLedgerCount) on Tab 3 badge', async () => {
    getRunParties.mockResolvedValue({
      parties: [
        {
          partyId: 'oib:11111111111',
          canonicalName: 'Puni Vjerovnik d.o.o.',
          oib: '11111111111',
          roles: ['vjerovnik'],
          aliases: ['Puni Vjerovnik d.o.o.'],
          activeClaimTotalEur: 9000,
          factCount: 5,
        },
      ],
      total: 1296,
    });

    mockDetail({
      ...baseRun,
      result_json: {
        ...baseRun.result_json,
        canonicalParties: Array.from({ length: 60 }, (_, idx) => ({
          canonicalPartyId: `p-${idx}`,
          name: `Preview Stranka ${idx}`,
          roles: ['vjerovnik'],
        })),
        clusterEvidencePackage: {
          clusterId: 'ST-2/2013',
          factLedgerCount: 412,
          flows: {
            count: 310,
            entries: Array.from({ length: 25 }, (_, idx) => ({
              id: `flow-${idx}`,
              kind: 'amount',
              description: `Stavka ${idx}`,
              amountEur: 100,
              grounded: true,
            })),
          },
        },
      },
    });

    render(<AnalysisRunDetailPage />);

    await waitFor(() => {
      expect(screen.getByRole('tab', { name: /Stranke i vjerovnici\s*1296/i })).toBeInTheDocument();
    });
    expect(screen.getByRole('tab', { name: /Tražbine i imovina\s*310/i })).toBeInTheDocument();
    expect(screen.queryByRole('tab', { name: /Tražbine i imovina\s*412/i })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('tab', { name: /Stranke i vjerovnici/i }));
    expect(screen.getByText('Puni Vjerovnik d.o.o.')).toBeInTheDocument();
    expect(screen.queryByText('Preview Stranka 0')).not.toBeInTheDocument();
  });

  test('uses SQLite kindCounts on Tab 3 badge and enables Tab 3 even when flows.entries is empty', async () => {
    const { getRunFacts } = await import('../../../lib/apiClient');
    getRunFacts.mockResolvedValue({
      facts: [
        {
          id: 'f-prop-1',
          kind: 'property',
          description: 'Čestica 123/4 k.o. Split',
          valueEur: 150000,
          grounded: true,
          docId: 'doc-1',
        },
      ],
      total: 155,
      kindCounts: { amount: 120, property: 35 },
    });

    mockDetail({
      ...baseRun,
      result_json: {
        ...baseRun.result_json,
        clusterEvidencePackage: {
          clusterId: 'ST-2/2013',
          factLedgerCount: 999,
          flows: { count: 0, entries: [] },
        },
      },
    });

    render(<AnalysisRunDetailPage />);

    await waitFor(() => {
      expect(screen.getByRole('tab', { name: /Tražbine i imovina\s*155/i })).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole('tab', { name: /Tražbine i imovina/i }));
    await waitFor(() => {
      expect(screen.getByText('Čestica 123/4 k.o. Split')).toBeInTheDocument();
    });
  });

  test('falls back to canonicalParties.length on Tab 2 badge and flows.count on Tab 3 badge', () => {
    getRunParties.mockResolvedValue({ parties: [], total: 0 });
    mockDetail({
      ...baseRun,
      result_json: {
        ...baseRun.result_json,
        canonicalParties: [
          { canonicalPartyId: 'p-1', name: 'Mock Stranka 1', roles: ['dužnik'] },
          { canonicalPartyId: 'p-2', name: 'Mock Stranka 2', roles: ['vjerovnik'] },
        ],
        clusterEvidencePackage: {
          clusterId: 'ST-2/2013',
          flows: {
            count: 84,
            entries: [{ id: 'flow-1', kind: 'amount', description: 'Stavka 1', amountEur: 50 }],
          },
        },
      },
    });

    render(<AnalysisRunDetailPage />);

    expect(screen.getByRole('tab', { name: /Stranke i vjerovnici\s*2/i })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: /Tražbine i imovina\s*84/i })).toBeInTheDocument();
  });

  test('displays skippedNoise separately from failed files in coverage banner', () => {
    mockDetail({
      ...baseRun,
      result_json: {
        ...baseRun.result_json,
        processedCases: [
          {
            groupMetadata: { selectedForReasoning: true },
            analysis: {
              coverage: {
                analyzed: 740,
                skippedNoise: 12,
                skippedNoiseFiles: [{ fileName: 'Potvrda_dostave.pdf', docId: 'doc-noise-1', reason: 'Prilog bez sadržaja' }],
                failed: 1,
                failedFiles: [{ fileName: 'Osteceni.pdf', docId: 'doc-fail-1', reason: 'Nečitljiv PDF' }],
                total: 753,
                coverageRatio: 1,
              },
            },
          },
        ],
      },
    });

    render(<AnalysisRunDetailPage />);

    expect(screen.getByText(/740 od 753 dokumenata · 12 preskočeno priloga · 1 nije uspjelo/)).toBeInTheDocument();
    expect(screen.getByText('Preskočeni prilozi (1)')).toBeInTheDocument();
    expect(screen.getByText('Dokumenti koji nisu analizirani (1)')).toBeInTheDocument();
  });
});
