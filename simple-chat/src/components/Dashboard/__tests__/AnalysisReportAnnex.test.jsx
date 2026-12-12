import { render, screen, fireEvent } from '@testing-library/react';
import AnalysisReportAnnex from '../AnalysisReportAnnex';

describe('AnalysisReportAnnex', () => {
  test('returns null when there is no structured report and no findings', () => {
    const { container } = render(<AnalysisReportAnnex findings={[]} />);
    expect(container).toBeEmptyDOMElement();
  });

  test('renders findings with verification badges and clickable citations', () => {
    const onOpenEvidence = vi.fn();
    render(
      <AnalysisReportAnnex
        hasStructuredReport
        onOpenEvidence={onOpenEvidence}
        findings={[{
          id: 'finding-1',
          text: 'Tražbina INA d.d. iznosi 1.200.000,00 EUR.',
          verificationStatus: 'verified_llm',
          verificationNote: 'Potvrđeno u dokaznom materijalu.',
          citations: [{ chunkId: 'chunk-1', docId: 'doc-1', fileName: 'Diobeni popis.pdf', sourcePages: [3], text: '...' }],
        }]}
      />,
    );
    expect(screen.getByText('Prilozi analize')).toBeInTheDocument();
    expect(screen.getByText('Tražbina INA d.d. iznosi 1.200.000,00 EUR.')).toBeInTheDocument();
    expect(screen.getByText('Potvrđeno (AI)')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Prikaži u kontekstu/ }));
    expect(onOpenEvidence).toHaveBeenCalledWith(expect.objectContaining({ chunkId: 'chunk-1', docId: 'doc-1' }));
  });

  test('shows the empty-findings state for a structured report without findings', () => {
    render(<AnalysisReportAnnex findings={[]} hasStructuredReport />);
    expect(screen.getByText('Nema strukturiranih nalaza.')).toBeInTheDocument();
  });

  // #21 — the annex owns findings only; any timeline prop is ignored and
  // Tab 4 (CaseTimeline) stays the single owner of the timeline UI.
  test('ignores a legacy timeline prop (no timeline UI in the findings annex)', () => {
    render(
      <AnalysisReportAnnex
        hasStructuredReport
        findings={[{ id: 'f1', text: 'Nalaz bez vremenske crte.' }]}
        timeline={[{ date: '2026-01-15', description: 'TIMELINE_MARKER_EVENT' }]}
      />,
    );
    expect(screen.getByText('Nalaz bez vremenske crte.')).toBeInTheDocument();
    expect(screen.queryByText('TIMELINE_MARKER_EVENT')).not.toBeInTheDocument();
    expect(screen.queryByText('2026-01-15')).not.toBeInTheDocument();
  });
});
