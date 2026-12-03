import { useCallback, useEffect, useRef, useState } from 'react';
import { getRunRevisions } from '../lib/apiClient';

const DEFAULT_LIMIT = 25;

export function useRunRevisions(runId, { limit = DEFAULT_LIMIT, enabled = true } = {}) {
  const [revisionDiffs, setRevisionDiffs] = useState([]);
  const [edges, setEdges] = useState([]);
  const [currentState, setCurrentState] = useState([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [trackKey, setTrackKeyState] = useState('');
  const [offset, setOffset] = useState(0);

  const abortRef = useRef(null);

  useEffect(() => {
    setTrackKeyState('');
    setOffset(0);
  }, [runId]);

  useEffect(() => {
    if (!enabled || !runId) {
      setRevisionDiffs([]);
      setEdges([]);
      setCurrentState([]);
      setTotal(0);
      setLoading(false);
      setError('');
      return undefined;
    }

    if (abortRef.current) {
      abortRef.current.abort();
    }
    const controller = new AbortController();
    abortRef.current = controller;

    setLoading(true);
    setError('');

    const params = { limit, offset };
    if (trackKey) params.trackKey = trackKey;

    Promise.resolve(getRunRevisions(runId, params, { signal: controller.signal }))
      .then((data) => {
        if (controller.signal.aborted) return;
        setRevisionDiffs(Array.isArray(data?.revisionDiffs) ? data.revisionDiffs : []);
        setEdges(Array.isArray(data?.edges) ? data.edges : []);
        setCurrentState(Array.isArray(data?.currentState) ? data.currentState : []);
        setTotal(Number.isFinite(Number(data?.total)) ? Number(data.total) : 0);
        setLoading(false);
      })
      .catch((err) => {
        if (err?.name === 'AbortError' || controller.signal.aborted) return;
        setRevisionDiffs([]);
        setEdges([]);
        setCurrentState([]);
        setTotal(0);
        setLoading(false);
        setError(err?.message || 'Učitavanje revizijskih razlika nije uspjelo.');
      });

    return () => controller.abort();
  }, [runId, enabled, limit, offset, trackKey]);

  const setTrackKey = useCallback((nextTrackKey) => {
    setOffset(0);
    setTrackKeyState(nextTrackKey || '');
  }, []);

  const hasPrev = offset > 0;
  const hasNext = offset + revisionDiffs.length < total;
  const nextPage = useCallback(() => {
    setOffset((prev) => (prev + revisionDiffs.length < total ? prev + limit : prev));
  }, [revisionDiffs.length, total, limit]);
  const prevPage = useCallback(() => {
    setOffset((prev) => Math.max(0, prev - limit));
  }, [limit]);

  return {
    revisionDiffs,
    edges,
    currentState,
    total,
    loading,
    error,
    trackKey,
    setTrackKey,
    offset,
    limit,
    hasNext,
    hasPrev,
    nextPage,
    prevPage,
  };
}

export default useRunRevisions;
