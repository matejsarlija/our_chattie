import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import AnalysisCoverageBanner from '../AnalysisCoverageBanner';
import AnalysisFlowsSection from '../AnalysisFlowsSection';
import { getRunFacts } from '../../../lib/apiClient';

vi.mock('../../../lib/apiClient', () => ({
  getRunFacts: vi.fn(),
}));
function renderFlows(entries = [], valueChanges = [], sourceDocuments = []) {
  return render(
    <AnalysisFlowsSection
      flows={{ entries }}
      reconciliation={{ valueChanges }}
      sourceDocuments={sourceDocuments}
    />
  );
}

describe('grounding + property-flow UI surfacing', () => {
  test('coverage banner shows grounded-claims counts when present', () => {
    render(
      <AnalysisCoverageBanner
        coverage={{ analyzed: 3, failed: 0, total: 3, coverageRatio: 1, complete: true, failedFiles: [], groundedClaims: 11, totalClaims: 14 }}
      />
    );
    expect(screen.getByTestId('grounding-banner')).toHaveTextContent('11/14 navoda potvrđeno u izvornom tekstu');
  });

  test('coverage banner omits grounding line for pre-migration coverage', () => {
    render(
      <AnalysisCoverageBanner
        coverage={{ analyzed: 2, failed: 1, total: 3, coverageRatio: 0.67, complete: false, failedFiles: [] }}
      />
    );
    expect(screen.queryByTestId('grounding-banner')).not.toBeInTheDocument();
  });

  test('coverage banner states document counts and failures', () => {
    render(
      <AnalysisCoverageBanner
        coverage={{ analyzed: 57, failed: 6, total: 63, coverageRatio: 0.9, complete: false, failedFiles: [] }}
      />
    );
    expect(screen.getByText('Pokrivenost analize')).toBeInTheDocument();
    expect(screen.getByText(/57 od 63 dokumenata · 6 nije uspjelo/)).toBeInTheDocument();
  });

  test('coverage banner identifies partially processed documents and their chunk coverage', () => {
    render(
      <AnalysisCoverageBanner
        coverage={{
          analyzed: 3, failed: 0, partial: 1, total: 3, coverageRatio: 1,
          partialFiles: [{
            fileName: 'large-filing.pdf',
            degraded: true,
            analysisChunks: { completed: 7, total: 8 },
          }],
        }}
      />
    );
    expect(screen.getByText(/1 djelomično obrađeno/)).toBeInTheDocument();
    expect(screen.getByText('Dokumenti obrađeni djelomično (1)')).toBeInTheDocument();
    const partialDetails = screen.getByText('Dokumenti obrađeni djelomično (1)').closest('details');
    expect(partialDetails.querySelector('li')).toHaveTextContent(/large-filing\.pdf — 7\/8 odlomaka analizirano/);
  });

  test('coverage banner lists failed documents, tolerating both fixture shapes', () => {
    // The frozen replay fixture stores failedFiles as bare strings; the current
    // producer emits objects. Both must render, never "undefined".
    const { unmount } = render(
      <AnalysisCoverageBanner
        coverage={{ analyzed: 1, failed: 2, total: 3, failedFiles: ['a.pdf', 'b.pdf'] }}
      />
    );
    expect(screen.getByText('Dokumenti koji nisu analizirani (2)')).toBeInTheDocument();
    unmount();

    render(
      <AnalysisCoverageBanner
        coverage={{ analyzed: 1, failed: 1, total: 3, failedFiles: [{ fileName: 'c.pdf', reason: 'x' }] }}
      />
    );
    expect(screen.getByText('Dokumenti koji nisu analizirani (1)')).toBeInTheDocument();
  });

  test('bounds the unified evidence register to ten rows per page', () => {
    const entries = Array.from({ length: 24 }, (_, index) => ({
      id: `money-${index + 1}`,
      description: `Stavka financijskog registra ${index + 1}`,
      amount: index + 1,
      amountEur: index + 1,
      currency: 'EUR',
      direction: 'potraživanje',
      grounded: true,
      kind: 'amount',
    }));
    const { container } = renderFlows(entries);

    expect(container.querySelectorAll('[data-testid="evidence-record-row"]')).toHaveLength(10);
    expect(screen.getByText('Prikaz 1–10 od 24')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Sljedeća' }));
    expect(container.querySelectorAll('[data-testid="evidence-record-row"]')).toHaveLength(10);
    expect(screen.getByText('Prikaz 11–20 od 24')).toBeInTheDocument();
  });

  test('category filters retain bounded property records and surface grounding doubts', () => {
    const entries = Array.from({ length: 12 }, (_, index) => ({
      id: `property-${index + 1}`,
      description: `Imovina ${index + 1}`,
      assetType: 'nekretnina',
      grounded: index !== 0,
      kind: 'property',
    }));
    const { container } = renderFlows(entries);

    fireEvent.click(screen.getByRole('button', { name: 'Imovina 12' }));
    expect(screen.getByRole('button', { name: 'Imovina 12' })).toHaveAttribute('aria-pressed', 'true');
    expect(container.querySelectorAll('[data-testid="evidence-record-row"]')).toHaveLength(10);
    expect(screen.getByText(/provjerite izvor/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Sljedeća' }));
    expect(container.querySelectorAll('[data-testid="evidence-record-row"]')).toHaveLength(2);
    expect(container.textContent).toContain('Imovina 12');
  });

  test('flows section labels an ungrounded property record for source review', () => {
    renderFlows([{
      id: 'prop-2', kind: 'property', docId: 'analysis-prop', description: 'Proizvodni strojevi', assetType: 'pokretnina',
      transferor: 'Ducanor d.o.o.', transferee: 'Kupac Prostor d.o.o.',
      sourceAmount: 25000, sourceCurrency: 'EUR', amountEur: 25000, date: '2023-02-10',
      fileName: 'Rjesenje_o_prodaji_imovine.pdf', grounded: false,
    }], [], [{ id: 'analysis-prop', fileName: 'Rjesenje_o_prodaji_imovine.pdf', url: 'https://court.example.test/file.pdf' }]);
    expect(screen.getByRole('link', { name: 'Rjesenje_o_prodaji_imovine.pdf' })).toHaveAttribute('href', 'https://court.example.test/file.pdf');
    expect(screen.getByRole('button', { name: 'Imovina 1' })).toBeInTheDocument();
    expect(screen.getByText(/provjerite izvor/)).toBeInTheDocument();
  });

  test('flows section hides entirely when both flows are empty', () => {
    const { container } = renderFlows();
    expect(container).toBeEmptyDOMElement();
  });

  test('money records keep parties and direction inspectable', () => {
    renderFlows([{
      id: 'money-1', kind: 'amount', description: 'Tražbina CroGo', sourceAmount: 1000, sourceCurrency: 'EUR',
      amountEur: 1000, direction: 'potraživanje',
      from: 'Kerum d.o.o.', to: 'CroGo d.o.o.',
      fileName: 'Prilog.pdf',
    }]);
    expect(screen.getByRole('button', { name: 'Novčane stavke 1' })).toBeInTheDocument();
    expect(screen.getByText('Kerum d.o.o. · CroGo d.o.o.')).toBeInTheDocument();
    expect(screen.getAllByText('potraživanje').length).toBeGreaterThan(0);
  });

  test('merges an exact cross-category echo into one expandable evidence row', () => {
    const { container } = renderFlows([
      {
        id: 'money-1', kind: 'amount', crossCategoryFactId: 'cross-123', description: 'Prodajna cijena strojeva',
        sourceAmount: 25000, sourceCurrency: 'EUR', amountEur: 25000, quote: 'strojevi za 25.000 EUR',
      },
      {
        id: 'property-1', kind: 'property', crossCategoryFactId: 'cross-123', description: 'Prodaja strojeva',
        assetType: 'pokretnina', sourceAmount: 25000, sourceCurrency: 'EUR', amountEur: 25000,
      },
    ]);

    expect(container.querySelectorAll('[data-testid="evidence-record-row"]')).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'Novčane stavke 1' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Imovina 1' })).toBeInTheDocument();
    expect(screen.getByText('Isti izvorni podatak u dvije kategorije; prikazan jednom.')).toBeInTheDocument();
    fireEvent.click(screen.getAllByText('Prodaja strojeva')[0]);
    expect(screen.getByText('Prodajna cijena strojeva')).toBeInTheDocument();
    expect(screen.getByText('strojevi za 25.000 EUR', { exact: false })).toBeInTheDocument();
  });

  test('does not sum claims and liabilities into a misleading register total', () => {
    renderFlows([
      { id: 'claim', kind: 'amount', description: 'Prijavljena tražbina', sourceAmount: 100, sourceCurrency: 'EUR', amountEur: 100, direction: 'potraživanje' },
      { id: 'liability', kind: 'amount', description: 'Dosuđena obveza', sourceAmount: 100, sourceCurrency: 'EUR', amountEur: 100, direction: 'obveza' },
    ]);

    expect(screen.queryByText('zbroj svih stavki — nije iznos tražbine')).not.toBeInTheDocument();
    expect(screen.queryByText('200,00 €')).not.toBeInTheDocument();
    expect(screen.getByText(/Zbroj različitih tvrdnji se ne prikazuje/)).toBeInTheDocument();
  });

  test('money flow renders English ruling-outcome directions as Croatian labels', () => {
    renderFlows([{
      id: 'money-2', kind: 'amount', description: 'Trosak zalbenog postupka', sourceAmount: 63.38, sourceCurrency: 'EUR', amountEur: 63.38, direction: 'netted',
    }]);
    expect(screen.getAllByText('prebijeno').length).toBeGreaterThan(0);
    expect(screen.queryByText('netted')).not.toBeInTheDocument();
  });

  test('money flow shows the source-stated figure beneath a converted EUR figure', () => {
    renderFlows([{
      id: 'money-3', kind: 'amount', description: 'Tražbina drugog višeg reda',
      sourceAmount: 177218.01, sourceCurrency: 'HRK', amountEur: 23520.87,
      direction: 'potraživanje',
    }]);
    expect(screen.getByText('23.520,87 €')).toBeInTheDocument();
    expect(screen.getByText('izvorno 177.218,01 HRK')).toBeInTheDocument();
  });

  test('money flow omits the source line when the figure was stated in EUR', () => {
    renderFlows([{ id: 'm', kind: 'amount', description: 'Polog', sourceAmount: 1200, sourceCurrency: 'EUR', amountEur: 1200 }]);
    expect(screen.getAllByText('1.200,00 €').length).toBe(1);
    expect(screen.queryByText('iz HRK')).not.toBeInTheDocument();
    expect(screen.queryByText(/^iznos u izvoru/)).not.toBeInTheDocument();
  });

  // The lifecycle timeline is the point of this rewrite: valueChanges carries
  // stages[], originalValue, latestValue, delta and discountPct, and the old UI
  // rendered only `finding`.
  test('value changes render a lifecycle timeline with delta and discount', () => {
    renderFlows([], [{
      description: 'Tražbina vjerovnika prema dužniku Ducanor d.o.o.',
      linkage: 'supersedes',
      originalValue: 84500,
      latestValue: 15000,
      delta: -69500,
      discountPct: -82.25,
      comparisonStatus: 'comparable',
      stages: [
        { id: 'prop-1', eventType: 'prijava', value: 84500, valueRole: 'claim_balance', currency: 'EUR', date: '2022-06-15', transferor: 'Vjerovnik A d.o.o.', fileName: 'Poziv_vjerovnicima_za_prijavu_trazbina.pdf' },
        { id: 'prop-3', eventType: 'ustup', value: 15000, valueRole: 'claim_balance', currency: 'EUR', date: '2023-06-01', transferor: 'Vjerovnik A d.o.o.', transferee: 'Kupac Tražbina d.o.o.', fileName: 'Rjesenje_o_prodaji_imovine.pdf' },
      ],
    }]);

    fireEvent.click(screen.getByRole('button', { name: 'Povijest tražbina 1' }));
    expect(screen.getByRole('region', { name: 'Povijest tražbina' })).toBeInTheDocument();
    // The claim overview and event rows retain the reported amounts.
    expect(screen.getAllByText('84.500,00 €').length).toBe(2);
    expect(screen.getAllByText('15.000,00 €').length).toBe(2);
    // event types
    expect(screen.getByText(/Prijava/)).toBeInTheDocument();
    expect(screen.getAllByText(/Ustup/).length).toBeGreaterThan(0);
    // parties and both source documents
    expect(screen.getAllByText('Vjerovnik A d.o.o.').length).toBeGreaterThan(0);
    expect(screen.getByText('Kupac Tražbina d.o.o.')).toBeInTheDocument();
    // single-record rows show their source inline; multi-record rows disclose it
    expect(screen.getByText('Poziv_vjerovnicima_za_prijavu_trazbina.pdf')).toBeInTheDocument();
    expect(screen.getByText('Rjesenje_o_prodaji_imovine.pdf')).toBeInTheDocument();
    // the delta and the percentage
    expect(screen.getByText(/69\.500,00/)).toBeInTheDocument();
    expect(screen.getByText(/82,25/)).toBeInTheDocument();
  });

  test('value changes fall back to `finding` when no stages were recorded', () => {
    renderFlows([], [{ description: 'Tražbina vjerovnika', finding: 'Tražbina ustupljena je za 15,000 EUR.' }]);
    fireEvent.click(screen.getByRole('button', { name: 'Povijest tražbina 1' }));
    expect(screen.getByText(/Tražbina ustupljena je za 15,000 EUR\./)).toBeInTheDocument();
  });

  test('queries SQLite /facts with kind=amount,property&activeOnly=true when runId is provided, supports sub-tabs, search, pagination, and EvidenceDrawer', async () => {
    const onOpenEvidence = vi.fn();
    getRunFacts.mockImplementation(async (_runId, params) => {
      if (params.kind === 'amount') {
        return {
          facts: [
            {
              id: 'amt-1',
              kind: 'amount',
              description: 'Tražbina I. višeg isplatnog reda',
              valueEur: 4200,
              amountRole: 'subtotal',
              direction: 'potraživanje',
              grounded: true,
              docId: 'doc-100',
              sourceChunkId: 'chunk-100',
              sourcePages: [3],
              raw: { quote: 'Utvrđuje se međuzbroj 4.200,00 EUR', fileName: 'Tablica.pdf' },
            },
          ],
          total: 25,
          kindCounts: { amount: 25, property: 4 },
        };
      }
      if (params.kind === 'property') {
        return {
          facts: [
            {
              id: 'prop-1',
              kind: 'property',
              description: 'Nekretnina k.č. 44/1',
              valueEur: 95000,
              grounded: true,
              docId: 'doc-200',
              raw: { assetType: 'nekretnina', eventType: 'prijava' },
            },
          ],
          total: 4,
          kindCounts: { amount: 25, property: 4 },
        };
      }
      if (params.offset === 20) {
        return {
          facts: [
            {
              id: 'amt-page2',
              kind: 'amount',
              description: 'Stavka na drugoj stranici',
              valueEur: 500,
              grounded: true,
              docId: 'doc-100',
            },
          ],
          total: 29,
          kindCounts: { amount: 25, property: 4 },
        };
      }
      return {
        facts: [
          {
            id: 'amt-1',
            kind: 'amount',
            description: 'Tražbina I. višeg isplatnog reda',
            valueEur: 4200,
            amountRole: 'subtotal',
            grounded: true,
            docId: 'doc-100',
            sourceChunkId: 'chunk-100',
            sourcePages: [3],
            raw: { quote: 'Utvrđuje se međuzbroj 4.200,00 EUR' },
          },
        ],
        total: 29,
        kindCounts: { amount: 25, property: 4 },
      };
    });

    render(
      <AnalysisFlowsSection
        runId="run-sqlite-1"
        flows={{ entries: [] }}
        reconciliation={{ valueChanges: [{ description: 'Promjena', finding: 'Ustup tražbine.' }] }}
        sourceDocuments={[{ docId: 'doc-100', fileName: 'Tablica_trazbina.pdf', url: 'https://court.example/t.pdf' }]}
        onOpenEvidence={onOpenEvidence}
      />,
    );

    await waitFor(() => {
      expect(getRunFacts).toHaveBeenCalledWith(
        'run-sqlite-1',
        expect.objectContaining({ kind: 'amount,property', activeOnly: true, limit: 20, offset: 0 }),
        expect.any(Object),
      );
    });

    expect(screen.getByRole('button', { name: /Sve\s*29/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Novčane stavke\s*25/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Imovina\s*4/i })).toBeInTheDocument();
    expect(screen.getByText('Tražbina I. višeg isplatnog reda')).toBeInTheDocument();

    // Expand details and open EvidenceDrawer + verify subtotal label
    fireEvent.click(screen.getByText('Tražbina I. višeg isplatnog reda'));
    expect(screen.getByText('međuzbroj')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Prikaži u kontekstu' }));
    expect(onOpenEvidence).toHaveBeenCalledWith(
      expect.objectContaining({
        chunkId: 'chunk-100',
        docId: 'doc-100',
        fileName: 'Tablica_trazbina.pdf',
      }),
    );

    // Pagination -> Sljedeća
    fireEvent.click(screen.getByRole('button', { name: 'Sljedeća' }));
    await waitFor(() => {
      expect(screen.getByText('Stavka na drugoj stranici')).toBeInTheDocument();
    });

    // Switch to Imovina
    fireEvent.click(screen.getByRole('button', { name: /Imovina\s*4/i }));
    await waitFor(() => {
      expect(screen.getByText('Nekretnina k.č. 44/1')).toBeInTheDocument();
    });

    // Server-side search
    fireEvent.change(screen.getByPlaceholderText('Traži opis, stranku ili dokument'), {
      target: { value: 'čestica' },
    });
    await waitFor(() => {
      expect(getRunFacts).toHaveBeenCalledWith(
        'run-sqlite-1',
        expect.objectContaining({ q: 'čestica' }),
        expect.any(Object),
      );
    });

    // Clear search and switch to Povijest tražbina
    fireEvent.change(screen.getByPlaceholderText('Traži opis, stranku ili dokument'), {
      target: { value: '' },
    });
    fireEvent.click(screen.getByRole('button', { name: /Povijest tražbina\s*1/i }));
    expect(screen.getByRole('region', { name: 'Povijest tražbina' })).toBeInTheDocument();
  });

  test('remote mode uses run-level sourceDocuments count (or omits doc count when empty) instead of page-scoped rowSources', async () => {
    getRunFacts.mockResolvedValue({
      facts: [
        { id: 'f-1', kind: 'amount', description: 'Stavka 1', valueEur: 100, grounded: true, docId: 'doc-1' },
      ],
      total: 42,
      kindCounts: { amount: 40, property: 2 },
    });

    const { rerender } = render(
      <AnalysisFlowsSection
        runId="run-doc-count"
        flows={{ entries: [] }}
        sourceDocuments={[
          { docId: 'doc-1', fileName: 'A.pdf' },
          { docId: 'doc-2', fileName: 'B.pdf' },
          { docId: 'doc-3', fileName: 'C.pdf' },
        ]}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText('42 aktivnih zapisa · 3 izvornih dokumenata')).toBeInTheDocument();
    });

    rerender(
      <AnalysisFlowsSection
        runId="run-doc-count"
        flows={{ entries: [] }}
        sourceDocuments={[]}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText('42 aktivnih zapisa')).toBeInTheDocument();
    });
    expect(screen.queryByText(/izvornih dokumenata/)).not.toBeInTheDocument();
  });
});
