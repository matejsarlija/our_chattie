/**
 * @jest-environment jsdom
 */

import React from 'react';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import AnalysisEntitiesExplorer from '../AnalysisEntitiesExplorer';
import { getRunFacts } from '../../../lib/apiClient';

vi.mock('../../../lib/apiClient', () => ({
  getRunFacts: vi.fn(),
}));

describe('AnalysisEntitiesExplorer & useRunFacts', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getRunFacts.mockResolvedValue({
      facts: [
        {
          id: 'fact-1',
          kind: 'amount',
          description: 'Prijavljena tražbina banke',
          valueEur: 12500.5,
          currency: 'HRK',
          valueHrk: 94185.02,
          date: '2024-03-10',
          canonicalPartyId: 'oib:11111111111',
          grounded: true,
          sourceChunkId: 'chunk-1',
          docId: 'doc-1',
          sourcePages: [2],
          raw: { quote: '12.500,50 EUR' },
        },
        {
          id: 'fact-2',
          kind: 'procedural_outcome',
          description: 'Nepotvrđeni podnesak',
          date: '2024-04-01',
          grounded: false,
          sourceChunkId: 'chunk-2',
        },
      ],
      total: 2,
    });
  });

  test('renders canonical parties, creditor digest, and cross-filters facts on click', async () => {
    const onOpenEvidence = vi.fn();

    render(
      <AnalysisEntitiesExplorer
        runId="run-1"
        canonicalParties={[
          {
            canonicalPartyId: 'oib:11111111111',
            name: 'Prva Banka d.d.',
            oib: '11111111111',
            roles: ['vjerovnik'],
            aliases: ['Prva Banka d.d.', 'PRVA BANKA'],
            documentCount: 4,
          },
        ]}
        creditorDigest={{
          topCreditors: [
            {
              canonicalPartyId: 'oib:11111111111',
              creditor: 'Prva Banka d.d.',
              isplatniRed: 'I. viši isplatni red',
              totalEur: 12500.5,
              cession: true,
            },
          ],
        }}
        onOpenEvidence={onOpenEvidence}
      />,
    );

    expect(screen.getByText('Prva Banka d.d.', { selector: 'p' })).toBeInTheDocument();
    expect(screen.getByText('OIB 11111111111')).toBeInTheDocument();
    expect(screen.getByText('2 naziva')).toBeInTheDocument();
    expect(screen.getByText('4 dok.')).toBeInTheDocument();
    expect(screen.getByText('Ustup / prijenos')).toBeInTheDocument();

    await waitFor(() => {
      expect(screen.getByText('Prijavljena tražbina banke')).toBeInTheDocument();
    });
    expect(screen.getByTestId('fact-unverified-badge')).toHaveTextContent('⚠ nepotvrđeno');

    // Click party to cross-filter
    fireEvent.click(screen.getByText('Prva Banka d.d.', { selector: 'p' }));
    await waitFor(() => {
      expect(getRunFacts).toHaveBeenCalledWith(
        'run-1',
        expect.objectContaining({ partyId: 'oib:11111111111', limit: 50, offset: 0 }),
        expect.objectContaining({ signal: expect.any(Object) }),
      );
    });

    // Toggle grounded filter
    fireEvent.click(screen.getByRole('button', { name: 'Samo potvrđeno' }));
    await waitFor(() => {
      expect(getRunFacts).toHaveBeenCalledWith(
        'run-1',
        expect.objectContaining({ grounded: true, partyId: 'oib:11111111111' }),
        expect.any(Object),
      );
    });

    // Open evidence drawer from fact
    fireEvent.click(screen.getAllByRole('button', { name: 'Prikaži u kontekstu' })[0]);
    expect(onOpenEvidence).toHaveBeenCalledWith(
      expect.objectContaining({
        chunkId: 'chunk-1',
        docId: 'doc-1',
        quote: '12.500,50 EUR',
        pageNumbers: [2],
      }),
    );
  });

  test('falls back to AnalysisDocumentParties for legacy pre-R100 runs', async () => {
    getRunFacts.mockResolvedValue({ facts: [], total: 0 });

    render(
      <AnalysisEntitiesExplorer
        runId="run-legacy"
        canonicalParties={[]}
        creditorDigest={null}
        legacyAnalyses={[
          {
            id: 'a-1',
            fileName: 'Legacy.pdf',
            documentParties: [
              { name: 'Stari Dužnik d.o.o.', oib: '99999999999', role: 'dužnik', quote: 'OIB 99999999999', grounded: true },
            ],
          },
        ]}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId('document-parties')).toBeInTheDocument();
    });
    expect(screen.getByText('Stari Dužnik d.o.o.')).toBeInTheDocument();
  });

  test('renders full paginated SQLite partiesDirectory without duplicating canonicalParties slice', async () => {
    const setPartyFilter = vi.fn();
    const nextPage = vi.fn();
    const prevPage = vi.fn();

    render(
      <AnalysisEntitiesExplorer
        runId="run-full"
        canonicalParties={[
          { canonicalPartyId: 'oib:11111111111', name: 'Preview Samo d.o.o.', roles: ['dužnik'] },
        ]}
        unfilteredPartiesTotal={1296}
        partiesDirectory={{
          parties: [
            {
              partyId: 'oib:22222222222',
              canonicalName: 'Puni Imenik Vjerovnik d.d.',
              oib: '22222222222',
              roles: ['vjerovnik'],
              aliases: ['Puni Imenik Vjerovnik d.d.', 'VJEROVNIK D.D.'],
              activeClaimTotalEur: 54000,
              factCount: 18,
            },
          ],
          total: 1296,
          loading: false,
          error: '',
          filters: { search: '', role: '' },
          setFilter: setPartyFilter,
          offset: 0,
          limit: 30,
          hasNext: true,
          hasPrev: false,
          nextPage,
          prevPage,
        }}
      />,
    );

    expect(screen.getByText('1296')).toBeInTheDocument();
    expect(screen.getByText('Puni Imenik Vjerovnik d.d.')).toBeInTheDocument();
    expect(screen.queryByText('Preview Samo d.o.o.')).not.toBeInTheDocument();
    expect(screen.getByText('18 činjenica')).toBeInTheDocument();
    expect(screen.getByText('Prikaz 1–1 od 1296')).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('Pretraži imenik stranaka'), { target: { value: 'Imenik' } });
    expect(setPartyFilter).toHaveBeenCalledWith('search', 'Imenik');

    fireEvent.click(screen.getByRole('button', { name: 'Sljedeća' }));
    expect(nextPage).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByText('Puni Imenik Vjerovnik d.d.'));
    await waitFor(() => {
      expect(getRunFacts).toHaveBeenCalledWith(
        'run-full',
        expect.objectContaining({ partyId: 'oib:22222222222' }),
        expect.any(Object),
      );
    });
  });

  test('renders canonical roleCounts pills, filters out raw prose roles, and toggles significantOnly', () => {
    getRunFacts.mockResolvedValue({ facts: [], total: 0 });
    const setPartyFilter = vi.fn();

    render(
      <AnalysisEntitiesExplorer
        runId="run-roles"
        unfilteredPartiesTotal={300}
        partiesDirectory={{
          parties: [
            {
              partyId: 'oib:11111111111',
              canonicalName: 'Vjerovnik Jedan d.o.o.',
              oib: '11111111111',
              roles: ['vjerovnik', 'Stečajni vjerovnik prvog višeg isplatnog reda d.o.o.'],
              aliases: [],
              activeClaimTotalEur: 1200,
              factCount: 3,
            },
          ],
          total: 300,
          roleCounts: [
            { role: 'vjerovnik', count: 229 },
            { role: 'duznik', count: 12 },
            { role: 'Stečajni vjerovnik prvog višeg isplatnog reda u predmetu d.o.o.', count: 1 },
          ],
          loading: false,
          error: '',
          filters: { search: '', role: '', significantOnly: false },
          setFilter: setPartyFilter,
          offset: 0,
          limit: 30,
          hasNext: true,
          hasPrev: false,
          nextPage: vi.fn(),
          prevPage: vi.fn(),
        }}
      />,
    );

    const roleGroup = screen.getByRole('group', { name: 'Filtriraj stranke po ulozi' });
    expect(within(roleGroup).getByRole('button', { name: 'Vjerovnik (229)' })).toBeInTheDocument();
    expect(within(roleGroup).getByRole('button', { name: 'Dužnik (12)' })).toBeInTheDocument();
    expect(within(roleGroup).queryByRole('button', { name: /Stečajni vjerovnik prvog višeg isplatnog reda/i })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Vjerovnik (229)' }));
    expect(setPartyFilter).toHaveBeenCalledWith('role', 'vjerovnik');

    const toggleBtn = screen.getByRole('button', { name: 'Sve stranke' });
    expect(toggleBtn).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(toggleBtn);
    expect(setPartyFilter).toHaveBeenCalledWith('significantOnly', true);
  });
});
