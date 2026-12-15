import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import OuterCataloguePanel from '../OuterCataloguePanel';
import PartiesDirectoryPanel from '../PartiesDirectoryPanel';
import * as apiClient from '../../../lib/apiClient';

vi.mock('../../../lib/apiClient', async () => {
  const actual = await vi.importActual('../../../lib/apiClient');
  return {
    ...actual,
    getRunCatalogDocuments: vi.fn(),
    getRunRevisions: vi.fn(),
    getRunParties: vi.fn(),
  };
});

describe('OuterCataloguePanel & PartiesDirectoryPanel [R382-019]', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('renders revision diff delta badges, catalog documents, and triggers EvidenceDrawer on click', async () => {
    apiClient.getRunRevisions.mockResolvedValue({
      revisionDiffs: [
        {
          id: 'diff-1',
          docId: 'doc-v2',
          baseDocId: 'doc-v1',
          trackKey: 'track:dioba:4 St-2/2013:zavrsna:I_visi_red',
          diff: { delta: { rateBefore: 1.23, rateAfter: 1.20 } },
        },
      ],
      edges: [
        { id: 'edge-1', fromDocId: 'doc-v2', toDocId: 'doc-v1', edgeType: 'amends' },
      ],
      currentState: [],
      total: 1,
    });
    apiClient.getRunCatalogDocuments.mockResolvedValue({
      documents: [
        {
          docId: 'doc-v2',
          fileName: 'Diobeni popis v2.pdf',
          filingReference: '4 St-2/2013-747',
          trackKey: 'track:dioba:4 St-2/2013:zavrsna:I_visi_red',
          docLane: 'creditor_schedule',
          date: '2025-02-19',
          isActiveHead: true,
        },
      ],
      total: 1,
    });

    const onOpenEvidence = vi.fn();
    render(<OuterCataloguePanel runId="run-1" onOpenEvidence={onOpenEvidence} />);

    await waitFor(() => {
      expect(screen.getByText('1,23% → 1,2%')).toBeInTheDocument();
    });
    expect(screen.getByText('Diobeni popis v2.pdf')).toBeInTheDocument();
    expect(screen.getByText('Aktivna verzija')).toBeInTheDocument();

    const trackSpans = screen.getAllByTitle('track:dioba:4 St-2/2013:zavrsna:I_visi_red');
    expect(trackSpans).toHaveLength(2);
    expect(trackSpans.some((span) => span.className.includes('truncate'))).toBe(true);
    expect(trackSpans.every((span) => span.textContent.includes('Završna dioba'))).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: 'Otvori dokaz' }));
    expect(onOpenEvidence).toHaveBeenCalledWith(expect.objectContaining({
      docId: 'doc-v2',
      sourceId: 'doc-v2',
    }));

    fireEvent.click(screen.getByRole('button', { name: 'Izvor' }));
    expect(onOpenEvidence).toHaveBeenCalledWith(expect.objectContaining({
      docId: 'doc-v2',
      fileName: 'Diobeni popis v2.pdf',
      caseNumber: '4 St-2/2013-747',
    }));
  });

  it('renders baseFileName/fileName, change-count summary, and passes firstChunkId + quote to onOpenEvidence', async () => {
    apiClient.getRunRevisions.mockResolvedValue({
      revisionDiffs: [
        {
          id: 'diff-2',
          docId: 'abcdef1234567890',
          baseDocId: '1234567890abcdef',
          trackKey: 'track:dioba:St-2/2013',
          diff: {
            baseFileName: 'Nacrt diobe v1.pdf',
            fileName: 'Ispravak diobe v2.pdf',
            changes: [
              { field: 'amount', after: { quote: 'Utvrđuje se iznos 15.000,00 EUR' } },
              { field: 'rank', after: { quote: 'Viši isplatni red' } },
            ],
          },
        },
      ],
      edges: [
        { id: 'edge-2', fromDocId: 'abcdef1234567890', toDocId: '1234567890abcdef', edgeType: 'amends' },
      ],
      currentState: [],
      total: 1,
    });
    apiClient.getRunCatalogDocuments.mockResolvedValue({
      documents: [
        {
          docId: 'abcdef1234567890',
          firstChunkId: 'chunk-first-99',
          fileName: 'Ispravak diobe v2.pdf',
          filingReference: '4 St-2/2013-800',
          trackKey: 'track:dioba:St-2/2013',
          docLane: 'creditor_schedule',
          date: '2025-03-01',
          isActiveHead: true,
        },
      ],
      total: 1,
    });

    const onOpenEvidence = vi.fn();
    render(<OuterCataloguePanel runId="run-2" onOpenEvidence={onOpenEvidence} />);

    await waitFor(() => {
      expect(screen.getByText('2 promjena u stavkama')).toBeInTheDocument();
    });
    expect(screen.getByText('Nacrt diobe v1.pdf')).toBeInTheDocument();
    expect(screen.getAllByText('Ispravak diobe v2.pdf').length).toBeGreaterThanOrEqual(2);

    fireEvent.click(screen.getByRole('button', { name: 'Otvori dokaz' }));
    expect(onOpenEvidence).toHaveBeenCalledWith(expect.objectContaining({
      docId: 'abcdef1234567890',
      fileName: 'Ispravak diobe v2.pdf',
      quote: 'Utvrđuje se iznos 15.000,00 EUR',
    }));

    fireEvent.click(screen.getByRole('button', { name: 'Izvor' }));
    expect(onOpenEvidence).toHaveBeenCalledWith(expect.objectContaining({
      chunkId: 'chunk-first-99',
      docId: 'abcdef1234567890',
      fileName: 'Ispravak diobe v2.pdf',
      caseNumber: '4 St-2/2013-800',
    }));
  });

  it('renders distinct empty and error states for PartiesDirectoryPanel', async () => {
    apiClient.getRunParties.mockResolvedValueOnce({ parties: [], total: 0 });
    const { rerender } = render(<PartiesDirectoryPanel runId="run-empty" />);

    await waitFor(() => {
      expect(screen.getByTestId('parties-directory-empty')).toBeInTheDocument();
    });

    apiClient.getRunParties.mockRejectedValueOnce(new Error('Greška baze'));
    rerender(<PartiesDirectoryPanel runId="run-err" />);

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent('Greška baze');
    });
  });

  it('displays entryTitle and filingReference alongside fileName to distinguish Podnesak.pdf filings', async () => {
    apiClient.getRunRevisions.mockResolvedValue({
      revisionDiffs: [],
      edges: [],
      currentState: [],
      total: 0,
    });
    apiClient.getRunCatalogDocuments.mockResolvedValue({
      documents: [
        {
          docId: 'doc-podnesak-1',
          fileName: 'Podnesak.pdf',
          entryTitle: 'Prijava tražbine vjerovnika Banka d.d.',
          filingReference: '4 St-2/2013-101',
          trackKey: 'track:101',
          docLane: 'contract_or_substantive_filing',
          date: '2024-01-15',
          isActiveHead: true,
        },
        {
          docId: 'doc-podnesak-2',
          fileName: 'Podnesak.pdf',
          filingReference: '4 St-2/2013-205',
          trackKey: 'track:205',
          docLane: 'contract_or_substantive_filing',
          date: '2024-03-20',
          isActiveHead: false,
          snapshot: {
            entryTitle: 'Očitovanje stečajnog upravitelja',
          },
        },
      ],
      total: 2,
    });

    render(<OuterCataloguePanel runId="run-podnesci" onOpenEvidence={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getAllByText('Podnesak.pdf')).toHaveLength(2);
    });
    expect(screen.getByText('4 St-2/2013-101')).toBeInTheDocument();
    expect(screen.getByText('4 St-2/2013-205')).toBeInTheDocument();
    expect(screen.getByText('Prijava tražbine vjerovnika Banka d.d.')).toBeInTheDocument();
    expect(screen.getByText('Očitovanje stečajnog upravitelja')).toBeInTheDocument();
  });

  it('formats trackKey into readable Croatian, replaces Vanjski katalog eyebrow, and shows filing references inline', async () => {
    apiClient.getRunRevisions.mockResolvedValue({
      revisionDiffs: [
        {
          id: 'diff-pipe-1',
          docId: 'doc-new-412',
          baseDocId: 'doc-old-287',
          trackKey: 'ispitane_trazbine|II_visi_red|none|all',
          diff: {
            baseFileName: 'Rješenje.pdf',
            baseFilingReference: '4 St-2/2013-287',
            fileName: 'Rješenje.pdf',
            filingReference: '4 St-2/2013-412',
            summary: '12 izmjena (12 dodano, 0 ažurirano, 0 uklonjeno)',
          },
        },
      ],
      edges: [
        { id: 'edge-pipe-1', fromDocId: 'doc-new-412', toDocId: 'doc-old-287', edgeType: 'supersedes' },
      ],
      currentState: [],
      total: 1,
    });
    apiClient.getRunCatalogDocuments.mockResolvedValue({
      documents: [],
      total: 0,
    });

    render(<OuterCataloguePanel runId="run-formatted" onOpenEvidence={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByText('Ispitane tražbine · II. viši red')).toBeInTheDocument();
    });
    expect(screen.getByTitle('ispitane_trazbine|II_visi_red|none|all')).toBeInTheDocument();
    expect(screen.getByText('Revizije spisa')).toBeInTheDocument();
    expect(screen.queryByText('Vanjski katalog')).not.toBeInTheDocument();
    expect(screen.getByText('4 St-2/2013-287')).toBeInTheDocument();
    expect(screen.getByText('4 St-2/2013-412')).toBeInTheDocument();
  });

  it('surfaces appellate edges (appeals/overturns/upholds) with readable doc labels even when revisionDiffs is empty', async () => {
    apiClient.getRunRevisions.mockResolvedValue({
      revisionDiffs: [],
      edges: [
        {
          id: 'edge-appeal-1',
          fromDocId: 'doc-appeal-1',
          toDocId: 'doc-base-1',
          edgeType: 'appeals',
          details: { reference: 'St-2/2013-901' },
        },
        {
          id: 'edge-overturn-1',
          fromDocId: 'doc-appeal-2',
          toDocId: 'doc-base-1',
          edgeType: 'overturns',
          details: { reference: 'St-2/2013-902' },
        },
        {
          id: 'edge-uphold-1',
          fromDocId: 'doc-appeal-3',
          toDocId: 'doc-base-1',
          edgeType: 'upholds',
          details: {},
        },
      ],
      currentState: [],
      total: 0,
    });
    apiClient.getRunCatalogDocuments.mockResolvedValue({
      documents: [
        {
          docId: 'doc-appeal-1',
          fileName: 'Žalba vjerovnika.pdf',
          filingReference: '4 St-2/2013-901',
          trackKey: 'track:dioba:St-2/2013',
          docLane: 'contract_or_substantive_filing',
          date: '2024-11-01',
          isActiveHead: true,
        },
        {
          docId: 'doc-appeal-2',
          fileName: 'Odluka VTS-a.pdf',
          filingReference: '4 St-2/2013-902',
          trackKey: 'track:dioba:St-2/2013',
          docLane: 'court_ruling',
          date: '2024-11-02',
          isActiveHead: true,
        },
        {
          docId: 'doc-base-1',
          fileName: 'Rješenje o tražbinama.pdf',
          filingReference: '4 St-2/2013-500',
          trackKey: 'track:dioba:St-2/2013',
          docLane: 'court_ruling',
          date: '2024-10-01',
          isActiveHead: true,
        },
      ],
      total: 3,
    });

    const onOpenEvidence = vi.fn();
    render(<OuterCataloguePanel runId="run-appellate" onOpenEvidence={onOpenEvidence} />);

    await waitFor(() => {
      expect(screen.getByText('St-2/2013-901')).toBeInTheDocument();
    });
    expect(screen.queryByTestId('revisions-empty')).not.toBeInTheDocument();
    expect(screen.getByText('Žalba')).toBeInTheDocument();
    expect(screen.getByText('Ukida / preinačuje')).toBeInTheDocument();
    expect(screen.getByText('Potvrđuje')).toBeInTheDocument();
    expect(screen.getByText('St-2/2013-902')).toBeInTheDocument();
    expect(screen.getByText('doc-appeal-3')).toBeInTheDocument();
    expect(screen.getAllByText('Žalba vjerovnika.pdf').length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText('Odluka VTS-a.pdf').length).toBeGreaterThanOrEqual(1);

    const evidenceButtons = screen.getAllByRole('button', { name: 'Otvori dokaz' });
    expect(evidenceButtons).toHaveLength(3);
    fireEvent.click(evidenceButtons[0]);
    expect(onOpenEvidence).toHaveBeenCalledWith(expect.objectContaining({
      docId: 'doc-appeal-1',
      sourceId: 'doc-appeal-1',
      text: expect.stringContaining('St-2/2013-901'),
    }));
  });

  it('shows revisions-empty only when both revisionDiffs and appellate edges are empty', async () => {
    apiClient.getRunRevisions.mockResolvedValue({
      revisionDiffs: [],
      edges: [
        { id: 'edge-supersedes-1', fromDocId: 'doc-a', toDocId: 'doc-b', edgeType: 'supersedes' },
      ],
      currentState: [],
      total: 0,
    });
    apiClient.getRunCatalogDocuments.mockResolvedValue({ documents: [], total: 0 });

    render(<OuterCataloguePanel runId="run-no-revisions" onOpenEvidence={vi.fn()} />);

    await waitFor(() => {
      expect(screen.getByTestId('revisions-empty')).toBeInTheDocument();
    });
  });
});
