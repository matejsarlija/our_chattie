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

    fireEvent.click(screen.getByRole('button', { name: 'Otvori dokaz' }));
    expect(onOpenEvidence).toHaveBeenCalledWith(expect.objectContaining({
      docId: 'doc-v2',
      sourceId: 'doc-v2',
    }));

    fireEvent.click(screen.getByRole('button', { name: 'Izvor' }));
    expect(onOpenEvidence).toHaveBeenCalledWith(expect.objectContaining({
      docId: 'doc-v2',
      fileName: 'Diobeni popis v2.pdf',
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
});
